import type { Config } from "./config";
import { FatalError } from "./errors";
import type { SourceDb } from "./oracle";
import type { PostRecords } from "./rootkey";
import type { StateStore } from "./state";
import { syncTable } from "./sync";
import type { RetryOptions } from "./retry";

// Stable log markers for alerting. See README → "Observability".
export const EVENT_FATAL = "rootkey.connector.fatal";
export const EVENT_CYCLE_FAILED = "rootkey.oracle.cycle_failed";
export const EVENT_TABLE_FAILED = "rootkey.oracle.table_failed";

export interface Deps {
  openSource: () => Promise<SourceDb>;
  store: StateStore;
  post: PostRecords;
  now?: () => number;
  retry?: RetryOptions;
  log?: Pick<Console, "log" | "warn" | "error">;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * One pass over every configured table. Never throws: a failure is logged with
 * a marker and the next cycle tries again from the same watermark, so the worst
 * case of any error is a delay.
 *
 * Returns true when every table synced.
 */
export async function runCycle(cfg: Config, deps: Deps): Promise<boolean> {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;

  // A fresh connection per cycle rather than one held open for days: it
  // survives database restarts, failovers and firewall idle timeouts without
  // any reconnection logic, and one logon per poll interval is negligible.
  let db: SourceDb;
  try {
    db = await deps.openSource();
  } catch (err) {
    log.error(`${EVENT_CYCLE_FAILED}: reason="cannot connect to Oracle: ${message(err)}"`);
    return false;
  }

  let ok = true;
  try {
    const database = cfg.databaseLabel ?? (await db.databaseName());

    for (const table of cfg.tables) {
      const name = `${table.schema}.${table.table}`;
      try {
        const stats = await syncTable({ db, store: deps.store, post: deps.post }, table, {
          database,
          batchSize: cfg.batchSize,
          maxRecordBytes: cfg.maxRecordBytes,
          fullScanIntervalMs: cfg.fullScanIntervalMinutes * 60_000,
          now,
          retry: deps.retry,
          log,
        });
        if (stats.mode === "full" || stats.sent > 0 || stats.deadLettered > 0) {
          log.log(
            `Synced ${name} (${stats.mode}): scanned=${stats.scanned} sent=${stats.sent} ` +
              `unchanged=${stats.unchanged} dead_lettered=${stats.deadLettered} watermark=${stats.watermark}`,
          );
        }
      } catch (err) {
        ok = false;
        if (err instanceof FatalError) {
          // Every other table would fail the same way; stop hammering the API.
          log.error(`${EVENT_FATAL}: table=${name} reason="${err.message}"`);
          break;
        }
        // One broken table (dropped, grant revoked, API outage mid-scan) must
        // not stop the others from being protected.
        log.error(`${EVENT_TABLE_FAILED}: table=${name} reason="${message(err)}"`);
      }
    }
  } catch (err) {
    ok = false;
    log.error(`${EVENT_CYCLE_FAILED}: reason="${message(err)}"`);
  } finally {
    await db.close().catch(() => {
      // The connection is being discarded either way.
    });
  }
  return ok;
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
