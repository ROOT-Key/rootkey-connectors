import type { CaptureMode, TableConfig } from "./config";
import {
  fullScan,
  fullScanDue,
  openTableSession,
  readTable,
  SyncDeps,
  SyncOptions,
  SyncStats,
  TableSession,
} from "./sync";

/**
 * How the agent finds what changed in a table. Everything that is the same
 * whichever way changes are found — rendering a row, hashing it, batching,
 * splitting a batch the API refuses, dead-lettering, the mass-delete valve,
 * the local state — lives in the TableSession and fullScan (sync.ts). A
 * capture only decides which rows to read and when to do a full comparison.
 *
 * Log-based capture, which Db2 offers per platform, is meant to be one more
 * implementation of this interface (a module of its own that reads the
 * database's log and hands the keys it finds to the session), selected by its
 * own CAPTURE_MODE value. It is not built yet.
 */
export interface Capture {
  readonly mode: CaptureMode;
  /** One cycle for one table, on a session that has already planned its query. */
  run(deps: SyncDeps, session: TableSession, opts: SyncOptions): Promise<SyncStats>;
}

/**
 * scan: read the whole table every cycle, send the rows whose hash changed,
 * find deletes by what the complete read did not return. Needs only SELECT.
 */
export const scanCapture: Capture = {
  mode: "scan",
  async run(deps, session, opts) {
    await fullScan(deps, session, opts);
    return session.stats;
  },
};

// How far back an incremental read reaches before the watermark.
//
// ROW CHANGE TIMESTAMP is assigned when the row is written, not when the
// transaction commits (see README → "rowchange"). A transaction that wrote a
// row before a read started and committed after it would be skipped by a read
// that begins exactly at the watermark. Reading from a little before closes
// that gap for transactions shorter than the overlap; the stored hashes make
// re-reading rows that were already delivered free. A transaction that stays
// open longer than this is picked up by the next full scan.
export const ROWCHANGE_OVERLAP_SECONDS = 300;

const MIN_TIMESTAMP = "0001-01-01 00:00:00.000000";

/**
 * `timestamp` ("YYYY-MM-DD HH:MM:SS.ffffff") minus `seconds`, clamped at the
 * smallest Db2 TIMESTAMP. Done here, on the text, so the value sent to the
 * database can never go out of range and the microseconds are never rounded.
 */
export function minusSeconds(timestamp: string, seconds: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,12}))?$/.exec(timestamp);
  if (!m) throw new Error(`not a timestamp: "${timestamp}"`);
  const fraction = (m[7] ?? "").padEnd(6, "0").slice(0, 6);
  const date = new Date(0);
  date.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  date.setUTCHours(Number(m[4]), Number(m[5]), Number(m[6]), 0);
  const ms = date.getTime() - seconds * 1000;
  const floor = new Date(0);
  floor.setUTCFullYear(1, 0, 1);
  floor.setUTCHours(0, 0, 0, 0);
  if (ms <= floor.getTime()) return MIN_TIMESTAMP;
  const r = new Date(ms);
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return (
    `${p(r.getUTCFullYear(), 4)}-${p(r.getUTCMonth() + 1)}-${p(r.getUTCDate())} ` +
    `${p(r.getUTCHours())}:${p(r.getUTCMinutes())}:${p(r.getUTCSeconds())}.${fraction}`
  );
}

/**
 * rowchange: read only the rows whose ROW CHANGE TIMESTAMP is at or after the
 * watermark (less the overlap); compare the whole table every
 * FULL_SCAN_INTERVAL_MINUTES, which is also how deletes are found — a deleted
 * row leaves no timestamp behind.
 *
 * The watermark is the server's time at the start of the last read that
 * completed, not the highest timestamp seen: a full read of a large table can
 * take hours, and a row changed after the read passed it must still be above
 * the watermark. Delivery is at-least-once: the watermark only advances after
 * the whole read succeeded, and a row's hash is stored only after ROOTKey
 * accepted it.
 */
export const rowChangeCapture: Capture = {
  mode: "rowchange",
  async run(deps, session, opts) {
    const { db, store } = deps;
    const { id } = session;
    const state = store.getTable(id);

    // A full comparison also covers what a timestamp watermark cannot know: a
    // database restored to an earlier point in time, a table re-created by an
    // import, a state file copied from another host. Thanks to the hashes it
    // sends nothing ROOTKey already has.
    if (state.watermark === undefined || fullScanDue(state, opts)) {
      await fullScan(deps, session, opts);
      return session.stats;
    }

    const startedAt = await db.serverTime();
    await readTable(deps, session, opts, {
      scn: startedAt,
      since: minusSeconds(state.watermark, ROWCHANGE_OVERLAP_SECONDS),
    });
    // Only now: a read that threw above leaves the watermark where it was.
    store.setTable(id, { ...store.getTable(id), watermark: startedAt });
    return session.stats;
  },
};

export function createCapture(mode: CaptureMode): Capture {
  return mode === "rowchange" ? rowChangeCapture : scanCapture;
}

/**
 * Bring ROOTKey up to date with one Db2 table, the way `opts.captureMode`
 * says.
 *
 * Delivery is at-least-once: a row's hash is stored only after ROOTKey
 * accepted it. If anything throws, the next cycle reads again and the hashes
 * skip what was already delivered.
 */
export async function syncTable(
  deps: SyncDeps,
  table: TableConfig,
  opts: SyncOptions,
  capture: Capture = createCapture(opts.captureMode),
): Promise<SyncStats> {
  const session = await openTableSession(deps, table, opts);
  return capture.run(deps, session, opts);
}
