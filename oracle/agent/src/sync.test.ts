import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FatalError, PermanentError } from "./errors";
import type { SourceDb } from "./oracle";
import type { RecordSource } from "./rootkey";
import type { Cell, SourceRecord, TableMeta } from "./schema";
import { StateStore } from "./state";
import { sourceId, syncTable, SyncOptions } from "./sync";

const TABLE = { schema: "HR", table: "EMPLOYEES" };
const META: TableMeta = {
  columns: [
    { name: "ID", dataType: "NUMBER" },
    { name: "NAME", dataType: "VARCHAR2" },
  ],
  primaryKey: ["ID"],
};

// A stand-in for the database: rows are [scn, id, name] and scan() applies the
// same `ORA_ROWSCN > :scn` filter the real query does.
class FakeDb implements SourceDb {
  rows: Cell[][] = [];
  meta: TableMeta = META;
  scans: string[] = [];
  async databaseName(): Promise<string> {
    return "ORCLPDB1";
  }
  async describeTable(): Promise<TableMeta> {
    return this.meta;
  }
  async *scan(_sql: string, fromScn: string): AsyncIterable<Cell[]> {
    this.scans.push(fromScn);
    for (const row of this.rows) {
      if (BigInt(row[0] as string) > BigInt(fromScn)) yield row;
    }
  }
  async close(): Promise<void> {}
}

let dir: string;
let store: StateStore;
let db: FakeDb;
let posted: Array<{ source: RecordSource; records: SourceRecord[] }>;
let post: jest.Mock;
let clock: number;
let log: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };

function options(overrides: Partial<SyncOptions> = {}): SyncOptions {
  return {
    database: "ORCLPDB1",
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    fullScanIntervalMs: 0,
    now: () => clock,
    retry: { maxAttempts: 2, initialDelayMs: 1 },
    log,
    ...overrides,
  };
}

function sync(overrides: Partial<SyncOptions> = {}) {
  return syncTable({ db, store, post }, TABLE, options(overrides));
}

const keys = () => posted.flatMap((p) => p.records.map((r) => r.key));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-sync-"));
  store = new StateStore(dir);
  db = new FakeDb();
  posted = [];
  post = jest.fn(async (source: RecordSource, records: SourceRecord[]) => {
    posted.push({ source, records });
  });
  clock = 1_000_000;
  log = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("syncTable", () => {
  it("sends every row on the first run and records the watermark", async () => {
    db.rows = [
      ["100", "1", "Ana"],
      ["120", "2", "Rui"],
    ];
    const stats = await sync();

    expect(stats).toEqual({
      mode: "full",
      scanned: 2,
      sent: 2,
      unchanged: 0,
      deadLettered: 0,
      watermark: "120",
    });
    expect(db.scans).toEqual(["0"]);
    expect(posted).toHaveLength(1);
    expect(posted[0].source).toEqual({
      type: "oracle",
      database: "ORCLPDB1",
      schema: "HR",
      table: "EMPLOYEES",
      keyColumns: ["ID"],
    });
    expect(posted[0].records.map((r) => r.data)).toEqual([
      { ID: 1, NAME: "Ana" },
      { ID: 2, NAME: "Rui" },
    ]);
    expect(store.getTable(sourceId("ORCLPDB1", TABLE))).toEqual({
      watermark: "120",
      lastFullScanAt: clock,
    });
  });

  it("scans incrementally from the watermark and sends only changed rows", async () => {
    db.rows = [
      ["100", "1", "Ana"],
      ["120", "2", "Rui"],
    ];
    await sync();
    posted = [];

    // Row 1 is updated. Row 2 sits in the same block, so Oracle reports the new
    // SCN for it too although it did not change.
    db.rows = [
      ["150", "1", "Ana Maria"],
      ["150", "2", "Rui"],
    ];
    const stats = await sync();

    expect(db.scans).toEqual(["0", "120"]);
    expect(stats).toMatchObject({ mode: "incremental", scanned: 2, sent: 1, unchanged: 1, watermark: "150" });
    expect(posted[0].records).toHaveLength(1);
    expect(posted[0].records[0]).toMatchObject({ key: "1", scn: "150", data: { ID: 1, NAME: "Ana Maria" } });
  });

  it("keeps the watermark when an incremental scan finds nothing", async () => {
    db.rows = [["100", "1", "Ana"]];
    await sync();
    const stats = await sync();
    expect(stats).toMatchObject({ mode: "incremental", scanned: 0, sent: 0, watermark: "100" });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("handles an empty table", async () => {
    const stats = await sync();
    expect(stats).toMatchObject({ mode: "full", scanned: 0, watermark: "0" });
    expect(post).not.toHaveBeenCalled();
  });

  it("splits rows into batches of batchSize", async () => {
    db.rows = [1, 2, 3, 4, 5].map((i) => [String(100 + i), String(i), `n${i}`]);
    await sync({ batchSize: 2 });
    expect(posted.map((p) => p.records.length)).toEqual([2, 2, 1]);
  });

  it("caps a batch by size as well as by count", async () => {
    const big = "x".repeat(1_000_000);
    db.rows = [1, 2, 3, 4, 5, 6].map((i) => [String(100 + i), String(i), big]);
    await sync();
    // 6 rows of ~1 MB against a 4 MiB request cap.
    expect(posted.map((p) => p.records.length)).toEqual([4, 2]);
  });

  it("runs a full scan when the interval has elapsed, without re-sending unchanged rows", async () => {
    db.rows = [
      ["100", "1", "Ana"],
      ["120", "2", "Rui"],
    ];
    await sync({ fullScanIntervalMs: 60_000 });
    posted = [];

    clock += 30_000;
    expect((await sync({ fullScanIntervalMs: 60_000 })).mode).toBe("incremental");

    // The database was restored to an earlier point in time: SCNs went
    // backwards and row 2 changed below the old watermark. Only a full scan
    // can see that.
    db.rows = [
      ["50", "1", "Ana"],
      ["60", "2", "Rui Costa"],
    ];
    expect((await sync({ fullScanIntervalMs: 60_000 })).sent).toBe(0);

    clock += 30_000;
    const stats = await sync({ fullScanIntervalMs: 60_000 });
    expect(stats).toMatchObject({ mode: "full", scanned: 2, sent: 1, unchanged: 1, watermark: "60" });
    expect(keys()).toEqual(["2"]);
    expect(store.getTable(sourceId("ORCLPDB1", TABLE)).lastFullScanAt).toBe(clock);
  });

  it("retries transient failures", async () => {
    db.rows = [["100", "1", "Ana"]];
    post.mockRejectedValueOnce(new Error("503"));
    const stats = await sync();
    expect(post).toHaveBeenCalledTimes(2);
    expect(stats.sent).toBe(1);
  });

  it("leaves the watermark alone when the API stays down, then resumes without duplicates", async () => {
    db.rows = [1, 2, 3].map((i) => [String(100 + i), String(i), `n${i}`]);
    // First batch is accepted, the second one fails for good.
    post
      .mockImplementationOnce(async (source, records) => void posted.push({ source, records }))
      .mockRejectedValue(new Error("503"));
    await expect(sync({ batchSize: 2 })).rejects.toThrow("503");
    expect(store.getTable(sourceId("ORCLPDB1", TABLE)).watermark).toBeUndefined();
    expect(keys()).toEqual(["1", "2"]);

    post.mockImplementation(async (source, records) => void posted.push({ source, records }));
    posted = [];
    const stats = await sync({ batchSize: 2 });
    expect(stats).toMatchObject({ mode: "full", scanned: 3, sent: 1, unchanged: 2, watermark: "103" });
    expect(keys()).toEqual(["3"]);
  });

  it("propagates FatalError without dead-lettering anything", async () => {
    db.rows = [["100", "1", "Ana"]];
    post.mockRejectedValue(new FatalError("401"));
    await expect(sync()).rejects.toThrow(FatalError);
    expect(post).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(dir, "dead-letter.jsonl"))).toBe(false);
  });

  it("isolates the one record the API rejects and delivers the rest", async () => {
    db.rows = [1, 2, 3, 4, 5].map((i) => [String(100 + i), String(i), `n${i}`]);
    post.mockImplementation(async (source: RecordSource, records: SourceRecord[]) => {
      if (records.some((r) => r.key === "4")) throw new PermanentError("422 bad record");
      posted.push({ source, records });
    });
    const stats = await sync();

    expect(stats).toMatchObject({ scanned: 5, sent: 4, deadLettered: 1, watermark: "105" });
    expect(keys().sort()).toEqual(["1", "2", "3", "5"]);
    const dead = fs.readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8").trim().split("\n");
    expect(dead).toHaveLength(1);
    expect(JSON.parse(dead[0])).toMatchObject({
      source: "HR.EMPLOYEES",
      key: "4",
      scn: "104",
      reason: "422 bad record",
      timestamp: new Date(clock).toISOString(),
    });
    expect(dead[0]).not.toContain("n4");
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("rootkey.record.dead_letter"));

    // Not remembered as delivered: offered again on the next full scan.
    expect(store.getHash(sourceId("ORCLPDB1", TABLE), "4")).toBeUndefined();
  });

  it("dead-letters a record above maxRecordBytes without calling the API for it", async () => {
    db.rows = [
      ["100", "1", "x".repeat(5000)],
      ["101", "2", "ok"],
    ];
    const stats = await sync({ maxRecordBytes: 2048 });
    expect(stats).toMatchObject({ sent: 1, deadLettered: 1 });
    expect(keys()).toEqual(["2"]);
    const dead = JSON.parse(fs.readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8"));
    expect(dead.reason).toMatch(/above MAX_RECORD_BYTES=2048/);
  });

  it("warns about skipped columns on full scans only", async () => {
    db.meta = { ...META, columns: [...META.columns, { name: "DOC", dataType: "XMLTYPE" }] };
    db.rows = [["100", "1", "Ana"]];
    await sync();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      'rootkey.oracle.column_skipped: table=HR.EMPLOYEES column="DOC" type="XMLTYPE"',
    );
    await sync();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("fails before scanning when the table has no usable key", async () => {
    db.meta = { ...META, primaryKey: [] };
    await expect(sync()).rejects.toThrow("no PRIMARY KEY constraint found");
    expect(db.scans).toEqual([]);
  });

  it("keeps state of same-named tables in different databases apart", async () => {
    db.rows = [["100", "1", "Ana"]];
    await sync({ database: "A" });
    const stats = await sync({ database: "B" });
    expect(stats).toMatchObject({ mode: "full", sent: 1 });
  });

  it("logs to the console by default", async () => {
    const spy = jest.spyOn(console, "warn").mockImplementation(() => {});
    db.meta = { ...META, columns: [...META.columns, { name: "DOC", dataType: "XMLTYPE" }] };
    await syncTable({ db, store, post }, TABLE, { ...options(), log: undefined });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
