import type { TableConfig } from "./config";
import type { ChangeSlot, SourceDb } from "./postgres";
import type { PostRecords } from "./rootkey";
import { formatLsn, fromLookup, lookupVersion, parseLsn } from "./schema";
import type { StateStore } from "./state";
import {
  fullScan,
  fullScanDue,
  openTableSession,
  SyncOptions,
  SyncStats,
  TableSession,
} from "./sync";

// Stable log markers for alerting. See README → "Observability".
export const EVENT_GAP = "rootkey.postgres.replication_gap";
export const EVENT_TRUNCATE = "rootkey.postgres.table_truncated";
export const EVENT_SCHEMA_CHANGED = "rootkey.postgres.schema_changed";

// How many changes one read of the slot asks for. PostgreSQL checks the limit
// at transaction boundaries, so a window always holds whole transactions.
const WINDOW_CHANGES = 5000;

// How many changed keys are collected before their rows are read and
// delivered: what is held in memory, however large a transaction is.
const CHUNK_KEYS = 500;

// A table whose deletions were held back by the mass-delete valve is compared
// again this often (and at once when MAX_DELETE_PERCENT changes).
const HELD_RECHECK_MS = 3_600_000;

// ---------------------------------------------------------------------------
// pgoutput, protocol version 1
// ---------------------------------------------------------------------------

export interface RelationMessage {
  type: "relation";
  id: number;
  schema: string;
  table: string;
  columns: string[];
}

// One column of a tuple: its text, null, or TOAST — an out-of-line value the
// UPDATE did not touch, which the WAL therefore does not carry.
export const TOAST = Symbol("unchanged TOAST value");
export type TupleValue = string | null | typeof TOAST;

export type Message =
  // `committedAt`: when the transaction committed, ISO 8601 UTC — undefined if
  // the message carries no usable timestamp.
  | { type: "begin"; xid: number; committedAt?: string }
  | { type: "commit"; endLsn: string }
  | RelationMessage
  | { type: "insert"; relation: number; new: TupleValue[] }
  | { type: "update"; relation: number; old?: TupleValue[]; new: TupleValue[] }
  | { type: "delete"; relation: number; old: TupleValue[] }
  | { type: "truncate"; relations: number[] }
  | { type: "other" };

class Reader {
  private offset = 0;
  constructor(private readonly buf: Buffer) {}

  byte(): number {
    return this.buf.readUInt8(this.offset++);
  }
  int16(): number {
    const v = this.buf.readInt16BE(this.offset);
    this.offset += 2;
    return v;
  }
  int32(): number {
    const v = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }
  uint32(): number {
    const v = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }
  int64(): bigint {
    const v = this.buf.readBigUInt64BE(this.offset);
    this.offset += 8;
    return v;
  }
  cstring(): string {
    const end = this.buf.indexOf(0, this.offset);
    if (end < 0) throw new Error("pgoutput: unterminated string");
    const s = this.buf.toString("utf-8", this.offset, end);
    this.offset = end + 1;
    return s;
  }
  bytes(n: number): string {
    const s = this.buf.toString("utf-8", this.offset, this.offset + n);
    this.offset += n;
    return s;
  }
  done(): boolean {
    return this.offset >= this.buf.length;
  }
}

function readTuple(r: Reader): TupleValue[] {
  const n = r.int16();
  const values: TupleValue[] = [];
  for (let i = 0; i < n; i++) {
    const kind = String.fromCharCode(r.byte());
    if (kind === "n") values.push(null);
    else if (kind === "u") values.push(TOAST);
    else if (kind === "t") values.push(r.bytes(r.int32()));
    else throw new Error(`pgoutput: unsupported tuple format "${kind}"`);
  }
  return values;
}

// Milliseconds from the Unix epoch to PostgreSQL's (2000-01-01 UTC).
const PG_EPOCH_MS = Date.UTC(2000, 0, 1);

// A pgoutput timestamp (microseconds since 2000-01-01 UTC) as ISO 8601, with
// the precision of Date#toISOString. Zero is how an absent timestamp is
// written; anything that is not a plausible calendar year is treated the same
// way (the time is dropped, the change is not).
export function pgTimestampToIso(micros: bigint): string | undefined {
  if (micros === 0n || micros >= 1n << 63n) return undefined;
  const date = new Date(PG_EPOCH_MS + Number(micros / 1000n));
  const year = date.getUTCFullYear();
  // A year outside 0000–9999 is not ISO 8601's four digits, and no real commit.
  return Number.isNaN(year) || year > 9999 ? undefined : date.toISOString();
}

// Decode one message of the logical replication protocol as pgoutput writes it
// (https://www.postgresql.org/docs/current/protocol-logicalrep-message-formats.html).
// Only what the connector acts on is decoded; the rest is "other".
export function decodeMessage(data: Buffer): Message {
  const r = new Reader(data);
  const tag = String.fromCharCode(r.byte());
  switch (tag) {
    case "B": {
      r.int64(); // final LSN of the transaction
      const committedAt = pgTimestampToIso(r.int64()); // commit timestamp
      return { type: "begin", xid: r.uint32(), committedAt };
    }
    case "C": {
      r.byte(); // flags
      r.int64(); // LSN of the commit record
      return { type: "commit", endLsn: formatLsn(r.int64()) };
    }
    case "R": {
      const id = r.uint32();
      // pgoutput sends an empty namespace for pg_catalog.
      const schema = r.cstring() || "pg_catalog";
      const table = r.cstring();
      r.byte(); // replica identity
      const n = r.int16();
      const columns: string[] = [];
      for (let i = 0; i < n; i++) {
        r.byte(); // flags
        columns.push(r.cstring());
        r.int32(); // type OID
        r.int32(); // type modifier
      }
      return { type: "relation", id, schema, table, columns };
    }
    case "I": {
      const relation = r.uint32();
      r.byte(); // 'N'
      return { type: "insert", relation, new: readTuple(r) };
    }
    case "U": {
      const relation = r.uint32();
      let marker = String.fromCharCode(r.byte());
      let old: TupleValue[] | undefined;
      if (marker === "K" || marker === "O") {
        old = readTuple(r);
        marker = String.fromCharCode(r.byte());
      }
      return { type: "update", relation, old, new: readTuple(r) };
    }
    case "D": {
      const relation = r.uint32();
      r.byte(); // 'K' or 'O'
      return { type: "delete", relation, old: readTuple(r) };
    }
    case "T": {
      const n = r.int32();
      r.byte(); // CASCADE / RESTART IDENTITY
      const relations: number[] = [];
      for (let i = 0; i < n; i++) relations.push(r.uint32());
      return { type: "truncate", relations };
    }
    default:
      // Origin, Type, Message, and anything a newer server may add.
      return { type: "other" };
  }
}

/**
 * Whether the transactions with these (32-bit) ids are visible to the calling
 * transaction's snapshot. Takes one bigint[] parameter; returns how many are
 * not yet.
 *
 * A transaction appears in the WAL — and so in the slot — slightly before
 * other sessions can see its rows, and with synchronous replication that gap
 * lasts until a standby confirmed the commit. Reading the row in that gap
 * would return the old version; the agent would then confirm the change to the
 * slot and never look at it again. So the read transaction checks first, on
 * the very snapshot it reads with.
 *
 * The WAL carries the low 32 bits of the id; the snapshot's xmax (the next id
 * to be assigned) gives the high bits: an id is at most 2^31 behind it.
 */
export const VISIBILITY_SQL =
  "SELECT count(*)::int FROM (SELECT txid_current_snapshot() AS snap) s " +
  "CROSS JOIN unnest($1::bigint[]) AS x(xid) " +
  "CROSS JOIN LATERAL (SELECT (txid_snapshot_xmax(s.snap) - x.xid) & 4294967295 AS d) m " +
  "WHERE m.d = 0 OR m.d > 2147483648 " +
  "OR NOT txid_visible_in_snapshot(txid_snapshot_xmax(s.snap) - m.d, s.snap)";

// ---------------------------------------------------------------------------
// Prerequisites
// ---------------------------------------------------------------------------

export interface ReplicationInfo {
  inRecovery: boolean;
  walLevel: string;
  // server_version_num, e.g. 160004.
  version: number;
  // Undefined when the publication does not exist.
  publication?: {
    insert: boolean;
    update: boolean;
    delete: boolean;
    truncate: boolean;
    viaRoot: boolean;
  };
}

export interface SlotStatus {
  plugin: string | null;
  database: string | null;
  // "reserved", "extended", "unreserved" or "lost" (the WAL the slot needs was
  // removed: max_slot_wal_keep_size was exceeded).
  walStatus: string | null;
  confirmedLsn: string | null;
}

export function checkServer(info: ReplicationInfo, publication: string): void {
  if (info.version < 130000) {
    throw new Error("logical mode needs PostgreSQL 13 or later; use CAPTURE_MODE=scan on this server");
  }
  if (info.inRecovery) {
    throw new Error(
      "logical mode must connect to the primary: this server is a standby (in recovery). " +
        "Use CAPTURE_MODE=scan to read from a standby.",
    );
  }
  if (info.walLevel !== "logical") {
    throw new Error(
      `wal_level is "${info.walLevel}"; logical mode needs wal_level = logical (set it and restart PostgreSQL)`,
    );
  }
  const pub = info.publication;
  if (!pub) {
    throw new Error(
      `publication "${publication}" does not exist; create it with sql/create-replication-user.sql`,
    );
  }
  const missing = (["insert", "update", "delete", "truncate"] as const).filter((op) => !pub[op]);
  if (missing.length > 0) {
    throw new Error(
      `publication "${publication}" does not publish ${missing.join(", ")}; ` +
        `run ALTER PUBLICATION ${publication} SET (publish = 'insert, update, delete, truncate')`,
    );
  }
}

export function checkTable(session: TableSession, info: ReplicationInfo, publication: string): void {
  const { name, meta, plan } = session;
  const viaRoot = info.publication!.viaRoot;
  // Checked first: without publish_via_partition_root the catalog lists the
  // partitions, not the partitioned table, as members of the publication.
  if (meta.relkind === "p" && !viaRoot) {
    throw new Error(
      `${name} is partitioned: its changes are published under the names of its partitions. ` +
        `Run ALTER PUBLICATION ${publication} SET (publish_via_partition_root = true)`,
    );
  }
  if (!meta.inPublication) {
    throw new Error(
      `${name} is not in publication "${publication}"; run ALTER PUBLICATION ${publication} ADD TABLE ${name}`,
    );
  }
  if (meta.isPartition && viaRoot) {
    throw new Error(
      `${name} is a partition and publication "${publication}" publishes changes under the root ` +
        `table (publish_via_partition_root); configure the partitioned table instead`,
    );
  }
  if (meta.replicaIdentity === "n") {
    throw new Error(
      `${name} has REPLICA IDENTITY NOTHING: the WAL does not say which row an UPDATE or DELETE ` +
        `touched. Run ALTER TABLE ${name} REPLICA IDENTITY DEFAULT (or FULL)`,
    );
  }
  if (meta.replicaIdentity !== "f") {
    const identity = new Set(meta.replicaIdentityColumns);
    const absent = plan.keyColumns.filter((k) => !identity.has(k));
    if (absent.length > 0) {
      // Also the case of a table with no primary key and default identity.
      throw new Error(
        `${name}: the WAL does not carry key column(s) ${absent.map((k) => `"${k}"`).join(", ")} ` +
          `for an UPDATE or DELETE (replica identity covers ` +
          `${meta.replicaIdentityColumns.length > 0 ? meta.replicaIdentityColumns.join(", ") : "no columns"}). ` +
          `Add a PRIMARY KEY on them, or run ALTER TABLE ${name} REPLICA IDENTITY FULL`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// The capture cycle
// ---------------------------------------------------------------------------

export interface LogicalOptions extends SyncOptions {
  slot: string;
  publication: string;
  windowChanges?: number;
  chunkKeys?: number;
}

export interface LogicalDeps {
  db: SourceDb;
  slot: ChangeSlot;
  store: StateStore;
  post: PostRecords;
}

export interface LogicalResult {
  tables: Array<{ name: string; stats: SyncStats }>;
  // The slot's confirmed position at the end of the cycle.
  confirmedLsn: string;
}

interface Pending {
  // Raw key text per key column, by JSON of that tuple.
  // `committedAt`: commit time of the last transaction of the window that
  // changed the key (the changes arrive in commit order, so the last one seen
  // wins); undefined when that transaction's time is unknown.
  // `xid`: that transaction, to tell whether the row read is its version.
  keys: Map<string, { values: string[]; lsn: string; xid: number; committedAt?: string }>;
}

/**
 * logical mode: bring ROOTKey up to date from the write-ahead log.
 *
 * A replication slot with the built-in pgoutput plugin decodes the WAL into
 * row changes of the published tables. Each cycle reads what committed since
 * the slot's confirmed position, delivers it, and only then moves the slot
 * forward — so the cost of a cycle follows the volume of changes, not the size
 * of the tables, and deletes are seen as they commit.
 *
 * The WAL is used for *which* rows changed, not for their content: every
 * changed key is read back from the table and what is delivered is the row as
 * it is now (or a delete when it is gone). That one rule takes care of a
 * series of things at once:
 *
 *  - TOAST: an UPDATE that leaves a large value untouched does not log it;
 *    the row read back is always complete.
 *  - One rendering: values come from the same SELECT as a full scan, so the
 *    two can never disagree on how a timestamp or a float is written.
 *  - Replays: delivering the current row twice is a no-op (same hash), and a
 *    replayed stretch of WAL can never regress ROOTKey to an older version.
 *  - Key changes: the old key is read (gone → delete) and the new key is read
 *    (present → upsert).
 *
 * The price is that several changes to one row within a poll interval arrive
 * as one new version — the latest.
 *
 * Changes are read through the SQL interface to logical decoding
 * (pg_logical_slot_peek_binary_changes) rather than a streaming replication
 * connection: peek does not consume, and pg_replication_slot_advance is called
 * only after ROOTKey accepted the records, which is exactly at-least-once
 * delivery with nothing to keep alive in between.
 */
export async function runLogical(
  deps: LogicalDeps,
  tables: TableConfig[],
  opts: LogicalOptions,
): Promise<LogicalResult> {
  const { db, slot, store } = deps;
  const log = opts.log ?? console;

  const info = await db.replicationInfo(opts.publication);
  checkServer(info, opts.publication);

  const sessions: TableSession[] = [];
  for (const table of tables) {
    const session = await openTableSession(deps, table, opts);
    checkTable(session, info, opts.publication);
    sessions.push(session);
  }
  const byName = new Map(sessions.map((s) => [JSON.stringify([s.table.schema, s.table.table]), s]));

  // --- the slot ------------------------------------------------------------
  const slotKey = JSON.stringify([opts.database, opts.slot]);
  const status = await slot.status(opts.slot);
  if (status && (status.plugin !== "pgoutput" || status.database === null)) {
    throw new Error(
      `replication slot "${opts.slot}" exists but is not a pgoutput logical slot; ` +
        `choose another REPLICATION_SLOT or drop it`,
    );
  }
  const saved = store.getSlot(slotKey);
  const lost = status?.walStatus === "lost" || (status !== undefined && status.confirmedLsn === null);
  // A slot the agent has a position for must be exactly where the agent left
  // it. Anything else — gone, invalidated, or at another position because it
  // was dropped and re-created — means changes may have passed unseen.
  const at = (lsn: string | null | undefined): bigint | undefined =>
    lsn === null || lsn === undefined ? undefined : parseLsn(lsn);
  const moved =
    status !== undefined &&
    saved !== undefined &&
    !lost &&
    at(status.confirmedLsn) !== at(saved.confirmedLsn) &&
    at(status.confirmedLsn) !== at(saved.pendingLsn);
  let confirmed: string;
  if (!status || lost || moved || !saved) {
    if (saved) {
      const why = !status
        ? "the slot no longer exists"
        : lost
          ? "the slot was invalidated (the WAL it needs was removed)"
          : "the slot is not at the position the connector confirmed";
      log.error(
        `${EVENT_GAP}: slot=${opts.slot} last_confirmed=${saved.confirmedLsn} reason="${why}" — ` +
          `every table is read again in full`,
      );
    }
    // Order matters for a crash at any point: first forget that the tables are
    // in sync, then (re)create the slot, and only then remember a position.
    // The slot exists before any table is read, so every change committed
    // during or after the scans is in it.
    for (const session of sessions) store.requireFullScan(session.id);
    store.clearSlot(slotKey);
    const adopt = status !== undefined && !lost && !moved;
    if (status && !adopt) await slot.drop(opts.slot);
    confirmed = adopt ? status.confirmedLsn! : await slot.create(opts.slot);
    store.setSlot(slotKey, { confirmedLsn: confirmed });
    log.log(`Replication slot ${opts.slot} ${adopt ? "adopted" : "created"} at ${confirmed}`);
  } else {
    confirmed = status.confirmedLsn!;
    if (saved.pendingLsn !== undefined) {
      store.setSlot(slotKey, { confirmedLsn: confirmed });
    }
  }

  // --- full scans where one is due ------------------------------------------
  const scanWhereDue = async (): Promise<void> => {
    for (const session of sessions) {
      const state = store.getTable(session.id);
      const changed = state.fingerprint !== undefined && state.fingerprint !== session.plan.fingerprint;
      const held =
        state.deletesHeld !== undefined &&
        (state.deletesHeld !== opts.maxDeletePercent ||
          opts.now() - (state.lastFullScanAt ?? 0) >= HELD_RECHECK_MS);
      if (state.lastFullScanAt !== undefined && !changed && !held && !fullScanDue(state, opts)) {
        continue;
      }
      if (changed && state.lastFullScanAt !== undefined) {
        // The stored hashes describe records of another shape.
        log.warn(`${EVENT_SCHEMA_CHANGED}: table=${session.name} — the table is read again in full`);
      }
      await fullScan(deps, session, opts);
    }
  };
  await scanWhereDue();

  // --- the WAL ---------------------------------------------------------------
  // The upper bound is fixed once: what was durably written when the cycle
  // started. Reading and advancing then cover the same stretch of WAL, and a
  // busy database cannot keep the cycle running forever.
  const upto = await slot.flushLsn();
  const chunkKeys = opts.chunkKeys ?? CHUNK_KEYS;
  // With the setting on, the rows are read together with their version (the
  // transaction that wrote them), so a time is only sent for the version it
  // belongs to. Whether the server records commit times is asked once per run.
  const version =
    opts.sendSourceCommittedAt === true
      ? { commitTime: await db.commitTimestampsAvailable().catch(() => false) }
      : undefined;

  for (;;) {
    const relations = new Map<number, { session?: TableSession; keyIndexes: number[] }>();
    const pending = new Map<TableSession, Pending>();
    const xids = new Set<number>();
    const truncated = new Set<TableSession>();
    let pendingCount = 0;
    let xid = 0;
    let messages = 0;
    let lastCommit: string | undefined;

    const deliver = async (): Promise<void> => {
      if (pendingCount === 0) return;
      const reads = [...pending.entries()].map(([session, p]) => ({
        session,
        entries: [...p.keys.values()],
      }));
      const results = await db.readRows(
        reads.map((r) => ({ plan: r.session.plan, keys: r.entries.map((e) => e.values) })),
        [...xids],
        version,
      );
      for (let i = 0; i < reads.length; i++) {
        const { session, entries } = reads[i];
        const deletes: Array<{ key: string; scn: string; sourceCommittedAt?: string }> = [];
        for (let j = 0; j < entries.length; j++) {
          const { lsn, xid: changedBy, committedAt } = entries[j];
          const row = fromLookup(session.plan, results[i][j], lsn);
          if (row.found) {
            // Exact or absent: the server's own commit time of the version
            // read, when it keeps one; else the WAL's time, only when the row
            // read was written by the very transaction the WAL time belongs to
            // (the key may have changed again after the window ended, and a
            // subtransaction's rows carry its own id, not the WAL's).
            const v = version ? lookupVersion(session.plan, results[i][j]) : {};
            const at = v.commitTime ?? (v.xmin === changedBy ? committedAt : undefined);
            await session.offer(at === undefined ? row.record : { ...row.record, sourceCommittedAt: at });
          } else deletes.push({ key: row.key, scn: lsn, sourceCommittedAt: committedAt });
        }
        // Flushes the rows queued above first.
        await session.sendDeletes(deletes);
      }
      pending.clear();
      xids.clear();
      pendingCount = 0;
    };

    let committedAt: string | undefined;

    const touch = (relation: number, tuple: TupleValue[] | undefined, lsn: string): void => {
      const rel = relations.get(relation);
      if (!rel?.session || !tuple) return;
      const values = rel.keyIndexes.map((i) => tuple[i]);
      if (values.some((v) => typeof v !== "string")) {
        if (values.some((v) => v === TOAST || v === undefined)) {
          // A key column stored out of line and not logged, or not part of
          // the relation as it was when the change was made: the row cannot
          // be identified from this change. Fall back to comparing the table.
          truncated.add(rel.session);
        }
        // An old tuple that carries only the replica-identity columns has NULL
        // for the rest; that is not a key.
        return;
      }
      let p = pending.get(rel.session);
      if (!p) pending.set(rel.session, (p = { keys: new Map() }));
      const id = JSON.stringify(values);
      if (!p.keys.has(id)) pendingCount++;
      p.keys.set(id, { values: values as string[], lsn, xid, committedAt });
      xids.add(xid);
    };

    for await (const change of slot.changes(
      opts.slot,
      opts.publication,
      upto,
      opts.windowChanges ?? WINDOW_CHANGES,
    )) {
      messages++;
      const message = decodeMessage(change.data);
      switch (message.type) {
        case "begin":
          xid = message.xid;
          committedAt = message.committedAt;
          break;
        case "commit":
          lastCommit = message.endLsn;
          break;
        case "relation": {
          const session = byName.get(JSON.stringify([message.schema, message.table]));
          relations.set(message.id, {
            session,
            keyIndexes: session
              ? session.plan.keyColumns.map((k) => message.columns.indexOf(k))
              : [],
          });
          break;
        }
        case "insert":
          touch(message.relation, message.new, change.lsn);
          break;
        case "update":
          // With a changed key the old tuple names the row that is gone.
          touch(message.relation, message.old, change.lsn);
          touch(message.relation, message.new, change.lsn);
          break;
        case "delete":
          touch(message.relation, message.old, change.lsn);
          break;
        case "truncate":
          for (const id of message.relations) {
            const session = relations.get(id)?.session;
            if (session) {
              truncated.add(session);
              log.warn(
                `${EVENT_TRUNCATE}: table=${session.name} lsn=${change.lsn} — the table is read again in full`,
              );
            }
          }
          break;
        default:
          break;
      }
      if (pendingCount >= chunkKeys) await deliver();
    }
    await deliver();
    for (const session of sessions) await session.flush();

    // Persisted before the slot moves past the TRUNCATE.
    for (const session of truncated) store.requireFullScan(session.id);

    // Everything up to the last commit of the window is in ROOTKey. An empty
    // window means nothing of interest committed up to `upto`: the slot still
    // moves, or it would hold back WAL for as long as only other tables change.
    const target = lastCommit ?? (messages === 0 ? upto : undefined);
    if (messages > 0 && lastCommit === undefined) {
      throw new Error("the replication slot returned changes without a commit");
    }
    let advanced = false;
    if (target !== undefined && parseLsn(target) > parseLsn(confirmed)) {
      store.setSlot(slotKey, { confirmedLsn: confirmed, pendingLsn: target });
      confirmed = await slot.advance(opts.slot, target);
      store.setSlot(slotKey, { confirmedLsn: confirmed });
      advanced = true;
    }
    // A window that did not move the slot would be read again unchanged.
    if (messages === 0 || !advanced) break;
  }

  // Tables truncated in this cycle.
  await scanWhereDue();

  return { tables: sessions.map((s) => ({ name: s.name, stats: s.stats })), confirmedLsn: confirmed };
}
