/**
 * Read-side benchmark. NOT part of the normal test run: it only runs when
 * DB2_TEST_BENCH_ROWS is set (and the integration prerequisites hold, see
 * integration.test.ts), because it loads that many rows into a table of its own.
 *
 *   DB2_TEST_PASSWORD_FILE=... DB2_TEST_BENCH_ROWS=1000000 \
 *     npx jest src/readbench.test.ts --coverage=false --forceExit --testTimeout=3600000
 *
 * It measures what a scan costs on the Db2 side and in the agent: the paged
 * keyset read, the rendering of every value to text inside Db2, the decoding,
 * the hash, and the local state (SQLite). The ROOTKey API is a stub that
 * accepts everything instantly. It therefore says NOTHING about end-to-end
 * throughput through ROOTKey, which is bounded by the API (see README).
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { syncTable } from "./capture";
import { openSource } from "./db2";
import { buildScanPlan, decodeRow, pageCursor } from "./schema";
import { StateStore } from "./state";

const ROWS = Number(process.env.DB2_TEST_BENCH_ROWS ?? 0);
const PASSWORD = process.env.DB2_TEST_PASSWORD_FILE
  ? fs.readFileSync(process.env.DB2_TEST_PASSWORD_FILE, "utf-8").trim()
  : process.env.DB2_TEST_PASSWORD;
const HOST = process.env.DB2_TEST_HOST ?? "localhost";
const PORT = Number(process.env.DB2_TEST_PORT ?? 50000);

function reachable(): boolean {
  const probe = spawnSync(
    process.execPath,
    ["-e", `const s=require("net").connect({host:${JSON.stringify(HOST)},port:${PORT}});s.setTimeout(3000,()=>process.exit(1));s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1));`],
    { timeout: 8000 },
  );
  return probe.status === 0;
}

const run = ROWS > 0 && PASSWORD && reachable() ? describe : describe.skip;
const conn = {
  host: HOST,
  port: PORT,
  database: process.env.DB2_TEST_DATABASE ?? "TESTDB",
  user: process.env.DB2_TEST_USER ?? "db2inst1",
  password: PASSWORD ?? "",
  ssl: false,
  platform: "auto" as const,
};

run(`read-side benchmark${ROWS > 0 ? "" : " (skipped: set DB2_TEST_BENCH_ROWS)"}`, () => {
  const SCHEMA = `RKBENCH_${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
  // Loaded in beforeAll: describe bodies run even when the suite is skipped, and the
  // driver does not load on a machine without libxml2 (CI), which would fail the file.
  let ibm: { open(cs: string, opts: unknown): Promise<typeof admin> };
  let admin: { query(q: { sql: string; params?: unknown[] }): Promise<unknown[][]>; close(): Promise<unknown> };

  beforeAll(async () => {
    process.env.DB2CODEPAGE = "1208";
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ibm = require("ibm_db");
    const cs = `DATABASE=${conn.database};HOSTNAME=${HOST};PORT=${PORT};PROTOCOL=TCPIP;UID=${conn.user};PWD=${conn.password};`;
    admin = await ibm.open(cs, { fetchMode: 3 });
    await admin.query({ sql: `CREATE SCHEMA ${SCHEMA}` });
    await admin.query({
      sql: `CREATE TABLE ${SCHEMA}.BIG (
              ID INTEGER NOT NULL PRIMARY KEY, CUSTOMER VARCHAR(40), STATUS CHAR(8), AMOUNT DECIMAL(12,2),
              CREATED TIMESTAMP(6), NOTE VARCHAR(100))`,
    });
    const chunk = 100_000;
    const started = Date.now();
    for (let from = 0; from < ROWS; from += chunk) {
      const n = Math.min(chunk, ROWS - from);
      // Autocommit: one commit per chunk keeps the transaction log small.
      await admin.query({
        sql: `INSERT INTO ${SCHEMA}.BIG
              WITH r(n) AS (VALUES 1 UNION ALL SELECT n + 1 FROM r WHERE n < ${n})
              SELECT ${from} + n, 'customer-' || CHAR(MOD(${from} + n, 9973)), CASE MOD(n, 3) WHEN 0 THEN 'OPEN' WHEN 1 THEN 'PAID' ELSE 'SHIPPED' END,
                     DECIMAL((${from} + n) * 1.37, 12, 2), TIMESTAMP('2026-01-01-00.00.00') + MOD(${from} + n, 86400) SECONDS,
                     'a note of moderate length for row ' || CHAR(${from} + n) || ' ................'
              FROM r`,
      });
    }
    console.log(`loaded ${ROWS} rows in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    // A table without statistics gets a poor plan for the paged read (measured:
    // about a quarter of the speed). Production tables have statistics (automatic
    // RUNSTATS); a freshly loaded one does not until Db2 gets to it, so collect them.
    await admin.query({ sql: `CALL SYSPROC.ADMIN_CMD('RUNSTATS ON TABLE ${SCHEMA}.BIG WITH DISTRIBUTION AND DETAILED INDEXES ALL')` });
  }, 3_600_000);

  afterAll(async () => {
    if (!admin) return;
    await admin.query({ sql: `DROP TABLE ${SCHEMA}.BIG` }).catch(() => undefined);
    await admin.query({ sql: `DROP SCHEMA ${SCHEMA} RESTRICT` }).catch(() => undefined);
    await admin.close();
  }, 600_000);

  it("reads the table", async () => {
    const db = await openSource(conn);
    const meta = await db.describeTable(SCHEMA, "BIG");
    const plan = buildScanPlan({ schema: SCHEMA, table: "BIG", apiKey: "k" }, meta, { mode: "scan", rowChangeSupported: true });

    // 1. Raw read: paged keyset SELECT, values rendered to text in Db2, no decoding.
    let n = 0;
    let after: string[] | undefined;
    let t = Date.now();
    for (;;) {
      const page = await db.scanPage(plan, { after, limit: 1000 });
      n += page.length;
      if (page.length < 1000) break;
      after = pageCursor(plan, page[page.length - 1]);
    }
    const rawMs = Date.now() - t;

    // 2. Read + decode + hash (what a scan does per row before sending).
    n = 0;
    after = undefined;
    t = Date.now();
    for (;;) {
      const page = await db.scanPage(plan, { after, limit: 1000 });
      for (const cells of page) decodeRow(plan, cells, "t");
      n += page.length;
      if (page.length < 1000) break;
      after = pageCursor(plan, page[page.length - 1]);
    }
    const decodeMs = Date.now() - t;

    // 3. The whole scan path with the API stubbed out: read, decode, hash, batch, local state.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-bench-"));
    const store = new StateStore(dir);
    let sent = 0;
    t = Date.now();
    const stats = await syncTable(
      { db, store, post: async (_k, _s, records) => void (sent += records.length) },
      { schema: SCHEMA, table: "BIG", apiKey: "k" },
      { database: "TESTDB", captureMode: "scan", batchSize: 100, maxRecordBytes: 1_048_576, maxDeletePercent: 20, fullScanIntervalMs: 0, maxRowsPerSecond: 0, now: Date.now, log: { log: () => undefined, warn: () => undefined, error: () => undefined } },
    );
    const fullMs = Date.now() - t;
    // 4. The same again: nothing changed, so nothing is sent (hash comparison only).
    t = Date.now();
    const again = await syncTable(
      { db, store, post: async () => undefined },
      { schema: SCHEMA, table: "BIG", apiKey: "k" },
      { database: "TESTDB", captureMode: "scan", batchSize: 100, maxRecordBytes: 1_048_576, maxDeletePercent: 20, fullScanIntervalMs: 0, maxRowsPerSecond: 0, now: Date.now, log: { log: () => undefined, warn: () => undefined, error: () => undefined } },
    );
    const againMs = Date.now() - t;
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    await db.close();

    const rate = (ms: number): string => `${Math.round((ROWS / ms) * 1000).toLocaleString("en")} rows/s (${(ms / 1000).toFixed(1)} s)`;
    console.log(
      [
        `READ-SIDE ONLY, API stubbed. ${ROWS.toLocaleString("en")} rows, 6 columns, page size 1000, Db2 on localhost.`,
        `  1. raw paged read (text rendered in Db2):  ${rate(rawMs)}`,
        `  2. read + decode + hash:                    ${rate(decodeMs)}`,
        `  3. full first scan, stubbed API, state:     ${rate(fullMs)}  sent=${sent} scanned=${stats.scanned}`,
        `  4. second scan, nothing changed:            ${rate(againMs)}  sent=${again.sent} unchanged=${again.unchanged}`,
      ].join("\n"),
    );
    expect(n).toBe(ROWS);
    expect(stats.sent).toBe(ROWS);
    expect(again.sent).toBe(0);
  }, 3_600_000);
});
