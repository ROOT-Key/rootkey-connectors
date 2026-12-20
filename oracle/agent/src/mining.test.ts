import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  buildMiningQuery,
  checkMinable,
  COMMIT_TIME_SQL,
  LogFile,
  LogMinerDb,
  LogMinerGapError,
  MinedRow,
  MiningOptions,
  parseMiningRow,
  runMining,
  selectLogFiles,
} from "./mining";
import type { SourceDb } from "./oracle";
import type { RecordSource } from "./rootkey";
import { buildScanPlan, Cell, hashData, ScanPlan, SourceRecord, TableMeta, WireRecord } from "./schema";
import { StateStore } from "./state";
import { sourceId } from "./sync";

const EMPLOYEES = { schema: "HR", table: "EMPLOYEES", apiKey: "rk_emp" };
const ASSIGNMENTS = { schema: "HR", table: "ASSIGNMENTS", apiKey: "rk_asg" };
const META: Record<string, TableMeta> = {
  EMPLOYEES: {
    columns: [
      { name: "ID", dataType: "NUMBER" },
      { name: "NAME", dataType: "VARCHAR2" },
    ],
    primaryKey: ["ID"],
  },
  ASSIGNMENTS: {
    columns: [
      { name: "DEPT", dataType: "VARCHAR2" },
      { name: "DAY", dataType: "DATE" },
      { name: "ROLE", dataType: "VARCHAR2" },
    ],
    primaryKey: ["DEPT", "DAY"],
  },
};

const plan = (table: typeof EMPLOYEES): ScanPlan => buildScanPlan(table, META[table.table]);

function logFile(sequence: number, first: number, next: number | "open", thread = 1, name?: string): LogFile {
  return {
    name: name ?? `/arch/${thread}_${sequence}.arc`,
    thread,
    sequence,
    firstChange: String(first),
    nextChange: next === "open" ? "18446744073709551615" : String(next),
  };
}

describe("selectLogFiles", () => {
  const archived = [logFile(1, 0, 100), logFile(2, 100, 200), logFile(3, 200, 300)];
  const online = [logFile(3, 200, 300, 1, "/redo/3.log"), logFile(4, 300, "open", 1, "/redo/4.log")];

  it("picks the files that overlap the window, archived copy first", () => {
    expect(selectLogFiles({ online, archived }, "150", "350")).toEqual([
      "/arch/1_2.arc",
      "/arch/1_3.arc",
      "/redo/4.log",
    ]);
    expect(selectLogFiles({ online, archived }, "300", "310")).toEqual(["/redo/4.log"]);
    // A log ending exactly at the start of the window holds nothing of it.
    expect(selectLogFiles({ online, archived }, "100", "150")).toEqual(["/arch/1_2.arc"]);
  });

  it.each([
    ["nothing covers the window", { online: [], archived: [] }, "no redo log covers SCN 150 to 350"],
    [
      "the oldest log is too recent",
      { online, archived: [] },
      "the oldest available redo log of thread 1 (sequence 3) starts at SCN 200",
    ],
    [
      "a sequence is missing",
      { online: [online[1]], archived: [archived[1]] },
      "redo log sequence 3 of thread 1 is missing",
    ],
    [
      "one RAC thread is incomplete",
      { online, archived: [...archived, logFile(8, 180, 400, 2)] },
      "the oldest available redo log of thread 2",
    ],
  ])("reports a gap when %s", (_name, logs, message) => {
    expect(() => selectLogFiles(logs, "150", "350")).toThrow(LogMinerGapError);
    expect(() => selectLogFiles(logs, "150", "350")).toThrow(message);
  });

  it("orders the files by thread and sequence", () => {
    const logs = { online: [], archived: [logFile(9, 0, 500, 2), logFile(2, 100, 500), logFile(1, 0, 100)] };
    expect(selectLogFiles(logs, "50", "400")).toEqual(["/arch/1_1.arc", "/arch/1_2.arc", "/arch/2_9.arc"]);
  });
});

describe("checkMinable", () => {
  it("accepts the verified key types", () => {
    expect(() => checkMinable(plan(EMPLOYEES))).not.toThrow();
    expect(() => checkMinable(plan(ASSIGNMENTS))).not.toThrow();
  });

  it("refuses a key type it cannot recover from the redo log", () => {
    const meta = { columns: [{ name: "ID", dataType: "TIMESTAMP(6)" }], primaryKey: ["ID"] };
    expect(() => checkMinable(buildScanPlan(EMPLOYEES, meta))).toThrow(
      'HR.EMPLOYEES: key column "ID" is TIMESTAMP(6); CAPTURE_MODE=logminer supports key columns of type ' +
        "NUMBER, VARCHAR2, CHAR, DATE. Use CAPTURE_MODE=rowscn for this table.",
    );
  });

  it("refuses names LogMiner cannot address", () => {
    const meta = { columns: [{ name: "A.B", dataType: "NUMBER" }], primaryKey: ["A.B"] };
    expect(() => checkMinable(buildScanPlan(EMPLOYEES, meta))).toThrow('the name "A.B"');
  });
});

describe("buildMiningQuery", () => {
  it("selects the changes of the watched tables, with one slot per key column", () => {
    expect(buildMiningQuery([plan(EMPLOYEES), plan(ASSIGNMENTS)], "ORCLPDB1")).toBe(
      "SELECT TO_CHAR(NVL(COMMIT_SCN, SCN)), OPERATION_CODE, ROLLBACK, ROW_ID, SEG_OWNER, TABLE_NAME, " +
        "CASE WHEN SEG_OWNER = 'HR' AND TABLE_NAME = 'EMPLOYEES' THEN DBMS_LOGMNR.MINE_VALUE(UNDO_VALUE, 'HR.EMPLOYEES.ID') " +
        "WHEN SEG_OWNER = 'HR' AND TABLE_NAME = 'ASSIGNMENTS' THEN DBMS_LOGMNR.MINE_VALUE(UNDO_VALUE, 'HR.ASSIGNMENTS.DEPT') END, " +
        "CASE WHEN SEG_OWNER = 'HR' AND TABLE_NAME = 'ASSIGNMENTS' THEN LTRIM(DBMS_LOGMNR.MINE_VALUE(UNDO_VALUE, 'HR.ASSIGNMENTS.DAY')) END, " +
        "CASE WHEN SEG_OWNER = 'HR' AND TABLE_NAME = 'EMPLOYEES' THEN DBMS_LOGMNR.MINE_VALUE(REDO_VALUE, 'HR.EMPLOYEES.ID') " +
        "WHEN SEG_OWNER = 'HR' AND TABLE_NAME = 'ASSIGNMENTS' THEN DBMS_LOGMNR.MINE_VALUE(REDO_VALUE, 'HR.ASSIGNMENTS.DEPT') END, " +
        "CASE WHEN SEG_OWNER = 'HR' AND TABLE_NAME = 'ASSIGNMENTS' THEN LTRIM(DBMS_LOGMNR.MINE_VALUE(REDO_VALUE, 'HR.ASSIGNMENTS.DAY')) END, " +
        "CASE WHEN OPERATION_CODE = 9 THEN SQL_REDO END " +
        "FROM V$LOGMNR_CONTENTS WHERE OPERATION_CODE IN (1, 2, 3, 5, 9, 255) " +
        "AND ((SEG_OWNER = 'HR' AND TABLE_NAME = 'EMPLOYEES') OR (SEG_OWNER = 'HR' AND TABLE_NAME = 'ASSIGNMENTS')) " +
        "AND SRC_CON_NAME = 'ORCLPDB1'",
    );
  });

  it("asks for the commit time only when told to, as the last column", () => {
    const plain = buildMiningQuery([plan(EMPLOYEES)], "ORCLPDB1");
    expect(plain).not.toContain("COMMIT_TIMESTAMP");
    expect(buildMiningQuery([plan(EMPLOYEES)], "ORCLPDB1", false)).toBe(plain);
    const withTime = buildMiningQuery([plan(EMPLOYEES)], "ORCLPDB1", true);
    expect(withTime).toContain(`CASE WHEN OPERATION_CODE = 9 THEN SQL_REDO END, ${COMMIT_TIME_SQL} FROM V$LOGMNR_CONTENTS`);
    // The database's clock has no time zone: its offset from UTC is read in the same statement.
    expect(COMMIT_TIME_SQL).toContain("COMMIT_TIMESTAMP - ROUND((SYSDATE - CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS DATE)) * 96) / 96");
  });

  it("does not filter by container outside a multitenant root, and escapes quotes", () => {
    const odd = buildScanPlan({ schema: "O'B", table: "T", apiKey: "k" }, META.EMPLOYEES);
    const sql = buildMiningQuery([odd]);
    expect(sql).not.toContain("SRC_CON_NAME");
    expect(sql).toContain("SEG_OWNER = 'O''B' AND TABLE_NAME = 'T'");
    expect(sql).toContain("'O''B.T.ID'");
  });
});

describe("parseMiningRow", () => {
  it("names the columns of a row", () => {
    expect(parseMiningRow(["120", 3, 1, "AAA", "HR", "T", "1", null, "2", null], 2)).toEqual({
      commitScn: "120",
      operation: 3,
      rollback: true,
      rowId: "AAA",
      schema: "HR",
      table: "T",
      undo: ["1", null],
      redo: ["2", null],
      lobSql: null,
    });
  });

  it("reads the commit time column when the query has one, and normalizes it", () => {
    const row = ["120", 3, 0, "AAA", "HR", "T", "1", null, "1", null, null, "2026-03-05T10:20:30Z"];
    expect(parseMiningRow(row, 2).committedAt).toBe("2026-03-05T10:20:30.000Z");
    expect(parseMiningRow(row.slice(0, 11), 2).committedAt).toBeUndefined();
    expect(parseMiningRow([...row.slice(0, 11), null], 2).committedAt).toBeUndefined();
    expect(parseMiningRow([...row.slice(0, 11), "garbage"], 2).committedAt).toBeUndefined();
  });

  it("treats the all-A ROWID of a LOB table as no ROWID", () => {
    const row = ["120", 1, 0, "AAAAAAAAAAAAAAAAAA", "HR", "T", null, null, "7", null, null];
    expect(parseMiningRow(row, 2).rowId).toBeNull();
    expect(parseMiningRow(["120", 9, 0, "AAAAAAAAAAAAAAAAAA", "HR", "T", null, null, "select 1"], 1).lobSql).toBe("select 1");
  });
});

// ---------------------------------------------------------------------------
// runMining against a small model of a database and its redo log.

type Change = {
  commit: number;
  op: number;
  table: string;
  rowId?: string | null;
  undo?: Array<string | null>;
  redo?: Array<string | null>;
  rollback?: boolean;
  lobSql?: string;
  // COMMIT_TIMESTAMP as the database renders it (UTC text); null/absent when
  // the redo log does not say.
  at?: string | null;
};

class FakeOracle implements SourceDb {
  // table -> rowid -> [scn, ...columns]
  tables: Record<string, Map<string, Cell[]>> = { EMPLOYEES: new Map(), ASSIGNMENTS: new Map() };
  scans: string[] = [];
  fetches: string[][] = [];
  // Whether each read by ROWID asked for the ROWID back.
  rowIdReads: boolean[] = [];
  keyFetches: string[][][] = [];
  async databaseName(): Promise<string> {
    return "ORCLPDB1";
  }
  async describeTable(_schema: string, table: string): Promise<TableMeta> {
    return META[table];
  }
  async *scan(sql: string): AsyncIterable<Cell[]> {
    const table = /"HR"\."(\w+)"/.exec(sql)![1];
    this.scans.push(table);
    yield* [...this.tables[table].values()];
  }
  async consistent<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  async countRows(p: ScanPlan): Promise<number> {
    return this.tables[p.table].size;
  }
  async *scanKeys(p: ScanPlan): AsyncIterable<Cell[]> {
    // Rows are [scn, ...columns] and both test tables lead with their key.
    for (const row of this.tables[p.table].values()) yield [row[1]];
  }
  async fetchByRowIds(p: ScanPlan, rowIds: string[], withRowId = false): Promise<Cell[][]> {
    this.fetches.push(rowIds);
    this.rowIdReads.push(withRowId);
    return rowIds.flatMap((id) => {
      const row = this.tables[p.table].get(id);
      return row ? [withRowId ? [...row, id] : row] : [];
    });
  }
  async fetchByKeys(p: ScanPlan, keys: string[][]): Promise<Cell[][]> {
    this.keyFetches.push(keys);
    // Rows are [scn, ...columns] and both test tables lead with their key.
    return [...this.tables[p.table].values()].filter((row) =>
      keys.some((key) => key.every((value, i) => row[1 + i] === value)),
    );
  }
  async close(): Promise<void> {}
}

class FakeMiner implements LogMinerDb {
  container = "CDB$ROOT";
  logMode = "ARCHIVELOG";
  supplementalLogMin = "YES";
  scn = 1000;
  openTransaction: number | undefined;
  log: Change[] = [];
  logs: { online: LogFile[]; archived: LogFile[] } = { online: [logFile(1, 0, "open")], archived: [] };
  windows: Array<{ from: string; to: string; files: string[]; sql: string }> = [];
  failMine: Error | undefined;
  async containerName(): Promise<string> {
    return this.container;
  }
  async prerequisites() {
    return { logMode: this.logMode, supplementalLogMin: this.supplementalLogMin };
  }
  async currentScn(): Promise<string> {
    return String(this.scn);
  }
  async minOpenTransactionScn(): Promise<string | undefined> {
    return this.openTransaction === undefined ? undefined : String(this.openTransaction);
  }
  async logFiles() {
    return this.logs;
  }
  async *mine(files: string[], from: string, to: string, sql: string): AsyncIterable<MinedRow> {
    this.windows.push({ from, to, files, sql });
    if (this.failMine) throw this.failMine;
    // Like COMMITTED_DATA_ONLY: whole transactions, in commit order, for the
    // commits inside the window.
    for (const c of [...this.log].sort((a, b) => a.commit - b.commit)) {
      if (c.commit < Number(from) || c.commit > Number(to)) continue;
      yield [
        String(c.commit),
        c.op,
        c.rollback ? 1 : 0,
        c.rowId === undefined ? null : c.rowId,
        "HR",
        c.table,
        ...(c.undo ?? [null, null]),
        ...(c.redo ?? [null, null]),
        c.lobSql ?? null,
        // Like the database: the time column exists only if the query has it.
        ...(sql.includes("COMMIT_TIMESTAMP") ? [c.at ?? null] : []),
      ];
    }
  }
  async close(): Promise<void> {}
}

let dir: string;
let store: StateStore;
let db: FakeOracle;
let miner: FakeMiner;
let sent: string[];
let posted: WireRecord[];
let post: jest.Mock;
let log: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };
let clock: number;

const INSERT = 1;
const DELETE = 2;
const UPDATE = 3;
const DDL = 5;
const UNSUPPORTED = 255;
const LOB_LOCATOR = 9;
const NO_ROWID = "AAAAAAAAAAAAAAAAAA";

function options(overrides: Partial<MiningOptions> = {}): MiningOptions {
  return {
    database: "ORCLPDB1",
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    maxDeletePercent: 20,
    fullScanIntervalMs: 0,
    now: () => clock,
    retry: { maxAttempts: 1 },
    log,
    ...overrides,
  };
}

const TABLES = [EMPLOYEES, ASSIGNMENTS];
function cycle(overrides: Partial<MiningOptions> = {}, tables = TABLES) {
  return runMining({ db, miner, store, post }, tables, options(overrides));
}
// A change is delivered by the cycle after the one that observed its SCN.
async function deliver(overrides: Partial<MiningOptions> = {}) {
  miner.scn += 10;
  await cycle(overrides);
  miner.scn += 10;
  sent = [];
  return cycle(overrides);
}
const employee = (id: number, name: string, scn = miner.scn): Cell[] => [String(scn), String(id), name];
const employees = () => db.tables.EMPLOYEES;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-mining-"));
  store = new StateStore(dir);
  db = new FakeOracle();
  miner = new FakeMiner();
  sent = [];
  posted = [];
  post = jest.fn(async (_key: string, source: RecordSource, records: WireRecord[]) => {
    for (const r of records) sent.push(`${source.table} ${r.operation} ${r.key}`);
    posted.push(...records);
  });
  log = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  clock = 1_000_000;
  employees().set("R1", employee(1, "Ana", 900));
  employees().set("R2", employee(2, "Rui", 900));
  db.tables.ASSIGNMENTS.set("S1", ["900", "A-1", "2024-02-29T00:00:00", "x"]);
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("runMining", () => {
  it("starts with a snapshot of every table and takes its position first", async () => {
    miner.openTransaction = 950;
    const result = await cycle();
    expect(sent).toEqual([
      "EMPLOYEES upsert 1",
      "EMPLOYEES upsert 2",
      'ASSIGNMENTS upsert ["A-1","2024-02-29T00:00:00"]',
    ]);
    expect(result.tables.map((t) => [t.name, t.stats.mode, t.stats.sent])).toEqual([
      ["HR.EMPLOYEES", "full", 2],
      ["HR.ASSIGNMENTS", "full", 1],
    ]);
    // Mining will start below the transaction that was open during the scan.
    expect(store.getMining("ORCLPDB1")).toEqual({
      mineFrom: "950",
      commitScn: "1000",
      observedScn: "1000",
      observedMineFrom: "950",
    });
    expect(miner.windows).toEqual([]);
    expect(post.mock.calls[0][0]).toBe("rk_emp");
    expect(post.mock.calls[1][0]).toBe("rk_asg");
  });

  it("re-reads inserted and updated rows by ROWID and sends deletes by key", async () => {
    await cycle();
    employees().set("R3", employee(3, "Eva", 1005));
    employees().set("R1", employee(1, "Ana Maria", 1005));
    employees().delete("R2");
    db.tables.ASSIGNMENTS.delete("S1");
    miner.log.push(
      { commit: 1005, op: INSERT, table: "EMPLOYEES", rowId: "R3", redo: ["3", null] },
      { commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1" },
      { commit: 1005, op: DELETE, table: "EMPLOYEES", rowId: "R2", undo: ["2", null] },
      { commit: 1005, op: DELETE, table: "ASSIGNMENTS", rowId: "S1", undo: ["A-1", "2024-02-29T00:00:00"] },
    );

    // The cycle that first sees SCN 1010 only notes it.
    miner.scn = 1010;
    sent = [];
    await cycle();
    expect(sent).toEqual([]);

    miner.scn = 1020;
    const result = await cycle();
    expect(sent).toEqual([
      "EMPLOYEES upsert 3",
      "EMPLOYEES upsert 1",
      "EMPLOYEES delete 2",
      'ASSIGNMENTS delete ["A-1","2024-02-29T00:00:00"]',
    ]);
    expect(db.fetches).toEqual([["R3", "R1"]]);
    expect(db.scans).toEqual(["EMPLOYEES", "ASSIGNMENTS"]);
    expect(miner.windows).toHaveLength(1);
    expect(miner.windows[0]).toMatchObject({ from: "1000", to: "1010", files: ["/arch/1_1.arc"] });
    expect(miner.windows[0].sql).toContain("SRC_CON_NAME = 'ORCLPDB1'");
    expect(result).toMatchObject({ files: 1, from: "1000", to: "1010" });
    expect(result.tables[0].stats).toMatchObject({ mode: "incremental", sent: 2, deleted: 1, watermark: "1010" });
    expect(store.getMining("ORCLPDB1")).toEqual({
      mineFrom: "1010",
      commitScn: "1010",
      observedScn: "1020",
      observedMineFrom: "1020",
    });
  });

  it("does not filter by container when it is not mining from the root", async () => {
    miner.container = "ORCL";
    await cycle();
    miner.log.push({ commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1" });
    await deliver();
    expect(miner.windows[0].sql).not.toContain("SRC_CON_NAME");
  });

  it("skips a window that holds nothing new", async () => {
    await cycle();
    await cycle();
    expect(miner.windows).toEqual([]);
  });

  it("delivers a transaction that stayed open across cycles, once", async () => {
    await cycle();
    // Starts at 1003 and is still open while two cycles pass.
    miner.openTransaction = 1003;
    miner.log.push({ commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R2" });
    employees().set("R2", employee(2, "Rui Costa", 1005));
    await deliver();
    expect(sent).toEqual(["EMPLOYEES upsert 2"]);
    await deliver();
    expect(sent).toEqual([]);
    // Every window since keeps starting below the open transaction.
    expect(store.getMining("ORCLPDB1")).toMatchObject({ mineFrom: "1003", observedMineFrom: "1003" });

    // It commits at 1045, with changes written back at 1004.
    miner.openTransaction = undefined;
    employees().set("R9", employee(9, "Late", 1045));
    employees().delete("R1");
    miner.log.push(
      { commit: 1045, op: INSERT, table: "EMPLOYEES", rowId: "R9" },
      { commit: 1045, op: DELETE, table: "EMPLOYEES", rowId: "R1", undo: ["1", null] },
    );
    await deliver();
    expect(sent).toEqual(["EMPLOYEES upsert 9", "EMPLOYEES delete 1"]);
    expect(miner.windows.at(-1)).toMatchObject({ from: "1003" });

    // The windows after that overlap what was already delivered; nothing is
    // sent or even read again.
    db.fetches = [];
    await deliver();
    await deliver();
    expect(sent).toEqual([]);
    expect(db.fetches).toEqual([]);
    expect(store.getMining("ORCLPDB1")!.mineFrom).not.toBe("1003");
  });

  it("keeps the order of a delete and a re-insert of the same key", async () => {
    await cycle();
    // Row 2 is deleted and inserted again with the same values, at a new ROWID.
    employees().delete("R2");
    employees().set("R7", employee(2, "Rui", 1006));
    miner.log.push(
      { commit: 1005, op: DELETE, table: "EMPLOYEES", rowId: "R2", undo: ["2", null] },
      { commit: 1006, op: INSERT, table: "EMPLOYEES", rowId: "R7" },
    );
    await deliver();
    expect(sent).toEqual(["EMPLOYEES delete 2", "EMPLOYEES upsert 2"]);
  });

  it("replays a window without sending anything twice", async () => {
    await cycle();
    employees().delete("R2");
    employees().set("R7", employee(2, "Rui", 1006));
    employees().delete("R1");
    miner.log.push(
      { commit: 1005, op: DELETE, table: "EMPLOYEES", rowId: "R2", undo: ["2", null] },
      { commit: 1006, op: INSERT, table: "EMPLOYEES", rowId: "R7" },
      { commit: 1007, op: DELETE, table: "EMPLOYEES", rowId: "R1", undo: ["1", null] },
    );
    miner.scn = 1010;
    await cycle();

    // The API goes away after the first two requests of the window.
    miner.scn = 1020;
    sent = [];
    post.mockImplementationOnce(post.getMockImplementation()!);
    post.mockImplementationOnce(post.getMockImplementation()!);
    post.mockRejectedValueOnce(new Error("503"));
    await expect(cycle()).rejects.toThrow("503");
    expect(sent).toEqual(["EMPLOYEES delete 2", "EMPLOYEES upsert 2"]);
    expect(store.getMining("ORCLPDB1")).toMatchObject({ commitScn: "1000", observedScn: "1010" });

    // Same window again. The delete is older than the row now on record for
    // key 2, so it is not applied over it.
    sent = [];
    await cycle();
    expect(sent).toEqual(["EMPLOYEES delete 1"]);
  });

  it("recognises an UPDATE of the key and deletes the old key", async () => {
    await cycle();
    // 1 -> 5, in place.
    employees().set("R1", employee(5, "Ana", 1005));
    miner.log.push({ commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1", undo: ["1", null], redo: ["5", null] });
    await deliver();
    expect(sent).toEqual(["EMPLOYEES delete 1", "EMPLOYEES upsert 5"]);
  });

  it("does not delete a key that two rows swapped", async () => {
    await cycle();
    employees().set("R1", employee(2, "Ana", 1005));
    employees().set("R2", employee(1, "Rui", 1005));
    miner.log.push(
      { commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1", undo: ["1", null], redo: ["2", null] },
      { commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R2", undo: ["2", null], redo: ["1", null] },
    );
    await deliver();
    // Key 1 is deleted and re-created with Rui's values; key 2 is updated in
    // place — its "delete" is older than the row just read under that key.
    expect(sent).toEqual(["EMPLOYEES delete 1", "EMPLOYEES upsert 2", "EMPLOYEES upsert 1"]);
  });

  it("ignores key columns that an UPDATE set to the value they had", async () => {
    await cycle();
    employees().set("R1", employee(1, "Ana Maria", 1005));
    db.tables.ASSIGNMENTS.set("S1", ["1005", "A-1", "2024-02-29T00:00:00", "y"]);
    miner.log.push(
      { commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1", undo: ["1", null], redo: ["1", null] },
      // With primary-key supplemental logging the old key is always logged.
      { commit: 1005, op: UPDATE, table: "ASSIGNMENTS", rowId: "S1", undo: ["A-1", "2024-02-29T00:00:00"] },
    );
    await deliver();
    expect(sent).toEqual(["EMPLOYEES upsert 1", 'ASSIGNMENTS upsert ["A-1","2024-02-29T00:00:00"]']);
  });

  it("deletes the old composite key when the log holds all of it", async () => {
    await cycle();
    db.tables.ASSIGNMENTS.set("S1", ["1005", "B", "2024-02-29T00:00:00", "x"]);
    miner.log.push({
      commit: 1005,
      op: UPDATE,
      table: "ASSIGNMENTS",
      rowId: "S1",
      undo: ["A-1", "2024-02-29T00:00:00"],
      redo: ["B", null],
    });
    await deliver();
    expect(sent).toEqual([
      'ASSIGNMENTS delete ["A-1","2024-02-29T00:00:00"]',
      'ASSIGNMENTS upsert ["B","2024-02-29T00:00:00"]',
    ]);
  });

  it.each<[string, Change, string[]]>([
    [
      "a composite key changed and the log holds only part of the old one",
      { commit: 1005, op: UPDATE, table: "ASSIGNMENTS", rowId: "S1", undo: ["A-1", null], redo: ["B", null] },
      ['ASSIGNMENTS upsert ["B","2024-02-29T00:00:00"]', 'ASSIGNMENTS delete ["A-1","2024-02-29T00:00:00"]'],
    ],
    [
      "a DELETE whose key the log cannot give",
      { commit: 1005, op: DELETE, table: "ASSIGNMENTS", rowId: "S1" },
      ['ASSIGNMENTS upsert ["B","2024-02-29T00:00:00"]', 'ASSIGNMENTS delete ["A-1","2024-02-29T00:00:00"]'],
    ],
    [
      "DDL such as TRUNCATE",
      { commit: 1005, op: DDL, table: "ASSIGNMENTS", rowId: null },
      ['ASSIGNMENTS upsert ["B","2024-02-29T00:00:00"]', 'ASSIGNMENTS delete ["A-1","2024-02-29T00:00:00"]'],
    ],
    [
      "a change without a ROWID",
      { commit: 1005, op: UNSUPPORTED, table: "ASSIGNMENTS", rowId: null },
      ['ASSIGNMENTS upsert ["B","2024-02-29T00:00:00"]', 'ASSIGNMENTS delete ["A-1","2024-02-29T00:00:00"]'],
    ],
  ])("reads the table again after %s", async (_name, change, expected) => {
    await cycle();
    db.tables.ASSIGNMENTS.delete("S1");
    db.tables.ASSIGNMENTS.set("S2", ["1005", "B", "2024-02-29T00:00:00", "x"]);
    miner.log.push(change);
    db.scans = [];
    await deliver();
    expect(sent).toEqual(expected);
    expect(db.scans).toEqual(["ASSIGNMENTS"]);
    expect(log.warn).toHaveBeenCalledWith(
      'rootkey.oracle.logminer_resync: table=HR.ASSIGNMENTS reason="the redo log does not say which rows a change affected"',
    );
  });

  it("treats a change LogMiner could not decode as a row to read", async () => {
    await cycle();
    employees().set("R1", employee(1, "Ana Maria", 1005));
    miner.log.push({ commit: 1005, op: UNSUPPORTED, table: "EMPLOYEES", rowId: "R1" });
    await deliver();
    expect(sent).toEqual(["EMPLOYEES upsert 1"]);
  });

  it("settles a change undone by ROLLBACK TO SAVEPOINT by reading the row", async () => {
    await cycle();
    // DELETE of row 2, then undone: the inverse appears as an INSERT.
    miner.log.push(
      { commit: 1005, op: DELETE, table: "EMPLOYEES", rowId: "R2", undo: ["2", null] },
      { commit: 1005, op: INSERT, table: "EMPLOYEES", rowId: "R2", rollback: true },
      { commit: 1005, op: DELETE, table: "EMPLOYEES", rowId: null, rollback: true },
    );
    await deliver();
    expect(sent).toEqual(["EMPLOYEES delete 2", "EMPLOYEES upsert 2"]);
    expect(store.getHash(sourceId("ORCLPDB1", EMPLOYEES), "2")).toBeDefined();
  });

  it("ignores changes of tables it does not watch and rows that are gone", async () => {
    await cycle();
    miner.log.push(
      { commit: 1005, op: INSERT, table: "OTHER", rowId: "X1" },
      { commit: 1005, op: INSERT, table: "EMPLOYEES", rowId: "R8" },
      { commit: 1005, op: DELETE, table: "EMPLOYEES", rowId: "R8", undo: ["8", null] },
    );
    await deliver();
    expect(sent).toEqual([]);
  });

  it("reads rows and sends deletes a batch at a time", async () => {
    await cycle();
    for (let i = 10; i < 15; i++) {
      employees().set(`N${i}`, employee(i, `n${i}`, 1005));
      miner.log.push({ commit: 1005, op: INSERT, table: "EMPLOYEES", rowId: `N${i}` });
    }
    await deliver({ batchSize: 2 });
    expect(db.fetches).toEqual([["N10", "N11"], ["N12", "N13"], ["N14"]]);
    for (let i = 10; i < 15; i++) {
      employees().delete(`N${i}`);
      miner.log.push({ commit: 1025, op: DELETE, table: "EMPLOYEES", rowId: `N${i}`, undo: [String(i), null] });
    }
    post.mockClear();
    await deliver({ batchSize: 2 });
    expect(post.mock.calls.map((c) => c[2].length)).toEqual([2, 2, 1]);
  });

  it("snapshots a table added later, and skips the changes its snapshot already contains", async () => {
    await cycle({}, [EMPLOYEES]);
    employees().set("R1", employee(1, "Ana Maria", 1005));
    db.tables.ASSIGNMENTS.delete("S1");
    db.tables.ASSIGNMENTS.set("S2", ["1004", "B", "2024-02-29T00:00:00", "x"]);
    miner.log.push(
      { commit: 1004, op: INSERT, table: "ASSIGNMENTS", rowId: "S2" },
      { commit: 1004, op: DELETE, table: "ASSIGNMENTS", rowId: "S1", undo: ["A-1", "2024-02-29T00:00:00"] },
      { commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1" },
    );
    miner.scn = 1010;
    await cycle({}, [EMPLOYEES]);
    miner.scn = 1020;
    sent = [];
    db.fetches = [];
    await cycle();
    expect(sent).toEqual(['ASSIGNMENTS upsert ["B","2024-02-29T00:00:00"]', "EMPLOYEES upsert 1"]);
    expect(db.fetches).toEqual([["R1"]]);
  });

  it("runs the optional periodic full scan", async () => {
    await cycle({ fullScanIntervalMs: 60_000 });
    db.scans = [];
    await cycle({ fullScanIntervalMs: 60_000 });
    expect(db.scans).toEqual([]);
    clock += 60_000;
    employees().delete("R2");
    sent = [];
    const result = await cycle({ fullScanIntervalMs: 60_000 });
    expect(db.scans).toEqual(["EMPLOYEES", "ASSIGNMENTS"]);
    expect(sent).toEqual(["EMPLOYEES delete 2"]);
    expect(result.tables[0].stats.mode).toBe("full");
  });

  describe("gap in the redo log", () => {
    beforeEach(async () => {
      await cycle();
      // While the agent was down: an update, a delete, and the logs are gone.
      employees().set("R1", employee(1, "Ana Maria", 1500));
      employees().delete("R2");
      miner.scn = 2000;
      await cycle();
      miner.scn = 2010;
      sent = [];
      db.scans = [];
    });

    const expectResync = () => {
      expect(sent).toEqual(["EMPLOYEES upsert 1", "EMPLOYEES delete 2"]);
      expect(db.scans).toEqual(["EMPLOYEES", "ASSIGNMENTS"]);
      expect(store.getMining("ORCLPDB1")).toEqual({
        mineFrom: "2010",
        commitScn: "2010",
        observedScn: "2010",
        observedMineFrom: "2010",
      });
    };

    it("reads the tables again when the log files no longer cover the window", async () => {
      miner.logs = { online: [logFile(9, 1800, "open")], archived: [] };
      await cycle();
      expectResync();
      expect(miner.windows).toEqual([]);
      expect(log.error).toHaveBeenCalledWith(
        'rootkey.oracle.logminer_gap: from_scn=1000 to_scn=2000 reason="the oldest available redo log of ' +
          'thread 1 (sequence 9) starts at SCN 1800, after the position to resume from (1000)"',
      );
    });

    it("reads the tables again when LogMiner cannot open a file", async () => {
      miner.failMine = new LogMinerGapError("ORA-00308: cannot open archived log");
      await cycle();
      expectResync();

      // Mining then resumes from the position taken before the scan.
      miner.failMine = undefined;
      employees().set("R3", employee(3, "Eva", 2015));
      miner.log.push({ commit: 2015, op: INSERT, table: "EMPLOYEES", rowId: "R3" });
      miner.windows = [];
      await deliver();
      expect(sent).toEqual(["EMPLOYEES upsert 3"]);
      expect(miner.windows.at(-1)).toMatchObject({ from: "2010", to: "2020" });
    });

    it("holds mass deletions found by the resync back", async () => {
      for (let i = 100; i < 300; i++) employees().set(`B${i}`, employee(i, "bulk", 2005));
      miner.logs = { online: [logFile(9, 1990, "open")], archived: [] };
      await cycle();
      for (let i = 100; i < 300; i++) employees().delete(`B${i}`);
      miner.scn = 3000;
      await cycle();
      miner.scn = 3010;
      miner.logs = { online: [logFile(20, 2990, "open")], archived: [] };
      sent = [];
      await cycle();
      expect(sent).toEqual([]);
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining("rootkey.oracle.mass_delete_suspected"));
    });

    it("does not hide any other failure behind a resync", async () => {
      miner.failMine = new Error("ORA-03113: end-of-file on communication channel");
      await expect(cycle()).rejects.toThrow("ORA-03113");
      expect(db.scans).toEqual([]);
      expect(store.getMining("ORCLPDB1")).toMatchObject({ commitScn: "1000" });
    });
  });

  describe("prerequisites", () => {
    it.each([
      ["NOARCHIVELOG", "YES", "the database is in NOARCHIVELOG mode"],
      ["ARCHIVELOG", "NO", "minimal supplemental logging is off"],
    ])("refuses to start with %s / supplemental logging %s", async (logMode, supplemental, message) => {
      miner.logMode = logMode;
      miner.supplementalLogMin = supplemental;
      await expect(cycle()).rejects.toThrow(`CAPTURE_MODE=logminer cannot be used: ${message}`);
      expect(post).not.toHaveBeenCalled();
    });

    it("accepts supplemental logging that is on implicitly", async () => {
      miner.supplementalLogMin = "IMPLICIT";
      await cycle();
      expect(log.warn).not.toHaveBeenCalled();
    });

    it("can be told to start anyway, loudly", async () => {
      miner.logMode = "NOARCHIVELOG";
      miner.supplementalLogMin = "NO";
      await cycle({ skipPrerequisiteCheck: true });
      expect(sent).toHaveLength(3);
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("rootkey.oracle.logminer_prerequisites_unchecked"),
      );
    });

    it("refuses a table whose key it cannot mine before sending anything", async () => {
      const saved = META.EMPLOYEES;
      META.EMPLOYEES = { columns: [{ name: "ID", dataType: "RAW" }], primaryKey: ["ID"] };
      try {
        await expect(cycle()).rejects.toThrow('key column "ID" is RAW');
        expect(post).not.toHaveBeenCalled();
      } finally {
        META.EMPLOYEES = saved;
      }
    });
  });

  it("logs to the console by default", async () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {});
    miner.supplementalLogMin = "NO";
    await runMining({ db, miner, store, post }, TABLES, { ...options({ skipPrerequisiteCheck: true }), log: undefined });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("changes LogMiner reports without a ROWID (tables with LOB columns)", () => {
  const lobSql = (where: string): string =>
    `DECLARE \n loc_c CLOB; \nBEGIN\n select "NOTES" into loc_c from "HR"."EMPLOYEES"${where} for update;\n`;

  beforeEach(async () => {
    await cycle();
    sent = [];
  });

  it("reads an inserted row by the key in the redo data", async () => {
    employees().set("R3", employee(3, "Eva"));
    miner.log.push({ commit: miner.scn + 5, op: INSERT, table: "EMPLOYEES", rowId: NO_ROWID, redo: ["3", null] });
    await deliver();
    expect(sent).toEqual(["EMPLOYEES upsert 3"]);
    expect(db.keyFetches).toEqual([[["3"]]]);
    expect(db.fetches).toEqual([]);
    expect(db.scans).toEqual(["EMPLOYEES", "ASSIGNMENTS"]);
  });

  it("reads an updated row by its key, and marks the old key deleted when the key changed", async () => {
    employees().set("R1", employee(1, "Ana Maria"));
    miner.log.push({
      commit: miner.scn + 5,
      op: UPDATE,
      table: "EMPLOYEES",
      rowId: NO_ROWID,
      undo: ["1", null],
      redo: ["1", null],
    });
    await deliver();
    expect(sent).toEqual(["EMPLOYEES upsert 1"]);

    employees().set("R2", employee(20, "Rui"));
    miner.log.push({
      commit: miner.scn + 5,
      op: UPDATE,
      table: "EMPLOYEES",
      rowId: NO_ROWID,
      undo: ["2", null],
      redo: ["20", null],
    });
    await deliver();
    expect(sent.sort()).toEqual(["EMPLOYEES delete 2", "EMPLOYEES upsert 20"]);
    expect(db.scans).toEqual(["EMPLOYEES", "ASSIGNMENTS"]);
  });

  it("reads the table when an update carries neither ROWID nor key", async () => {
    employees().set("R1", employee(1, "Changed"));
    miner.log.push({ commit: miner.scn + 5, op: UPDATE, table: "EMPLOYEES", rowId: NO_ROWID });
    await deliver();
    expect(sent).toEqual(["EMPLOYEES upsert 1"]);
    expect(db.scans.filter((t) => t === "EMPLOYEES")).toHaveLength(2);
  });

  it("reads the row a LOB write names by key", async () => {
    employees().set("R1", employee(1, "long text"));
    miner.log.push({
      commit: miner.scn + 5,
      op: LOB_LOCATOR,
      table: "EMPLOYEES",
      rowId: NO_ROWID,
      lobSql: lobSql(` where "ID" = '1'`),
    });
    await deliver();
    expect(sent).toEqual(["EMPLOYEES upsert 1"]);
    expect(db.keyFetches).toEqual([[["1"]]]);
    expect(db.scans).toEqual(["EMPLOYEES", "ASSIGNMENTS"]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("reads the table when a LOB write does not name its row, and says how to avoid it", async () => {
    employees().set("R1", employee(1, "long text"));
    miner.log.push({ commit: miner.scn + 5, op: LOB_LOCATOR, table: "EMPLOYEES", rowId: NO_ROWID, lobSql: lobSql("") });
    await deliver();
    expect(sent).toEqual(["EMPLOYEES upsert 1"]);
    expect(db.scans.filter((t) => t === "EMPLOYEES")).toHaveLength(2);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("ALTER TABLE HR.EMPLOYEES ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS"),
    );
  });

  it("asks for LOB locator selections in the mining query", () => {
    const sql = buildMiningQuery([plan(EMPLOYEES)]);
    expect(sql).toContain("OPERATION_CODE IN (1, 2, 3, 5, 9, 255)");
    expect(sql).toContain("CASE WHEN OPERATION_CODE = 9 THEN SQL_REDO END");
  });
});

describe("source commit time (logminer mode)", () => {
  const on = { sendSourceCommittedAt: true };
  const A = "2026-03-05T10:20:30Z";
  const B = "2026-03-05T10:20:45Z";
  const C = "2026-03-05T10:20:50Z";
  const iso = (t: string): string => new Date(t).toISOString();
  // What an operation with no known commit time carries: when the agent saw it.
  const observed = (): string => new Date(clock).toISOString();
  const byKey = () => Object.fromEntries(posted.map((r) => [`${r.operation} ${r.key}`, r.sourceCommittedAt]));
  // The snapshot of the first cycle is not what is being tested.
  const snapshot = async (overrides: Partial<MiningOptions> = {}) => {
    await cycle(overrides);
    posted = [];
  };

  describe("Happy Path", () => {
    it("sends the commit time of the transaction behind each insert, update and delete", async () => {
      await snapshot(on);
      employees().set("R3", employee(3, "Eva", 1005));
      employees().set("R1", employee(1, "Ana Maria", 1005));
      employees().delete("R2");
      miner.log.push(
        { commit: 1005, op: INSERT, table: "EMPLOYEES", rowId: "R3", redo: ["3", null], at: A },
        { commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: B },
        { commit: 1006, op: DELETE, table: "EMPLOYEES", rowId: "R2", undo: ["2", null], at: C },
      );
      await deliver(on);
      expect(byKey()).toEqual({
        "upsert 3": iso(A),
        "upsert 1": iso(B),
        "delete 2": iso(C),
      });
      // ROOTKey is sent what it was always sent; only the field is new.
      expect(posted[0]).toMatchObject({ operation: "upsert", key: "3", data: { ID: 3, NAME: "Eva" } });
    });

    it("uses the time of the last change that touched a row", async () => {
      await snapshot(on);
      employees().set("R1", employee(1, "Ana 3", 1007));
      miner.log.push(
        { commit: 1004, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: A },
        { commit: 1007, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: C },
      );
      await deliver(on);
      expect(byKey()).toEqual({ "upsert 1": iso(C) });
    });

    it("gives the old key's delete and the new key's row the time of the key change", async () => {
      await snapshot(on);
      employees().delete("R1");
      employees().set("R9", employee(9, "Ana", 1005));
      miner.log.push({ commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R9", undo: ["1", null], redo: ["9", null], at: B });
      await deliver(on);
      expect(byKey()).toEqual({ "delete 1": iso(B), "upsert 9": iso(B) });
    });

    it("matches a row read by key (a LOB table: no ROWID) to its change", async () => {
      await snapshot(on);
      employees().set("R3", employee(3, "Eva", 1005));
      miner.log.push({ commit: 1005, op: INSERT, table: "EMPLOYEES", rowId: NO_ROWID, redo: ["3", null], at: A });
      await deliver(on);
      expect(db.keyFetches).toEqual([[["3"]]]);
      expect(byKey()).toEqual({ "upsert 3": iso(A) });
    });

    it("asks the database for the time, and for the ROWID that lets it be matched", async () => {
      await snapshot(on);
      miner.log.push({ commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: A });
      await deliver(on);
      expect(miner.windows[0].sql).toContain(COMMIT_TIME_SQL);
      expect(db.rowIdReads).toEqual([true]);
    });
  });

  describe("Error Scenarios", () => {
    it("sends no time, and asks for none, while the setting is off", async () => {
      await snapshot();
      employees().set("R1", employee(1, "Ana Maria", 1005));
      miner.log.push(
        { commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: A },
        { commit: 1006, op: DELETE, table: "EMPLOYEES", rowId: "R2", undo: ["2", null], at: B },
      );
      employees().delete("R2");
      await deliver();
      expect(sent).toEqual(["EMPLOYEES upsert 1", "EMPLOYEES delete 2"]);
      expect(posted.every((r) => !("sourceCommittedAt" in r))).toBe(true);
      expect(miner.windows[0].sql).not.toContain("COMMIT_TIMESTAMP");
      expect(db.rowIdReads).toEqual([false]);
    });

    it("delivers a change the redo log gives no time for, with the time it saw it", async () => {
      await snapshot(on);
      employees().set("R1", employee(1, "Ana Maria", 1005));
      miner.log.push({ commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: null });
      await deliver(on);
      expect(sent).toEqual(["EMPLOYEES upsert 1"]);
      expect(posted[0].sourceCommittedAt).toBe(observed());
    });

    it("replaces a time it cannot read with the time it saw the change", async () => {
      await snapshot(on);
      employees().set("R1", employee(1, "Ana Maria", 1005));
      miner.log.push({ commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: "not a date" });
      await deliver(on);
      expect(sent).toEqual(["EMPLOYEES upsert 1"]);
      expect(posted[0].sourceCommittedAt).toBe(observed());
    });
  });

  describe("Edge Cases", () => {
    it("takes the time of the last change even when that one has none", async () => {
      await snapshot(on);
      employees().set("R1", employee(1, "Ana 3", 1007));
      miner.log.push(
        { commit: 1004, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: A },
        { commit: 1007, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: null },
      );
      await deliver(on);
      // The older time would describe a version the row no longer has.
      expect(posted[0].sourceCommittedAt).toBe(observed());
    });

    it("gives a row found by the full scan the time it saw it: rowscn has none", async () => {
      await cycle(on);
      expect(posted.length).toBeGreaterThan(0);
      expect(posted.every((r) => r.sourceCommittedAt === observed())).toBe(true);
    });

    it("gives a delete found by elimination the time it saw it missing", async () => {
      await snapshot(on);
      employees().delete("R2");
      miner.log.push({ commit: 1005, op: DDL, table: "EMPLOYEES", rowId: null, at: A });
      await deliver(on);
      expect(byKey()).toEqual({ "delete 2": observed() });
    });

    it("leaves the time out of the hash and out of the dedup", async () => {
      await snapshot(on);
      employees().set("R1", employee(1, "Ana Maria", 1005));
      miner.log.push({ commit: 1005, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: A });
      await deliver(on);
      expect(posted).toHaveLength(1);
      expect(posted[0].sourceCommittedAt).toBe(iso(A));
      // The hash is over the column values only.
      const record = posted[0] as SourceRecord;
      expect(record.hash).toBe(hashData(record.data));

      // The same values committed again, at another time: ROOTKey already
      // holds this version, so nothing is sent for it.
      posted = [];
      miner.log.push({ commit: 1015, op: UPDATE, table: "EMPLOYEES", rowId: "R1", at: C });
      miner.scn = 1030;
      await cycle(on);
      miner.scn = 1040;
      await cycle(on);
      expect(posted).toEqual([]);
    });
  });
});
