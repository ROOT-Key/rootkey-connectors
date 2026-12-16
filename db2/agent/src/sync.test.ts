import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FatalError, PermanentError } from "./errors";
import { decodeRow } from "./schema";
import { StateStore } from "./state";
import {
  EVENT_COLUMN_SKIPPED,
  EVENT_DEAD_LETTER,
  EVENT_MASS_DELETE,
  fullScan,
  fullScanDue,
  keyRef,
  openTableSession,
  sourceId,
  SyncOptions,
} from "./sync";
import { syncTable } from "./capture";
import { column, FakeApi, fakeDb, FakeTable, quietLog } from "./testkit";

const TABLE = { schema: "SHOP", table: "ORDERS", apiKey: "rk_conn_orders" };
const ID = sourceId("TESTDB", TABLE);

let dir: string;
let store: StateStore;
let api: FakeApi;
let table: FakeTable;
let out: ReturnType<typeof quietLog>;
let now: number;

function opts(extra: Partial<SyncOptions> = {}): SyncOptions {
  return {
    database: "TESTDB",
    captureMode: "scan",
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    maxDeletePercent: 20,
    fullScanIntervalMs: 0,
    maxRowsPerSecond: 0,
    now: () => now,
    retry: { maxAttempts: 1 },
    log: out.log,
    ...extra,
  };
}

const deps = () => ({ db: fakeDb({ "SHOP.ORDERS": table }), store, post: api.post });
const sync = (extra: Partial<SyncOptions> = {}) => syncTable(deps(), TABLE, opts(extra));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-sync-"));
  store = new StateStore(dir);
  api = new FakeApi();
  out = quietLog();
  now = 1_000_000;
  table = new FakeTable(
    [column("ID", "INTEGER", { notNull: true }), column("V", "VARCHAR", { length: 100 })],
    ["ID"],
  )
    .put({ ID: "1", V: "a" })
    .put({ ID: "2", V: "b" })
    .put({ ID: "3", V: "c" });
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("full scan", () => {
  it("delivers every row on the first scan, page by page, batch by batch", async () => {
    const d = deps();
    const stats = await syncTable(d, TABLE, opts({ batchSize: 2, pageRows: 2 }));
    expect(stats).toEqual({ mode: "full", scanned: 3, sent: 3, unchanged: 0, deleted: 0, deadLettered: 0 });
    expect(d.db.pages).toBe(2);
    expect(api.calls.map((c) => c.records.length)).toEqual([2, 1]);
    expect(api.calls[0].apiKey).toBe("rk_conn_orders");
    expect(api.calls[0].source).toEqual({
      type: "db2",
      database: "TESTDB",
      schema: "SHOP",
      table: "ORDERS",
      keyColumns: ["ID"],
    });
    expect(api.calls[0].records[0]).toMatchObject({
      operation: "upsert",
      key: "1",
      scn: "2026-07-01 12:00:00.000000",
      data: { ID: 1, V: "a" },
    });
    expect(store.getTable(ID)).toMatchObject({ lastFullScanAt: now, scanGeneration: 1 });
  });

  it("pages by key: each request continues after the last key read", async () => {
    const d = deps();
    await syncTable(d, TABLE, opts({ pageRows: 2 }));
    expect(d.db.requests.map((r) => r.request)).toEqual([
      { after: undefined, since: undefined, limit: 2 },
      { after: ["2"], since: undefined, limit: 2 },
    ]);
  });

  it("reads one more (empty) page when the table ends on a page boundary", async () => {
    const d = deps();
    await syncTable(d, TABLE, opts({ pageRows: 3 }));
    expect(d.db.pages).toBe(2);
    expect(api.sent()).toHaveLength(3);
  });

  it("sends nothing when nothing changed", async () => {
    await sync();
    api.calls = [];
    const stats = await sync();
    expect(stats).toMatchObject({ scanned: 3, sent: 0, unchanged: 3 });
    expect(api.calls).toEqual([]);
  });

  it("sends changed rows, new rows and deletes", async () => {
    await sync();
    api.calls = [];
    table.put({ ID: "2", V: "B" }).put({ ID: "4", V: "d" }).remove("3");
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 2, unchanged: 1, deleted: 1 });
    expect(api.sent().map((r) => [r.operation, r.key])).toEqual([
      ["upsert", "2"],
      ["upsert", "4"],
      ["delete", "3"],
    ]);
    expect(api.live("rk_conn_orders")).toEqual(["1", "2", "4"]);
    // Told once: the next scan does not delete it again.
    api.calls = [];
    await sync();
    expect(api.calls).toEqual([]);
  });

  it("delivers a delete as of the server time the scan started", async () => {
    await sync();
    table.remove("3");
    const d = deps();
    d.db.clock = "2026-07-02 08:00:00.123456";
    api.calls = [];
    await syncTable(d, TABLE, opts());
    expect(api.sent()).toEqual([{ operation: "delete", key: "3", scn: "2026-07-02 08:00:00.123456" }]);
  });

  it("re-creates a row that comes back after a delete", async () => {
    await sync();
    table.remove("3");
    await sync();
    table.put({ ID: "3", V: "c" });
    api.calls = [];
    await sync();
    expect(api.sent().map((r) => [r.operation, r.key])).toEqual([["upsert", "3"]]);
  });

  it("holds back a mass delete and remembers that it did", async () => {
    for (let i = 10; i < 210; i++) table.put({ ID: String(i), V: "x" });
    await sync();
    for (let i = 10; i < 110; i++) table.remove(String(i));
    api.calls = [];
    await sync();
    expect(api.calls).toEqual([]);
    expect(out.lines.filter((l) => l.startsWith(EVENT_MASS_DELETE))).toEqual([
      `${EVENT_MASS_DELETE}: table=SHOP.ORDERS missing=100 known=203 max_delete_percent=20 — no deletion was sent`,
    ]);
    expect(store.getTable(ID).deletesHeld).toBe(20);

    // The operator confirms.
    const stats = await sync({ maxDeletePercent: 100, batchSize: 30 });
    expect(stats.deleted).toBe(100);
    expect(api.calls.map((c) => c.records.length)).toEqual([30, 30, 30, 10]);
    expect(store.getTable(ID).deletesHeld).toBeUndefined();
  });

  it("applies the valve at exactly the configured share and not below it", async () => {
    for (let i = 10; i < 107; i++) table.put({ ID: String(i), V: "x" }); // 100 rows
    await sync();
    for (let i = 10; i < 30; i++) table.remove(String(i)); // 20 of 100: not above 20%
    expect((await sync()).deleted).toBe(20);
  });

  it("does not apply the valve to small tables", async () => {
    await sync();
    table.remove("1").remove("2");
    const stats = await sync();
    expect(stats.deleted).toBe(2);
  });

  it("reports skipped, reserved-name and change-timestamp columns once per plan, and sends none of them", async () => {
    table.meta.columns.push(
      column("TZ", "TIMESTAMP WITH TIME ZONE"),
      column("constructor_name", "VARCHAR", { length: 5 }),
      column("RCT", "TIMESTAMP", { scale: 6, rowChange: true, notNull: true }),
    );
    const d = deps();
    // What the planned SELECT returns: ID, V (the others are left out), then the key.
    d.db.scanPage = async () => [["1", "a", "1", "1", "0", "1"]];
    await syncTable(d, TABLE, opts());
    await syncTable(d, TABLE, opts());
    expect(out.lines.filter((l) => l.includes("column_"))).toEqual([
      `${EVENT_COLUMN_SKIPPED}: table=SHOP.ORDERS column="TZ" type="TIMESTAMP WITH TIME ZONE" reason=unsupported_type`,
      `${EVENT_COLUMN_SKIPPED}: table=SHOP.ORDERS column="constructor_name" reason=reserved_name`,
      `${EVENT_COLUMN_SKIPPED}: table=SHOP.ORDERS column="RCT" reason=row_change_timestamp`,
    ]);
    const sent = api.sent().find((r) => r.operation === "upsert");
    expect(sent && sent.operation === "upsert" && Object.keys(sent.data)).toEqual(["ID", "V"]);
  });

  it("never sends a delete when the scan fails half-way", async () => {
    await sync();
    table.remove("1");
    const d = deps();
    let calls = 0;
    const page = d.db.scanPage;
    d.db.scanPage = async (...args) => {
      if (++calls === 2) throw new Error("connection lost");
      return page(...args);
    };
    api.calls = [];
    await expect(syncTable(d, TABLE, opts({ pageRows: 1 }))).rejects.toThrow("connection lost");
    expect(api.calls).toEqual([]);
    // The retry uses a new generation and finds the deleted row.
    const stats = await sync();
    expect(stats.deleted).toBe(1);
    expect(store.getTable(ID).scanGeneration).toBe(3);
  });

  it("survives a restart: a new store on the same directory knows what was delivered", async () => {
    await sync();
    store.close();
    store = new StateStore(dir);
    api.calls = [];
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 0, unchanged: 3 });
    expect(api.calls).toEqual([]);
    // ... and still finds a delete made while the agent was down.
    store.close();
    store = new StateStore(dir);
    table.remove("2");
    expect((await sync()).deleted).toBe(1);
    expect(api.live("rk_conn_orders")).toEqual(["1", "3"]);
  });
});

describe("pacing", () => {
  it("caps the rows read per second: a page is at most one second of rows, and the scan waits between pages", async () => {
    for (let i = 4; i <= 10; i++) table.put({ ID: String(i), V: "x" });
    const slept: number[] = [];
    let t = 5_000;
    const d = deps();
    await syncTable(
      d,
      TABLE,
      opts({
        maxRowsPerSecond: 4,
        now: () => t,
        sleep: async (ms) => {
          slept.push(ms);
          t += ms;
        },
      }),
    );
    // 10 rows, 4 a page (never more than a second's worth): pages of 4, 4, 2.
    expect(d.db.requests.map((r) => r.request.limit)).toEqual([4, 4, 4]);
    expect(d.db.pages).toBe(3);
    // After 4 rows: due at 1 s; after 8 rows: due at 2 s; the last page is not waited for.
    expect(slept).toEqual([1000, 1000]);
    expect(api.sent()).toHaveLength(10);
  });

  it("is off by default, and a high cap does not shrink the page", async () => {
    const d = deps();
    await syncTable(d, TABLE, opts({ pageRows: 1000 }));
    expect(d.db.requests[0].request.limit).toBe(1000);
    const d2 = deps();
    await syncTable(d2, TABLE, opts({ pageRows: 1000, maxRowsPerSecond: 50_000 }));
    expect(d2.db.requests[0].request.limit).toBe(1000);
  });

  it("really spends the time: 30 rows at 100 rows/s take at least 0.2 s", async () => {
    for (let i = 4; i <= 31; i++) table.put({ ID: String(i), V: "x" });
    const started = Date.now();
    await syncTable(deps(), TABLE, { ...opts({ maxRowsPerSecond: 100, now: Date.now }), pageRows: 10 });
    // Three pages of 10: waits after the first two, until 100 ms and 200 ms.
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(api.sent()).toHaveLength(31);
  });
});

describe("delivery", () => {
  it("splits a batch the API finds too large (413) and delivers every record, with no dead letter", async () => {
    // Nothing is applied on a 413: the body was refused before the route.
    api.fail = (records) =>
      records.length > 1 ? new PermanentError("ROOTKey API rejected the records with 413 from /api-v1/connectors/records: payload_too_large") : undefined;
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 3, deadLettered: 0 });
    expect(api.live("rk_conn_orders")).toEqual(["1", "2", "3"]);
    expect(api.calls.map((c) => c.records.length)).toEqual([3, 2, 1, 1, 1]);
    expect(out.lines.some((l) => l.includes(EVENT_DEAD_LETTER))).toBe(false);
    // Delivered means stored as delivered: the next scan sends nothing.
    api.fail = undefined;
    api.calls = [];
    await sync();
    expect(api.calls).toHaveLength(0);
  });

  it("splits a batch refused with 400 until it isolates the bad record, which is dead-lettered", async () => {
    // The request is all-or-nothing: the batch holding the bad record applies none of it.
    api.fail = (records) => (records.some((r) => r.key === "2") ? new PermanentError("400 records[1] bad") : undefined);
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 2, deadLettered: 1 });
    expect(api.live("rk_conn_orders")).toEqual(["1", "3"]);
    const ref = keyRef("2");
    expect(out.lines).toContain(
      `${EVENT_DEAD_LETTER}: table=SHOP.ORDERS operation=upsert key_hash=${ref.keyHash} key_length=1 reason="400 records[1] bad"`,
    );
    const letters = fs.readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8").trim().split("\n");
    expect(JSON.parse(letters[0])).toMatchObject({
      source: "SHOP.ORDERS",
      ...ref,
      operation: "upsert",
      scn: "2026-07-01 12:00:00.000000",
    });
    // No column values in the dead-letter file.
    expect(letters[0]).not.toContain('"b"');

    // Offered again on the next scan; accepted once the cause is gone.
    api.fail = undefined;
    api.calls = [];
    await sync();
    expect(api.sent().map((r) => r.key)).toEqual(["2"]);
  });

  it("dead-letters rows above the API limits without a request, and keeps them alive", async () => {
    await sync();
    table.put({ ID: "2", V: "x".repeat(65_537) }).put({ ID: "3", V: "y".repeat(3000) });
    table.meta.columns[1].length = 70_000;
    api.calls = [];
    const stats = await sync({ maxRecordBytes: 2048 });
    expect(stats).toMatchObject({ deadLettered: 2, deleted: 0, sent: 0 });
    expect(api.calls).toEqual([]);
    expect(out.lines.join("\n")).toContain('column "V" holds more than 65536 bytes');
    expect(out.lines.join("\n")).toContain("above MAX_RECORD_BYTES=2048");
  });

  it("dead-letters a row whose value could not be read faithfully, keeps it alive, never hashes it", async () => {
    table.meta.columns.push(column("MEMO", "CLOB"));
    table.put({ ID: "4", V: "d", MEMO: "x".repeat(70_000) });
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 3, deadLettered: 1 });
    expect(out.lines.join("\n")).toContain('column "MEMO" holds 70000 characters');
    expect(api.live("rk_conn_orders")).toEqual(["1", "2", "3"]);
    // Not stored as delivered, and not mistaken for a deleted row on the next scan.
    expect(store.getHash(ID, "4")).toBeUndefined();
    api.calls = [];
    const again = await sync();
    expect(again).toMatchObject({ deadLettered: 1, deleted: 0, sent: 0 });
  });

  it("splits batches by size as well as by count", async () => {
    table.rows.clear();
    for (let i = 0; i < 39; i++) table.meta.columns.push(column(`W${i}`, "VARCHAR", { length: 60_000 }));
    for (let i = 1; i <= 5; i++) {
      const values: Record<string, string> = { ID: String(i), V: "z" };
      for (let j = 0; j < 39; j++) values[`W${j}`] = "z".repeat(60_000);
      table.put(values);
    }
    // 40 wide columns per row: ~2.4 MB a record, so two do not fit in 4 MiB.
    await syncTable(deps(), TABLE, opts({ maxRecordBytes: 10_000_000 }));
    expect(api.calls.map((c) => c.records.length)).toEqual([1, 1, 1, 1, 1]);
  });

  it("propagates a transient failure and resumes on the next scan", async () => {
    api.fail = (records) => (records.some((r) => r.key === "101") ? new Error("503") : undefined);
    for (let i = 4; i <= 150; i++) table.put({ ID: String(i), V: "x" });
    await expect(sync()).rejects.toThrow("503");
    expect(api.live("rk_conn_orders")).toHaveLength(100);
    api.fail = undefined;
    api.calls = [];
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 50, unchanged: 100 });
  });

  it("lets a fatal error through untouched", async () => {
    api.fail = () => new FatalError("401");
    await expect(sync()).rejects.toBeInstanceOf(FatalError);
  });

  it("steps over a dead-lettered delete instead of looping on it", async () => {
    await sync();
    table.remove("1").remove("2");
    api.fail = (records) => (records.some((r) => r.operation === "delete" && r.key === "1") ? new PermanentError("no") : undefined);
    const stats = await sync({ batchSize: 1 });
    expect(stats).toMatchObject({ deleted: 1, deadLettered: 1 });
    expect(api.live("rk_conn_orders")).toEqual(["1", "3"]);
  });

  it("sends deletes only for keys ROOTKey holds, once each", async () => {
    await sync();
    const session = await openTableSession(deps(), TABLE, opts());
    api.calls = [];
    await session.sendDeletes([
      { key: "1", scn: "b" },
      { key: "1", scn: "c" },
      { key: "99", scn: "c" },
    ]);
    expect(api.sent()).toEqual([{ operation: "delete", key: "1", scn: "c" }]);
    expect(session.stats.deleted).toBe(1);
  });

  it("flushes queued rows before deletes", async () => {
    const session = await openTableSession(deps(), TABLE, opts());
    const plan = session.plan;
    await session.offer(decodeRow(plan, ["7", "x", "1", "1", "0", "7"], "s"));
    await session.sendDeletes([{ key: "7", scn: "t" }]);
    expect(api.sent().map((r) => r.operation)).toEqual(["upsert", "delete"]);
  });

  it("uses the default logger and clock options", async () => {
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    api.fail = () => new PermanentError("bad");
    const o = opts();
    delete o.log;
    const session = await openTableSession(deps(), TABLE, o);
    await session.offer(decodeRow(session.plan, ["7", "x", "7"], "s"));
    await session.flush();
    await fullScan(deps(), session, o).catch(() => undefined);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("helpers", () => {
  it("identifies a table by database, schema and name", () => {
    expect(sourceId("db", TABLE)).toBe('["db","SHOP","ORDERS"]');
  });

  it("knows when a periodic full scan is due", () => {
    expect(fullScanDue({ scanGeneration: 1, lastFullScanAt: now }, opts())).toBe(false);
    const hourly = opts({ fullScanIntervalMs: 3_600_000 });
    expect(fullScanDue({ scanGeneration: 1, lastFullScanAt: now - 3_599_999 }, hourly)).toBe(false);
    expect(fullScanDue({ scanGeneration: 1, lastFullScanAt: now - 3_600_000 }, hourly)).toBe(true);
    now = 10_000_000;
    expect(fullScanDue({ scanGeneration: 0 }, hourly)).toBe(true);
  });
});
