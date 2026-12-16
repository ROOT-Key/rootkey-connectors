import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Config } from "./config";
import { runCycle } from "./index";
import { postRecords } from "./rootkey";
import { StateStore } from "./state";
import { keyRef } from "./sync";
import { column, fakeDb, FakeDb, FakeRootkey, FakeTable, quietLog, startFakeRootkey } from "./testkit";

// The whole agent (cycle, capture, sync, batching, retry, the real HTTP client)
// against a local HTTP server that checks the wire contract. Only the Db2 side
// is a fake here; src/integration.test.ts runs the same flow against Db2.

let dir: string;
let store: StateStore;
let server: FakeRootkey;
let out: ReturnType<typeof quietLog>;
let db: FakeDb;
let table: FakeTable;

function config(extra: Partial<Config> = {}): Config {
  return {
    rootkeyApiUrl: server.url,
    rootkeyRecordsPath: "/api-v1/connectors/records",
    captureMode: "scan",
    db2: { host: "h", port: 50000, database: "TESTDB", user: "u", password: "p", ssl: false, platform: "auto" },
    tables: [{ schema: "SHOP", table: "ORDERS", apiKey: "rk_conn_orders" }],
    pollIntervalSeconds: 1,
    fullScanIntervalMinutes: 0,
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    maxDeletePercent: 20,
    scanMaxRowsPerSecond: 0,
    stateDir: dir,
    ...extra,
  };
}

const cycle = (cfg = config()) =>
  runCycle(cfg, {
    openSource: async () => db,
    store,
    post: (apiKey, source, records) =>
      postRecords({ apiUrl: cfg.rootkeyApiUrl, recordsPath: cfg.rootkeyRecordsPath, timeoutMs: 5000 }, apiKey, source, records),
    retry: { maxAttempts: 3, initialDelayMs: 1, maxDelayMs: 2 },
    log: out.log,
  });

const statuses = () => server.calls.flatMap((c) => c.results.map((r) => r.status));

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-e2e-"));
  store = new StateStore(dir);
  server = await startFakeRootkey();
  out = quietLog();
  table = new FakeTable(
    [column("ID", "INTEGER", { notNull: true }), column("NAME", "VARCHAR", { length: 40 }), column("AMT", "DECIMAL", { length: 9, scale: 2 })],
    ["ID"],
  );
  for (let i = 1; i <= 5; i++) table.put({ ID: String(i), NAME: `n${i}`, AMT: `${i}.50` });
  db = fakeDb({ "SHOP.ORDERS": table });
});

afterEach(async () => {
  store.close();
  await server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("agent against a ROOTKey API that checks the wire contract", () => {
  it("creates, then versions, leaves unchanged alone, then deletes; sends only what changed", async () => {
    expect(await cycle()).toBe(true);
    expect(statuses()).toEqual(Array(5).fill("created"));
    expect(server.calls[0].apiKey).toBe("rk_conn_orders");
    expect(server.calls[0].body.source).toEqual({
      type: "db2",
      database: "TESTDB",
      schema: "SHOP",
      table: "ORDERS",
      keyColumns: ["ID"],
    });
    expect(server.calls[0].body.records[0]).toMatchObject({ operation: "upsert", key: "1", data: { ID: 1, NAME: "n1", AMT: "1.50" } });

    // Nothing changed: no request at all.
    server.calls.length = 0;
    await cycle();
    expect(server.calls).toEqual([]);

    table.put({ ID: "2", NAME: "changed", AMT: "2.50" }).remove("5");
    await cycle();
    expect(statuses().sort()).toEqual(["deleted", "versioned"]);
    expect(server.live("rk_conn_orders")).toEqual(["1", "2", "3", "4"]);
    expect(server.violations).toEqual([]);
  });

  it("sends 1 to 100 records a request, whatever the table size", async () => {
    for (let i = 6; i <= 250; i++) table.put({ ID: String(i), NAME: "x", AMT: "1.00" });
    await cycle();
    expect(server.calls.map((c) => c.body.records.length)).toEqual([100, 100, 50]);
    expect(server.violations).toEqual([]);
    expect(server.live("rk_conn_orders")).toHaveLength(250);
  });

  it("answers not_found for a delete of a record the API does not hold, and the agent does not loop on it", async () => {
    await cycle();
    server.records.clear();
    table.remove("1");
    await cycle();
    expect(statuses().slice(-1)).toEqual(["not_found"]);
    server.calls.length = 0;
    await cycle();
    expect(server.calls).toEqual([]);
  });

  it("splits a batch the API refuses with 400, delivering everything except the bad record", async () => {
    server.reject.add("3");
    expect(await cycle()).toBe(true);
    expect(server.live("rk_conn_orders")).toEqual(["1", "2", "4", "5"]);
    // The full batch was refused as a whole, then halves, down to the single record.
    const sizes = server.calls.map((c) => `${c.body.records.length}:${c.httpStatus}`);
    expect(sizes[0]).toBe("5:400");
    expect(sizes).toContain("1:400");
    const ref = keyRef("3");
    expect(out.lines.some((l) => l.includes(`rootkey.record.dead_letter: table=SHOP.ORDERS operation=upsert key_hash=${ref.keyHash} key_length=1`))).toBe(true);
    const letter = fs.readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8");
    expect(JSON.parse(letter.trim().split("\n")[0])).toMatchObject({ keyHash: ref.keyHash, keyLength: 1 });
    // The key itself is in neither the log nor the file.
    expect(letter).not.toContain('"key"');

    // The bad record is offered again later, and delivered once the API accepts it.
    server.reject.clear();
    await cycle();
    expect(server.live("rk_conn_orders")).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("retries a 503 and a 429, then succeeds, without duplicating anything", async () => {
    server.failNext.push(503, 429);
    expect(await cycle()).toBe(true);
    expect(server.live("rk_conn_orders")).toHaveLength(5);
    expect(server.calls.filter((c) => c.httpStatus === 200)).toHaveLength(1);
  });

  it("leaves the table for the next cycle when the API stays down, then catches up", async () => {
    server.failNext.push(500, 500, 500);
    expect(await cycle()).toBe(false);
    expect(out.lines.some((l) => l.includes("rootkey.db2.table_failed"))).toBe(true);
    expect(await cycle()).toBe(true);
    expect(server.live("rk_conn_orders")).toHaveLength(5);
  });

  it("stops on 401 without retrying", async () => {
    server.failNext.push(401);
    expect(await cycle()).toBe(false);
    expect(out.lines.some((l) => l.includes("rootkey.connector.fatal"))).toBe(true);
    expect(server.calls).toHaveLength(0);
  });

  it("splits on 413 (body over the limit), with every record still delivered", async () => {
    // Each row carries 1 MiB of text; 100 of them are far over the API's 5 MiB.
    const big = new FakeTable([column("ID", "INTEGER", { notNull: true }), column("T", "VARCHAR", { length: 32000 })], ["ID"]);
    db = fakeDb({ "SHOP.ORDERS": big });
    for (let i = 1; i <= 6; i++) big.put({ ID: String(i), T: String(i).repeat(30_000) });
    // Agent-side size batching keeps requests under 4 MiB already; make the server stricter
    // than the agent to force the API's 413 and the split.
    const cfg = config({ maxRecordBytes: 100_000 });
    server.failNext.push(413);
    expect(await cycle(cfg)).toBe(true);
    expect(server.live("rk_conn_orders")).toHaveLength(6);
    expect(server.violations).toEqual([]);
  });

  it("works in rowchange mode and finds a delete at the periodic full scan", async () => {
    table.meta.columns.push(column("RCT", "TIMESTAMP", { scale: 6, notNull: true, rowChange: true }));
    const cfg = config({ captureMode: "rowchange", fullScanIntervalMinutes: 60 });
    let t = Date.now();
    const run = () =>
      runCycle(cfg, {
        openSource: async () => db,
        store,
        post: (k, s, r) => postRecords({ apiUrl: server.url, recordsPath: cfg.rootkeyRecordsPath }, k, s, r),
        now: () => t,
        retry: { maxAttempts: 1 },
        log: out.log,
      });
    expect(await run()).toBe(true);
    server.calls.length = 0;
    table.put({ ID: "1", NAME: "new", AMT: "9.99" }, "2099-01-01 00:00:00.000000");
    table.remove("2");
    await run();
    expect(statuses()).toEqual(["versioned"]);
    t += 61 * 60_000;
    await run();
    expect(statuses()).toEqual(["versioned", "deleted"]);
    expect(server.live("rk_conn_orders")).toEqual(["1", "3", "4", "5"]);
  });

  describe("scn", () => {
    // Decision: every record carries `scn`, the server's CURRENT TIMESTAMP at
    // the start of the read that found the row, as text ("YYYY-MM-DD HH:MM:SS.ffffff",
    // 26 characters; the API takes at most 40). In rowchange mode that is the
    // watermark. Upserts and deletes alike, in both modes.
    const SCN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/;

    it("is sent on every record in scan mode: upserts and deletes", async () => {
      db.clock = "2026-07-01 10:00:00.123456";
      await cycle();
      db.clock = "2026-07-01 10:05:00.654321";
      table.put({ ID: "1", NAME: "x", AMT: "1.00" }).remove("5");
      await cycle();
      const records = server.calls.flatMap((c) => c.body.records);
      expect(records.length).toBe(7);
      for (const r of records) {
        expect(r.scn).toMatch(SCN);
        expect(r.scn.length).toBeLessThanOrEqual(40);
      }
      expect(records.slice(0, 5).map((r) => r.scn)).toEqual(Array(5).fill("2026-07-01 10:00:00.123456"));
      expect(records.slice(5).map((r) => `${r.operation}:${r.scn}`)).toEqual([
        "upsert:2026-07-01 10:05:00.654321",
        "delete:2026-07-01 10:05:00.654321",
      ]);
      expect(server.violations).toEqual([]);
    });

    it("is the watermark in rowchange mode, in the first (full) read and in the incremental ones", async () => {
      table.meta.columns.push(column("RCT", "TIMESTAMP", { scale: 6, notNull: true, rowChange: true }));
      const cfg = config({ captureMode: "rowchange", fullScanIntervalMinutes: 60 });
      const run = (): Promise<boolean> =>
        runCycle(cfg, {
          openSource: async () => db,
          store,
          post: (k, s, r) => postRecords({ apiUrl: server.url, recordsPath: cfg.rootkeyRecordsPath }, k, s, r),
          retry: { maxAttempts: 1 },
          log: out.log,
        });
      db.clock = "2026-07-01 10:00:00.000001";
      await run();
      expect(new Set(server.calls.flatMap((c) => c.body.records.map((r) => r.scn)))).toEqual(new Set(["2026-07-01 10:00:00.000001"]));
      server.calls.length = 0;
      db.clock = "2026-07-01 10:01:00.999999";
      table.put({ ID: "2", NAME: "y", AMT: "2.00" }, "2026-07-01 10:00:30.000000");
      await run();
      expect(server.calls.flatMap((c) => c.body.records.map((r) => r.scn))).toEqual(["2026-07-01 10:01:00.999999"]);
    });

    it("the API's 40-character limit: the test server refuses a longer scn, and accepts exactly 40", async () => {
      const post = (scn: string): Promise<Response> =>
        fetch(`${server.url}/api-v1/connectors/records`, {
          method: "POST",
          headers: { "x-api-key": "k", "content-type": "application/json" },
          body: JSON.stringify({
            source: { type: "db2", database: "D", schema: "S", table: "T", keyColumns: ["ID"] },
            records: [{ operation: "delete", key: "1", scn }],
          }),
        });
      expect((await post("x".repeat(40))).status).toBe(200);
      expect((await post("x".repeat(41))).status).toBe(400);
      expect(server.violations).toHaveLength(1);
    });
  });
});
