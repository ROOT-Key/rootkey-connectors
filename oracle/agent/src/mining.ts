import type { TableConfig } from "./config";
import type { SourceDb } from "./oracle";
import type { PostRecords } from "./rootkey";
import {
  keyBinds,
  keyFromText,
  normalizeCommitTime,
  parseLobLocatorKey,
  ScanPlan,
  SourceRecord,
  toRecord,
} from "./schema";
import type { StateStore } from "./state";
import { fullScan, fullScanDue, openTableSession, SyncOptions, SyncStats, TableSession } from "./sync";

// Stable log markers for alerting. See README → "Observability".
export const EVENT_LOGMINER_GAP = "rootkey.oracle.logminer_gap";
export const EVENT_LOGMINER_RESYNC = "rootkey.oracle.logminer_resync";
export const EVENT_LOGMINER_UNCHECKED = "rootkey.oracle.logminer_prerequisites_unchecked";

export interface LogFile {
  name: string;
  thread: number;
  sequence: number;
  // SCN range [firstChange, nextChange) as decimal strings. The log being
  // written has an open end, which Oracle reports as 2^64-1.
  firstChange: string;
  nextChange: string;
}

// The redo this window needs is no longer available (or never was): the agent
// was stopped for longer than the archived logs are kept, the database was
// opened with RESETLOGS, … Recoverable — by reading the tables again.
export class LogMinerGapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogMinerGapError";
  }
}

// One row of the mining query: SCNs and key values as text, codes as numbers.
export type MinedRow = Array<string | number | null>;

// The part of LogMiner the capture logic depends on. Kept as an interface so
// it can be tested without a database; logminer.ts is the implementation.
export interface LogMinerDb {
  // CDB$ROOT when mining a multitenant database from the root.
  containerName(): Promise<string>;
  prerequisites(): Promise<{ logMode: string; supplementalLogMin: string }>;
  currentScn(): Promise<string>;
  // Lowest start SCN among the transactions open right now, if there are any.
  minOpenTransactionScn(): Promise<string | undefined>;
  logFiles(): Promise<{ online: LogFile[]; archived: LogFile[] }>;
  // Rows of V$LOGMNR_CONTENTS for the committed transactions found in `files`
  // between the two SCNs, as selected by `sql`.
  mine(files: string[], fromScn: string, toScn: string, sql: string): AsyncIterable<MinedRow>;
  close(): Promise<void>;
}

/**
 * The redo log files that together cover (from, to], or a LogMinerGapError
 * when they no longer do.
 *
 * An archived copy is preferred over the online log of the same sequence: the
 * archive is a file nobody rewrites, while an online log group can be reused
 * between this query and the moment LogMiner opens it.
 */
export function selectLogFiles(
  logs: { online: LogFile[]; archived: LogFile[] },
  from: string,
  to: string,
): string[] {
  const lo = BigInt(from);
  const hi = BigInt(to);
  const chosen = new Map<string, LogFile>();
  for (const log of [...logs.online, ...logs.archived]) {
    if (BigInt(log.nextChange) <= lo || BigInt(log.firstChange) > hi) continue;
    chosen.set(`${log.thread}/${log.sequence}`, log);
  }
  if (chosen.size === 0) {
    throw new LogMinerGapError(`no redo log covers SCN ${from} to ${to}`);
  }

  const threads = new Map<number, LogFile[]>();
  for (const log of chosen.values()) {
    threads.set(log.thread, [...(threads.get(log.thread) ?? []), log]);
  }
  for (const [thread, files] of threads) {
    files.sort((a, b) => a.sequence - b.sequence);
    if (BigInt(files[0].firstChange) > lo) {
      throw new LogMinerGapError(
        `the oldest available redo log of thread ${thread} (sequence ${files[0].sequence}) ` +
          `starts at SCN ${files[0].firstChange}, after the position to resume from (${from})`,
      );
    }
    for (let i = 1; i < files.length; i++) {
      if (files[i].sequence !== files[i - 1].sequence + 1) {
        throw new LogMinerGapError(
          `redo log sequence ${files[i - 1].sequence + 1} of thread ${thread} is missing`,
        );
      }
    }
  }
  return [...chosen.values()]
    .sort((a, b) => a.thread - b.thread || a.sequence - b.sequence)
    .map((log) => log.name);
}

// Key column types whose value DBMS_LOGMNR.MINE_VALUE has been verified to
// return in exactly the form the table scan produces. The key of a deleted row
// exists nowhere but in the redo log, so a type that came back spelled
// differently would turn every delete into a silent no-op.
const MINABLE_KEY_TYPES = new Set(["NUMBER", "VARCHAR2", "CHAR", "DATE"]);

export function checkMinable(plan: ScanPlan): void {
  const name = `${plan.schema}.${plan.table}`;
  for (const part of [plan.schema, plan.table, ...plan.keyColumns]) {
    // MINE_VALUE addresses a column as 'SCHEMA.TABLE.COLUMN'.
    if (part.includes(".")) {
      throw new Error(`${name}: CAPTURE_MODE=logminer does not support the name "${part}" (it contains a dot)`);
    }
  }
  for (const key of plan.keyColumns) {
    const type = plan.columns.find((c) => c.name === key)!.dataType;
    if (!MINABLE_KEY_TYPES.has(type)) {
      throw new Error(
        `${name}: key column "${key}" is ${type}; CAPTURE_MODE=logminer supports key columns of type ` +
          `${[...MINABLE_KEY_TYPES].join(", ")}. Use CAPTURE_MODE=rowscn for this table.`,
      );
    }
  }
}

function literal(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

// V$LOGMNR_CONTENTS.OPERATION_CODE values the agent reads.
const OP_INSERT = 1;
const OP_DELETE = 2;
const OP_UPDATE = 3;
const OP_DDL = 5;
// The start of a piecewise write to a LOB value. The LOB_WRITE / LOB_TRIM /
// LOB_ERASE operations that follow it in the same transaction act on the row
// it selected, so this one is enough to know that row changed.
const OP_LOB_LOCATOR = 9;
// A change LogMiner could not decode (it still knows which row it touched).
const OP_UNSUPPORTED = 255;

/**
 * The query over V$LOGMNR_CONTENTS: one row per change to a watched table.
 *
 * Column values are not taken from the redo log, with one exception. A change
 * only tells the agent WHICH row to read (ROW_ID); the row is then read from
 * the table, by the same SELECT a scan uses, so a record is byte-for-byte the
 * same whichever way it was captured. The exception is the key of a row that
 * no longer exists: MINE_VALUE recovers it from the undo data, one slot per
 * key column (and from the redo data, to recognise an UPDATE of the key).
 *
 * `withCommitTime` appends one last column, the commit time of the change's
 * transaction as UTC text (see COMMIT_TIME_SQL). Without it the statement is
 * exactly the one the agent has always run.
 */
export function buildMiningQuery(plans: ScanPlan[], container?: string, withCommitTime = false): string {
  const slots = Math.max(...plans.map((p) => p.keyColumns.length));
  const isTable = (p: ScanPlan): string =>
    `SEG_OWNER = ${literal(p.schema)} AND TABLE_NAME = ${literal(p.table)}`;

  const slot = (i: number, source: "UNDO_VALUE" | "REDO_VALUE"): string => {
    const cases = plans
      .filter((p) => p.keyColumns.length > i)
      .map((p) => {
        const column = p.keyColumns[i];
        const mined = `DBMS_LOGMNR.MINE_VALUE(${source}, ${literal(`${p.schema}.${p.table}.${column}`)})`;
        // The session date format (see logminer.ts) pads AD years with a
        // space, as TO_CHAR does in the scan; schema.ts trims it there too.
        const isDate = p.columns.find((c) => c.name === column)!.dataType === "DATE";
        return `WHEN ${isTable(p)} THEN ${isDate ? `LTRIM(${mined})` : mined}`;
      });
    return `CASE ${cases.join(" ")} END`;
  };

  const select = [
    // A DDL statement commits by itself and carries no COMMIT_SCN.
    "TO_CHAR(NVL(COMMIT_SCN, SCN))",
    "OPERATION_CODE",
    "ROLLBACK",
    "ROW_ID",
    "SEG_OWNER",
    "TABLE_NAME",
    ...Array.from({ length: slots }, (_, i) => slot(i, "UNDO_VALUE")),
    ...Array.from({ length: slots }, (_, i) => slot(i, "REDO_VALUE")),
    // The only place LogMiner names the row of a LOB locator selection.
    `CASE WHEN OPERATION_CODE = ${OP_LOB_LOCATOR} THEN SQL_REDO END`,
    ...(withCommitTime ? [COMMIT_TIME_SQL] : []),
  ];
  const where = [
    `OPERATION_CODE IN (${[OP_INSERT, OP_DELETE, OP_UPDATE, OP_DDL, OP_LOB_LOCATOR, OP_UNSUPPORTED].join(", ")})`,
    `(${plans.map((p) => `(${isTable(p)})`).join(" OR ")})`,
  ];
  // Mining from CDB$ROOT returns the changes of every container.
  if (container !== undefined) where.push(`SRC_CON_NAME = ${literal(container)}`);
  return `SELECT ${select.join(", ")} FROM V$LOGMNR_CONTENTS WHERE ${where.join(" AND ")}`;
}

// COMMIT_TIMESTAMP is a DATE in the clock of the database server, which carries
// no time zone. The server's offset from UTC is read in the same statement —
// SYSDATE is local server time, SYS_EXTRACT_UTC(SYSTIMESTAMP) the same instant
// in UTC — and rounded to a quarter of an hour (every real offset is a multiple
// of that; the rounding absorbs the two clocks being read a moment apart). The
// result is whole seconds: the resolution of a DATE.
export const COMMIT_TIME_SQL =
  "TO_CHAR(COMMIT_TIMESTAMP - ROUND((SYSDATE - CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS DATE)) * 96) / 96, " +
  `'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

export interface MiningEvent {
  commitScn: string;
  operation: number;
  rollback: boolean;
  rowId: string | null;
  schema: string;
  table: string;
  undo: Array<string | null>;
  redo: Array<string | null>;
  // SQL_REDO of a LOB locator selection; null for every other operation.
  lobSql: string | null;
  // When the transaction of this change committed, ISO 8601 UTC; undefined when
  // the query did not ask for it or the log does not say.
  committedAt?: string;
}

// For a table with LOB columns LogMiner reports many changes with this ROWID
// instead of the row's own: it identifies no row.
const NO_ROWID = /^A{18}$/;

export function parseMiningRow(row: MinedRow, slots: number): MiningEvent {
  const text = (cell: MinedRow[number]): string | null => (cell === null || cell === undefined ? null : String(cell));
  return {
    commitScn: String(row[0]),
    operation: Number(row[1]),
    rollback: Number(row[2]) === 1,
    rowId: ((id) => (id !== null && NO_ROWID.test(id) ? null : id))(text(row[3])),
    schema: String(row[4]),
    table: String(row[5]),
    undo: row.slice(6, 6 + slots).map(text),
    redo: row.slice(6 + slots, 6 + 2 * slots).map(text),
    lobSql: text(row[6 + 2 * slots]),
    committedAt: normalizeCommitTime(text(row[7 + 2 * slots])),
  };
}

export interface MiningOptions extends SyncOptions {
  // Skip the ARCHIVELOG / supplemental logging check. For test databases only.
  skipPrerequisiteCheck?: boolean;
}

export interface MiningDeps {
  db: SourceDb;
  miner: LogMinerDb;
  store: StateStore;
  post: PostRecords;
}

export interface MiningResult {
  tables: Array<{ name: string; stats: SyncStats }>;
  // Number of redo log files read, and the SCN window they were read for.
  files: number;
  from?: string;
  to?: string;
}

function min(a: string, b: string): string {
  return BigInt(a) <= BigInt(b) ? a : b;
}

// What one table still has to do with the changes read so far, in the order
// they were committed. Consecutive changes of the same kind are grouped, so
// that rows are re-read (and deletions sent) a batch at a time.
//
// Each row or key also remembers the commit time of the last change that named
// it (the changes arrive in commit order, so the last one wins — and a last
// change with no known time leaves none, rather than an older change's).
class Pending {
  private rowIds = new Map<string, string | undefined>();
  private keys = new Map<string, { key: string[]; committedAt?: string }>();
  private deletes: Array<{ key: string; scn: string; sourceCommittedAt?: string }> = [];
  // Set when the redo log could not say what a change did to the table.
  needsFullScan = false;
  // Whether one of those changes was a write to a LOB value.
  lobWithoutKey = false;

  constructor(
    readonly session: TableSession,
    private readonly db: SourceDb,
    private readonly batchSize: number,
    // Whether the rows are read in a way that lets a commit time be matched to
    // them (an extra ROWID column). Off: the reads are exactly what they were.
    private readonly withCommitTime = false,
  ) {}

  async addRow(rowId: string, committedAt?: string): Promise<void> {
    if (this.deletes.length > 0) await this.flush();
    this.rowIds.set(rowId, committedAt);
    if (this.rowIds.size >= this.batchSize) await this.flush();
  }

  // A row the log names by the value of its key rather than by ROWID. Returns
  // false when the key cannot be looked up exactly.
  async addKey(key: Array<string | null>, committedAt?: string): Promise<boolean> {
    if (keyBinds(this.session.plan, key, 0) === undefined) return false;
    if (this.deletes.length > 0) await this.flush();
    this.keys.set(JSON.stringify(key), { key: key as string[], committedAt });
    if (this.keys.size >= this.batchSize) await this.flush();
    return true;
  }

  async addDelete(key: string, scn: string, sourceCommittedAt?: string): Promise<void> {
    if (this.rowIds.size > 0 || this.keys.size > 0) await this.flush();
    this.deletes.push({ key, scn, sourceCommittedAt });
    if (this.deletes.length >= this.batchSize) await this.flush();
  }

  async flush(): Promise<void> {
    const { session } = this;
    if (this.rowIds.size > 0) {
      const times = this.rowIds;
      this.rowIds = new Map();
      // A ROWID that holds no row any more yields nothing: the row was deleted
      // later, and that deletion is a change of its own further down the log.
      const rows = await this.db.fetchByRowIds(session.plan, [...times.keys()], this.withCommitTime);
      for (const row of rows) {
        const rowId = this.withCommitTime ? String(row[row.length - 1]) : undefined;
        await session.offer(stamped(toRecord(session.plan, row), rowId && times.get(rowId)));
      }
    }
    if (this.keys.size > 0) {
      const entries = [...this.keys.values()];
      this.keys = new Map();
      // The row read back is matched to its change by its record key, which
      // keyFromText builds exactly as toRecord does.
      const times = new Map(
        entries.map((e) => [keyFromText(session.plan, e.key), e.committedAt] as const),
      );
      for (const row of await this.db.fetchByKeys(
        session.plan,
        entries.map((e) => e.key),
      )) {
        const record = toRecord(session.plan, row);
        await session.offer(stamped(record, times.get(record.key)));
      }
    }
    if (this.deletes.length > 0) {
      const deletes = this.deletes;
      this.deletes = [];
      await session.sendDeletes(deletes, true);
    }
  }
}

// The record with the commit time of the change that produced it, if one is known.
function stamped(record: SourceRecord, committedAt: string | undefined | false): SourceRecord {
  return committedAt ? { ...record, sourceCommittedAt: committedAt } : record;
}

async function apply(event: MiningEvent, pending: Pending): Promise<void> {
  const { plan } = pending.session;
  const width = plan.keyColumns.length;
  const undo = event.undo.slice(0, width);
  const redo = event.redo.slice(0, width);

  if (event.operation === OP_DDL) {
    // TRUNCATE, a partition dropped, the table re-created: rows changed
    // without a row-level change being logged.
    pending.needsFullScan = true;
    return;
  }

  if (event.operation === OP_LOB_LOCATOR) {
    // A write to a LOB value stored outside the row: the row itself does not
    // change, so the log carries no ROWID for it. With primary-key
    // supplemental logging on the table LogMiner names the row by its key;
    // without it nothing says which row it was.
    const key = parseLobLocatorKey(plan, event.lobSql);
    if (!key || !(await pending.addKey(key, event.committedAt))) {
      pending.needsFullScan = true;
      pending.lobWithoutKey = true;
    }
    return;
  }

  // A change undone by ROLLBACK TO SAVEPOINT appears as its own inverse. Its
  // undo data is not the row's; whatever it did, reading the row settles it.
  if (event.rollback) {
    if (event.rowId) await pending.addRow(event.rowId, event.committedAt);
    return;
  }

  if (event.operation === OP_DELETE) {
    if (undo.every((value) => value === null)) {
      pending.needsFullScan = true;
      return;
    }
    await pending.addDelete(keyFromText(plan, undo), event.commitScn, event.committedAt);
    return;
  }

  if (event.operation === OP_UPDATE && undo.some((value) => value !== null)) {
    // The key columns were part of the UPDATE. Did their value change?
    const changed = undo.some((old, i) => old !== null && redo[i] !== null && redo[i] !== old);
    if (changed) {
      if (undo.some((value) => value === null)) {
        // Part of a composite key changed and the log does not hold the other
        // part (no primary-key supplemental logging on the table): the old key
        // cannot be rebuilt from this change alone.
        pending.needsFullScan = true;
      } else {
        await pending.addDelete(keyFromText(plan, undo), event.commitScn, event.committedAt);
      }
    }
  }

  // INSERT, UPDATE, or a change LogMiner could not decode.
  if (event.rowId) {
    await pending.addRow(event.rowId, event.committedAt);
    return;
  }
  // No ROWID (a table with LOB columns): the key the row has after the change
  // is in the redo data of an INSERT, and in both halves of an UPDATE when the
  // table has primary-key supplemental logging.
  const complete = (values: Array<string | null>): boolean => values.every((value) => value !== null);
  const key = complete(redo) ? redo : complete(undo) ? undo : undefined;
  if (!key || !(await pending.addKey(key, event.committedAt))) pending.needsFullScan = true;
}

/**
 * logminer mode: one cycle over every configured table.
 *
 * Changes are read from the redo log instead of being searched for in the
 * tables, so a cycle costs in proportion to what changed, not to how much data
 * there is. The tables themselves are read in full only once (and again if the
 * redo log has a gap).
 *
 * Position. Two SCNs are kept per database:
 *
 *   commitScn  every transaction committed at or below it has been delivered;
 *   mineFrom   where the next window has to start reading.
 *
 * They differ because LogMiner returns a transaction when it COMMITS, but its
 * changes sit in the log from when it STARTED. A transaction open across the
 * end of a window is returned by a later window only if that window starts
 * reading before the transaction's first change — so mineFrom is the start SCN
 * of the oldest transaction that was open when the position was taken, and
 * everything that makes a window read twice is skipped by commitScn.
 *
 * A window never reaches "now". It ends at the SCN the PREVIOUS cycle observed
 * as current. A commit is assigned its SCN before its redo reaches the log
 * file; mining up to the current SCN can therefore miss a commit that was
 * still in the log buffer, and would then skip it as "already delivered" next
 * time. One poll interval later it is on disk. The price is that a change
 * reaches ROOTKey up to one poll interval later than it otherwise would.
 *
 * Throws on any failure; nothing is advanced, and the next cycle reads the
 * same window again. Re-reading is harmless: rows are compared by hash, and a
 * delete from the log is never applied over a row read after it.
 */
export async function runMining(
  deps: MiningDeps,
  tables: TableConfig[],
  opts: MiningOptions,
): Promise<MiningResult> {
  const { db, miner, store } = deps;
  const log = opts.log ?? console;

  const pre = await miner.prerequisites();
  const problems: string[] = [];
  if (pre.logMode !== "ARCHIVELOG") {
    problems.push(
      `the database is in ${pre.logMode} mode; redo logs are overwritten before they can be read ` +
        `reliably unless it runs in ARCHIVELOG mode`,
    );
  }
  if (pre.supplementalLogMin === "NO") {
    problems.push(
      "minimal supplemental logging is off; enable it with ALTER DATABASE ADD SUPPLEMENTAL LOG DATA",
    );
  }
  if (problems.length > 0) {
    if (!opts.skipPrerequisiteCheck) {
      throw new Error(`CAPTURE_MODE=logminer cannot be used: ${problems.join("; ")}`);
    }
    log.warn(`${EVENT_LOGMINER_UNCHECKED}: reason="${problems.join("; ")}"`);
  }

  const sessions: TableSession[] = [];
  for (const table of tables) {
    const session = await openTableSession({ db, store, post: deps.post }, table, opts);
    checkMinable(session.plan);
    sessions.push(session);
  }
  const result: MiningResult = {
    tables: sessions.map((s) => ({ name: s.name, stats: s.stats })),
    files: 0,
  };

  // Mining from the root of a multitenant database sees every container.
  const container = (await miner.containerName()) === "CDB$ROOT" ? await db.databaseName() : undefined;

  // Taken before anything is read, in this order: the current SCN first, the
  // open transactions second. A transaction that starts in between is caught
  // by the second query; one that starts after it has a start SCN above the
  // first. Either way `position` is at or below the first change of every
  // transaction that had not committed by `observed`.
  const observed = await miner.currentScn();
  const position = min(observed, (await miner.minOpenTransactionScn()) ?? observed);
  const restart = { mineFrom: position, commitScn: observed, observedScn: observed, observedMineFrom: position };

  // Read a table in full and note that it is complete as of `observed`: the
  // scan runs after that SCN was read, so it contains every change committed
  // up to it, and changes from the log at or below it are skipped for this
  // table.
  const scan = async (session: TableSession): Promise<void> => {
    await fullScan({ db, store, post: deps.post }, session, opts);
    store.setTable(session.id, { ...store.getTable(session.id), watermark: observed });
  };

  let state = store.getMining(opts.database);
  if (!state) {
    // First run (or first run in this mode): the snapshot.
    for (const session of sessions) await scan(session);
    store.setMining(opts.database, restart);
    return result;
  }

  for (const session of sessions) {
    const table = store.getTable(session.id);
    // A table added to ORACLE_TABLES later, or the optional periodic full scan.
    if (table.watermark === undefined || fullScanDue(table, opts)) await scan(session);
  }

  const from = state.mineFrom;
  const to = state.observedScn;
  if (BigInt(to) > BigInt(state.commitScn)) {
    const pending = new Map<string, Pending>();
    const floors = new Map<string, bigint>();
    for (const session of sessions) {
      const id = JSON.stringify([session.plan.schema, session.plan.table]);
      pending.set(id, new Pending(session, db, opts.batchSize, opts.sendSourceCommittedAt === true));
      floors.set(id, BigInt(store.getTable(session.id).watermark ?? "0"));
    }
    const delivered = BigInt(state.commitScn);
    const slots = Math.max(...sessions.map((s) => s.plan.keyColumns.length));

    try {
      const files = selectLogFiles(await miner.logFiles(), from, to);
      result.files = files.length;
      result.from = from;
      result.to = to;
      const sql = buildMiningQuery(
        sessions.map((s) => s.plan),
        container,
        opts.sendSourceCommittedAt === true,
      );
      for await (const row of miner.mine(files, from, to, sql)) {
        const event = parseMiningRow(row, slots);
        const id = JSON.stringify([event.schema, event.table]);
        const target = pending.get(id);
        if (!target) continue;
        const commit = BigInt(event.commitScn);
        // Delivered by an earlier window, or contained in a later full scan.
        if (commit <= delivered || commit <= floors.get(id)!) continue;
        await apply(event, target);
      }
      for (const target of pending.values()) {
        await target.flush();
        await target.session.flush();
      }
      for (const target of pending.values()) {
        target.session.stats.watermark = to;
        if (!target.needsFullScan) continue;
        log.warn(
          `${EVENT_LOGMINER_RESYNC}: table=${target.session.name} ` +
            (target.lobWithoutKey
              ? `reason="a LOB value was written and the redo log does not say in which row; ` +
                `to avoid reading the table for it, run ALTER TABLE ${target.session.name} ` +
                `ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS"`
              : `reason="the redo log does not say which rows a change affected"`),
        );
        await scan(target.session);
      }
    } catch (err) {
      if (!(err instanceof LogMinerGapError)) throw err;
      // The log cannot say what happened in between, so ask the tables. A full
      // scan sends what changed and reconciles what was deleted; mining then
      // resumes from the position taken at the start of this cycle.
      log.error(`${EVENT_LOGMINER_GAP}: from_scn=${from} to_scn=${to} reason="${err.message}"`);
      for (const session of sessions) await scan(session);
      store.setMining(opts.database, restart);
      return result;
    }
  }

  state = {
    mineFrom: state.observedMineFrom,
    commitScn: to,
    observedScn: observed,
    observedMineFrom: position,
  };
  store.setMining(opts.database, state);
  return result;
}
