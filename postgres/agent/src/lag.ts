import type { Config } from "./config";
import type { SourceDb } from "./postgres";

// Stable log markers for alerting. See README → "Observability".
export const EVENT_LAG = "rootkey.postgres.lag_budget_exceeded";
export const EVENT_TABLES_TOO_LARGE = "rootkey.postgres.tables_too_large_for_scan";

// The longest a change may wait between its commit and the end of the cycle
// that delivers it: the pause plus the cycle itself. POLL_INTERVAL_SECONDS is
// capped by it; a cycle that takes so long that the two together pass it (tables
// too large for the capture mode) is reported.
export const MAX_LAG_SECONDS = 300;

// Rows a scan cycle reads, renders, hashes and compares per second. About half
// of what was measured (≈95,000 on a 4-vCPU machine with the database on the
// same host, README → "What the time means"): a remote database or a slower
// machine reads fewer, and a warning too early costs less than one too late.
export const SCAN_ROWS_PER_SECOND = 45_000;

export function lagSeconds(cycleMs: number, pollSeconds: number): number {
  return cycleMs / 1000 + pollSeconds;
}

// What one cycle did, table by table, for the warning that follows a long one.
export interface CycleSummary {
  tables: Array<{ name: string; rows: number; ms: number }>;
}

const CHANGE_MODE =
  "Move the large tables to CAPTURE_MODE=logical: it needs PostgreSQL 13 or later, wal_level=logical " +
  "(a restart), a role with REPLICATION and a publication — see sql/create-replication-user.sql and " +
  'README → "Choosing a capture mode". On PostgreSQL 12 or earlier, keep fewer or smaller tables in scan mode.';

/**
 * The warning for a cycle after which a change can wait more than the budget:
 * what was slow, why, and what to do. In scan mode the cycle is the sum of every
 * table's full read; in logical mode it follows the volume of changes.
 */
export function lagWarning(
  cfg: Pick<Config, "captureMode" | "pollIntervalSeconds">,
  cycleMs: number,
  summary: CycleSummary,
): string {
  const lag = lagSeconds(cycleMs, cfg.pollIntervalSeconds);
  const head =
    `${EVENT_LAG}: capture=${cfg.captureMode} cycle_seconds=${Math.round(cycleMs / 1000)} ` +
    `poll_seconds=${cfg.pollIntervalSeconds} worst_case_delay_seconds=${Math.round(lag)} ` +
    `budget_seconds=${MAX_LAG_SECONDS}`;
  const slowest = [...summary.tables]
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 3)
    .map((t) => `${t.name}(rows=${t.rows} seconds=${Math.round(t.ms / 1000)})`)
    .join(", ");
  const tables = slowest ? ` slowest_tables=[${slowest}]` : "";
  if (cfg.captureMode === "scan") {
    return (
      `${head}${tables} — scan mode reads every row of every table on every cycle, so the delay grows ` +
      `with the tables. ${CHANGE_MODE}`
    );
  }
  return (
    `${head}${tables} — a logical cycle follows the volume of changes, so it is the writes, the database ` +
    `or the connection to ROOTKey that cannot keep up. Check the load and the latency to the API; ` +
    `a shorter POLL_INTERVAL_SECONDS does not help when the cycle itself is long.`
  );
}

/**
 * Scan mode only, once at start: from the planner's row estimates, warn when a
 * cycle over all the tables is expected to take so long that a change can wait
 * more than the budget — before the first long cycle proves it. An estimate that
 * is not available (never analysed, a partitioned parent) counts as nothing.
 */
export async function checkScanSizes(
  cfg: Pick<Config, "captureMode" | "pollIntervalSeconds" | "tables">,
  deps: { openSource: () => Promise<SourceDb>; log?: Pick<Console, "warn"> },
): Promise<void> {
  if (cfg.captureMode !== "scan") return;
  const log = deps.log ?? console;
  let db: SourceDb;
  try {
    db = await deps.openSource();
  } catch {
    return; // The first cycle reports a connection that does not open.
  }
  try {
    const sizes: Array<{ name: string; rows: number }> = [];
    for (const t of cfg.tables) {
      const rows = await db.estimatedRows(t.schema, t.table).catch(() => undefined);
      if (rows !== undefined) sizes.push({ name: `${t.schema}.${t.table}`, rows });
    }
    const total = sizes.reduce((sum, t) => sum + t.rows, 0);
    const cycleSeconds = total / SCAN_ROWS_PER_SECOND;
    if (cycleSeconds + cfg.pollIntervalSeconds <= MAX_LAG_SECONDS) return;
    const largest = [...sizes]
      .sort((a, b) => b.rows - a.rows)
      .slice(0, 3)
      .map((t) => `${t.name}(estimated_rows=${t.rows})`)
      .join(", ");
    log.warn(
      `${EVENT_TABLES_TOO_LARGE}: estimated_rows=${total} estimated_cycle_seconds=${Math.round(cycleSeconds)} ` +
        `poll_seconds=${cfg.pollIntervalSeconds} worst_case_delay_seconds=${Math.round(cycleSeconds + cfg.pollIntervalSeconds)} ` +
        `budget_seconds=${MAX_LAG_SECONDS} largest_tables=[${largest}] — ${CHANGE_MODE}`,
    );
  } finally {
    await db.close().catch(() => {
      // The connection is being discarded either way.
    });
  }
}
