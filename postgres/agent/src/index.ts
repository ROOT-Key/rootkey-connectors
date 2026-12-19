import type { Config } from "./config";
import { FatalError } from "./errors";
import { CycleSummary, lagSeconds, lagWarning, MAX_LAG_SECONDS } from "./lag";
import { runLogical } from "./logical";
import type { ChangeSlot, SourceDb } from "./postgres";
import type { PostRecords } from "./rootkey";
import type { StateStore } from "./state";
import { SyncOptions, SyncStats, syncTable } from "./sync";
import type { RetryOptions } from "./retry";

// Stable log markers for alerting. See README → "Observability".
export const EVENT_FATAL = "rootkey.connector.fatal";
export const EVENT_CYCLE_FAILED = "rootkey.postgres.cycle_failed";
export const EVENT_TABLE_FAILED = "rootkey.postgres.table_failed";

export { checkScanSizes, EVENT_LAG, EVENT_TABLES_TOO_LARGE, lagSeconds, MAX_LAG_SECONDS } from "./lag";

export interface Deps {
  openSource: () => Promise<SourceDb>;
  // Required when cfg.captureMode is "logical".
  openSlot?: () => Promise<ChangeSlot>;
  store: StateStore;
  post: PostRecords;
  now?: () => number;
  retry?: RetryOptions;
  log?: Pick<Console, "log" | "warn" | "error">;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function report(log: Pick<Console, "log">, name: string, stats: SyncStats): void {
  // A cycle that found nothing to deliver stays quiet, in both modes.
  if (stats.sent === 0 && stats.deleted === 0 && stats.deadLettered === 0) return;
  log.log(
    `Synced ${name} (${stats.mode}): scanned=${stats.scanned} sent=${stats.sent} ` +
      `unchanged=${stats.unchanged} deleted=${stats.deleted} dead_lettered=${stats.deadLettered}`,
  );
}

/**
 * One pass over every configured table. Never throws: a failure is logged with
 * a marker and the next cycle tries again from the same position, so the worst
 * case of any error is a delay.
 *
 * Returns true when every table synced.
 */
export async function runCycle(cfg: Config, deps: Deps, summary?: CycleSummary): Promise<boolean> {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;

  // A fresh connection per cycle rather than one held open for days: it
  // survives database restarts, failovers and firewall idle timeouts without
  // any reconnection logic, and one logon per poll interval is negligible.
  let db: SourceDb;
  try {
    db = await deps.openSource();
  } catch (err) {
    log.error(`${EVENT_CYCLE_FAILED}: reason="cannot connect to PostgreSQL: ${message(err)}"`);
    return false;
  }

  let ok = true;
  let slot: ChangeSlot | undefined;
  try {
    const opts: SyncOptions = {
      database: cfg.databaseLabel ?? (await db.databaseName()),
      batchSize: cfg.batchSize,
      maxRecordBytes: cfg.maxRecordBytes,
      maxDeletePercent: cfg.maxDeletePercent,
      sendSourceCommittedAt: cfg.sendSourceCommittedAt,
      fullScanIntervalMs: cfg.fullScanIntervalMinutes * 60_000,
      now,
      retry: deps.retry,
      log,
    };

    if (cfg.captureMode === "logical") {
      // The slot is one stream for every table, with one position. A table
      // that failed could only be skipped by moving that position past its
      // changes, so here a failure stops the cycle for every table.
      if (!deps.openSlot) throw new Error("no replication connection configured");
      slot = await deps.openSlot();
      const result = await runLogical(
        { db, slot, store: deps.store, post: deps.post },
        cfg.tables,
        {
          ...opts,
          slot: cfg.replication.slot,
          publication: cfg.replication.publication,
        },
      );
      for (const { name, stats } of result.tables) {
        report(log, name, stats);
        summary?.tables.push({ name, rows: stats.scanned, ms: 0 });
      }
      return true;
    }

    for (const table of cfg.tables) {
      const name = `${table.schema}.${table.table}`;
      const tableStarted = now();
      try {
        const stats = await syncTable({ db, store: deps.store, post: deps.post }, table, opts);
        report(log, name, stats);
        summary?.tables.push({ name, rows: stats.scanned, ms: now() - tableStarted });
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
    for (const connection of [slot, db]) {
      await connection?.close().catch(() => {
        // The connection is being discarded either way.
      });
    }
  }
  return ok;
}

/**
 * Run cycles until `signal` aborts. The interval is measured from the end of
 * one cycle to the start of the next, so a slow scan can never overlap itself.
 */
export async function runForever(cfg: Config, deps: Deps, signal: AbortSignal): Promise<void> {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  while (!signal.aborted) {
    const started = now();
    const summary: CycleSummary = { tables: [] };
    await runCycle(cfg, deps, summary);
    const cycleMs = now() - started;
    if (lagSeconds(cycleMs, cfg.pollIntervalSeconds) > MAX_LAG_SECONDS) {
      log.warn(lagWarning(cfg, cycleMs, summary));
    }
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
