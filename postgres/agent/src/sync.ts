import type { TableConfig } from "./config";
import { PermanentError } from "./errors";
import type { SourceDb } from "./postgres";
import { retryWithBackoff, RetryOptions } from "./retry";
import type { PostRecords, RecordSource } from "./rootkey";
import {
  buildScanPlan,
  DeleteRecord,
  MAX_STRING_BYTES,
  oversizedValue,
  pageCursor,
  rowCommitTime,
  ScanPlan,
  SourceRecord,
  TableMeta,
  toRecord,
  WireRecord,
} from "./schema";
import type { StateStore, TableState } from "./state";

// Stable log markers for alerting. See README → "Observability".
export const EVENT_DEAD_LETTER = "rootkey.record.dead_letter";
export const EVENT_COLUMN_SKIPPED = "rootkey.postgres.column_skipped";
export const EVENT_MASS_DELETE = "rootkey.postgres.mass_delete_suspected";

// Upper bound on one request body, on top of the record count. The count alone
// would let a batch of 100 near-1 MB rows become a 100 MB request.
const MAX_BATCH_BYTES = 4 * 1024 * 1024;

// Below this many known rows a percentage says nothing: deleting 2 rows of 5
// is ordinary, deleting 40% of a million is not.
const MASS_DELETE_MIN_ROWS = 100;

// How many "seen" stamps are written per local transaction during a full scan.
const SEEN_BATCH = 500;

// Rows per page of a full scan: what is held in memory at any one time.
const PAGE_ROWS = 1000;

export interface SyncOptions {
  database: string;
  batchSize: number;
  maxRecordBytes: number;
  maxDeletePercent: number;
  fullScanIntervalMs: number;
  now: () => number;
  // Send `sourceCommittedAt` with every operation (SEND_SOURCE_COMMITTED_AT, off
  // by default): the commit time the capture code knows or, when it knows none,
  // the time the agent observed the change (see `commitTime` below). Capture
  // code may always hand a time over; this is the one place that decides
  // whether it is sent.
  sendSourceCommittedAt?: boolean;
  // Logical mode: the publication the tables must be part of.
  publication?: string;
  pageRows?: number;
  retry?: RetryOptions;
  log?: Pick<Console, "log" | "warn" | "error">;
}

export interface SyncStats {
  // "full": the table was read in full this cycle. "changes": only rows named
  // by the WAL were read.
  mode: "full" | "changes";
  scanned: number;
  sent: number;
  unchanged: number;
  deleted: number;
  deadLettered: number;
}

export interface SyncDeps {
  db: SourceDb;
  store: StateStore;
  post: PostRecords;
}

// Identifies a source table in the local state. Includes the database so one
// state directory cannot mix up same-named tables of two databases.
export function sourceId(database: string, table: TableConfig): string {
  return JSON.stringify([database, table.schema, table.table]);
}

export function fullScanDue(state: TableState, opts: SyncOptions): boolean {
  return (
    opts.fullScanIntervalMs > 0 &&
    opts.now() - (state.lastFullScanAt ?? 0) >= opts.fullScanIntervalMs
  );
}

/**
 * Everything needed to deliver one table's changes during one cycle: its scan
 * plan, its identity in the local state, and the two ways a change leaves the
 * agent — offer() for a row that exists, sendDeletes() for keys that are gone.
 * Both capture modes go through it, so they dedupe, batch, bisect and
 * dead-letter identically.
 */
export interface TableSession {
  readonly table: TableConfig;
  readonly name: string;
  readonly id: string;
  readonly meta: TableMeta;
  readonly plan: ScanPlan;
  readonly stats: SyncStats;
  // Queue a row for delivery unless ROOTKey already holds exactly this version.
  // `generation`, during a full scan, stamps the row as seen by that scan.
  offer(record: SourceRecord, generation?: number): Promise<void>;
  // Deliver everything queued by offer().
  flush(): Promise<void>;
  // Mark these keys deleted in ROOTKey. Keys ROOTKey holds no live record for
  // are left out, which is what makes a replayed delete harmless. A delete
  // carries a time only when its commit is known; one found by elimination
  // (the row was not there when the table was read) has none.
  sendDeletes(deletes: Array<{ key: string; scn: string; sourceCommittedAt?: string }>): Promise<void>;
}

export async function openTableSession(
  deps: SyncDeps,
  table: TableConfig,
  opts: SyncOptions,
): Promise<TableSession> {
  const { db, store, post } = deps;
  const log = opts.log ?? console;
  const sendTime = opts.sendSourceCommittedAt === true;
  // The time an operation carries: its commit time when the capture code knows
  // it, else the moment the agent saw the change — never later than the
  // delivery, and never earlier than the commit, so it is an upper bound on
  // the commit time. The field is never absent while the setting is on.
  const commitTime = (known?: string): string => known ?? new Date(opts.now()).toISOString();
  const name = `${table.schema}.${table.table}`;
  const meta = await db.describeTable(table.schema, table.table, opts.publication);
  const plan = buildScanPlan(table, meta);
  const id = sourceId(opts.database, table);
  const source: RecordSource = {
    type: "postgres",
    database: opts.database,
    schema: table.schema,
    table: table.table,
    keyColumns: plan.keyColumns,
  };

  const stats: SyncStats = {
    mode: "changes",
    scanned: 0,
    sent: 0,
    unchanged: 0,
    deleted: 0,
    deadLettered: 0,
  };

  // Rows written outside a full scan keep the generation of the last one; the
  // next full scan re-stamps every row it reads anyway.
  let writeGeneration = store.getTable(id).scanGeneration;

  const deadLetter = (record: WireRecord, reason: string): void => {
    store.appendDeadLetter({
      timestamp: new Date(opts.now()).toISOString(),
      source: name,
      key: record.key,
      operation: record.operation,
      hash: record.operation === "upsert" ? record.hash : undefined,
      scn: record.scn,
      sourceCommittedAt: record.sourceCommittedAt,
      reason,
    });
    stats.deadLettered++;
    log.error(
      `${EVENT_DEAD_LETTER}: table=${name} operation=${record.operation} ` +
        `key=${JSON.stringify(record.key)} reason="${reason}"`,
    );
  };

  // The API applies a batch in order and stops at the first record it refuses.
  // When it rejects one, split the batch in half and try each half again: the
  // valid records get through (re-applying the ones that already did is a
  // no-op) and the search narrows down to the record the API will not take.
  const send = async (records: WireRecord[]): Promise<void> => {
    try {
      await retryWithBackoff(() => post(table.apiKey, source, records), opts.retry);
    } catch (err) {
      if (!(err instanceof PermanentError)) throw err;
      if (records.length === 1) {
        // Not stored as delivered, so it is offered again whenever the row is
        // next read — it recovers by itself once the cause is fixed.
        deadLetter(records[0], err.message);
        return;
      }
      const middle = Math.ceil(records.length / 2);
      await send(records.slice(0, middle));
      await send(records.slice(middle));
      return;
    }
    const upserts = records.filter((r): r is SourceRecord => r.operation === "upsert");
    const deletes = records.filter((r): r is DeleteRecord => r.operation === "delete");
    if (upserts.length > 0) store.setHashes(id, upserts, writeGeneration);
    if (deletes.length > 0) store.markDeleted(id, deletes.map((r) => r.key));
    stats.sent += upserts.length;
    stats.deleted += deletes.length;
  };

  let batch: SourceRecord[] = [];
  let batchBytes = 0;
  // Rows a full scan read that need no delivery but must still be stamped.
  let seen: string[] = [];
  let seenGeneration = 0;
  const flushSeen = (): void => {
    if (seen.length === 0) return;
    store.markSeen(id, seen, seenGeneration);
    seen = [];
  };

  const flush = async (): Promise<void> => {
    flushSeen();
    if (batch.length === 0) return;
    const records = batch;
    batch = [];
    batchBytes = 0;
    await send(records);
  };

  const markSeen = (key: string, generation: number | undefined): void => {
    if (generation === undefined) return;
    seenGeneration = generation;
    seen.push(key);
    if (seen.length >= SEEN_BATCH) flushSeen();
  };

  return {
    table,
    name,
    id,
    meta,
    plan,
    stats,

    async offer(record: SourceRecord, generation?: number): Promise<void> {
      stats.scanned++;
      if (generation !== undefined) writeGeneration = generation;

      // The commit time describes the change, not the version: it is kept out
      // of everything that identifies or sizes a version (the hash, the dedup
      // below, the size limit) so that switching it on never changes what is
      // sent, only what rides along.
      const { sourceCommittedAt, ...bare } = record;
      const wire: SourceRecord = sendTime ? { ...bare, sourceCommittedAt: commitTime(sourceCommittedAt) } : bare;

      if (store.getHash(id, record.key) === record.hash) {
        stats.unchanged++;
        markSeen(record.key, generation);
        return;
      }

      // Limits of the API. Checked here so that a row that can never be
      // accepted costs neither a request nor the bisection of its batch. A
      // refused row still exists in PostgreSQL, so it is stamped as seen: a
      // row ROOTKey holds an older version of must not be mistaken for a
      // deleted one.
      const bytes = Buffer.byteLength(JSON.stringify(bare), "utf-8");
      const tooLong = oversizedValue(record);
      if (bytes > opts.maxRecordBytes || tooLong !== undefined) {
        deadLetter(
          wire,
          tooLong !== undefined
            ? `column "${tooLong}" holds more than ${MAX_STRING_BYTES} bytes, the most the API stores in one value`
            : `record is ${bytes} bytes, above MAX_RECORD_BYTES=${opts.maxRecordBytes}`,
        );
        markSeen(record.key, generation);
        return;
      }

      if (batch.length >= opts.batchSize || batchBytes + bytes > MAX_BATCH_BYTES) await flush();
      // The time field adds a few dozen bytes per record, well inside the
      // headroom between MAX_BATCH_BYTES and the API's limit.
      batch.push(wire);
      batchBytes += bytes;
    },

    flush,

    async sendDeletes(deletes): Promise<void> {
      // Everything queued before these deletes has to reach ROOTKey first.
      await flush();
      const due = new Map<string, DeleteRecord>();
      for (const { key, scn, sourceCommittedAt } of deletes) {
        if (store.getHash(id, key) === undefined) continue;
        due.set(key, {
          operation: "delete",
          key,
          scn,
          ...(sendTime ? { sourceCommittedAt: commitTime(sourceCommittedAt) } : {}),
        });
      }
      const records = [...due.values()];
      for (let i = 0; i < records.length; i += opts.batchSize) {
        await send(records.slice(i, i + opts.batchSize));
      }
    },
  };
}

/**
 * Read the whole table and bring ROOTKey in line with it: send every row whose
 * hash differs from the stored one, then mark deleted every row ROOTKey holds
 * that the scan did not read.
 *
 * The table is read in primary-key order, one page at a time (see pageSql), so
 * memory use is one page whatever the size of the table and no transaction is
 * held open on the server while ROOTKey is being called. The pages are
 * therefore not one snapshot — which is sound here: a row that exists with the
 * same key for the whole scan is always read; a row inserted, deleted or
 * re-keyed while the scan runs is seen either in its old or its new state, and
 * the difference is picked up by the next cycle (scan mode) or by the WAL
 * (logical mode, where the slot exists before the scan starts).
 *
 * The scan stamps each row it reads with a generation number; the rows that
 * are still live in the local state with an older stamp once the scan has
 * completed are, by elimination, rows that no longer exist. Nothing is held in
 * memory for this, and a scan that fails half-way never reaches the
 * comparison, so it can never produce a delete.
 */
export async function fullScan(
  deps: SyncDeps,
  session: TableSession,
  opts: SyncOptions,
): Promise<SyncStats> {
  const { db, store } = deps;
  const log = opts.log ?? console;
  const { id, name, plan, stats } = session;
  stats.mode = "full";

  // Reported once per plan — when it is first used and whenever it changes —
  // rather than on every scan, which would bury every other log line.
  const before = store.getTable(id);
  if (before.fingerprint !== plan.fingerprint) {
    for (const col of plan.skipped) {
      log.warn(`${EVENT_COLUMN_SKIPPED}: table=${name} column="${col.name}" type="${col.type}" reason=unsupported_type`);
    }
    for (const column of plan.reserved) {
      log.warn(`${EVENT_COLUMN_SKIPPED}: table=${name} column="${column}" reason=reserved_name`);
    }
  }

  // The generation is persisted before the scan starts. A scan that aborts
  // leaves some rows stamped with it; the retry must not take those stamps for
  // its own, or a row deleted between the two attempts would look "seen".
  const generation = before.scanGeneration + 1;
  store.setTable(id, { ...before, scanGeneration: generation });

  // The WAL position the scan's rows are delivered as of.
  const scn = await db.currentLsn();
  const pageRows = opts.pageRows ?? PAGE_ROWS;
  // A row read here carries a commit time only if the server keeps one for it
  // (track_commit_timestamp). Anything that goes wrong finding out just means
  // no time: it never stops the scan.
  const withTime =
    opts.sendSourceCommittedAt === true && (await db.commitTimestampsAvailable().catch(() => false));
  let after: string[] | undefined;
  for (;;) {
    const rows = await db.scanPage(plan, after, pageRows, withTime);
    for (const row of rows) {
      const record = toRecord(plan, row, scn);
      const sourceCommittedAt = withTime ? rowCommitTime(plan, row) : undefined;
      await session.offer(
        sourceCommittedAt === undefined ? record : { ...record, sourceCommittedAt },
        generation,
      );
    }
    if (rows.length < pageRows) break;
    after = pageCursor(plan, rows[rows.length - 1]);
  }
  await session.flush();

  let deletesHeld: number | undefined;
  const known = store.countLive(id);
  const gone = store.countUnseen(id, generation);
  if (gone > 0) {
    // A table that suddenly lost a large share of its rows is far more often
    // an accident — a TRUNCATE, a failed load, POSTGRES_TABLES pointing at the
    // wrong schema — than an intent to delete them. ROOTKey is the recovery
    // copy for exactly that case, so the deletions are held back until an
    // operator confirms them by raising MAX_DELETE_PERCENT.
    const suspicious =
      opts.maxDeletePercent < 100 &&
      known >= MASS_DELETE_MIN_ROWS &&
      gone * 100 > known * opts.maxDeletePercent;
    if (suspicious) {
      deletesHeld = opts.maxDeletePercent;
      log.error(
        `${EVENT_MASS_DELETE}: table=${name} missing=${gone} known=${known} ` +
          `max_delete_percent=${opts.maxDeletePercent} — no deletion was sent`,
      );
    } else {
      // Paged by key, so a dead-lettered delete (still unseen, still live) is
      // stepped over instead of being fetched again forever.
      let afterKey = "";
      for (;;) {
        const keys = store.listUnseen(id, generation, afterKey, opts.batchSize);
        if (keys.length === 0) break;
        await session.sendDeletes(keys.map((key) => ({ key, scn })));
        afterKey = keys[keys.length - 1];
      }
    }
  }

  store.setTable(id, {
    lastFullScanAt: opts.now(),
    scanGeneration: generation,
    fingerprint: plan.fingerprint,
    deletesHeld,
  });
  return stats;
}

/**
 * scan mode: bring ROOTKey up to date with one PostgreSQL table by reading it.
 *
 * PostgreSQL keeps no per-row change stamp a reader could ask "what changed
 * since": xmin is a 32-bit counter that wraps, is not indexed, and says
 * nothing about deleted rows. Without the WAL, the only complete answer is to
 * read the table and compare — so in this mode every cycle is a full scan, and
 * the stored per-row hash decides what is actually sent. The cost of a cycle
 * is one ordered pass over the table; choose POLL_INTERVAL_SECONDS (or logical
 * mode) accordingly.
 *
 * Delivery is at-least-once: a row's hash is stored only after ROOTKey
 * accepted it. If anything throws, the next cycle reads the table again and
 * the hashes skip what was already delivered.
 */
export async function syncTable(
  deps: SyncDeps,
  table: TableConfig,
  opts: SyncOptions,
): Promise<SyncStats> {
  const session = await openTableSession(deps, table, opts);
  return fullScan(deps, session, opts);
}
