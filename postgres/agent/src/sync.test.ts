import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FatalError, PermanentError } from "./errors";
import { StateStore } from "./state";
import {
  EVENT_COLUMN_SKIPPED,
  EVENT_DEAD_LETTER,
  EVENT_MASS_DELETE,
  fullScan,
  fullScanDue,
  openTableSession,
  sourceId,
  SyncOptions,
  syncTable,
} from "./sync";
import { column, FakeApi, fakeDb, FakeTable, quietLog } from "./testkit";

const TABLE = { schema: "shop", table: "orders", apiKey: "rk_conn_orders" };
const ID = sourceId("appdb", TABLE);

let dir: string;
let store: StateStore;
let api: FakeApi;
let table: FakeTable;
let out: ReturnType<typeof quietLog>;
let now: number;

function opts(extra: Partial<SyncOptions> = {}): SyncOptions {
  return {
    database: "appdb",
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    maxDeletePercent: 20,
    fullScanIntervalMs: 0,
    now: () => now,
    retry: { maxAttempts: 1 },
    log: out.log,
    ...extra,
  };
}

const deps = () => ({ db: fakeDb({ "shop.orders": table }), store, post: api.post });
const sync = (extra: Partial<SyncOptions> = {}) => syncTable(deps(), TABLE, opts(extra));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-sync-"));
  store = new StateStore(dir);
  api = new FakeApi();
  out = quietLog();
  now = 1_000_000;
  table = new FakeTable(
    [column("id", "int4", { notNull: true }), column("v", "text")],
    ["id"],
  ).put(["1", "a"], ["2", "b"], ["3", "c"]);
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
      type: "postgres",
      database: "appdb",
      schema: "shop",
      table: "orders",
      keyColumns: ["id"],
    });
    expect(api.calls[0].records[0]).toMatchObject({
      operation: "upsert",
      key: "1",
      scn: "0/AA",
      data: { id: 1, v: "a" },
    });
    expect(store.getTable(ID)).toMatchObject({ lastFullScanAt: now, scanGeneration: 1 });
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
    table.put(["2", "B"], ["4", "d"]).remove(["3"]);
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

  it("re-creates a row that comes back after a delete", async () => {
    await sync();
    table.remove(["3"]);
    await sync();
    table.put(["3", "c"]);
    api.calls = [];
    await sync();
    expect(api.sent().map((r) => [r.operation, r.key])).toEqual([["upsert", "3"]]);
  });

  it("holds back a mass delete and remembers that it did", async () => {
    for (let i = 10; i < 210; i++) table.put([String(i), "x"]);
    await sync();
    for (let i = 10; i < 110; i++) table.remove([String(i)]);
    api.calls = [];
    await sync();
    expect(api.calls).toEqual([]);
    expect(out.lines.filter((l) => l.startsWith(EVENT_MASS_DELETE))).toEqual([
      `${EVENT_MASS_DELETE}: table=shop.orders missing=100 known=203 max_delete_percent=20 — no deletion was sent`,
    ]);
    expect(store.getTable(ID).deletesHeld).toBe(20);

    // The operator confirms.
    const stats = await sync({ maxDeletePercent: 100, batchSize: 30 });
    expect(stats.deleted).toBe(100);
    expect(api.calls.map((c) => c.records.length)).toEqual([30, 30, 30, 10]);
    expect(store.getTable(ID).deletesHeld).toBeUndefined();
  });

  it("does not apply the valve to small tables", async () => {
    await sync();
    table.remove(["1"], ["2"]);
    const stats = await sync();
    expect(stats.deleted).toBe(2);
  });

  it("reports skipped and reserved-name columns once per plan, and sends neither", async () => {
    table.meta.columns.push(column("geom", "geometry", { baseSchema: "public" }), column("constructor_name", "text"));
    const d = deps();
    // What the planned SELECT returns: id, v (geom and constructor_name are left out), then the key.
    d.db.scanPage = async () => [["1", "a", "1"]];
    await syncTable(d, TABLE, opts());
    await syncTable(d, TABLE, opts());
    expect(out.lines.filter((l) => l.includes("column_"))).toEqual([
      `${EVENT_COLUMN_SKIPPED}: table=shop.orders column="geom" type="geometry" reason=unsupported_type`,
      `${EVENT_COLUMN_SKIPPED}: table=shop.orders column="constructor_name" reason=reserved_name`,
    ]);
    const sent = api.sent().find((r) => r.operation === "upsert");
    expect(sent && sent.operation === "upsert" && Object.keys(sent.data)).toEqual(["id", "v"]);
  });

  it("never sends a delete when the scan fails half-way", async () => {
    await sync();
    table.remove(["1"]);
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

  it("bisects a refused batch and dead-letters only the bad record", async () => {
    api.fail = (records) =>
      records.some((r) => r.key === "2") ? new PermanentError("400 records[?] bad") : undefined;
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 2, deadLettered: 1 });
    expect(api.live("rk_conn_orders")).toEqual(["1", "3"]);
    expect(out.lines).toContain(
      `${EVENT_DEAD_LETTER}: table=shop.orders operation=upsert key="2" reason="400 records[?] bad"`,
    );
    const letters = fs.readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8").trim().split("\n");
    expect(JSON.parse(letters[0])).toMatchObject({ source: "shop.orders", key: "2", operation: "upsert", scn: "0/AA" });
    expect(letters[0]).not.toContain('"b"');

    // Offered again on the next scan; accepted once the cause is gone.
    api.fail = undefined;
    api.calls = [];
    await sync();
    expect(api.sent().map((r) => r.key)).toEqual(["2"]);
  });

  it("dead-letters rows above the API limits without a request, and keeps them alive", async () => {
    await sync();
    table.put(["2", "x".repeat(65_537)], ["3", "y".repeat(3000)]);
    api.calls = [];
    const stats = await sync({ maxRecordBytes: 2048 });
    expect(stats).toMatchObject({ deadLettered: 2, deleted: 0, sent: 0 });
    expect(api.calls).toEqual([]);
    expect(out.lines.join("\n")).toContain('column "v" holds more than 65536 bytes');
    expect(out.lines.join("\n")).toContain("above MAX_RECORD_BYTES=2048");
  });

  it("splits batches by size as well as by count", async () => {
    table.rows.clear();
    for (let i = 1; i <= 5; i++) table.put([String(i), "z".repeat(60_000)]);
    const d = deps();
    // 40 wide columns per row: ~2.4 MB a record, so two do not fit in 4 MiB.
    for (let i = 0; i < 39; i++) table.meta.columns.push(column(`w${i}`, "text"));
    for (const cells of table.rows.values()) for (let i = 0; i < 39; i++) cells.push("z".repeat(60_000));
    await syncTable(d, TABLE, opts({ maxRecordBytes: 10_000_000 }));
    expect(api.calls.map((c) => c.records.length)).toEqual([1, 1, 1, 1, 1]);
  });

  it("propagates a transient failure and resumes on the next scan", async () => {
    api.fail = (records) => (records.some((r) => r.key === "101") ? new Error("503") : undefined);
    for (let i = 4; i <= 150; i++) table.put([String(i), "x"]);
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
    table.remove(["1"], ["2"]);
    api.fail = (records) =>
      records.some((r) => r.operation === "delete" && r.key === "1") ? new PermanentError("no") : undefined;
    const stats = await sync({ batchSize: 1 });
    expect(stats).toMatchObject({ deleted: 1, deadLettered: 1 });
    expect(api.live("rk_conn_orders")).toEqual(["1", "3"]);
  });

  it("sends deletes only for keys ROOTKey holds, once each", async () => {
    await sync();
    const session = await openTableSession(deps(), TABLE, opts());
    api.calls = [];
    await session.sendDeletes([
      { key: "1", scn: "0/B" },
      { key: "1", scn: "0/C" },
      { key: "99", scn: "0/C" },
    ]);
    expect(api.sent()).toEqual([{ operation: "delete", key: "1", scn: "0/C" }]);
    expect(session.stats.deleted).toBe(1);
  });

  it("flushes queued rows before deletes", async () => {
    const session = await openTableSession(deps(), TABLE, opts());
    await session.offer({ operation: "upsert", key: "7", hash: "h", scn: "0/1", data: { id: 7 } });
    await session.sendDeletes([{ key: "7", scn: "0/2" }]);
    expect(api.sent().map((r) => r.operation)).toEqual(["upsert", "delete"]);
  });

  it("uses the default logger and clock options", async () => {
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    api.fail = () => new PermanentError("bad");
    const o = opts();
    delete o.log;
    const session = await openTableSession(deps(), TABLE, o);
    await session.offer({ operation: "upsert", key: "7", hash: "h", scn: "0/1", data: { id: 7 } });
    await session.flush();
    await fullScan(deps(), session, o).catch(() => undefined);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("helpers", () => {
  it("identifies a table by database, schema and name", () => {
    expect(sourceId("db", TABLE)).toBe('["db","shop","orders"]');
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

describe("source commit time (scan mode)", () => {
  const T1 = "2026-03-05T10:20:30.123Z";
  const T2 = "2026-03-05T10:25:00.000Z";
  // Rows 1 and 3 have a commit time on the server; row 2 does not (it was
  // written before track_commit_timestamp was switched on, or has been frozen).
  const stamp = (): void => {
    table.commitTimes.set(JSON.stringify(["1"]), T1);
    table.commitTimes.set(JSON.stringify(["3"]), T2);
  };
  const upserts = () => api.sent().filter((r) => r.operation === "upsert");
  const times = () => Object.fromEntries(upserts().map((r) => [r.key, r.sourceCommittedAt]));
  // What a row without a commit time carries: when the agent saw it (the
  // clock of these tests).
  const observed = () => new Date(now).toISOString();

  describe("Happy Path", () => {
    it("sends the commit time of each row the server holds one for, and the time it was seen for the others", async () => {
      stamp();
      await sync({ sendSourceCommittedAt: true });
      expect(times()).toEqual({ "1": T1, "2": observed(), "3": T2 });
    });

    it("asks the server for the time once per page, only when it is going to be sent", async () => {
      stamp();
      const d = deps();
      await syncTable(d, TABLE, opts({ sendSourceCommittedAt: true, pageRows: 2 }));
      expect(d.db.pageRequests).toEqual([true, true]);
    });

    it("leaves the time out of the hash and out of the dedup", async () => {
      stamp();
      await sync();
      const without = upserts().map((r) => (r.operation === "upsert" ? r.hash : ""));

      // Same rows, now with the time switched on: nothing is re-sent for the
      // sake of the new field.
      api.calls = [];
      await sync({ sendSourceCommittedAt: true });
      expect(api.calls).toEqual([]);

      // And a fresh agent that sends the time computes the very same hashes.
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-sync-"));
      store = new StateStore(dir);
      await sync({ sendSourceCommittedAt: true });
      expect(upserts().map((r) => (r.operation === "upsert" ? r.hash : ""))).toEqual(without);
    });

    it("sends a changed row with the time of the transaction that changed it", async () => {
      stamp();
      await sync({ sendSourceCommittedAt: true });
      api.calls = [];
      table.put(["1", "a2"]);
      table.commitTimes.set(JSON.stringify(["1"]), T2);
      await sync({ sendSourceCommittedAt: true });
      expect(times()).toEqual({ "1": T2 });
    });

    it("records the time in the dead-letter entry, and leaves the format alone without one", async () => {
      stamp();
      api.fail = (records) => (records.some((r) => r.key === "1") ? new PermanentError("400 bad") : undefined);
      await sync({ sendSourceCommittedAt: true });
      // Never stored as delivered, so the row is offered again — this time
      // the server holds no time for it.
      table.commitTimes.delete(JSON.stringify(["1"]));
      now += 5000;
      await sync({ sendSourceCommittedAt: true });
      const letters = fs
        .readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(letters[0]).toMatchObject({ key: "1", sourceCommittedAt: T1 });
      expect(letters[1]).toMatchObject({ key: "1", sourceCommittedAt: observed() });
    });
  });

  describe("Error Scenarios", () => {
    it("sends no time, and asks for none, while the setting is off", async () => {
      stamp();
      const d = deps();
      await syncTable(d, TABLE, opts());
      expect(d.db.pageRequests).toEqual([false]);
      expect(upserts().every((r) => !("sourceCommittedAt" in r))).toBe(true);
    });

    it("asks for no commit time, and sends the time it saw each row, when the server does not track them", async () => {
      stamp();
      const d = deps();
      d.db.commitTimestamps = false;
      const stats = await syncTable(d, TABLE, opts({ sendSourceCommittedAt: true }));
      expect(stats).toMatchObject({ sent: 3 });
      expect(d.db.pageRequests).toEqual([false]);
      expect(times()).toEqual({ "1": observed(), "2": observed(), "3": observed() });
    });

    it("delivers anyway when it cannot find out whether the server tracks them", async () => {
      stamp();
      const d = deps();
      d.db.commitTimestampsAvailable = async () => {
        throw new Error("permission denied");
      };
      const stats = await syncTable(d, TABLE, opts({ sendSourceCommittedAt: true }));
      expect(stats).toMatchObject({ sent: 3 });
      expect(times()).toEqual({ "1": observed(), "2": observed(), "3": observed() });
    });

    it("replaces a time that is not a date with the time it saw the row, instead of sending it", async () => {
      table.commitTimes.set(JSON.stringify(["1"]), "garbage");
      await sync({ sendSourceCommittedAt: true });
      expect(times()).toEqual({ "1": observed(), "2": observed(), "3": observed() });
    });
  });

  describe("Edge Cases", () => {
    it("gives a row deleted from the table the time it was found missing: it is found by elimination", async () => {
      stamp();
      await sync({ sendSourceCommittedAt: true });
      api.calls = [];
      table.remove(["1"]);
      await sync({ sendSourceCommittedAt: true });
      expect(api.sent()).toEqual([{ operation: "delete", key: "1", scn: "0/AA", sourceCommittedAt: observed() }]);
    });

    it("does not let the extra field change which rows are too large", async () => {
      stamp();
      table.put(["1", "x".repeat(1000)]);
      // The limit is exactly the size of the record without the time.
      const bare = Buffer.byteLength(
        JSON.stringify({
          operation: "upsert",
          key: "1",
          hash: `sha256:${"0".repeat(64)}`,
          scn: "0/AA",
          data: { id: 1, v: "x".repeat(1000) },
        }),
      );
      const stats = await sync({ sendSourceCommittedAt: true, maxRecordBytes: bare });
      expect(stats.deadLettered).toBe(0);
      expect(times()["1"]).toBe(T1);
    });

    it("sends the time of a delete it is handed, and only while the setting is on", async () => {
      for (const on of [true, false]) {
        api.calls = [];
        const session = await openTableSession(deps(), TABLE, opts({ sendSourceCommittedAt: on }));
        await session.offer({ operation: "upsert", key: "9", hash: "h", scn: "0/1", data: { id: 9 } });
        await session.sendDeletes([{ key: "9", scn: "0/2", sourceCommittedAt: T1 }]);
        expect(api.sent().filter((r) => r.operation === "delete")).toEqual([
          { operation: "delete", key: "9", scn: "0/2", ...(on ? { sourceCommittedAt: T1 } : {}) },
        ]);
        store.markDeleted(ID, ["9"]);
      }
    });

    it("sends the time it saw a delete that comes without one, and never an empty field", async () => {
      const session = await openTableSession(deps(), TABLE, opts({ sendSourceCommittedAt: true }));
      await session.offer({ operation: "upsert", key: "9", hash: "h", scn: "0/1", data: { id: 9 } });
      await session.sendDeletes([{ key: "9", scn: "0/2" }]);
      expect(api.sent().filter((r) => r.operation === "delete")).toEqual([
        { operation: "delete", key: "9", scn: "0/2", sourceCommittedAt: observed() },
      ]);
    });
  });
});
