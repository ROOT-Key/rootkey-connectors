import type { TableConfig } from "./config";
import { PermanentError } from "./errors";
import type { SourceDb } from "./oracle";
import { retryWithBackoff, RetryOptions } from "./retry";
import type { PostRecords, RecordSource } from "./rootkey";
import { buildScanPlan, SourceRecord, toRecord } from "./schema";
import type { StateStore } from "./state";

// Stable log markers for alerting. See README → "Observability".
export const EVENT_DEAD_LETTER = "rootkey.record.dead_letter";
export const EVENT_COLUMN_SKIPPED = "rootkey.oracle.column_skipped";

// Upper bound on one request body, on top of the record count. The count alone
// would let a batch of 100 near-1 MB rows become a 100 MB request.
const MAX_BATCH_BYTES = 4 * 1024 * 1024;

export interface SyncOptions {
  database: string;
  batchSize: number;
  maxRecordBytes: number;
  fullScanIntervalMs: number;
  now: () => number;
  retry?: RetryOptions;
  log?: Pick<Console, "log" | "warn" | "error">;
}

export interface SyncStats {
  mode: "full" | "incremental";
  scanned: number;
  sent: number;
  unchanged: number;
  deadLettered: number;
  watermark: string;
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
 * Bring ROOTKey up to date with one Oracle table.
 *
 * How changes are found: every row carries ORA_ROWSCN, the SCN of the last
 * commit that touched it (or its block). The scan asks for rows above the
 * watermark and the new watermark is the highest ORA_ROWSCN it returned. That
 * is gap-free without any snapshot bookkeeping: the result set is consistent as
 * of one SCN S, every returned value is <= S, and anything committed later gets
 * an SCN > S — so it is above the new watermark and the next scan returns it.
 * A long-running transaction cannot slip through, because its rows receive the
 * SCN of its COMMIT, not of its statements. (A timestamp-column watermark has
 * exactly that hole.)
 *
 * ORA_ROWSCN is a conservative upper bound, so the scan can return rows that
 * did not change; the stored per-row hash filters those out.
 *
 * Delivery is at-least-once: a row's hash is stored only after ROOTKey accepted
 * it, and the watermark only advances after the whole scan succeeded. If
 * anything throws, the next cycle rescans from the old watermark and the hashes
 * skip what was already delivered.
 */
export async function syncTable(
  deps: SyncDeps,
  table: TableConfig,
  opts: SyncOptions,
): Promise<SyncStats> {
  const { db, store, post } = deps;
  const log = opts.log ?? console;
  const name = `${table.schema}.${table.table}`;

  const plan = buildScanPlan(table, await db.describeTable(table.schema, table.table));
  const id = sourceId(opts.database, table);
  const source: RecordSource = {
    type: "oracle",
    database: opts.database,
    schema: table.schema,
    table: table.table,
    keyColumns: plan.keyColumns,
  };

  // A periodic full scan is the safety net for everything the SCN watermark
  // cannot know about: a database restored to an earlier point in time (SCNs
  // go backwards), a table re-created by an import, a state file copied from
  // another host. It costs one table scan and, thanks to the hashes, sends
  // nothing that ROOTKey already has.
  const state = store.getTable(id);
  const fullScanDue =
    opts.fullScanIntervalMs > 0 &&
    opts.now() - (state.lastFullScanAt ?? 0) >= opts.fullScanIntervalMs;
  const full = state.watermark === undefined || fullScanDue;
  const fromScn = full ? "0" : state.watermark!;

  // Reported on full scans only (startup and the periodic one) — once per poll
  // would bury every other log line.
  if (full) {
    for (const col of plan.skipped) {
      log.warn(`${EVENT_COLUMN_SKIPPED}: table=${name} column="${col.name}" type="${col.dataType}"`);
    }
  }

  const stats: SyncStats = {
    mode: full ? "full" : "incremental",
    scanned: 0,
    sent: 0,
    unchanged: 0,
    deadLettered: 0,
    watermark: fromScn,
  };

  const deadLetter = (record: SourceRecord, reason: string): void => {
    store.appendDeadLetter({
      timestamp: new Date(opts.now()).toISOString(),
      source: name,
      key: record.key,
      hash: record.hash,
      scn: record.scn,
      reason,
    });
    stats.deadLettered++;
    log.error(`${EVENT_DEAD_LETTER}: table=${name} key=${JSON.stringify(record.key)} reason="${reason}"`);
  };

  // The API accepts or rejects a batch as a whole. When it rejects one, split
  // it in half and try each half again: the valid records get through and the
  // search narrows down to the record(s) the API will not take.
  const send = async (records: SourceRecord[]): Promise<void> => {
    try {
      await retryWithBackoff(() => post(source, records), opts.retry);
    } catch (err) {
      if (!(err instanceof PermanentError)) throw err;
      if (records.length === 1) {
        // Not stored as delivered, so it is offered again whenever the row is
        // next scanned — it recovers by itself once the cause is fixed.
        deadLetter(records[0], err.message);
        return;
      }
      const middle = Math.ceil(records.length / 2);
      await send(records.slice(0, middle));
      await send(records.slice(middle));
      return;
    }
    store.setHashes(id, records);
    stats.sent += records.length;
  };

  let batch: SourceRecord[] = [];
  let batchBytes = 0;
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const records = batch;
    batch = [];
    batchBytes = 0;
    await send(records);
  };

  let maxScn = 0n;
  for await (const row of db.scan(plan.sql, fromScn)) {
    const record = toRecord(plan, row);
    stats.scanned++;
    const scn = BigInt(record.scn);
    if (scn > maxScn) maxScn = scn;

    if (store.getHash(id, record.key) === record.hash) {
      stats.unchanged++;
      continue;
    }

    const bytes = Buffer.byteLength(JSON.stringify(record), "utf-8");
    if (bytes > opts.maxRecordBytes) {
      deadLetter(record, `record is ${bytes} bytes, above MAX_RECORD_BYTES=${opts.maxRecordBytes}`);
      continue;
    }

    if (batch.length >= opts.batchSize || batchBytes + bytes > MAX_BATCH_BYTES) await flush();
    batch.push(record);
    batchBytes += bytes;
  }
  await flush();

  // A full scan saw every row, so its maximum is the true high-water mark even
  // if that is lower than before (SCNs reset by a restore). An incremental scan
  // that returned nothing leaves the watermark where it was.
  const watermark = full || maxScn > 0n ? maxScn.toString() : fromScn;
  store.setTable(id, {
    watermark,
    lastFullScanAt: full ? opts.now() : state.lastFullScanAt,
  });
  stats.watermark = watermark;
  return stats;
}

