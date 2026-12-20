import { Client } from "pg";
import type { ConnectionConfig } from "./config";
import { ReplicationInfo, SlotStatus, VISIBILITY_SQL } from "./logical";
import { Cell, lookupSql, pageSql, ScanPlan, SESSION_SETTINGS, TableMeta } from "./schema";

// The part of the database the sync logic depends on. Kept as an interface so
// sync.ts and logical.ts can be tested without a database.
export interface SourceDb {
  databaseName(): Promise<string>;
  // `publication`: also report whether that publication publishes the table.
  describeTable(schema: string, table: string, publication?: string): Promise<TableMeta>;
  // The current WAL position (the replay position on a standby).
  currentLsn(): Promise<string>;
  // Up to `limit` rows in key order, after the key `after` (see pageSql). With
  // `withCommitTime` each row ends with its commit time — but a database that
  // refuses to give it answers without (rows one cell shorter): a missing time
  // must never stop a page from being delivered.
  scanPage(
    plan: ScanPlan,
    after: string[] | undefined,
    limit: number,
    withCommitTime?: boolean,
  ): Promise<Cell[][]>;
  // Whether commit timestamps can be read: track_commit_timestamp is on.
  commitTimestampsAvailable(): Promise<boolean>;
  // The planner's estimate of the table's rows (pg_class.reltuples), or
  // undefined when there is none: never analysed, or a partitioned parent.
  estimatedRows(schema: string, table: string): Promise<number | undefined>;
  // The current state of the rows with these keys (see lookupSql), one result
  // per read, all on one snapshot — which must already see the transactions
  // `xids` (see VISIBILITY_SQL).
  //
  // With `version`, each row also ends with the transaction that wrote it
  // (xmin) and, if `version.commitTime`, that transaction's commit time — which
  // a server that refuses it (see scanPage) simply leaves out.
  readRows(
    reads: Array<{ plan: ScanPlan; keys: string[][] }>,
    xids: number[],
    version?: { commitTime: boolean },
  ): Promise<Cell[][][]>;
  replicationInfo(publication: string): Promise<ReplicationInfo>;
  close(): Promise<void>;
}

// The replication slot, through the SQL interface to logical decoding.
export interface ChangeSlot {
  status(slot: string): Promise<SlotStatus | undefined>;
  // Returns the position the new slot starts at.
  create(slot: string): Promise<string>;
  drop(slot: string): Promise<void>;
  // How far the WAL is durably written.
  flushLsn(): Promise<string>;
  // The changes of transactions committed after the slot's confirmed position
  // and up to `upto`, without consuming them. Stops at the first transaction
  // boundary after `maxChanges` changes.
  changes(
    slot: string,
    publication: string,
    upto: string,
    maxChanges: number,
  ): AsyncIterable<{ lsn: string; data: Buffer }>;
  // Confirm everything before `lsn`; returns the slot's new position.
  advance(slot: string, lsn: string): Promise<string>;
  close(): Promise<void>;
}

async function connect(cfg: ConnectionConfig): Promise<Client> {
  const client = new Client({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    ssl: cfg.ssl,
    // Shows up in pg_stat_activity, so a DBA can tell what this session is.
    application_name: "rootkey-postgres-connector",
    connectionTimeoutMillis: 30_000,
    keepAlive: true,
  });
  // A connection the server drops while idle must not crash the process.
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query(SESSION_SETTINGS);
  } catch (err) {
    await client.end().catch(() => undefined);
    throw err;
  }
  return client;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Text results only: every value is cast to text in SQL, so the driver's type
// parsers never touch row data.
async function rows(client: Client, text: string, values: unknown[] = []): Promise<Cell[][]> {
  const res = await client.query({ text, values, rowMode: "array" });
  return res.rows as Cell[][];
}

const DESCRIBE_RELATION = `
  SELECT c.oid::text, c.relkind::text, c.relreplident::text, c.relispartition::text,
         has_table_privilege(c.oid, 'SELECT')::text,
         CASE WHEN $3::text IS NULL THEN 'false' ELSE EXISTS (
           SELECT 1 FROM pg_publication_tables p
            WHERE p.pubname = $3 AND p.schemaname = n.nspname AND p.tablename = c.relname)::text END
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = $1 AND c.relname = $2`;

// Domains are followed down to their base type; an array is described by its
// element type.
const DESCRIBE_COLUMNS = `
  WITH RECURSIVE cols AS (
    SELECT a.attnum, a.attname, a.attnotnull, a.atttypid, a.atttypmod
      FROM pg_attribute a
     WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped
  ), chain (root, typ) AS (
    SELECT DISTINCT atttypid, atttypid FROM cols
    UNION ALL
    SELECT ch.root, t.typbasetype FROM chain ch JOIN pg_type t ON t.oid = ch.typ
     WHERE t.typtype = 'd'
  ), resolved AS (
    SELECT ch.root, t.oid, t.typcategory, t.typelem
      FROM chain ch JOIN pg_type t ON t.oid = ch.typ WHERE t.typtype <> 'd'
  )
  SELECT c.attname::text,
         format_type(c.atttypid, c.atttypmod),
         format_type(c.atttypid, NULL),
         bt.typname::text, bn.nspname::text, bt.typtype::text,
         (r.typcategory = 'A' AND r.typelem <> 0)::text,
         c.attnotnull::text
    FROM cols c
    JOIN resolved r ON r.root = c.atttypid
    JOIN pg_type bt
      ON bt.oid = CASE WHEN r.typcategory = 'A' AND r.typelem <> 0 THEN r.typelem ELSE r.oid END
    JOIN pg_namespace bn ON bn.oid = bt.typnamespace
   ORDER BY c.attnum`;

// The columns of the primary key ($2 = 'p') or of the replica-identity index
// ($2 = 'i'), in index order.
const INDEX_COLUMNS = `
  SELECT a.attname::text
    FROM pg_index i
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k (attnum, ord)
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
   WHERE i.indrelid = $1::oid
     AND CASE WHEN $2 = 'p' THEN i.indisprimary ELSE i.indisreplident END
   ORDER BY k.ord`;

export async function openSource(cfg: ConnectionConfig): Promise<SourceDb> {
  const client = await connect(cfg);
  // Cleared for the rest of this connection once the server refuses a commit
  // time, so a scan does not fail the same way on every page.
  let commitTimeUsable = true;

  return {
    async databaseName(): Promise<string> {
      return (await rows(client, "SELECT current_database()::text"))[0][0]!;
    },

    async describeTable(schema, table, publication): Promise<TableMeta> {
      const empty: TableMeta = {
        isPartition: false,
        columns: [],
        primaryKey: [],
        replicaIdentity: "d",
        replicaIdentityColumns: [],
        inPublication: false,
      };
      const rel = await rows(client, DESCRIBE_RELATION, [schema, table, publication ?? null]);
      if (rel.length === 0) return empty;
      const [oid, relkind, identity, isPartition, canSelect, inPublication] = rel[0] as string[];
      if (canSelect !== "true") return { ...empty, relkind, selectDenied: true };

      const columns = (await rows(client, DESCRIBE_COLUMNS, [oid])).map((r) => ({
        name: r[0]!,
        type: r[1]!,
        castType: r[2]!,
        baseType: r[3]!,
        baseSchema: r[4]!,
        typtype: r[5]!,
        isArray: r[6] === "true",
        notNull: r[7] === "true",
      }));
      const primaryKey = (await rows(client, INDEX_COLUMNS, [oid, "p"])).map((r) => r[0]!);
      let replicaIdentityColumns: string[] = [];
      if (identity === "d") replicaIdentityColumns = primaryKey;
      else if (identity === "i") {
        replicaIdentityColumns = (await rows(client, INDEX_COLUMNS, [oid, "i"])).map((r) => r[0]!);
      } else if (identity === "f") replicaIdentityColumns = columns.map((c) => c.name);

      return {
        relkind,
        isPartition: isPartition === "true",
        columns,
        primaryKey,
        replicaIdentity: identity,
        replicaIdentityColumns,
        inPublication: inPublication === "true",
      };
    },

    async currentLsn(): Promise<string> {
      const res = await rows(
        client,
        `SELECT (CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()
                      ELSE pg_current_wal_lsn() END)::text`,
      );
      return res[0][0]!;
    },

    async estimatedRows(schema: string, table: string): Promise<number | undefined> {
      const res = await rows(
        client,
        `SELECT c.reltuples::bigint::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2`,
        [schema, table],
      );
      const estimate = res.length > 0 ? Number(res[0][0]) : NaN;
      // -1: never vacuumed or analysed (PostgreSQL 14 and later).
      return Number.isFinite(estimate) && estimate >= 0 ? estimate : undefined;
    },

    async commitTimestampsAvailable(): Promise<boolean> {
      return (await rows(client, "SELECT current_setting('track_commit_timestamp')"))[0][0] === "on";
    },

    async scanPage(plan, after, limit, withCommitTime = false): Promise<Cell[][]> {
      const values = after ?? [];
      if (withCommitTime && commitTimeUsable) {
        try {
          return await rows(client, pageSql(plan, after === undefined, limit, true), values);
        } catch (err) {
          // 55000 (object_not_in_prerequisite_state): the setting was switched
          // off since it was checked. Anything else is a real failure.
          if ((err as { code?: string }).code !== "55000") throw err;
          commitTimeUsable = false;
        }
      }
      return rows(client, pageSql(plan, after === undefined, limit), values);
    },

    async readRows(reads, xids, version): Promise<Cell[][][]> {
      // Long enough to outlast an ordinary synchronous-replication round
      // trip; beyond that the cycle fails and the same WAL is read again.
      for (let attempt = 0; attempt < 50; attempt++) {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        try {
          const waiting =
            xids.length === 0 ? "0" : String((await rows(client, VISIBILITY_SQL, [xids]))[0][0]);
          if (waiting === "0") {
            const results: Cell[][][] = [];
            for (const { plan, keys } of reads) {
              const arrays = plan.keyColumns.map((_, i) => keys.map((k) => k[i]));
              const wantTime = version?.commitTime === true && commitTimeUsable;
              const sql = lookupSql(plan, version && { commitTime: wantTime });
              results.push(await rows(client, sql, arrays));
            }
            await client.query("COMMIT");
            return results;
          }
          await client.query("ROLLBACK");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          // 55000: track_commit_timestamp was switched off since it was
          // checked. Read again, without the time.
          if (version?.commitTime && commitTimeUsable && (err as { code?: string }).code === "55000") {
            commitTimeUsable = false;
            attempt--;
            continue;
          }
          throw err;
        }
        await sleep(200);
      }
      throw new Error(
        "transactions found in the WAL are still not visible to readers after 10 s " +
          "(synchronous replication waiting for a standby?)",
      );
    },

    async replicationInfo(publication): Promise<ReplicationInfo> {
      const server = await rows(
        client,
        `SELECT pg_is_in_recovery()::text, current_setting('wal_level'),
                current_setting('server_version_num')`,
      );
      const pub = await rows(
        client,
        `SELECT pubinsert::text, pubupdate::text, pubdelete::text, pubtruncate::text, pubviaroot::text
           FROM pg_publication WHERE pubname = $1`,
        [publication],
      );
      return {
        inRecovery: server[0][0] === "true",
        walLevel: server[0][1]!,
        version: Number(server[0][2]),
        publication:
          pub.length === 0
            ? undefined
            : {
                insert: pub[0][0] === "true",
                update: pub[0][1] === "true",
                delete: pub[0][2] === "true",
                truncate: pub[0][3] === "true",
                viaRoot: pub[0][4] === "true",
              },
      };
    },

    async close(): Promise<void> {
      await client.end();
    },
  };
}

export async function openSlot(cfg: ConnectionConfig): Promise<ChangeSlot> {
  const client = await connect(cfg);

  return {
    async status(slot): Promise<SlotStatus | undefined> {
      const res = await rows(
        client,
        `SELECT plugin::text, database::text, wal_status, confirmed_flush_lsn::text
           FROM pg_replication_slots WHERE slot_name = $1`,
        [slot],
      );
      if (res.length === 0) return undefined;
      const [plugin, database, walStatus, confirmedLsn] = res[0];
      return { plugin, database, walStatus, confirmedLsn };
    },

    async create(slot): Promise<string> {
      // Waits for the transactions that are open right now to finish: the slot
      // starts at a point from which every later commit can be decoded.
      const res = await rows(
        client,
        "SELECT lsn::text FROM pg_create_logical_replication_slot($1, 'pgoutput')",
        [slot],
      );
      return res[0][0]!;
    },

    async drop(slot): Promise<void> {
      await client.query("SELECT pg_drop_replication_slot($1)", [slot]);
    },

    async flushLsn(): Promise<string> {
      return (await rows(client, "SELECT pg_current_wal_flush_lsn()::text"))[0][0]!;
    },

    async *changes(slot, publication, upto, maxChanges): AsyncIterable<{ lsn: string; data: Buffer }> {
      // Through a cursor: the server decodes the window once (spilling to disk
      // beyond work_mem) and the agent fetches it in pieces, so a transaction
      // of any size is never held in the agent's memory.
      await client.query("BEGIN");
      try {
        await client.query({
          text:
            "DECLARE rootkey_changes NO SCROLL CURSOR FOR " +
            "SELECT lsn::text, data FROM pg_logical_slot_peek_binary_changes(" +
            "$1, $2::pg_lsn, $3, 'proto_version', '1', 'publication_names', $4)",
          values: [slot, upto, maxChanges, publication],
        });
        for (;;) {
          const res = await client.query({ text: "FETCH 500 FROM rootkey_changes", rowMode: "array" });
          for (const row of res.rows as Array<[string, Buffer]>) yield { lsn: row[0], data: row[1] };
          if (res.rows.length < 500) break;
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        // Reached without COMMIT or ROLLBACK when the consumer stops early.
        await client.query("ROLLBACK").catch(() => undefined);
      }
    },

    async advance(slot, lsn): Promise<string> {
      const res = await rows(
        client,
        "SELECT end_lsn::text FROM pg_replication_slot_advance($1, $2::pg_lsn)",
        [slot, lsn],
      );
      return res[0][0]!;
    },

    async close(): Promise<void> {
      await client.end();
    },
  };
}
