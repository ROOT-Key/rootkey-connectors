// In-memory stand-ins for PostgreSQL and the ROOTKey API, shared by the unit
// tests. Not part of the build.
import type { ReplicationInfo, SlotStatus } from "./logical";
import type { ChangeSlot, SourceDb } from "./postgres";
import type { RecordSource } from "./rootkey";
import { Cell, ColumnMeta, formatLsn, parseLsn, ScanPlan, TableMeta, WireRecord } from "./schema";

export function column(name: string, baseType: string, extra: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
    type: baseType,
    castType: baseType,
    baseType,
    baseSchema: "pg_catalog",
    typtype: "b",
    isArray: false,
    notNull: false,
    ...extra,
  };
}

export class FakeTable {
  meta: TableMeta;
  // Rows by JSON of their key texts; cells in column order.
  rows = new Map<string, Cell[]>();
  // Commit time of the transaction that wrote each row, by the same key as
  // `rows`; absent for a row whose time the server does not hold.
  commitTimes = new Map<string, string>();
  // The transaction that wrote each row's current version, by JSON of its key.
  xmins = new Map<string, number>();

  constructor(columns: ColumnMeta[], primaryKey: string[], extra: Partial<TableMeta> = {}) {
    this.meta = {
      relkind: "r",
      isPartition: false,
      columns,
      primaryKey,
      replicaIdentity: "d",
      replicaIdentityColumns: primaryKey,
      inPublication: true,
      ...extra,
    };
  }

  private keyOf(plan: { keyColumns: string[] }, cells: Cell[]): string[] {
    return plan.keyColumns.map((k) => cells[this.meta.columns.findIndex((c) => c.name === k)]!);
  }

  put(...rows: Cell[][]): this {
    for (const cells of rows) {
      this.rows.set(JSON.stringify(this.keyOf({ keyColumns: this.meta.primaryKey }, cells)), cells);
    }
    return this;
  }

  remove(...keys: string[][]): this {
    for (const key of keys) this.rows.delete(JSON.stringify(key));
    return this;
  }

  page(plan: ScanPlan, after: string[] | undefined, limit: number, withCommitTime = false): Cell[][] {
    const compare = (a: string[], b: string[]): number => {
      for (let i = 0; i < a.length; i++) {
        const x = Number(a[i]);
        const y = Number(b[i]);
        const d = Number.isNaN(x) || Number.isNaN(y) ? a[i].localeCompare(b[i]) : x - y;
        if (d !== 0) return d;
      }
      return 0;
    };
    return [...this.rows.values()]
      .map((cells) => ({ cells, key: this.keyOf(plan, cells) }))
      .filter((r) => after === undefined || compare(r.key, after) > 0)
      .sort((a, b) => compare(a.key, b.key))
      .slice(0, limit)
      .map((r) => [
        ...r.cells,
        ...r.key,
        ...(withCommitTime ? [this.commitTimes.get(JSON.stringify(r.key)) ?? null] : []),
      ]);
  }

  lookup(plan: ScanPlan, keys: string[][], version?: { commitTime: boolean }): Cell[][] {
    return keys.map((key) => {
      const row = this.lookupOne(plan, key);
      if (!version) return row;
      // The row's version: the transaction that wrote it (xmin) and, if asked
      // for, that transaction's commit time (null when unknown).
      const id = JSON.stringify(key);
      return [
        ...row,
        this.xmins.get(id) === undefined ? null : String(this.xmins.get(id)),
        ...(version.commitTime ? [this.commitTimes.get(id) ?? null] : []),
      ];
    });
  }

  private lookupOne(plan: ScanPlan, key: string[]): Cell[] {
    {
      const cells = [...this.rows.values()].find(
        (c) => JSON.stringify(this.keyOf(plan, c)) === JSON.stringify(key),
      );
      return cells
        ? ["true", ...key, ...cells]
        : ["false", ...key, ...plan.columns.map(() => null)];
    }
  }
}

export interface FakeDb extends SourceDb {
  tables: Record<string, FakeTable>;
  info: ReplicationInfo;
  pages: number;
  // Whether the fake server has track_commit_timestamp on, and the
  // withCommitTime flag of every page asked for.
  commitTimestamps: boolean;
  // The planner's row estimate per "schema.table"; none when absent.
  estimates: Record<string, number>;
  pageRequests: boolean[];
  reads: Array<{ table: string; keys: string[][]; xids: number[]; version?: { commitTime: boolean } }>;
  closed: boolean;
}

export function fakeDb(tables: Record<string, FakeTable>): FakeDb {
  const db: FakeDb = {
    tables,
    info: {
      inRecovery: false,
      walLevel: "logical",
      version: 160000,
      publication: { insert: true, update: true, delete: true, truncate: true, viaRoot: true },
    },
    pages: 0,
    commitTimestamps: true,
    estimates: {},
    pageRequests: [],
    reads: [],
    closed: false,
    async databaseName() {
      return "appdb";
    },
    async describeTable(schema, table) {
      return (
        tables[`${schema}.${table}`]?.meta ?? {
          isPartition: false,
          columns: [],
          primaryKey: [],
          replicaIdentity: "d",
          replicaIdentityColumns: [],
          inPublication: false,
        }
      );
    },
    async currentLsn() {
      return "0/AA";
    },
    async commitTimestampsAvailable() {
      return db.commitTimestamps;
    },
    async estimatedRows(schema, table) {
      return db.estimates[`${schema}.${table}`];
    },
    async scanPage(plan, after, limit, withCommitTime = false) {
      db.pages++;
      db.pageRequests.push(withCommitTime);
      return tables[`${plan.schema}.${plan.table}`].page(plan, after, limit, withCommitTime);
    },
    async readRows(reads, xids, version) {
      return reads.map(({ plan, keys }) => {
        const name = `${plan.schema}.${plan.table}`;
        db.reads.push({ table: name, keys, xids, version });
        return tables[name].lookup(plan, keys, version);
      });
    },
    async replicationInfo() {
      return db.info;
    },
    async close() {
      db.closed = true;
    },
  };
  return db;
}

// A stand-in for the records endpoint: applies batches like the API does and
// lets a test make chosen calls fail.
export class FakeApi {
  calls: Array<{ apiKey: string; source: RecordSource; records: WireRecord[] }> = [];
  records = new Map<string, { hash: string; deleted: boolean; versions: number }>();
  fail?: (records: WireRecord[], apiKey: string) => Error | undefined;

  post = async (apiKey: string, source: RecordSource, records: WireRecord[]): Promise<void> => {
    this.calls.push({ apiKey, source, records });
    const err = this.fail?.(records, apiKey);
    if (err) throw err;
    for (const r of records) {
      const id = `${apiKey}:${r.key}`;
      const cur = this.records.get(id);
      if (r.operation === "delete") {
        if (cur) cur.deleted = true;
      } else if (!cur) this.records.set(id, { hash: r.hash, deleted: false, versions: 1 });
      else if (cur.hash !== r.hash || cur.deleted) {
        this.records.set(id, { hash: r.hash, deleted: false, versions: cur.versions + 1 });
      }
    }
  };

  live(apiKey: string): string[] {
    return [...this.records.entries()]
      .filter(([id, r]) => id.startsWith(`${apiKey}:`) && !r.deleted)
      .map(([id]) => id.slice(apiKey.length + 1))
      .sort();
  }

  sent(): WireRecord[] {
    return this.calls.flatMap((c) => c.records);
  }
}

// --- pgoutput encoders -------------------------------------------------------

type Tuple = Array<string | null | "TOAST">;

function int8(v: number): Buffer {
  return Buffer.from([v]);
}
function int16(v: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeInt16BE(v);
  return b;
}
function int32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v);
  return b;
}
function int64(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(v);
  return b;
}
function cstr(s: string): Buffer {
  return Buffer.concat([Buffer.from(s, "utf-8"), int8(0)]);
}
function tuple(values: Tuple): Buffer {
  return Buffer.concat([
    int16(values.length),
    ...values.map((v) => {
      if (v === null) return Buffer.from("n");
      if (v === "TOAST") return Buffer.from("u");
      const text = Buffer.from(v, "utf-8");
      return Buffer.concat([Buffer.from("t"), int32(text.length), text]);
    }),
  ]);
}

export const wal = {
  // `committedAt`: the commit timestamp of the transaction, as a Date (written
  // the way pgoutput does, microseconds since 2000-01-01 UTC); 0 when omitted.
  begin: (xid: number, committedAt?: Date): Buffer =>
    Buffer.concat([
      Buffer.from("B"),
      int64(0n),
      int64(committedAt === undefined ? 0n : BigInt(committedAt.getTime() - Date.UTC(2000, 0, 1)) * 1000n),
      int32(xid),
    ]),
  commit: (endLsn: string): Buffer =>
    Buffer.concat([Buffer.from("C"), int8(0), int64(0n), int64(parseLsn(endLsn)), int64(0n)]),
  relation: (id: number, schema: string, table: string, columns: string[]): Buffer =>
    Buffer.concat([
      Buffer.from("R"),
      int32(id),
      cstr(schema),
      cstr(table),
      Buffer.from("d"),
      int16(columns.length),
      ...columns.map((c) => Buffer.concat([int8(1), cstr(c), int32(25), int32(0xffffffff)])),
    ]),
  insert: (rel: number, values: Tuple): Buffer =>
    Buffer.concat([Buffer.from("I"), int32(rel), Buffer.from("N"), tuple(values)]),
  update: (rel: number, values: Tuple, old?: Tuple, oldKind: "K" | "O" = "K"): Buffer =>
    Buffer.concat([
      Buffer.from("U"),
      int32(rel),
      ...(old ? [Buffer.from(oldKind), tuple(old)] : []),
      Buffer.from("N"),
      tuple(values),
    ]),
  delete: (rel: number, old: Tuple): Buffer =>
    Buffer.concat([Buffer.from("D"), int32(rel), Buffer.from("K"), tuple(old)]),
  truncate: (...rels: number[]): Buffer =>
    Buffer.concat([Buffer.from("T"), int32(rels.length), int8(0), ...rels.map(int32)]),
  origin: (): Buffer => Buffer.concat([Buffer.from("O"), int64(0n), cstr("origin")]),
};

export interface FakeSlot extends ChangeSlot {
  current?: SlotStatus;
  // Committed transactions, in commit order.
  log: Array<{ endLsn: string; messages: Buffer[] }>;
  flushed: string;
  created: number;
  dropped: number;
  advances: string[];
  windows: number;
  closed: boolean;
  failAdvance?: Error;
  // Append a transaction: BEGIN, the messages, COMMIT.
  commit(xid: number, endLsn: string, ...messages: Buffer[]): void;
  // The same, for a transaction that committed at a known time.
  commitAt(committedAt: Date, xid: number, endLsn: string, ...messages: Buffer[]): void;
}

export function fakeSlot(): FakeSlot {
  const slot: FakeSlot = {
    log: [],
    flushed: "0/100",
    created: 0,
    dropped: 0,
    advances: [],
    windows: 0,
    closed: false,
    commit(xid, endLsn, ...messages) {
      slot.commitAt(undefined as unknown as Date, xid, endLsn, ...messages);
    },
    commitAt(committedAt, xid, endLsn, ...messages) {
      slot.log.push({ endLsn, messages: [wal.begin(xid, committedAt), ...messages, wal.commit(endLsn)] });
      if (parseLsn(endLsn) > parseLsn(slot.flushed)) slot.flushed = endLsn;
    },
    async status() {
      return slot.current;
    },
    async create() {
      slot.created++;
      slot.current = {
        plugin: "pgoutput",
        database: "appdb",
        walStatus: "reserved",
        confirmedLsn: slot.flushed,
      };
      return slot.flushed;
    },
    async drop() {
      slot.dropped++;
      slot.current = undefined;
    },
    async flushLsn() {
      return slot.flushed;
    },
    async *changes(_slot, _publication, upto, maxChanges) {
      slot.windows++;
      const from = parseLsn(slot.current!.confirmedLsn!);
      let count = 0;
      for (const tx of slot.log) {
        const end = parseLsn(tx.endLsn);
        if (end <= from || end > parseLsn(upto)) continue;
        for (const data of tx.messages) yield { lsn: formatLsn(end - 1n), data };
        count += tx.messages.length - 2;
        if (count >= maxChanges) break;
      }
    },
    async advance(_slot, lsn) {
      if (slot.failAdvance) throw slot.failAdvance;
      slot.advances.push(lsn);
      slot.current = { ...slot.current!, confirmedLsn: lsn };
      return lsn;
    },
    async close() {
      slot.closed = true;
    },
  };
  return slot;
}

export function quietLog(): { lines: string[]; log: Pick<Console, "log" | "warn" | "error"> } {
  const lines: string[] = [];
  const push = (m: string): void => void lines.push(m);
  return { lines, log: { log: push, warn: push, error: push } };
}
