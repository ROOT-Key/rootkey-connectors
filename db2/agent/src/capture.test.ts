import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createCapture, minusSeconds, ROWCHANGE_OVERLAP_SECONDS, rowChangeCapture, scanCapture, syncTable } from "./capture";
import { RefusedError } from "./errors";
import { StateStore } from "./state";
import { sourceId, SyncOptions } from "./sync";
import { column, FakeApi, fakeDb, FakeTable, quietLog } from "./testkit";

const TABLE = { schema: "SHOP", table: "ORDERS", apiKey: "rk_conn_orders" };
const ID = sourceId("TESTDB", TABLE);
const HOUR = 3_600_000;

let dir: string;
let store: StateStore;
let api: FakeApi;
let table: FakeTable;
let now: number;
let out: ReturnType<typeof quietLog>;

function opts(extra: Partial<SyncOptions> = {}): SyncOptions {
  return {
    database: "TESTDB",
    captureMode: "rowchange",
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    maxDeletePercent: 20,
    fullScanIntervalMs: 24 * HOUR,
    maxRowsPerSecond: 0,
    now: () => now,
    retry: { maxAttempts: 1 },
    log: out.log,
    ...extra,
  };
}

function build(withRct: boolean): FakeTable {
  const cols = [column("ID", "INTEGER", { notNull: true }), column("V", "VARCHAR", { length: 20 })];
  if (withRct) cols.push(column("RCT", "TIMESTAMP", { scale: 6, notNull: true, rowChange: true }));
  return new FakeTable(cols, ["ID"]);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-cap-"));
  store = new StateStore(dir);
  api = new FakeApi();
  out = quietLog();
  now = 1_000_000;
  table = build(true)
    .put({ ID: "1", V: "a" }, "2026-07-01 10:00:00.000000")
    .put({ ID: "2", V: "b" }, "2026-07-01 10:05:00.000000")
    .put({ ID: "3", V: "c" }, "2026-07-01 10:10:00.000000");
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = (db = fakeDb({ "SHOP.ORDERS": table }), extra: Partial<SyncOptions> = {}) =>
  syncTable({ db, store, post: api.post }, TABLE, opts(extra)).then((stats) => ({ stats, db }));

describe("minusSeconds", () => {
  it.each([
    ["2026-07-01 12:00:00.000000", 300, "2026-07-01 11:55:00.000000"],
    ["2026-07-01 00:02:00.123456", 300, "2026-06-30 23:57:00.123456"],
    ["2026-03-01 00:00:00.5", 1, "2026-02-28 23:59:59.500000"],
    ["2024-03-01 00:00:00", 1, "2024-02-29 23:59:59.000000"],
    ["2026-01-01 00:00:00.999999999999", 0, "2026-01-01 00:00:00.999999"],
    ["0001-01-01 00:03:00.000000", 300, "0001-01-01 00:00:00.000000"],
    ["0001-01-01 00:00:00.000000", 300, "0001-01-01 00:00:00.000000"],
    ["0001-01-01 00:10:00.000000", 300, "0001-01-01 00:05:00.000000"],
  ])("%s minus %is is %s", (ts, s, expected) => {
    expect(minusSeconds(ts, s)).toBe(expected);
  });

  it("refuses text that is not a timestamp", () => {
    expect(() => minusSeconds("yesterday", 1)).toThrow('not a timestamp: "yesterday"');
  });
});

describe("createCapture", () => {
  it("selects by mode", () => {
    expect(createCapture("scan")).toBe(scanCapture);
    expect(createCapture("rowchange")).toBe(rowChangeCapture);
  });
});

describe("scan capture", () => {
  it("reads the whole table every cycle and never uses a watermark", async () => {
    const { db } = await run(undefined, { captureMode: "scan", fullScanIntervalMs: 0 });
    await run(db, { captureMode: "scan" });
    expect(db.requests.every((r) => r.request.since === undefined)).toBe(true);
    expect(store.getTable(ID).watermark).toBeUndefined();
    expect(api.sent()).toHaveLength(3);
  });
});

describe("rowchange capture", () => {
  it("does a full scan the first time and stores the server time it started at as the watermark", async () => {
    const db = fakeDb({ "SHOP.ORDERS": table });
    db.clock = "2026-07-01 11:00:00.000000";
    const { stats } = await run(db);
    expect(stats.mode).toBe("full");
    expect(db.requests.every((r) => r.request.since === undefined)).toBe(true);
    expect(store.getTable(ID).watermark).toBe("2026-07-01 11:00:00.000000");
    expect(api.sent()).toHaveLength(3);
  });

  it("then reads only rows changed since the watermark minus the overlap", async () => {
    const db = fakeDb({ "SHOP.ORDERS": table });
    db.clock = "2026-07-01 11:00:00.000000";
    await run(db);
    db.requests.length = 0;
    api.calls = [];

    // Changed after the watermark, one changed 4 minutes before it (inside the overlap),
    // one 6 minutes before (outside).
    table.put({ ID: "1", V: "A" }, "2026-07-01 11:00:30.000000");
    table.put({ ID: "2", V: "B" }, "2026-07-01 10:56:00.000000");
    table.put({ ID: "3", V: "C" }, "2026-07-01 10:54:00.000000");
    db.clock = "2026-07-01 11:05:00.000000";
    const { stats } = await run(db);

    expect(ROWCHANGE_OVERLAP_SECONDS).toBe(300);
    expect(stats.mode).toBe("changes");
    expect(db.requests.map((r) => r.request.since)).toEqual(["2026-07-01 10:55:00.000000"]);
    expect(api.sent().map((r) => r.key)).toEqual(["1", "2"]);
    expect(store.getTable(ID).watermark).toBe("2026-07-01 11:05:00.000000");
  });

  it("reads only the changed rows, so unchanged rows inside the overlap are not sent again", async () => {
    const db = fakeDb({ "SHOP.ORDERS": table });
    db.clock = "2026-07-01 10:09:00.000000";
    await run(db);
    api.calls = [];
    db.clock = "2026-07-01 10:12:00.000000";
    const { stats } = await run(db);
    // Rows 2 and 3 are inside the overlap window; the stored hash skips them.
    expect(stats).toMatchObject({ mode: "changes", scanned: 2, sent: 0, unchanged: 2 });
    expect(api.calls).toEqual([]);
  });

  it("does not find a delete incrementally, and does when the full scan is due", async () => {
    const db = fakeDb({ "SHOP.ORDERS": table });
    await run(db);
    table.remove("3");
    api.calls = [];
    await run(db);
    expect(api.calls).toEqual([]);

    now += 24 * HOUR;
    const { stats } = await run(db);
    expect(stats).toMatchObject({ mode: "full", deleted: 1 });
    expect(api.live("rk_conn_orders")).toEqual(["1", "2"]);
    expect(store.getTable(ID).lastFullScanAt).toBe(now);
  });

  it("never does a periodic full scan when the interval is 0", async () => {
    const db = fakeDb({ "SHOP.ORDERS": table });
    await run(db, { fullScanIntervalMs: 0 });
    now += 1000 * HOUR;
    const { stats } = await run(db, { fullScanIntervalMs: 0 });
    expect(stats.mode).toBe("changes");
  });

  it("leaves the watermark where it was when the read fails, and reads the same rows again", async () => {
    const db = fakeDb({ "SHOP.ORDERS": table });
    db.clock = "2026-07-01 11:00:00.000000";
    await run(db);
    table.put({ ID: "1", V: "A" }, "2026-07-01 11:01:00.000000");
    db.clock = "2026-07-01 11:05:00.000000";
    api.fail = () => new Error("503");
    await expect(run(db)).rejects.toThrow("503");
    expect(store.getTable(ID).watermark).toBe("2026-07-01 11:00:00.000000");
    api.fail = undefined;
    await run(db);
    expect(api.live("rk_conn_orders")).toEqual(["1", "2", "3"]);
    // First delivery, the attempt that failed, and the retry on the next cycle.
    expect(api.sent().filter((r) => r.key === "1")).toHaveLength(3);
    expect(store.getTable(ID).watermark).toBe("2026-07-01 11:05:00.000000");
  });

  it("uses the server's clock for the watermark, not the agent's", async () => {
    const db = fakeDb({ "SHOP.ORDERS": table });
    db.clock = "2031-01-01 00:00:00.000001";
    now = 5;
    await run(db);
    expect(store.getTable(ID).watermark).toBe("2031-01-01 00:00:00.000001");
  });

  it("survives a restart: the watermark is read back from the state file", async () => {
    const db = fakeDb({ "SHOP.ORDERS": table });
    db.clock = "2026-07-01 11:00:00.000000";
    await run(db);
    store.close();
    store = new StateStore(dir);
    db.requests.length = 0;
    const { stats } = await run(db);
    expect(stats.mode).toBe("changes");
    expect(db.requests[0].request.since).toBe("2026-07-01 10:55:00.000000");
  });

  it("refuses a table without a ROW CHANGE TIMESTAMP column, naming the table and the way out", async () => {
    const plain = build(false).put({ ID: "1", V: "a" });
    const db = fakeDb({ "SHOP.ORDERS": plain });
    const err = await run(db).catch((e) => e);
    expect(err).toBeInstanceOf(RefusedError);
    expect(err.message).toContain("SHOP.ORDERS");
    expect(err.message).toContain("ROW CHANGE TIMESTAMP");
    expect(err.message).toContain("CAPTURE_MODE=scan");
    expect(api.calls).toEqual([]);
  });

  it("does not send the change timestamp column as data", async () => {
    await run();
    const first = api.sent()[0];
    expect(first.operation === "upsert" && Object.keys(first.data)).toEqual(["ID", "V"]);
    expect(out.lines.some((l) => l.includes('column="RCT" reason=row_change_timestamp'))).toBe(true);
  });
});
