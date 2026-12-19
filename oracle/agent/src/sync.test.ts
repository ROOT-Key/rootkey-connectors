import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FatalError, PermanentError } from "./errors";
import type { SourceDb } from "./oracle";
import type { RecordSource } from "./rootkey";
import type { Cell, TableMeta, SourceRecord, WireRecord } from "./schema";
import { StateStore } from "./state";
import { openTableSession, sourceId, syncTable, SyncOptions } from "./sync";

const TABLE = { schema: "HR", table: "EMPLOYEES", apiKey: "rk_conn_employees" };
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
  // The row count and the keys, as the real database answers them: of the rows
  // that exist now (this fake has one table, rows are [scn, id, name]).
  counts = 0;
  keyScans = 0;
  failCount: Error | undefined;
  consistentRuns = 0;
  async consistent<T>(fn: () => Promise<T>): Promise<T> {
    this.consistentRuns++;
    return fn();
  }
  async countRows(): Promise<number> {
    this.counts++;
    if (this.failCount) throw this.failCount;
    return this.rows.length;
  }
  async *scanKeys(): AsyncIterable<Cell[]> {
    this.keyScans++;
    for (const row of this.rows) yield [row[1]];
  }
  async fetchByRowIds(): Promise<Cell[][]> {
    return [];
  }
  async fetchByKeys(): Promise<Cell[][]> {
    return [];
  }
  async close(): Promise<void> {}
}

let dir: string;
let store: StateStore;
let db: FakeDb;
let posted: Array<{ apiKey: string; source: RecordSource; records: WireRecord[] }>;
let post: jest.Mock;
let clock: number;
let log: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };

function options(overrides: Partial<SyncOptions> = {}): SyncOptions {
  return {
    database: "ORCLPDB1",
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    maxDeletePercent: 20,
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
const deletes = () =>
  posted.flatMap((p) => p.records.filter((r) => r.operation === "delete").map((r) => r.key));
const record = async (apiKey: string, source: RecordSource, records: WireRecord[]) =>
  void posted.push({ apiKey, source, records });
const rows = (ids: number[], scn = 100): Cell[][] => ids.map((i) => [String(scn + i), String(i), `n${i}`]);
const data = (i: number) => (posted[i].records[0] as { data: unknown }).data;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-sync-"));
  store = new StateStore(dir);
  db = new FakeDb();
  posted = [];
  post = jest.fn(record);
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
      deleted: 0,
      deadLettered: 0,
      watermark: "120",
    });
    expect(posted[0].apiKey).toBe("rk_conn_employees");
    expect(db.scans).toEqual(["0"]);
    expect(posted).toHaveLength(1);
    expect(posted[0].source).toEqual({
      type: "oracle",
      database: "ORCLPDB1",
      schema: "HR",
      table: "EMPLOYEES",
      keyColumns: ["ID"],
    });
    expect(posted[0].records).toMatchObject([
      { operation: "upsert", key: "1", data: { ID: 1, NAME: "Ana" } },
      { operation: "upsert", key: "2", data: { ID: 2, NAME: "Rui" } },
    ]);
    expect(store.getTable(sourceId("ORCLPDB1", TABLE))).toEqual({
      watermark: "120",
      lastFullScanAt: clock,
      scanGeneration: 1,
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
    const big = "x".repeat(60_000);
    db.rows = Array.from({ length: 100 }, (_, i) => [String(100 + i), String(i), big]);
    await sync();
    // 100 rows of ~60 KB against a 4 MiB request cap.
    expect(posted.map((p) => p.records.length)).toEqual([69, 31]);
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
      .mockImplementationOnce(record)
      .mockRejectedValue(new Error("503"));
    await expect(sync({ batchSize: 2 })).rejects.toThrow("503");
    expect(store.getTable(sourceId("ORCLPDB1", TABLE)).watermark).toBeUndefined();
    expect(keys()).toEqual(["1", "2"]);

    post.mockImplementation(record);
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
    post.mockImplementation(async (apiKey: string, source: RecordSource, records: WireRecord[]) => {
      if (records.some((r) => r.key === "4")) throw new PermanentError("422 bad record");
      posted.push({ apiKey, source, records });
    });
    const stats = await sync();

    expect(stats).toMatchObject({ scanned: 5, sent: 4, deadLettered: 1, watermark: "105" });
    expect(keys().sort()).toEqual(["1", "2", "3", "5"]);
    const dead = fs.readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8").trim().split("\n");
    expect(dead).toHaveLength(1);
    expect(JSON.parse(dead[0])).toMatchObject({
      source: "HR.EMPLOYEES",
      key: "4",
      operation: "upsert",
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
      'rootkey.oracle.column_skipped: table=HR.EMPLOYEES column="DOC" type="XMLTYPE" reason=unsupported_type',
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
  it("dead-letters a row with a value above the 64 KB the API stores, without calling the API", async () => {
    db.rows = [
      ["100", "1", "x".repeat(65_537)],
      ["101", "2", "x".repeat(65_536)],
    ];
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 1, deadLettered: 1 });
    expect(keys()).toEqual(["2"]);
    const dead = JSON.parse(fs.readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8"));
    expect(dead.reason).toBe('column "NAME" holds more than 65536 bytes, the most the API stores in one value');
  });

  it("never sends a column whose name the API reserves, and says so on full scans", async () => {
    db.meta = { ...META, columns: [...META.columns, { name: "__V", dataType: "NUMBER" }] };
    db.rows = [["100", "1", "Ana"]];
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 1, deadLettered: 0 });
    expect(Object.keys((posted[0].records[0] as SourceRecord).data)).toEqual(["ID", "NAME"]);
    expect(log.warn).toHaveBeenCalledWith(
      'rootkey.oracle.column_skipped: table=HR.EMPLOYEES column="__V" type="NUMBER" reason=reserved_name',
    );
  });

  it("splits a batch the API answers 413 to, and delivers every record", async () => {
    db.rows = Array.from({ length: 8 }, (_, i) => ["100", String(i + 1), "x".repeat(1000)]);
    const sizes: number[] = [];
    post.mockImplementation(async (apiKey: string, source: RecordSource, records: WireRecord[]) => {
      sizes.push(records.length);
      if (JSON.stringify(records).length > 2500) {
        throw new PermanentError("ROOTKey API rejected the records with 413 from /records: request_too_large");
      }
      posted.push({ apiKey, source, records });
    });
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 8, deadLettered: 0 });
    expect(keys()).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(sizes).toEqual([8, 4, 2, 2, 4, 2, 2]);
    expect(fs.existsSync(path.join(dir, "dead-letter.jsonl"))).toBe(false);
  });

});

describe("deletes (rowscn mode)", () => {
  const full = { fullScanIntervalMs: 60_000 };
  const nextFullScan = () => {
    clock += 60_000;
    posted = [];
    return sync(full);
  };
  const id = sourceId("ORCLPDB1", TABLE);

  it("marks a row deleted once a full scan no longer finds it, and sends it once", async () => {
    db.rows = rows([1, 2, 3]);
    await sync(full);
    posted = [];

    // Not found by an incremental scan: there is no row to carry an
    // ORA_ROWSCN. Without the delete check the full scan is what finds it.
    db.rows = rows([1, 3]);
    clock += 1000;
    const stats = await nextFullScan();
    expect(stats).toMatchObject({ mode: "full", scanned: 2, unchanged: 2, sent: 0, deleted: 1 });
    expect(posted[0].records).toEqual([{ operation: "delete", key: "2", scn: "103" }]);
    expect(store.getHash(id, "2")).toBeUndefined();

    // Sent once.
    expect(await nextFullScan()).toMatchObject({ deleted: 0 });
    expect(posted).toEqual([]);
  });

  it("sends a row again when its key comes back after a delete", async () => {
    db.rows = rows([1, 2]);
    await sync(full);
    db.rows = rows([1]);
    await nextFullScan();
    expect(deletes()).toEqual(["2"]);

    // Same key, same values: without the delete on record the hash would say
    // "unchanged" and ROOTKey would keep showing the row as deleted.
    db.rows = [...rows([1]), ["150", "2", "n2"]];
    clock += 1000;
    posted = [];
    expect(await sync(full)).toMatchObject({ mode: "incremental", sent: 1 });
    expect(posted[0].records[0]).toMatchObject({ operation: "upsert", key: "2" });
  });

  it("sends deletes in batches, after the upserts of the same scan", async () => {
    db.rows = rows([1, 2, 3, 4, 5, 6]);
    await sync({ ...full, batchSize: 2 });
    db.rows = [["200", "1", "changed"]];
    clock += 60_000;
    posted = [];
    const stats = await sync({ ...full, batchSize: 2, maxDeletePercent: 100 });
    expect(stats).toMatchObject({ sent: 1, deleted: 5 });
    expect(posted.map((p) => p.records.map((r) => `${r.operation} ${r.key}`))).toEqual([
      ["upsert 1"],
      ["delete 2", "delete 3"],
      ["delete 4", "delete 5"],
      ["delete 6"],
    ]);
  });

  it("never deletes anything when the full scan fails half-way", async () => {
    db.rows = rows([1, 2, 3]);
    await sync(full);
    db.rows = rows([1]);
    db.scan = async function* (): AsyncIterable<Cell[]> {
      yield ["101", "1", "n1"];
      throw new Error("ORA-03113: end-of-file on communication channel");
    };
    clock += 60_000;
    posted = [];
    await expect(sync(full)).rejects.toThrow("ORA-03113");
    expect(posted).toEqual([]);

    // The retry is a new scan: the row the aborted one stamped does not count
    // as seen. Row 1 is gone by now as well.
    db.scan = FakeDb.prototype.scan;
    db.rows = rows([3]);
    posted = [];
    expect(await sync(full)).toMatchObject({ mode: "full", deleted: 2 });
    expect(deletes()).toEqual(["1", "2"]);
  });

  it("holds deletions back when a large share of the table is missing", async () => {
    db.rows = rows(Array.from({ length: 100 }, (_, i) => i + 1));
    await sync(full);
    db.rows = db.rows.slice(0, 79);

    const stats = await nextFullScan();
    expect(stats).toMatchObject({ mode: "full", deleted: 0 });
    expect(posted).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(
      "rootkey.oracle.mass_delete_suspected: table=HR.EMPLOYEES missing=21 known=100 " +
        "max_delete_percent=20 — no deletion was sent",
    );
    // The scan itself completed.
    expect(store.getTable(id).lastFullScanAt).toBe(clock);

    // Confirmed by the operator.
    clock += 60_000;
    expect(await sync({ ...full, maxDeletePercent: 100 })).toMatchObject({ deleted: 21 });
  });

  it("lets exactly the configured share through, and any share of a small table", async () => {
    db.rows = rows(Array.from({ length: 100 }, (_, i) => i + 1));
    await sync(full);
    db.rows = db.rows.slice(0, 80);
    expect(await nextFullScan()).toMatchObject({ deleted: 20 });

    // 80 known rows: too few for a percentage to mean anything.
    db.rows = [];
    expect(await nextFullScan()).toMatchObject({ deleted: 80 });
    expect(log.error).not.toHaveBeenCalled();
  });

  it("does not take a row it could not deliver for a deleted one", async () => {
    db.rows = [
      ["101", "1", "n1"],
      ["102", "2", "n2"],
    ];
    await sync(full);
    // Row 2 grows beyond the record limit: it is dead-lettered, but it exists.
    db.rows = [
      ["101", "1", "n1"],
      ["150", "2", "x".repeat(5000)],
    ];
    clock += 60_000;
    posted = [];
    const stats = await sync({ ...full, maxRecordBytes: 2048 });
    expect(stats).toMatchObject({ deadLettered: 1, deleted: 0 });
    expect(posted).toEqual([]);
  });

  it("dead-letters a delete the API refuses and moves on", async () => {
    db.rows = rows([1, 2, 3]);
    await sync(full);
    db.rows = rows([1]);
    post.mockImplementation(async (apiKey: string, source: RecordSource, records: WireRecord[]) => {
      if (records.some((r) => r.key === "2")) throw new PermanentError("400 invalid_connector_request");
      posted.push({ apiKey, source, records });
    });
    const stats = await nextFullScan();
    expect(stats).toMatchObject({ deleted: 1, deadLettered: 1 });
    expect(deletes()).toEqual(["3"]);
    const dead = JSON.parse(fs.readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8"));
    expect(dead).toMatchObject({ key: "2", operation: "delete" });
    expect(dead.hash).toBeUndefined();
  });

  it("does not need a full scan to find a delete", async () => {
    db.rows = rows([1, 2]);
    await sync();
    db.rows = rows([1]);
    clock += 10 * 86_400_000;
    posted = [];
    expect(await sync()).toMatchObject({ mode: "incremental", deleted: 1 });
    expect(posted[0].records).toEqual([{ operation: "delete", key: "2", scn: "102" }]);
  });
});

describe("delete check (rowscn mode)", () => {
  const id = sourceId("ORCLPDB1", TABLE);

  describe("Happy Path", () => {
    it("finds a delete in the next cycle by comparing counts, then reading only the keys", async () => {
      db.rows = rows([1, 2, 3]);
      await sync();
      posted = [];
      db.rows = rows([1, 3]);
      const stats = await sync();
      expect(stats).toMatchObject({ mode: "incremental", scanned: 0, deleted: 1 });
      expect(deletes()).toEqual(["2"]);
      expect(db.keyScans).toBe(1);
      expect(store.getHash(id, "2")).toBeUndefined();
      // The next cycle finds nothing new.
      posted = [];
      await sync();
      expect(posted).toEqual([]);
      expect(db.keyScans).toBe(1);
    });

    it("finds a delete that happens in the same window as an insert", async () => {
      // Row 4 arrives, row 2 goes: the totals match Oracle's only if the delete
      // were counted — so the delete is what the comparison exposes.
      db.rows = rows([1, 2, 3]);
      await sync();
      posted = [];
      db.rows = [...rows([1, 3]), ["200", "4", "n4"]];
      const stats = await sync();
      expect(stats).toMatchObject({ sent: 1, deleted: 1 });
      expect(posted.map((p) => p.records.map((r) => `${r.operation} ${r.key}`))).toEqual([
        ["upsert 4"],
        ["delete 2"],
      ]);
    });

    it("reads the rows and the count in one consistent read", async () => {
      db.rows = rows([1]);
      await sync();
      db.consistentRuns = 0;
      await sync();
      expect(db.consistentRuns).toBe(1);
      expect(db.counts).toBeGreaterThan(0);
    });

    it("reads no keys while the counts agree", async () => {
      db.rows = rows([1, 2, 3]);
      await sync();
      await sync();
      await sync();
      expect(db.keyScans).toBe(0);
    });
  });

  describe("Error Scenarios", () => {
    it("delivers the rows and reports it when the count cannot be read, and finds the delete later", async () => {
      db.rows = rows([1, 2]);
      await sync();
      posted = [];
      db.rows = [["200", "1", "changed"]];
      db.failCount = new Error("ORA-00942: table or view does not exist");
      const stats = await sync();
      expect(stats).toMatchObject({ sent: 1, deleted: 0 });
      expect(log.error).toHaveBeenCalledWith(
        'rootkey.oracle.delete_check_failed: table=HR.EMPLOYEES reason="ORA-00942: table or view does not exist"',
      );
      // Once the count can be read again, the delete is found.
      db.failCount = undefined;
      posted = [];
      expect(await sync()).toMatchObject({ deleted: 1 });
      expect(deletes()).toEqual(["2"]);
    });

    it("never deletes anything when the key read fails half-way", async () => {
      db.rows = rows([1, 2, 3]);
      await sync();
      posted = [];
      db.rows = rows([1]);
      db.scanKeys = async function* (): AsyncIterable<Cell[]> {
        yield ["1"];
        throw new Error("ORA-03113: end-of-file on communication channel");
      };
      await expect(sync()).rejects.toThrow("ORA-03113");
      expect(posted).toEqual([]);
      // The next attempt starts again and finds both.
      db.scanKeys = FakeDb.prototype.scanKeys;
      expect(await sync()).toMatchObject({ deleted: 2 });
    });

    it("holds the deletions back when a large share of the table is missing", async () => {
      db.rows = rows(Array.from({ length: 100 }, (_, i) => i + 1));
      await sync();
      posted = [];
      db.rows = db.rows.slice(0, 50);
      expect(await sync()).toMatchObject({ deleted: 0 });
      expect(posted).toEqual([]);
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining("rootkey.oracle.mass_delete_suspected"));
    });
  });

  describe("Edge Cases", () => {
    it("reads no keys when Oracle holds more rows than ROOTKey does", async () => {
      // A row ROOTKey cannot take (dead-lettered) is in Oracle and not live in ROOTKey.
      db.rows = [["101", "1", "n1"]];
      await sync({ maxRecordBytes: 2048 });
      db.rows = [
        ["101", "1", "n1"],
        ["150", "2", "x".repeat(5000)],
      ];
      expect(await sync({ maxRecordBytes: 2048 })).toMatchObject({ deadLettered: 1, deleted: 0 });
      expect(db.keyScans).toBe(0);
    });

    it("sends a key again when it comes back after the delete", async () => {
      db.rows = rows([1, 2]);
      await sync();
      db.rows = rows([1]);
      await sync();
      db.rows = [...rows([1]), ["150", "2", "n2"]];
      posted = [];
      expect(await sync()).toMatchObject({ sent: 1 });
      expect(posted[0].records[0]).toMatchObject({ operation: "upsert", key: "2" });
    });

    it("reports a table that became empty", async () => {
      db.rows = rows([1, 2]);
      await sync();
      db.rows = [];
      posted = [];
      expect(await sync()).toMatchObject({ deleted: 2 });
      expect(deletes()).toEqual(["1", "2"]);
    });
  });
});

describe("TableSession.sendDeletes", () => {
  it("skips unknown keys, repeats, and — for deletes from the log — rows read since", async () => {
    db.rows = [
      ["100", "1", "n1"],
      ["200", "2", "n2"],
    ];
    await sync();
    posted = [];
    const session = await openTableSession({ db, store, post }, TABLE, options());
    await session.sendDeletes(
      [
        { key: "1", scn: "150" }, // row read at 100, deleted at 150
        { key: "1", scn: "151" },
        { key: "2", scn: "150" }, // row read at 200: a newer incarnation
        { key: "9", scn: "150" }, // never sent
      ],
      true,
    );
    expect(posted.map((p) => p.records)).toEqual([[{ operation: "delete", key: "1", scn: "151" }]]);
    await session.sendDeletes([{ key: "2", scn: "150" }]);
    expect(deletes()).toEqual(["1", "2"]);
  });
});

describe("source commit time (the shared session)", () => {
  const T1 = "2026-03-05T10:20:30.123Z";
  const all = () => posted.flatMap((p) => p.records);
  // What an operation with no known commit time carries: when the agent saw it.
  const observed = () => new Date(clock).toISOString();

  describe("Happy Path", () => {
    it("sends the time of an upsert and of a delete it is handed, and the time it saw an operation that has none", async () => {
      const session = await openTableSession({ db, store, post }, TABLE, options({ sendSourceCommittedAt: true }));
      await session.offer({ operation: "upsert", key: "1", hash: "h", scn: "5", data: { ID: 1 }, sourceCommittedAt: T1 });
      await session.offer({ operation: "upsert", key: "2", hash: "h2", scn: "5", data: { ID: 2 } });
      await session.sendDeletes([{ key: "1", scn: "9", sourceCommittedAt: T1 }]);
      expect(all()).toEqual([
        { operation: "upsert", key: "1", hash: "h", scn: "5", data: { ID: 1 }, sourceCommittedAt: T1 },
        { operation: "upsert", key: "2", hash: "h2", scn: "5", data: { ID: 2 }, sourceCommittedAt: observed() },
        { operation: "delete", key: "1", scn: "9", sourceCommittedAt: T1 },
      ]);
    });

    it("sends the time it saw a delete that comes without one", async () => {
      const session = await openTableSession({ db, store, post }, TABLE, options({ sendSourceCommittedAt: true }));
      await session.offer({ operation: "upsert", key: "1", hash: "h", scn: "5", data: { ID: 1 } });
      await session.sendDeletes([{ key: "1", scn: "9" }]);
      expect(all().at(-1)).toEqual({ operation: "delete", key: "1", scn: "9", sourceCommittedAt: observed() });
    });

    it("writes the time into the dead-letter entry, the time it was seen when there is no other", async () => {
      post.mockRejectedValue(new PermanentError("400 bad"));
      const session = await openTableSession({ db, store, post }, TABLE, options({ sendSourceCommittedAt: true }));
      await session.offer({ operation: "upsert", key: "1", hash: "h", scn: "5", data: { ID: 1 }, sourceCommittedAt: T1 });
      await session.offer({ operation: "upsert", key: "2", hash: "h2", scn: "5", data: { ID: 2 } });
      await session.flush();
      const letters = fs
        .readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(letters.find((l) => l.key === "1")).toMatchObject({ sourceCommittedAt: T1 });
      expect(letters.find((l) => l.key === "2")).toMatchObject({ sourceCommittedAt: observed() });
    });
  });

  describe("Error Scenarios", () => {
    it("drops the time while the setting is off, whatever the capture code hands over", async () => {
      const session = await openTableSession({ db, store, post }, TABLE, options());
      await session.offer({ operation: "upsert", key: "1", hash: "h", scn: "5", data: { ID: 1 }, sourceCommittedAt: T1 });
      await session.sendDeletes([{ key: "1", scn: "9", sourceCommittedAt: T1 }]);
      expect(all().every((r) => !("sourceCommittedAt" in r))).toBe(true);
    });
  });

  describe("Edge Cases", () => {
    it("sends the time it saw each row in rowscn mode: ORA_ROWSCN is no commit time", async () => {
      db.rows = [
        ["100", "1", "Ana"],
        ["120", "2", "Rui"],
      ];
      await sync({ sendSourceCommittedAt: true });
      expect(all()).toHaveLength(2);
      expect(all().map((r) => r.sourceCommittedAt)).toEqual([observed(), observed()]);
    });

    it("does not let the extra field change which rows are too large", async () => {
      const session = await openTableSession({ db, store, post }, TABLE, options({ sendSourceCommittedAt: true }));
      const bare: SourceRecord = { operation: "upsert", key: "1", hash: "h", scn: "5", data: { ID: 1 } };
      const limit = Buffer.byteLength(JSON.stringify(bare));
      const exact = await openTableSession(
        { db, store, post },
        TABLE,
        options({ sendSourceCommittedAt: true, maxRecordBytes: limit }),
      );
      await exact.offer({ ...bare, sourceCommittedAt: T1 });
      await exact.flush();
      expect(exact.stats.deadLettered).toBe(0);
      expect(all()).toEqual([{ ...bare, sourceCommittedAt: T1 }]);
      void session;
    });
  });
});
