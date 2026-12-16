import type { Config } from "./config";
import type { SourceDb } from "./db2";
import { FatalError, RefusedError } from "./errors";
import type { PostRecords } from "./rootkey";
import type { StateStore } from "./state";
import { SyncOptions, SyncStats, openTableSession } from "./sync";
import { syncTable } from "./capture";
import type { RetryOptions } from "./retry";

// Stable log markers for alerting. See README → "Observability".
export const EVENT_FATAL = "rootkey.connector.fatal";
export const EVENT_CYCLE_FAILED = "rootkey.db2.cycle_failed";
export const EVENT_TABLE_FAILED = "rootkey.db2.table_failed";
export const EVENT_NO_DELETE_DETECTION = "rootkey.db2.delete_detection_off";

export interface Deps {
  openSource: () => Promise<SourceDb>;
  store: StateStore;
  post: PostRecords;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  retry?: RetryOptions;
  log?: Pick<Console, "log" | "warn" | "error">;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function report(log: Pick<Console, "log">, name: string, stats: SyncStats): void {
  // A cycle that found nothing to deliver stays quiet.
  if (stats.sent === 0 && stats.deleted === 0 && stats.deadLettered === 0) return;
  log.log(
    `Synced ${name} (${stats.mode}): scanned=${stats.scanned} sent=${stats.sent} ` +
      `unchanged=${stats.unchanged} deleted=${stats.deleted} dead_lettered=${stats.deadLettered}`,
  );
}

function syncOptions(cfg: Config, deps: Deps, database: string): SyncOptions {
  return {
    database,
    captureMode: cfg.captureMode,
    batchSize: cfg.batchSize,
    maxRecordBytes: cfg.maxRecordBytes,
    maxDeletePercent: cfg.maxDeletePercent,
    fullScanIntervalMs: cfg.fullScanIntervalMinutes * 60_000,
    maxRowsPerSecond: cfg.scanMaxRowsPerSecond,
    now: deps.now ?? Date.now,
    sleep: deps.sleep,
    retry: deps.retry,
    log: deps.log ?? console,
  };
}

/**
 * One pass over every configured table. Never throws: a failure is logged with
 * a marker and the next cycle tries again from the same position, so the worst
 * case of any error is a delay.
 *
 * Returns true when every table synced.
 */
export async function runCycle(cfg: Config, deps: Deps): Promise<boolean> {
  const log = deps.log ?? console;

  // A fresh connection per cycle rather than one held open for days: it
  // survives database restarts, failovers and firewall idle timeouts without
  // any reconnection logic, and one logon per poll interval is negligible.
  let db: SourceDb;
  try {
    db = await deps.openSource();
  } catch (err) {
    log.error(`${EVENT_CYCLE_FAILED}: reason="cannot connect to Db2: ${message(err)}"`);
    return false;
  }

  let ok = true;
  try {
    const opts = syncOptions(cfg, deps, cfg.databaseLabel ?? (await db.databaseName()));
    for (const table of cfg.tables) {
      const name = `${table.schema}.${table.table}`;
      try {
        const stats = await syncTable({ db, store: deps.store, post: deps.post }, table, opts);
        report(log, name, stats);
      } catch (err) {
        ok = false;
        if (err instanceof FatalError) {
          // Every other table would fail the same way; stop hammering the API.
          log.error(`${EVENT_FATAL}: table=${name} reason="${err.message}"`);
          break;
        }
        // One broken table (dropped, privilege revoked, API outage mid-scan) must
        // not stop the others from being protected.
        log.error(`${EVENT_TABLE_FAILED}: table=${name} reason="${message(err)}"`);
      }
    }
  } catch (err) {
    ok = false;
    const marker = err instanceof FatalError ? EVENT_FATAL : EVENT_CYCLE_FAILED;
    log.error(`${marker}: reason="${message(err)}"`);
  } finally {
    await db.close().catch(() => {
      // The connection is being discarded either way.
    });
  }
  return ok;
}

/**
 * Everything that can be checked before the first cycle, so that a setup that
 * can never work stops the agent at startup with one clear message instead of
 * failing the same way every poll interval:
 *
 *  - DB2_PLATFORM that the server contradicts or that cannot be selected
 *    automatically (a RefusedError from the connection);
 *  - every table: no key, a key of a type that cannot be a key, a view, too
 *    many columns, rowchange without a ROW CHANGE TIMESTAMP column.
 *
 * A database that cannot be reached right now is not a reason to refuse: the
 * agent starts and retries every cycle. A table that does not exist yet, or
 * that the user cannot read yet, is reported as a warning for the same reason.
 *
 * Throws RefusedError for the first refusal, naming the table.
 */
export async function preflight(cfg: Config, deps: Deps): Promise<void> {
  const log = deps.log ?? console;
  let db: SourceDb;
  try {
    db = await deps.openSource();
  } catch (err) {
    if (err instanceof RefusedError) throw err;
    log.warn(`${EVENT_CYCLE_FAILED}: reason="cannot connect to Db2 at startup, will retry every cycle: ${message(err)}"`);
    return;
  }
  try {
    const opts = syncOptions(cfg, deps, cfg.databaseLabel ?? (await db.databaseName()));
    for (const table of cfg.tables) {
      const name = `${table.schema}.${table.table}`;
      try {
        await openTableSession({ db, store: deps.store, post: deps.post }, table, opts);
      } catch (err) {
        if (err instanceof RefusedError) throw err;
        log.warn(`${EVENT_TABLE_FAILED}: table=${name} reason="${message(err)}"`);
      }
    }
  } finally {
    await db.close().catch(() => {
      // The connection is being discarded either way.
    });
  }
  if (cfg.captureMode === "rowchange" && cfg.fullScanIntervalMinutes === 0) {
    log.warn(
      `${EVENT_NO_DELETE_DETECTION}: CAPTURE_MODE=rowchange with FULL_SCAN_INTERVAL_MINUTES=0 never finds a deleted row ` +
        `(a delete leaves no timestamp). Set FULL_SCAN_INTERVAL_MINUTES, for example 1440.`,
    );
  }
}

/**
 * Run cycles until `signal` aborts. The interval is measured from the end of
 * one cycle to the start of the next, so a slow scan can never overlap itself.
 */
export async function runForever(cfg: Config, deps: Deps, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    await runCycle(cfg, deps);
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, cfg.pollIntervalSeconds * 1000);
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done);
    });
  }
}
