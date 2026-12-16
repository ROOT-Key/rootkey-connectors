import * as crypto from "crypto";
import type { TableConfig } from "./config";
import { PermanentError } from "./errors";
import type { SourceDb } from "./db2";
import { createPacer, sleepFor } from "./pacing";
import { retryWithBackoff, RetryOptions } from "./retry";
import type { PostRecords, RecordSource } from "./rootkey";
import {
  buildScanPlan,
  DecodedRow,
  decodeRow,
  DeleteRecord,
  MAX_STRING_BYTES,
  oversizedValue,
  pageCursor,
  sameCursor,
  ScanPlan,
  SourceRecord,
  WireRecord,
} from "./schema";
import type { CaptureMode } from "./config";
import type { StateStore, TableState } from "./state";

// Stable log markers for alerting. See README → "Observability".
export const EVENT_DEAD_LETTER = "rootkey.record.dead_letter";
export const EVENT_COLUMN_SKIPPED = "rootkey.db2.column_skipped";
export const EVENT_MASS_DELETE = "rootkey.db2.mass_delete_suspected";

// Upper bound on one request body, on top of the record count. The count alone
// would let a batch of 100 near-1 MB rows become a 100 MB request.
const MAX_BATCH_BYTES = 4 * 1024 * 1024;

// Below this many known rows a percentage says nothing: deleting 2 rows of 5
// is ordinary, deleting 40% of a million is not.
const MASS_DELETE_MIN_ROWS = 100;

// How many "seen" stamps are written per local transaction during a full scan.
const SEEN_BATCH = 500;

// Rows per page of a read: what is held in memory at any one time.
const PAGE_ROWS = 1000;

export interface SyncOptions {
  database: string;
  captureMode: CaptureMode;
  batchSize: number;
  maxRecordBytes: number;
  maxDeletePercent: number;
  fullScanIntervalMs: number;
  // 0 = unlimited.
  maxRowsPerSecond: number;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  pageRows?: number;
  retry?: RetryOptions;
  log?: Pick<Console, "log" | "warn" | "error">;
}

export interface SyncStats {
  // "full": the table was read in full this cycle. "changes": only rows whose
  // change timestamp is recent were read.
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

/**
 * How a key is named in a log line or the dead-letter file: a prefix of its
 * SHA-256 and its length. A key is often personal data (an e-mail address, a
 * tax number), and neither place needs it. To find the row, hash the key you
 * suspect: `printf %s KEY | sha256sum | cut -c1-16`.
 */
export function keyRef(key: string): { keyHash: string; keyLength: number } {
  const digest = crypto.createHash("sha256").update(key, "utf-8").digest("hex");
  return { keyHash: `sha256:${digest.slice(0, 16)}`, keyLength: key.length };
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
 * Every capture mode goes through it, so they dedupe, batch, split and
 * dead-letter identically.
 */
export interface TableSession {
  readonly table: TableConfig;
  readonly name: string;
  readonly id: string;
  readonly plan: ScanPlan;
  readonly stats: SyncStats;
  // Queue a row for delivery unless ROOTKey already holds exactly this version.
  // `generation`, during a full scan, stamps the row as seen by that scan.
  offer(row: DecodedRow, generation?: number): Promise<void>;
  // Deliver everything queued by offer().
  flush(): Promise<void>;
  // Mark these keys deleted in ROOTKey. Keys ROOTKey holds no live record for
  // are left out, which is what makes a replayed delete harmless.
  sendDeletes(deletes: Array<{ key: string; scn: string }>): Promise<void>;
}

export async function openTableSession(
  deps: SyncDeps,
  table: TableConfig,
  opts: SyncOptions,
): Promise<TableSession> {
  const { db, store, post } = deps;
  const log = opts.log ?? console;
  const name = `${table.schema}.${table.table}`;
  const meta = await db.describeTable(table.schema, table.table);
  const plan = buildScanPlan(table, meta, { mode: opts.captureMode, rowChangeSupported: db.platform.rowChange });
  const id = sourceId(opts.database, table);
  const source: RecordSource = {
    type: "db2",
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
    const ref = keyRef(record.key);
    store.appendDeadLetter({
      timestamp: new Date(opts.now()).toISOString(),
      source: name,
      ...ref,
      operation: record.operation,
      hash: record.operation === "upsert" ? record.hash : undefined,
      scn: record.scn,
      reason,
    });
    stats.deadLettered++;
    log.error(
      `${EVENT_DEAD_LETTER}: table=${name} operation=${record.operation} ` +
        `key_hash=${ref.keyHash} key_length=${ref.keyLength} reason="${reason}"`,
    );
  };

  // One request is all-or-nothing: when the API refuses any record in a batch
  // (400), none of it is applied. Split the batch in half and try each half
  // again: the valid records get through and the search narrows down to the
  // record the API will not take. (Re-sending a record that was accepted is a
  // no-op.)
  const send = async (records: WireRecord[]): Promise<void> => {
    try {
      await retryWithBackoff(() => post(table.apiKey, source, records), opts.retry);
    } catch (err) {
      if (!(err instanceof PermanentError)) throw err;
      if (records.length === 1) {
        // Not stored as delivered, so it is offered again whenever the row is
        // next read — it recovers by itself once the cause is fixed.
        deadLetter(records[0], err.message);
        // The row still exists in Db2. Without this stamp a full scan would
        // take a row whose update the API refused for a row that is gone and
        // delete its record.
        if (records[0].operation === "upsert") store.markSeen(id, [records[0].key], writeGeneration);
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
    plan,
    stats,

    async offer({ record, problem, keyProblem }: DecodedRow, generation?: number): Promise<void> {
      stats.scanned++;
      if (generation !== undefined) writeGeneration = generation;

      // A row with no usable key can never be delivered and has no key to be
      // stamped under (a stand-in must never touch another row's state). It is
      // reported once, not on every cycle.
      if (keyProblem !== undefined) {
        const rowId = crypto.createHash("sha256").update(record.key, "utf-8").digest("hex");
        if (!store.isRefused(id, rowId)) {
          deadLetter(record, `${keyProblem}; the row cannot be delivered (reported once)`);
          store.addRefused(id, rowId);
        }
        return;
      }

      // A row whose value could not be read faithfully is never hashed or sent.
      // It still exists in Db2, so it is stamped as seen: a row ROOTKey holds an
      // older version of must not be mistaken for a deleted one.
      if (problem !== undefined) {
        deadLetter(record, problem);
        markSeen(record.key, generation);
        return;
      }

      if (store.getHash(id, record.key) === record.hash) {
        stats.unchanged++;
        markSeen(record.key, generation);
        return;
      }

      // Limits of the API. Checked here so that a row that can never be
      // accepted costs neither a request nor the splitting of its batch.
      const bytes = Buffer.byteLength(JSON.stringify(record), "utf-8");
      const tooLong = oversizedValue(record);
      if (bytes > opts.maxRecordBytes || tooLong !== undefined) {
        deadLetter(
          record,
          tooLong !== undefined
            ? `column "${tooLong}" holds more than ${MAX_STRING_BYTES} bytes, the most the API stores in one value`
            : `record is ${bytes} bytes, above MAX_RECORD_BYTES=${opts.maxRecordBytes}`,
        );
        markSeen(record.key, generation);
        return;
      }

      if (batch.length >= opts.batchSize || batchBytes + bytes > MAX_BATCH_BYTES) await flush();
      batch.push(record);
      batchBytes += bytes;
    },

    flush,

    async sendDeletes(deletes): Promise<void> {
      // Everything queued before these deletes has to reach ROOTKey first.
      await flush();
      const due = new Map<string, DeleteRecord>();
      for (const { key, scn } of deletes) {
        if (store.getHash(id, key) === undefined) continue;
        due.set(key, { operation: "delete", key, scn });
      }
      const records = [...due.values()];
      for (let i = 0; i < records.length; i += opts.batchSize) {
        await send(records.slice(i, i + opts.batchSize));
      }
    },
  };
}

/**
 * Read a table in key order, one page at a time, and offer every row to the
 * session. Rows per second are capped by opts.maxRowsPerSecond.
 *
 * `since` (rowchange mode) restricts the read to rows changed at or after that
 * timestamp; `generation` stamps the rows as seen by a full scan.
 *
 * The table is read one page per statement, each starting after the last key of
 * the previous one (keyset pagination), so memory use is one page whatever the
 * size of the table, and nothing is held open on the server while ROOTKey is
 * being called or the pacer is waiting. The pages are therefore not one
 * snapshot — which is sound here: a row that exists with the same key for the
 * whole read is always read; a row inserted, deleted or re-keyed while the
 * read runs is seen either in its old or its new state, and the difference is
 * picked up by the next cycle.
 */
export async function readTable(
  deps: SyncDeps,
  session: TableSession,
  opts: SyncOptions,
  read: { scn: string; since?: string; generation?: number },
): Promise<void> {
  const { db } = deps;
  const { plan } = session;
  const cap = opts.maxRowsPerSecond;
  // A page is at most one second's worth of rows, so a low cap is also paced
  // smoothly.
  const pageRows = Math.max(1, cap > 0 ? Math.min(opts.pageRows ?? PAGE_ROWS, cap) : (opts.pageRows ?? PAGE_ROWS));
  const pacer = createPacer(cap, opts.now, opts.sleep ?? sleepFor);
  let after: string[] | undefined;
  for (;;) {
    const rows = await db.scanPage(plan, { after, since: read.since, limit: pageRows });
    for (const row of rows) await session.offer(decodeRow(plan, row, read.scn), read.generation);
    if (rows.length < pageRows) break;
    const next = pageCursor(plan, rows[rows.length - 1]);
    // A page that ends where the previous one did would be read again without
    // end, and every table behind it would never be reached. It cannot happen
    // when keys are unique and compare the way they are read; if it does, fail
    // the table loudly instead.
    if (sameCursor(after, next)) {
      throw new Error(
        `${session.name}: reading made no progress (a page ended at the same key as the one before). ` +
          `Check that the key columns identify a row uniquely; the table was not compared.`,
      );
    }
    after = next;
    await pacer.after(rows.length);
  }
  await session.flush();
}

/**
 * Read the whole table and bring ROOTKey in line with it: send every row whose
 * hash differs from the stored one, then mark deleted every row ROOTKey holds
 * that the scan did not read.
 *
 * The scan stamps each row it reads with a generation number; the rows that
 * are still live in the local state with an older stamp once the scan has
 * completed are, by elimination, rows that no longer exist. Nothing is held in
 * memory for this, and a scan that fails half-way never reaches the
 * comparison, so it can never produce a delete.
 *
 * Returns the server's time at which the scan started.
 */
export async function fullScan(
  deps: SyncDeps,
  session: TableSession,
  opts: SyncOptions,
): Promise<string> {
  const { db, store } = deps;
  const log = opts.log ?? console;
  const { id, name, plan, stats } = session;
  stats.mode = "full";

  // Reported once per plan — when it is first used and whenever it changes —
  // rather than on every scan, which would bury every other log line.
  const before = store.getTable(id);
  if (before.fingerprint !== plan.fingerprint) {
    for (const col of plan.skipped) {
      log.warn(`${EVENT_COLUMN_SKIPPED}: table=${name} column="${col.name}" type="${col.typeName}" reason=unsupported_type`);
    }
    for (const column of plan.reserved) {
      log.warn(`${EVENT_COLUMN_SKIPPED}: table=${name} column="${column}" reason=reserved_name`);
    }
    for (const column of plan.rowChangeColumns) {
      log.warn(`${EVENT_COLUMN_SKIPPED}: table=${name} column="${column}" reason=row_change_timestamp`);
    }
  }

  // The generation is persisted before the scan starts. A scan that aborts
  // leaves some rows stamped with it; the retry must not take those stamps for
  // its own, or a row deleted between the two attempts would look "seen".
  const generation = before.scanGeneration + 1;
  store.setTable(id, { ...before, scanGeneration: generation });

  // The server's time before the first row is read: the position the scan's
  // rows are delivered as of, and — in rowchange mode — the watermark the
  // incremental reads continue from. A row changed after this has a change
  // timestamp at or above it.
  const startedAt = await db.serverTime();
  await readTable(deps, session, opts, { scn: startedAt, generation });

  let deletesHeld: number | undefined;
  const known = store.countLive(id);
  const gone = store.countUnseen(id, generation);
  if (gone > 0) {
    // A table that suddenly lost a large share of its rows is far more often
    // an accident — a TRUNCATE, a failed load, DB2_TABLES pointing at the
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
        await session.sendDeletes(keys.map((key) => ({ key, scn: startedAt })));
        afterKey = keys[keys.length - 1];
      }
    }
  }

  store.setTable(id, {
    lastFullScanAt: opts.now(),
    scanGeneration: generation,
    fingerprint: plan.fingerprint,
    deletesHeld,
    watermark: plan.rowChange ? startedAt : undefined,
  });
  return startedAt;
}
