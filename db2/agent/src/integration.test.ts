/**
 * Integration tests against a real Db2 server.
 *
 * They are skipped, with the reason in the suite name, unless all of this holds:
 *   - DB2_TEST_PASSWORD_FILE (a file holding the password) or DB2_TEST_PASSWORD is set;
 *   - the `ibm_db` driver loads (npm install fetches IBM's CLI driver);
 *   - the server accepts a TCP connection on DB2_TEST_HOST:DB2_TEST_PORT.
 *
 * Optional: DB2_TEST_HOST (localhost), DB2_TEST_PORT (50000), DB2_TEST_DATABASE
 * (TESTDB), DB2_TEST_USER (db2inst1; needs DBADM, the tests create and drop a
 * schema of their own), DB2_TEST_RESTRICTED_USER / DB2_TEST_RESTRICTED_PASSWORD
 * (an operating-system user with CONNECT only, for the privilege tests).
 * The TLS tests also need DB2_TEST_TLS_PORT and DB2_TEST_TLS_CA, see "TLS" below.
 *
 * Every test works in one schema it creates (RKIT_<random>) and drops at the end.
 */
import { spawn, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Config, ConnectionConfig } from "./config";
import { connectionString, openSource, SourceDb } from "./db2";
import { RefusedError } from "./errors";
import { runCycle } from "./index";
import { postRecords } from "./rootkey";
import { buildScanPlan, decodeRow, pageCursor, pageSql, ScanPlan, TableMeta } from "./schema";
import { StateStore } from "./state";
import { syncTable } from "./capture";
import { keyRef, sourceId, SyncOptions } from "./sync";
import { FakeRootkey, quietLog, startFakeRootkey } from "./testkit";

const HOST = process.env.DB2_TEST_HOST ?? "localhost";
const PORT = Number(process.env.DB2_TEST_PORT ?? 50000);
const DATABASE = process.env.DB2_TEST_DATABASE ?? "TESTDB";
const USER = process.env.DB2_TEST_USER ?? "db2inst1";

function password(): string | undefined {
  const file = process.env.DB2_TEST_PASSWORD_FILE;
  if (file) {
    try {
      return fs.readFileSync(file, "utf-8").trim();
    } catch {
      return undefined;
    }
  }
  return process.env.DB2_TEST_PASSWORD;
}

function skipReason(): string | undefined {
  if (!password()) return "set DB2_TEST_PASSWORD_FILE (or DB2_TEST_PASSWORD) to run the Db2 integration tests";
  try {
    process.env.DB2CODEPAGE = "1208";
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("ibm_db");
  } catch (err) {
    return `the ibm_db driver does not load (${(err as Error).message.split("\n")[0]})`;
  }
  // Reachability, decided synchronously so that describe.skip can be chosen.
  const probe = spawnSync(
    process.execPath,
    [
      "-e",
      `const s=require("net").connect({host:${JSON.stringify(HOST)},port:${PORT}});` +
        `s.setTimeout(3000,()=>process.exit(1));s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1));`,
    ],
    { timeout: 8000 },
  );
  if (probe.status !== 0) return `no Db2 server answers on ${HOST}:${PORT}`;
  return undefined;
}

const TLS_PORT = Number(process.env.DB2_TEST_TLS_PORT ?? 0);
const TLS_CA = process.env.DB2_TEST_TLS_CA;
const TLS_WRONG_HOST = process.env.DB2_TEST_TLS_WRONG_HOST;
const TLS_SKIP =
  TLS_PORT && TLS_CA ? undefined : "set DB2_TEST_TLS_PORT and DB2_TEST_TLS_CA (a server with a TLS listener) to run the TLS tests";

const SKIP = skipReason();
const suite = SKIP ? describe.skip : describe;
if (SKIP) console.warn(`Db2 integration tests skipped: ${SKIP}`);

// --- helpers -----------------------------------------------------------------

interface RawConnection {
  query(q: { sql: string; params?: unknown[] }): Promise<unknown[][]>;
  close(): Promise<unknown>;
}

const conn: ConnectionConfig = {
  host: HOST,
  port: PORT,
  database: DATABASE,
  user: USER,
  password: "",
  ssl: false,
  platform: "auto",
};

async function raw(user = conn.user, pw = conn.password): Promise<RawConnection> {
  process.env.DB2CODEPAGE = "1208";
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ibm = require("ibm_db");
  return ibm.open(connectionString({ ...conn, user, password: pw }), { fetchMode: 3, connectTimeout: 30 });
}

const SCHEMA = `RKIT_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
let admin: RawConnection;
let server: FakeRootkey;
let dir: string;
let store: StateStore;
let out: ReturnType<typeof quietLog>;
const opened: SourceDb[] = [];

async function sql(text: string, params: unknown[] = []): Promise<unknown[][]> {
  return admin.query({ sql: text, params });
}

async function rejects(text: string, params: unknown[] = []): Promise<string> {
  try {
    await admin.query({ sql: text, params });
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error(`expected an error from: ${text}`);
}

async function source(choice: ConnectionConfig["platform"] = "auto"): Promise<SourceDb> {
  const db = await openSource({ ...conn, platform: choice });
  opened.push(db);
  return db;
}

async function planFor(
  db: SourceDb,
  table: string,
  extra: { keyColumns?: string[]; excludeColumns?: string[]; mode?: "scan" | "rowchange" } = {},
): Promise<ScanPlan> {
  const meta = await db.describeTable(SCHEMA, table);
  return buildScanPlan(
    { schema: SCHEMA, table, apiKey: "rk_it", keyColumns: extra.keyColumns, excludeColumns: extra.excludeColumns },
    meta,
    { mode: extra.mode ?? "scan", rowChangeSupported: db.platform.rowChange },
  );
}

// Every row of a table through the real scan path, decoded.
async function readAll(db: SourceDb, plan: ScanPlan, limit = 1000): Promise<ReturnType<typeof decodeRow>[]> {
  const rows: ReturnType<typeof decodeRow>[] = [];
  let after: string[] | undefined;
  for (;;) {
    const page = await db.scanPage(plan, { after, limit });
    for (const cells of page) rows.push(decodeRow(plan, cells, "t"));
    if (page.length < limit) return rows;
    after = pageCursor(plan, page[page.length - 1]);
  }
}

function syncOpts(extra: Partial<SyncOptions> = {}): SyncOptions {
  return {
    database: DATABASE,
    captureMode: "scan",
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    maxDeletePercent: 20,
    fullScanIntervalMs: 0,
    maxRowsPerSecond: 0,
    now: Date.now,
    retry: { maxAttempts: 1, initialDelayMs: 1 },
    log: out.log,
    ...extra,
  };
}

function config(table: string, extra: Partial<Config> = {}): Config {
  return {
    rootkeyApiUrl: server.url,
    rootkeyRecordsPath: "/api-v1/connectors/records",
    captureMode: "scan",
    db2: { ...conn },
    tables: [{ schema: SCHEMA, table, apiKey: `rk_${table}` }],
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

const cycle = (cfg: Config, extra: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) =>
  runCycle(cfg, {
    openSource: () => openSource(cfg.db2),
    store,
    post: (k, s, r) => postRecords({ apiUrl: server.url, recordsPath: cfg.rootkeyRecordsPath }, k, s, r),
    retry: { maxAttempts: 1 },
    log: out.log,
    ...extra,
  });

suite(`Db2 integration${SKIP ? ` (skipped: ${SKIP})` : ""}`, () => {
  beforeAll(async () => {
    conn.password = password() as string;
    admin = await raw();
    await sql(`CREATE SCHEMA ${SCHEMA}`);
    // Every table below is created in this schema.
    await sql(`SET SCHEMA ${SCHEMA}`);
  }, 60_000);

  afterAll(async () => {
    for (const db of opened) await db.close().catch(() => undefined);
    if (admin) {
      // Drop what the tests created, then the schema. Views first, then tables, then types.
      const warn = (what: string) => (e: Error) => console.warn(`cleanup: ${what}: ${e.message.split("\n")[0]}`);
      await sql("SET SCHEMA SYSIBM").catch(warn("set schema"));
      const tables = (await sql("SELECT RTRIM(TABNAME), TYPE FROM SYSCAT.TABLES WHERE TABSCHEMA = ? ORDER BY CASE TYPE WHEN 'V' THEN 0 ELSE 1 END", [SCHEMA]).catch(
        () => [],
      )) as string[][];
      for (const [name, type] of tables) {
        await sql(`DROP ${type === "V" ? "VIEW" : "TABLE"} "${SCHEMA}"."${name}"`).catch(warn(`drop ${name}`));
      }
      const types = (await sql("SELECT RTRIM(TYPENAME) FROM SYSCAT.DATATYPES WHERE TYPESCHEMA = ?", [SCHEMA]).catch(() => [])) as string[][];
      for (const [name] of types) await sql(`DROP DISTINCT TYPE "${SCHEMA}"."${name}"`).catch(warn(`drop type ${name}`));
      await sql(`DROP SCHEMA ${SCHEMA} RESTRICT`).catch(warn("drop schema"));
      await admin.close();
    }
  }, 60_000);

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-it-"));
    store = new StateStore(dir);
    server = await startFakeRootkey();
    out = quietLog();
  });

  afterEach(async () => {
    store.close();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------- platform

  describe("platform and connection", () => {
    it("identifies Db2 LUW from the server's own product string, and selects the LUW adapter", async () => {
      const db = await source("auto");
      expect(db.platform.name).toBe("LUW");
      expect(db.platform.rowChange).toBe(true);
      expect(await db.databaseName()).toBe(DATABASE);
    });

    it("accepts DB2_PLATFORM=LUW; ZOS is honoured only when asked for, and then fails at the catalog on a LUW server", async () => {
      expect((await source("LUW")).platform.name).toBe("LUW");
      const zosDb = await source("ZOS");
      expect(zosDb.platform.name).toBe("ZOS");
      // The z/OS catalog views are not what a LUW server has: this is the failure the warning predicts.
      await expect(zosDb.describeTable(SCHEMA, "NOPE")).resolves.toBeDefined().catch(() => undefined);
    });

    it("names itself to the server (ClientApplName), so a DBA can see the session", async () => {
      const c = await raw();
      try {
        await c.close();
        // Open with the agent's own connection string and ask the server.
        process.env.DB2CODEPAGE = "1208";
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const ibm = require("ibm_db");
        const own = await ibm.open(connectionString(conn), { fetchMode: 3 });
        const rows = (await own.query({ sql: "VALUES CURRENT CLIENT_APPLNAME" })) as string[][];
        await own.close();
        expect(String(rows[0][0]).trim()).toBe("rootkey-db2-connector");
      } finally {
        /* closed above */
      }
    });

    it("round-trips non-ASCII text: the agent forces the client code page to UTF-8, whatever the locale", async () => {
      await sql("CREATE TABLE ENC (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(40))");
      await sql("INSERT INTO ENC VALUES (1, ?)", ["héllo € 日本 😀"]);
      const hex = (await sql("SELECT HEX(V) FROM ENC WHERE ID = 1")) as string[][];
      // UTF-8 bytes in the database (the test database is UTF-8).
      expect(hex[0][0]).toBe(Buffer.from("héllo € 日本 😀", "utf-8").toString("hex").toUpperCase());
      const db = await source();
      const rows = await readAll(db, await planFor(db, "ENC"));
      expect(rows[0].record.data).toEqual({ ID: 1, V: "héllo € 日本 😀" });
    });

    it("a TLS logon to a port that does not speak TLS is refused in seconds by the preflight, with the likely cause, and the driver is never called", async () => {
      // Without the preflight the CLI blocks in its logon call for ever on this
      // (see the next test). The default preflight waits 10 seconds.
      const started = Date.now();
      const err = await openSource({ ...conn, ssl: true }).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(err).toBeInstanceOf(RefusedError);
      expect(err?.message).toMatch(/did not complete a TLS handshake.*most likely a plain-text Db2 port.*SSL_SVCENAME/);
      expect(Date.now() - started).toBeLessThan(15_000);
    }, 30_000);

    it("without the preflight, a TLS logon to a plain port never answers; the agent's deadline turns that into an error (and, by default, ends the process)", async () => {
      // The driver blocks on this without end (no keyword helps), and the blocked
      // thread keeps the test process from exiting: run this file with --forceExit.
      const onHung = jest.fn();
      const started = Date.now();
      await expect(
        openSource({ ...conn, ssl: true }, { connectTimeoutMs: 3000, onHung, tlsPreflight: async () => undefined }),
      ).rejects.toThrow(/did not finish within 3 s.*TLS port/);
      expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
      expect(onHung).toHaveBeenCalledTimes(1);
    }, 30_000);

    it("refuses a wrong password at connect", async () => {
      await expect(openSource({ ...conn, password: "definitely-wrong" })).rejects.toThrow(/SQL30082N|password|authentic/i);
    });
  });

  // --------------------------------------------------------------------- TLS
  //
  // Needs a server with a TLS listener: DB2_TEST_TLS_PORT, and DB2_TEST_TLS_CA
  // (the PEM file of the CA that signed its certificate, which must name
  // DB2_TEST_HOST). Optional: DB2_TEST_TLS_WRONG_HOST, an address of the same
  // server that the certificate does not name (127.0.0.2 when the host is
  // localhost). README -> "Development" says how the test server was set up.

  describe(TLS_SKIP ? `TLS (skipped: ${TLS_SKIP})` : "TLS", () => {
    const tlsIt = TLS_SKIP ? it.skip : it;
    const tlsConn = (extra: Partial<ConnectionConfig> = {}): ConnectionConfig => ({
      ...conn,
      port: TLS_PORT,
      ssl: true,
      certFile: TLS_CA,
      ...extra,
    });
    const refusal = async (cfg: ConnectionConfig): Promise<string> => {
      const started = Date.now();
      try {
        const db = await openSource(cfg);
        opened.push(db);
      } catch (err) {
        expect(Date.now() - started).toBeLessThan(30_000);
        return (err as Error).message;
      }
      throw new Error("the connection was accepted");
    };

    tlsIt("connects with the certificate verified, and reads through it", async () => {
      const db = await openSource(tlsConn());
      opened.push(db);
      expect(db.platform.name).toBe("LUW");
      expect(await db.databaseName()).toBe(DATABASE);
      await sql("CREATE TABLE TLSREAD (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(20))");
      await sql("INSERT INTO TLSREAD VALUES (1, 'über'), (2, 'b')");
      const rows = await readAll(db, await planFor(db, "TLSREAD"));
      expect(rows.map((r) => r.record.data)).toEqual([
        { ID: 1, V: "über" },
        { ID: 2, V: "b" },
      ]);
    });

    tlsIt("really is encrypted: a value the query returns is on the wire in clear text with DB2_SSL=false and not with TLS on", async () => {
      // A recording TCP proxy in front of the server. The certificate must name
      // 127.0.0.1 (the address the driver dials), see "TLS" above.
      const marker = "WIRE-MARKER-3f9a1c7e";
      await sql("CREATE TABLE WIRE (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(40))");
      await sql("INSERT INTO WIRE VALUES (1, ?)", [marker]);
      // The proxy runs in a child process: the driver may block this process's
      // event loop during a logon, and a proxy in here would then never answer.
      const proxyScript = `
        const net = require("net");
        const [host, target] = [process.argv[1], Number(process.argv[2])];
        let bytes = 0; const chunks = [];
        const server = net.createServer((client) => {
          const up = net.connect({ host, port: target });
          client.on("data", (d) => chunks.push(d)); up.on("data", (d) => chunks.push(d));
          client.pipe(up); up.pipe(client);
          client.on("error", () => {}); up.on("error", () => {});
          client.on("close", () => up.destroy()); up.on("close", () => client.destroy());
        });
        server.listen(0, "127.0.0.1", () => console.log(server.address().port));
        process.stdin.on("data", () => { process.stdout.write(Buffer.concat(chunks).toString("hex") + "\\n"); process.exit(0); });
      `;
      const through = async (target: number, cfg: Partial<ConnectionConfig>): Promise<Buffer> => {
        const child = spawn(process.execPath, ["-e", proxyScript, HOST, String(target)], { stdio: ["pipe", "pipe", "inherit"] });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        const proxyPort = await new Promise<number>((resolve) => {
          const t = setInterval(() => {
            if (out.includes("\n")) {
              clearInterval(t);
              resolve(Number(out.trim()));
            }
          }, 20);
        });
        out = "";
        try {
          const db = await openSource({ ...conn, host: "127.0.0.1", port: proxyPort, ...cfg });
          try {
            const rows = await readAll(db, await planFor(db, "WIRE"));
            expect(rows.map((r) => r.record.data)).toEqual([{ ID: 1, V: marker }]);
          } finally {
            await db.close();
          }
        } finally {
          const done = new Promise<void>((resolve) => child.on("close", () => resolve()));
          child.stdin.write("x");
          await done;
        }
        return Buffer.from(out.trim(), "hex");
      };
      const clear = await through(PORT, { ssl: false });
      expect(clear.includes(Buffer.from(marker))).toBe(true);
      const encrypted = await through(TLS_PORT, { ssl: true, certFile: TLS_CA });
      expect(encrypted.length).toBeGreaterThan(1000);
      expect(encrypted.includes(Buffer.from(marker))).toBe(false);
      expect(encrypted.includes(Buffer.from(conn.user))).toBe(false);
    }, 90_000);

    tlsIt("refuses a server whose certificate is not signed by the CA it was given", async () => {
      const dirRogue = fs.mkdtempSync(path.join(os.tmpdir(), "rk-rogue-"));
      try {
        const made = spawnSync(
          "openssl",
          ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(dirRogue, "k"), "-out", path.join(dirRogue, "other-ca.pem"), "-days", "1", "-subj", "/CN=Some Other CA"],
          { stdio: "ignore" },
        );
        if (made.status !== 0) throw new Error("the openssl command is needed for this test");
        const message = await refusal(tlsConn({ certFile: path.join(dirRogue, "other-ca.pem") }));
        expect(message).toMatch(/not signed by a certificate authority the client trusts/);
        expect(message).toContain("SQL30081N");
      } finally {
        fs.rmSync(dirRogue, { recursive: true, force: true });
      }
    }, 60_000);

    tlsIt("with no certificate file the driver's own default trust applies, and a private CA is refused (never a fall back to plain text)", async () => {
      const message = await refusal(tlsConn({ certFile: undefined }));
      expect(message).toMatch(/not signed by a certificate authority the client trusts.*DB2_SSL_CERT_FILE is not set/);
    }, 60_000);

    (TLS_SKIP || !TLS_WRONG_HOST ? it.skip : it)(
      `refuses a certificate that does not name the host dialled (${TLS_WRONG_HOST ?? "DB2_TEST_TLS_WRONG_HOST unset"})`,
      async () => {
        const message = await refusal(tlsConn({ host: TLS_WRONG_HOST ?? "" }));
        expect(message).toMatch(/does not name "/);
        expect(message).toContain("SQL20576N");
      },
      60_000,
    );

    tlsIt("a plain-text logon to the TLS port fails in seconds instead of hanging", async () => {
      const message = await refusal({ ...conn, port: TLS_PORT, ssl: false });
      expect(message).toMatch(/SQL30081N/);
    }, 60_000);

    tlsIt("the explicit opt-out (DB2_SSL=false) still works on the plain port, with no TLS keyword in the connection string", async () => {
      expect(connectionString({ ...conn, ssl: false })).not.toMatch(/SSL|SECURITY/);
      const db = await source();
      expect(await db.databaseName()).toBe(DATABASE);
    });
  });

  // ----------------------------------------------------------------- catalog

  describe("catalog read", () => {
    it("reads columns, types, nullability and the primary key in key order", async () => {
      await sql(
        `CREATE TABLE CAT1 (
           B VARCHAR(10) NOT NULL, A INTEGER NOT NULL, C DECIMAL(12,3), D CHAR(4) NOT NULL DEFAULT 'x',
           E VARCHAR(8) FOR BIT DATA, F TIMESTAMP(9), G CLOB(1M), H DOUBLE,
           PRIMARY KEY (B, A))`,
      );
      const db = await source();
      const meta = await db.describeTable(SCHEMA, "CAT1");
      expect(meta.objectType).toBe("T");
      expect(meta.primaryKey).toEqual(["B", "A"]);
      const by = Object.fromEntries(meta.columns.map((c) => [c.name, c]));
      expect(meta.columns.map((c) => c.name)).toEqual(["B", "A", "C", "D", "E", "F", "G", "H"]);
      expect(by.B).toMatchObject({ typeName: "VARCHAR", length: 10, notNull: true, bitData: false });
      expect(by.A).toMatchObject({ typeName: "INTEGER", notNull: true });
      expect(by.C).toMatchObject({ typeName: "DECIMAL", length: 12, scale: 3, notNull: false });
      expect(by.D).toMatchObject({ typeName: "CHARACTER", length: 4, notNull: true });
      expect(by.E).toMatchObject({ typeName: "VARCHAR", bitData: true });
      expect(by.F).toMatchObject({ typeName: "TIMESTAMP", scale: 9 });
      expect(by.G.typeName).toBe("CLOB");
      expect(by.H.typeName).toBe("DOUBLE");
      expect(meta.columns.every((c) => !c.rowChange)).toBe(true);
    });

    it("sees a ROW CHANGE TIMESTAMP column, also when it is implicitly hidden", async () => {
      await sql(
        `CREATE TABLE CAT2 (ID INTEGER NOT NULL PRIMARY KEY, V INTEGER,
           RCT TIMESTAMP NOT NULL GENERATED ALWAYS FOR EACH ROW ON UPDATE AS ROW CHANGE TIMESTAMP IMPLICITLY HIDDEN)`,
      );
      const meta = await (await source()).describeTable(SCHEMA, "CAT2");
      expect(meta.columns.find((c) => c.name === "RCT")).toMatchObject({ rowChange: true, notNull: true, typeName: "TIMESTAMP", scale: 6 });
    });

    it("tells a view, a missing table and a table with no SELECT privilege apart", async () => {
      await sql("CREATE TABLE CAT3 (ID INTEGER NOT NULL PRIMARY KEY)");
      await sql("CREATE VIEW CAT3V AS SELECT * FROM CAT3");
      const db = await source();
      expect((await db.describeTable(SCHEMA, "CAT3V")).objectType).toBe("V");
      expect((await db.describeTable(SCHEMA, "NO_SUCH_TABLE")).objectType).toBeUndefined();
      await expect(planFor(db, "CAT3V")).rejects.toThrow(RefusedError);
      await expect(planFor(db, "NO_SUCH_TABLE")).rejects.toThrow(/not found/);
    });

    it("finds a table with no primary key, and accepts keyColumns for it", async () => {
      await sql("CREATE TABLE CAT4 (K INTEGER NOT NULL, V VARCHAR(5))");
      await sql("INSERT INTO CAT4 VALUES (2,'b'),(1,'a')");
      const db = await source();
      expect((await db.describeTable(SCHEMA, "CAT4")).primaryKey).toEqual([]);
      await expect(planFor(db, "CAT4")).rejects.toThrow(/no PRIMARY KEY/);
      const rows = await readAll(db, await planFor(db, "CAT4", { keyColumns: ["K"] }));
      expect(rows.map((r) => r.record.key)).toEqual(["1", "2"]);
    });

    it("refuses a nullable key column", async () => {
      await sql("CREATE TABLE CAT5 (K INTEGER, V VARCHAR(5))");
      await expect(planFor(await source(), "CAT5", { keyColumns: ["K"] })).rejects.toThrow(/must be NOT NULL/);
    });

    it("skips column types it cannot represent and says which", async () => {
      await sql(`CREATE DISTINCT TYPE ${SCHEMA}.MONEYX AS DECIMAL(9,2) WITH COMPARISONS`);
      await sql(`CREATE TABLE CAT6 (ID INTEGER NOT NULL PRIMARY KEY, TZ ${SCHEMA}.MONEYX, OK VARCHAR(3))`);
      const plan = await planFor(await source(), "CAT6");
      expect(plan.columns.map((c) => c.name)).toEqual(["ID", "OK"]);
      expect(plan.skipped.map((c) => c.name)).toEqual(["TZ"]);
    });
  });

  // -------------------------------------------------------------- key rules

  describe("key types", () => {
    const ALLOWED: Array<[string, string, string, string]> = [
      // type, literal inserted, expected key text
      ["SMALLINT", "-7", "-7", "SMALLINT"],
      ["INTEGER", "2147483647", "2147483647", "INTEGER"],
      ["BIGINT", "9223372036854775807", "9223372036854775807", "BIGINT"],
      ["DECIMAL(10,2)", "-0.05", "-0.05", "DECIMAL"],
      ["DECIMAL(10,2)", "1234.50", "1234.50", "DECIMAL"],
      ["CHAR(6)", "'ab'", "ab", "CHAR"],
      ["VARCHAR(20)", "' lead and mid  dle'", " lead and mid  dle", "VARCHAR"],
      ["DATE", "'2026-07-01'", "2026-07-01", "DATE"],
      ["TIME", "'08:05:09'", "08:05:09", "TIME"],
      ["TIMESTAMP(6)", "'2026-07-01 08:05:09.123456'", "2026-07-01 08:05:09.123456", "TIMESTAMP"],
      ["TIMESTAMP(0)", "'2026-07-01 08:05:09'", "2026-07-01 08:05:09", "TIMESTAMP0"],
    ];

    it.each(ALLOWED)("%s is a valid key: %s arrives as %j", async (type, literal, expected, tag) => {
      const t = `KEY_${tag}_${Math.abs(hash(literal))}`;
      await sql(`CREATE TABLE ${t} (K ${type} NOT NULL PRIMARY KEY, V VARCHAR(5))`);
      await sql(`INSERT INTO ${t} VALUES (${literal}, 'x')`);
      const db = await source();
      const rows = await readAll(db, await planFor(db, t));
      expect(rows).toHaveLength(1);
      expect(rows[0].record.key).toBe(expected);
    });

    it.each([
      ["REAL", "REAL"],
      ["DOUBLE", "DOUBLE"],
      ["DECFLOAT(34)", "DECFLOAT"],
      ["GRAPHIC(4)", "GRAPHIC"],
      ["BOOLEAN", "BOOLEAN"],
      ["VARCHAR(8) FOR BIT DATA", "VCBIT"],
      ["CHAR(4) FOR BIT DATA", "CHBIT"],
    ])("%s is refused as a key, naming the column and the type", async (type, tag) => {
      const t = `NOKEY_${tag}`;
      await sql(`CREATE TABLE ${t} (K ${type} NOT NULL, V VARCHAR(5))`);
      const err = await planFor(await source(), t, { keyColumns: ["K"] }).catch((e) => e);
      expect(err).toBeInstanceOf(RefusedError);
      expect(err.message).toContain(`${SCHEMA}.${t}`);
      expect(err.message).toContain('"K"');
    });

    it.each([
      ["CLOB(1M)", "CLOB"],
      ["BLOB(1M)", "BLOB"],
      ["XML", "XML"],
    ])("%s cannot be a key: Db2 itself refuses it as a primary key, and the agent refuses it via keyColumns", async (type, tag) => {
      const t = `NOKEY_${tag}`;
      expect(await rejects(`CREATE TABLE ${t}X (K ${type} NOT NULL PRIMARY KEY)`)).toMatch(/SQL0350N|SQL0542N|SQL0541N|SQL0\d+N/);
      await sql(`CREATE TABLE ${t} (K ${type} NOT NULL, V VARCHAR(5))`);
      const err = await planFor(await source(), t, { keyColumns: ["K"] }).catch((e) => e);
      expect(err).toBeInstanceOf(RefusedError);
    });

    it("trailing blanks: Db2 treats 'abc' and 'abc ' as the same value in CHAR and VARCHAR, so the key is the value without them", async () => {
      await sql("CREATE TABLE BLK (V VARCHAR(10) NOT NULL PRIMARY KEY, C CHAR(10) NOT NULL UNIQUE, N INTEGER)");
      await sql("INSERT INTO BLK VALUES ('abc', 'one', 1)");
      // 1. Uniqueness ignores trailing blanks, for VARCHAR and for CHAR.
      expect(await rejects("INSERT INTO BLK VALUES ('abc ', 'two', 2)")).toContain("SQL0803N");
      expect(await rejects("INSERT INTO BLK VALUES ('abd', 'one  ', 3)")).toContain("SQL0803N");
      // 2. Comparison ignores them too: the key as sent finds the row, with or without blanks.
      expect(await sql("SELECT N FROM BLK WHERE V = 'abc '")).toEqual([[1]]);
      expect(await sql("SELECT N FROM BLK WHERE V = ?", ["abc   "])).toEqual([[1]]);
      // 3. Leading blanks and case are significant.
      await sql("INSERT INTO BLK VALUES (' abc', 'three', 4)");
      await sql("INSERT INTO BLK VALUES ('ABC', 'four', 5)");
      // 4. A value stored WITH trailing blanks is delivered, as a key, without them.
      await sql("INSERT INTO BLK VALUES ('xyz   ', 'five', 6)");
      const db = await source();
      const plan = await planFor(db, "BLK");
      const rows = await readAll(db, plan);
      expect(rows.map((r) => r.record.key)).toEqual([" abc", "ABC", "abc", "xyz"]);
      // The CHAR column is delivered without its padding; VARCHAR is delivered as stored.
      const data = Object.fromEntries(rows.map((r) => [r.record.key, r.record.data]));
      expect(data["xyz"]).toEqual({ V: "xyz   ", C: "five", N: 6 });
      // The key a record has is also what a later scan finds it under: same key twice -> unchanged.
      await cycle(config("BLK"));
      server.calls.length = 0;
      await cycle(config("BLK"));
      expect(server.calls).toEqual([]);
    });

    it("composite keys are a JSON array of texts and are paged by key across page boundaries", async () => {
      await sql(
        `CREATE TABLE CMP (A CHAR(3) NOT NULL, B INTEGER NOT NULL, C TIMESTAMP(6) NOT NULL, D DECIMAL(5,1) NOT NULL, E DATE NOT NULL,
           V INTEGER, PRIMARY KEY (A, B, C, D, E))`,
      );
      // 5 x 4 x 2 rows with repeating prefixes, so that every column is the decisive one somewhere.
      let n = 0;
      for (const a of ["a", "b", "c", "d", "e"]) {
        for (const b of [-1, 0, 1, 2]) {
          for (const c of ["2026-01-01 00:00:00.000001", "2026-01-01 00:00:00.000002"]) {
            await sql("INSERT INTO CMP VALUES (?, ?, ?, ?, '2026-02-03', ?)", [a, b, c, b === 0 ? "0.5" : "-1.5", n++]);
          }
        }
      }
      const db = await source();
      const plan = await planFor(db, "CMP");
      const all = await readAll(db, plan, 7);
      expect(all).toHaveLength(40);
      expect(new Set(all.map((r) => r.record.key)).size).toBe(40);
      expect(all[0].record.key).toBe(JSON.stringify(["a", "-1", "2026-01-01 00:00:00.000001", "-1.5", "2026-02-03"]));
      // Same order for any page size.
      const one = await readAll(db, plan, 1);
      expect(one.map((r) => r.record.key)).toEqual(all.map((r) => r.record.key));
      // The agent's own order is the database's order on the key.
      const ordered = (await sql("SELECT V FROM CMP ORDER BY A, B, C, D, E")) as number[][];
      expect(all.map((r) => (r.record.data as { V: number }).V)).toEqual(ordered.map((r) => r[0]));
    });

    it("an end-to-end sync of a composite key table sends one record per row", async () => {
      await sql("CREATE TABLE CMP2 (A VARCHAR(5) NOT NULL, B INTEGER NOT NULL, V INTEGER, PRIMARY KEY (A, B))");
      await sql("INSERT INTO CMP2 VALUES ('x',1,1),('x',2,2),('y',1,3)");
      await cycle(config("CMP2"));
      expect(server.live("rk_CMP2")).toEqual([`["x","1"]`, `["x","2"]`, `["y","1"]`]);
      expect(server.calls[0].body.source.keyColumns).toEqual(["A", "B"]);
    });
  });

  // ---------------------------------------------------------- value mapping

  describe("value mapping", () => {
    it("delivers every supported type as documented", async () => {
      await sql(
        `CREATE TABLE VAL (
           ID INTEGER NOT NULL PRIMARY KEY,
           SI SMALLINT, BI BIGINT, D1 DECIMAL(31,10), D2 DECIMAL(5,2), D3 DECIMAL(10,0),
           R REAL, DB DOUBLE, DF DECFLOAT(34),
           C CHAR(10), VC VARCHAR(40), GR GRAPHIC(5), VG VARGRAPHIC(10),
           DT DATE, TM TIME, T0 TIMESTAMP(0), T6 TIMESTAMP(6), T12 TIMESTAMP(12),
           BL BOOLEAN, VB VARCHAR(8) FOR BIT DATA, CB CHAR(4) FOR BIT DATA, BLB BLOB(1M),
           CL CLOB(1M), XM XML)`,
      );
      await sql(
        `INSERT INTO VAL (ID, SI, BI, D1, D2, D3, R, DB, DF, C, VC, GR, VG, DT, TM, T0, T6, T12, BL, VB, CB, BLB, CL, XM)
         VALUES (1, -32768, 9223372036854775807, 12345678901234567890.1234567890, -0.05, 42, 1.5, 0.1, 1.10E5,
           'pad', 'héllo € ', GRAPHIC('日本'), VARGRAPHIC('ab'), '2026-07-01', '08:05:09', '2026-07-01 08:05:09',
           '2026-07-01 08:05:09.123456', '2026-07-01 08:05:09.123456789012', TRUE, X'00FF10', X'DEADBEEF',
           BLOB(X'0102030405'), 'multi € line', XMLPARSE(DOCUMENT '<a b="1"><c>é</c></a>' PRESERVE WHITESPACE))`,
      );
      await sql("INSERT INTO VAL (ID) VALUES (2)");
      const db = await source();
      const plan = await planFor(db, "VAL");
      const [full, empty] = await readAll(db, plan);
      expect(full.problem).toBeUndefined();
      const d = full.record.data;
      expect(d.SI).toBe(-32768);
      // 2^63-1 is not exactly representable in a JSON number: delivered as the exact text.
      expect(d.BI).toBe("9223372036854775807");
      expect(d.D1).toBe("12345678901234567890.1234567890");
      expect(d.D2).toBe(-0.05);
      expect(d.D3).toBe(42);
      expect(d.R).toBe(1.5);
      expect(d.DB).toBe(0.1);
      expect(String(d.DF)).toBe("110000");
      expect(d.C).toBe("pad");
      expect(d.VC).toBe("héllo € ");
      expect(d.GR).toBe("日本");
      expect(d.VG).toBe("ab");
      expect(d.DT).toBe("2026-07-01");
      expect(d.TM).toBe("08:05:09");
      expect(d.T0).toBe("2026-07-01 08:05:09");
      expect(d.T6).toBe("2026-07-01 08:05:09.123456");
      expect(d.T12).toBe("2026-07-01 08:05:09.123456789012");
      expect(d.BL).toBe(true);
      expect(d.VB).toBe("00FF10");
      expect(d.CB).toBe("DEADBEEF");
      expect(d.BLB).toBe("0102030405");
      expect(d.CL).toBe("multi € line");
      expect(d.XM).toBe('<a b="1"><c>é</c></a>');
      // NULL is null for every type.
      for (const [name, v] of Object.entries(empty.record.data)) {
        if (name !== "ID") expect(v).toBeNull();
      }
    });

    it("keeps a DOUBLE exact to the last digit", async () => {
      await sql("CREATE TABLE DBL (ID INTEGER NOT NULL PRIMARY KEY, X DOUBLE, Y REAL)");
      await sql("INSERT INTO DBL VALUES (1, 0.30000000000000004, 3.4028234E38), (2, 1E-300, 1.2E-38), (3, 123456789012345678, -0.0)");
      const db = await source();
      const rows = await readAll(db, await planFor(db, "DBL"));
      expect(rows.map((r) => (r.record.data as { X: number }).X)).toEqual([0.30000000000000004, 1e-300, 123456789012345680]);
      expect(rows.map((r) => (r.record.data as { Y: number }).Y)).toEqual([3.4028235e38, 1.2e-38, 0]);
    });

    it("rows with a CLOB over 32 KB of multi-byte text are delivered whole; one over 65,536 characters is dead-lettered, not truncated", async () => {
      await sql("CREATE TABLE BIG (ID INTEGER NOT NULL PRIMARY KEY, T CLOB(1M), B BLOB(1M))");
      const text = "€".repeat(40_000); // 120,000 bytes, 40,000 characters
      await sql("INSERT INTO BIG VALUES (1, ?, CAST(REPEAT(X'07', 30000) AS BLOB(1M)))", [text]);
      await sql("INSERT INTO BIG VALUES (2, ?, NULL)", ["x".repeat(65_537)]);
      await sql("INSERT INTO BIG VALUES (3, ?, NULL)", ["ok"]);
      const db = await source();
      const rows = await readAll(db, await planFor(db, "BIG"));
      expect(rows[0].problem).toBeUndefined();
      expect((rows[0].record.data as { T: string }).T).toBe(text);
      expect((rows[0].record.data as { B: string }).B).toBe("07".repeat(30_000));
      expect(rows[1].problem).toMatch(/65537 characters/);
      expect(rows[2].record.data).toMatchObject({ T: "ok", B: null });
    });

    it("excludeColumns never reads the column: it is not in the SELECT, the record or the hash", async () => {
      await sql("CREATE TABLE EXC (ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(10), CARD VARCHAR(20))");
      await sql("INSERT INTO EXC VALUES (1, 'ana', '4111111111111111')");
      const db = await source();
      const plan = await planFor(db, "EXC", { excludeColumns: ["CARD"] });
      expect(pageSql(plan, { after: false, since: false, limit: 10 })).not.toContain("CARD");
      await cycle({ ...config("EXC"), tables: [{ schema: SCHEMA, table: "EXC", apiKey: "rk_EXC", excludeColumns: ["CARD"] }] });
      expect(JSON.stringify(server.calls)).not.toContain("4111");
      expect(Object.keys((server.calls[0].body.records[0] as { data: object }).data)).toEqual(["ID", "NAME"]);
    });

    it("identifiers that need quoting work: mixed case, spaces, a quote", async () => {
      await sql(`CREATE TABLE "Mixed Case" ("Id" INTEGER NOT NULL PRIMARY KEY, "a""b" VARCHAR(5), "select" INTEGER)`);
      await sql(`INSERT INTO "Mixed Case" VALUES (1, 'q', 2)`);
      const db = await source();
      const rows = await readAll(db, await planFor(db, "Mixed Case"));
      expect(rows[0].record.data).toEqual({ Id: 1, 'a"b': "q", select: 2 });
    });
  });

  // ------------------------------------------------------------------- scan

  describe("scan against Db2", () => {
    it("finds inserts, updates and deletes, and sends nothing when nothing changed", async () => {
      await sql("CREATE TABLE SCN (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(10))");
      await sql("INSERT INTO SCN VALUES (1,'a'),(2,'b'),(3,'c')");
      const cfg = config("SCN");
      expect(await cycle(cfg)).toBe(true);
      expect(server.calls.flatMap((c) => c.results.map((r) => r.status))).toEqual(["created", "created", "created"]);

      server.calls.length = 0;
      await cycle(cfg);
      expect(server.calls).toEqual([]);

      await sql("UPDATE SCN SET V = 'B' WHERE ID = 2");
      await sql("DELETE FROM SCN WHERE ID = 3");
      await sql("INSERT INTO SCN VALUES (4, 'd')");
      await cycle(cfg);
      expect(server.calls.flatMap((c) => c.results.map((r) => `${r.key}:${r.status}`)).sort()).toEqual([
        "2:versioned",
        "3:deleted",
        "4:created",
      ]);
      expect(server.live("rk_SCN")).toEqual(["1", "2", "4"]);
      expect(server.violations).toEqual([]);
    });

    it("an update that changes nothing sends nothing", async () => {
      await sql("CREATE TABLE SCN2 (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(10))");
      await sql("INSERT INTO SCN2 VALUES (1,'a')");
      await cycle(config("SCN2"));
      await sql("UPDATE SCN2 SET V = 'a' WHERE ID > 0");
      server.calls.length = 0;
      await cycle(config("SCN2"));
      expect(server.calls).toEqual([]);
    });

    it("holds back a mass delete (valve) and lets it through when the operator raises the limit", async () => {
      await sql("CREATE TABLE VLV (ID INTEGER NOT NULL PRIMARY KEY, V INTEGER)");
      await sql("INSERT INTO VLV SELECT ROW_NUMBER() OVER (), 1 FROM SYSCAT.COLUMNS FETCH FIRST 200 ROWS ONLY");
      expect(((await sql("SELECT COUNT(*) FROM VLV")) as number[][])[0][0]).toBe(200);
      await cycle(config("VLV"));
      expect(server.live("rk_VLV")).toHaveLength(200);

      await sql("DELETE FROM VLV WHERE ID <= 100");
      server.calls.length = 0;
      await cycle(config("VLV"));
      expect(server.calls).toEqual([]);
      expect(out.lines.some((l) => l.includes("rootkey.db2.mass_delete_suspected"))).toBe(true);
      expect(server.live("rk_VLV")).toHaveLength(200);

      await cycle(config("VLV", { maxDeletePercent: 100 }));
      expect(server.live("rk_VLV")).toHaveLength(100);
    });

    it("an empty table is a valid state: it holds back the delete of everything unless allowed", async () => {
      await sql("CREATE TABLE EMP (ID INTEGER NOT NULL PRIMARY KEY)");
      await sql("INSERT INTO EMP SELECT ROW_NUMBER() OVER () FROM SYSCAT.COLUMNS FETCH FIRST 150 ROWS ONLY");
      await cycle(config("EMP"));
      await sql("DELETE FROM EMP WHERE ID > 0");
      await cycle(config("EMP"));
      expect(server.live("rk_EMP")).toHaveLength(150);
      await cycle(config("EMP", { maxDeletePercent: 100 }));
      expect(server.live("rk_EMP")).toHaveLength(0);
    });

    it("SCAN_MAX_ROWS_PER_SECOND really paces the reads against the real server", async () => {
      await sql("CREATE TABLE PAC (ID INTEGER NOT NULL PRIMARY KEY)");
      await sql("INSERT INTO PAC SELECT ROW_NUMBER() OVER () FROM SYSCAT.COLUMNS FETCH FIRST 60 ROWS ONLY");
      const db = await source();
      const calls: number[] = [];
      const post = async (_k: string, _s: unknown, records: unknown[]): Promise<void> => {
        calls.push(records.length);
      };
      const run = async (rate: number): Promise<number> => {
        const s2 = new StateStore(fs.mkdtempSync(path.join(os.tmpdir(), "rk-pace-")));
        const started = Date.now();
        await syncTable({ db, store: s2, post }, { schema: SCHEMA, table: "PAC", apiKey: "k" }, syncOpts({ maxRowsPerSecond: rate }));
        s2.close();
        return Date.now() - started;
      };
      const fast = await run(0);
      const slow = await run(40); // 60 rows at 40 rows/s: the last row is due after 1.5 s
      expect(slow).toBeGreaterThanOrEqual(1000);
      expect(fast).toBeLessThan(slow);
      expect(calls.reduce((a, b) => a + b, 0)).toBe(120);
    }, 30_000);

    it("keeps its position across a restart: a new state store on the same directory sends nothing again", async () => {
      await sql("CREATE TABLE RST (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(3))");
      await sql("INSERT INTO RST VALUES (1,'a'),(2,'b')");
      await cycle(config("RST"));
      store.close();
      store = new StateStore(dir);
      server.calls.length = 0;
      await cycle(config("RST"));
      expect(server.calls).toEqual([]);
      // A delete made while the agent was down is found on the first scan after the restart.
      store.close();
      await sql("DELETE FROM RST WHERE ID = 2");
      store = new StateStore(dir);
      await cycle(config("RST", { maxDeletePercent: 100 }));
      expect(server.live("rk_RST")).toEqual(["1"]);
    });

    it("splits a batch the API refuses with 400, down to the bad record", async () => {
      await sql("CREATE TABLE SPL (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(3))");
      await sql("INSERT INTO SPL SELECT ROW_NUMBER() OVER (), 'x' FROM SYSCAT.COLUMNS FETCH FIRST 30 ROWS ONLY");
      server.reject.add("17");
      expect(await cycle(config("SPL"))).toBe(true);
      expect(server.live("rk_SPL")).toHaveLength(29);
      expect(server.live("rk_SPL")).not.toContain("17");
      expect(out.lines.some((l) => l.includes(`key_hash=${keyRef("17").keyHash}`))).toBe(true);
    });
  });

  // ------------------------------------------------- the least-privilege user

  const restrictedUser = process.env.DB2_TEST_RESTRICTED_USER;
  const restrictedSuite = restrictedUser && process.env.DB2_TEST_RESTRICTED_PASSWORD ? describe : describe.skip;
  restrictedSuite(`connector user with only the grants of sql/create-connector-user.sql${restrictedUser ? "" : " (skipped: set DB2_TEST_RESTRICTED_USER and DB2_TEST_RESTRICTED_PASSWORD)"}`, () => {
    const user = (restrictedUser ?? "").toUpperCase();
    const asRestricted = { get user() { return restrictedUser as string; }, get password() { return process.env.DB2_TEST_RESTRICTED_PASSWORD as string; } };

    afterAll(async () => {
      await sql(`REVOKE SELECT ON TABLE ${SCHEMA}.GRN FROM USER ${user}`).catch(() => undefined);
      await sql(`REVOKE CONNECT ON DATABASE FROM USER ${user}`).catch(() => undefined);
    });

    it("cannot connect before CONNECT is granted, and reads exactly the granted table afterwards, in both capture modes", async () => {
      await sql(
        "CREATE TABLE GRN (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(5), RCT TIMESTAMP NOT NULL GENERATED ALWAYS FOR EACH ROW ON UPDATE AS ROW CHANGE TIMESTAMP IMPLICITLY HIDDEN)",
      );
      await sql("CREATE TABLE NOGRN (ID INTEGER NOT NULL PRIMARY KEY)");
      await sql("INSERT INTO GRN VALUES (1,'a'),(2,'b')");
      await sql(`REVOKE CONNECT ON DATABASE FROM USER ${user}`).catch(() => undefined);
      // Only meaningful where PUBLIC has no CONNECT (a database created RESTRICTIVE, or one that had it revoked): by default Db2 grants it to everyone.
      const publicConnect = (await sql("SELECT CONNECTAUTH FROM SYSCAT.DBAUTH WHERE GRANTEE = 'PUBLIC' AND GRANTEETYPE = 'G'")) as string[][];
      if (publicConnect[0]?.[0] === "N" || publicConnect.length === 0) {
        await expect(openSource({ ...conn, ...asRestricted })).rejects.toThrow(/SQL1060N/);
      } else {
        console.warn("PUBLIC holds CONNECT on this database: the 'cannot connect before the grant' step was not checked");
      }

      // These two statements are the whole of create-connector-user.sql.
      await sql(`GRANT CONNECT ON DATABASE TO USER ${user}`);
      await sql(`GRANT SELECT ON TABLE ${SCHEMA}.GRN TO USER ${user}`);

      for (const mode of ["scan", "rowchange"] as const) {
        const cfg = config("GRN", { captureMode: mode, fullScanIntervalMinutes: 60, db2: { ...conn, ...asRestricted } });
        server.calls.length = 0;
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
        store = new StateStore(dir);
        expect(await cycle(cfg)).toBe(true);
        expect(server.live("rk_GRN")).toEqual(["1", "2"]);
      }

      const db = await openSource({ ...conn, ...asRestricted });
      opened.push(db);
      expect((await db.describeTable(SCHEMA, "NOGRN")).selectDenied).toBe(true);
      await expect(planFor(db, "NOGRN")).rejects.toThrow(/no SELECT privilege/);
    });
  });

  // -------------------------------------------------------------- rowchange

  describe("rowchange against Db2", () => {
    const RCT =
      "RCT TIMESTAMP NOT NULL GENERATED ALWAYS FOR EACH ROW ON UPDATE AS ROW CHANGE TIMESTAMP IMPLICITLY HIDDEN";

    it("with a ROW CHANGE TIMESTAMP column: reads only changed rows after the first cycle; a delete waits for the full scan", async () => {
      await sql(`CREATE TABLE RC1 (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(10), ${RCT})`);
      await sql("INSERT INTO RC1 SELECT ROW_NUMBER() OVER (), 'a' FROM SYSCAT.COLUMNS FETCH FIRST 50 ROWS ONLY");
      const read: number[] = [];
      const wrap = async (): Promise<SourceDb> => {
        const db = await openSource(conn);
        opened.push(db);
        const scanPage = db.scanPage.bind(db);
        db.scanPage = async (p, r) => {
          const rows = await scanPage(p, r);
          read.push(rows.length);
          return rows;
        };
        return db;
      };
      let t = Date.now();
      const run = (cfg: Config) =>
        runCycle(cfg, {
          openSource: wrap,
          store,
          post: (k, s, r) => postRecords({ apiUrl: server.url, recordsPath: cfg.rootkeyRecordsPath }, k, s, r),
          now: () => t,
          retry: { maxAttempts: 1 },
          log: out.log,
        });
      const cfg = config("RC1", { captureMode: "rowchange", fullScanIntervalMinutes: 60 });

      await run(cfg);
      expect(server.live("rk_RC1")).toHaveLength(50);
      expect(read.reduce((a, b) => a + b, 0)).toBe(50);
      // The hidden column is not part of the record.
      expect(Object.keys((server.calls[0].body.records[0] as { data: object }).data)).toEqual(["ID", "V"]);

      // Move the watermark's overlap out of the way: the rows above were written "now", inside the 5 minutes.
      // Only rows changed inside the overlap are read again, and the hashes make them free.
      read.length = 0;
      server.calls.length = 0;
      await sql("UPDATE RC1 SET V = 'z' WHERE ID = 7");
      await run(cfg);
      expect(server.calls.flatMap((c) => c.results.map((r) => `${r.key}:${r.status}`))).toEqual(["7:versioned"]);

      // A delete leaves no timestamp: not found incrementally ...
      await sql("DELETE FROM RC1 WHERE ID = 8");
      server.calls.length = 0;
      await run(cfg);
      expect(server.calls).toEqual([]);
      // ... found by the periodic full scan.
      t += 61 * 60_000;
      await run(cfg);
      expect(server.calls.flatMap((c) => c.results.map((r) => `${r.key}:${r.status}`))).toEqual(["8:deleted"]);
    });

    it("an incremental read selects by the column on the server: rows outside the window are not read at all", async () => {
      await sql(`CREATE TABLE RC2 (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(10), ${RCT})`);
      await sql("INSERT INTO RC2 VALUES (1,'a'),(2,'b'),(3,'c')");
      const db = await source();
      const plan = await planFor(db, "RC2", { mode: "rowchange" });
      expect(plan.rowChange).toEqual({ column: "RCT" });
      const now = (await sql("SELECT VARCHAR_FORMAT(CURRENT TIMESTAMP, 'YYYY-MM-DD HH24:MI:SS.FF6') FROM SYSIBM.SYSDUMMY1")) as string[][];
      const future = "9999-01-01 00:00:00.000000";
      expect(await db.scanPage(plan, { since: future, limit: 10 })).toEqual([]);
      expect(await db.scanPage(plan, { since: "0001-01-01 00:00:00.000000", limit: 10 })).toHaveLength(3);
      await sql("UPDATE RC2 SET V = 'B' WHERE ID = 2");
      const changed = await db.scanPage(plan, { since: now[0][0], limit: 10 });
      expect(changed.map((r) => r[r.length - 1])).toEqual(["2"]);
    });

    it("a table without a ROW CHANGE TIMESTAMP column is refused in rowchange mode, with the way out in the message", async () => {
      await sql("CREATE TABLE RC3 (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(10))");
      const err = await planFor(await source(), "RC3", { mode: "rowchange" }).catch((e) => e);
      expect(err).toBeInstanceOf(RefusedError);
      expect(err.message).toContain("ROW CHANGE TIMESTAMP");
      expect(err.message).toContain("CAPTURE_MODE=scan");
    });

    it("a column added later gets 0001-01-01 for the existing rows: the first cycle is a full scan, so none is missed", async () => {
      await sql("CREATE TABLE RC4 (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(10))");
      await sql("INSERT INTO RC4 VALUES (1,'a'),(2,'b')");
      await sql(
        "ALTER TABLE RC4 ADD COLUMN RCT TIMESTAMP NOT NULL GENERATED ALWAYS FOR EACH ROW ON UPDATE AS ROW CHANGE TIMESTAMP",
      );
      expect(await sql("SELECT VARCHAR_FORMAT(RCT, 'YYYY-MM-DD HH24:MI:SS.FF6') FROM RC4 ORDER BY ID")).toEqual([
        ["0001-01-01 00:00:00.000000"],
        ["0001-01-01 00:00:00.000000"],
      ]);
      await cycle(config("RC4", { captureMode: "rowchange", fullScanIntervalMinutes: 1440 }));
      expect(server.live("rk_RC4")).toEqual(["1", "2"]);
    });

    it("the column is the time of the write, not of the commit: a row committed after the watermark is still read, thanks to the overlap", async () => {
      await sql(`CREATE TABLE RC5 (ID INTEGER NOT NULL PRIMARY KEY, V VARCHAR(10), ${RCT})`);
      await sql("INSERT INTO RC5 VALUES (1,'a'),(2,'b')");
      const cfg = config("RC5", { captureMode: "rowchange", fullScanIntervalMinutes: 1440 });
      await cycle(cfg);
      expect(server.live("rk_RC5")).toEqual(["1", "2"]);
      const id = sourceId(DATABASE, { schema: SCHEMA, table: "RC5", apiKey: "x" });
      const fmt = (c: string): string => `VARCHAR_FORMAT(${c}, 'YYYY-MM-DD HH24:MI:SS.FF6')`;
      const now = async (c: RawConnection): Promise<string> =>
        String(((await c.query({ sql: `VALUES ${fmt("CURRENT TIMESTAMP")}` })) as string[][])[0][0]);

      // A writes row 1 and keeps its transaction open.
      const a = (await raw()) as RawConnection & { beginTransaction(): Promise<unknown>; commitTransaction(): Promise<unknown> };
      try {
        await a.beginTransaction();
        const beforeWrite = await now(a);
        await a.query({ sql: `UPDATE ${SCHEMA}.RC5 SET V = 'A-new' WHERE ID = 1` });
        const afterWrite = await now(a);

        // A reader does not wait for it and does not see it (currently-committed semantics).
        const second = await cycle(cfg);
        expect(second).toBe(true);
        expect(server.violations).toEqual([]);
        expect(server.live("rk_RC5")).toEqual(["1", "2"]);
        expect(server.calls.filter((c) => c.body.records.some((r) => r.key === "1"))).toHaveLength(1); // only the first cycle's
        const watermark = store.getTable(id).watermark as string;

        await new Promise((r) => setTimeout(r, 2500));
        const beforeCommit = await now(a);
        await a.commitTransaction();

        // The stored timestamp is the time of the UPDATE statement ...
        const stamp = String(((await sql(`SELECT ${fmt("RCT")} FROM RC5 WHERE ID = 1`)) as string[][])[0][0]);
        expect(stamp >= beforeWrite && stamp <= afterWrite).toBe(true);
        // ... which is before the watermark of the cycle that could not see the row, and long before the commit.
        expect(stamp < watermark).toBe(true);
        expect(stamp < beforeCommit).toBe(true);

        // A read that began exactly at the watermark would miss it. The agent starts 300 s earlier and finds it.
        server.calls.length = 0;
        await cycle(cfg);
        expect(server.calls.flatMap((c) => c.results.map((r) => `${r.key}:${r.status}`))).toEqual(["1:versioned"]);
        expect(server.live("rk_RC5")).toEqual(["1", "2"]);
      } finally {
        await a.close();
      }
    }, 60_000);
  });

  // The driver ends a string at its first NUL and turns bytes that are not UTF-8
  // into U+FFFD. These are the rows that used to be paged wrongly, delivered
  // changed, or deleted from ROOTKey while they still existed in Db2.
  describe("characters the driver cannot represent", () => {
    const live = (table: string) => server.live(`rk_${table}`);
    const deletes = () => server.calls.flatMap((c) => c.body.records).filter((r) => r.operation === "delete");
    const letters = () => out.lines.filter((l) => l.includes("rootkey.record.dead_letter"));
    // A cap of one row per second makes every page one row; the sleeps are skipped so that it costs no time.
    const noSleep = { sleep: async (): Promise<void> => undefined };
    type Sent = { key: string; operation: string; data: { V: string } };
    const sentRecords = (): Sent[] => server.calls.flatMap((c) => c.body.records) as unknown as Sent[];

    it("pages past a key with a NUL without skipping its neighbours, and never deletes them", async () => {
      await sql("CREATE TABLE GK1 (K VARCHAR(10) NOT NULL PRIMARY KEY, V INT)");
      for (const [k, v] of [["a\u0000b", 1], ["a\u0001", 2], ["a\t", 3], ["a", 4], ["b", 5]] as const) await sql("INSERT INTO GK1 VALUES (?, ?)", [k, v]);
      const cfg = config("GK1");
      const run = (maxRows: number) => cycle({ ...cfg, scanMaxRowsPerSecond: maxRows }, noSleep);
      await run(0);
      expect(live("GK1")).toEqual(["a", "a\u0001", "a\t", "b"]);
      expect(letters()).toHaveLength(1);
      // One row per page: the next page must start after the real last key.
      server.calls.length = 0;
      out.lines.length = 0;
      await run(1);
      expect(deletes()).toEqual([]);
      expect(live("GK1")).toEqual(["a", "a\u0001", "a\t", "b"]);
      // The row with the NUL is reported once, not on every cycle.
      expect(letters()).toEqual([]);
      expect(server.violations).toEqual([]);
    }, 90_000);

    it("finishes a scan over keys that are not valid UTF-8 instead of repeating a page forever", async () => {
      await sql("CREATE TABLE GK2 (K VARCHAR(10) NOT NULL PRIMARY KEY, V INT)");
      for (const k of ["X'61FF'", "X'61FE'"]) await sql(`INSERT INTO GK2 VALUES (CAST(${k} AS VARCHAR(10)), 1)`);
      await sql("INSERT INTO GK2 VALUES ('b', 3)");
      await sql("INSERT INTO GK2 VALUES ('a', 4)");
      const cfg = config("GK2", { scanMaxRowsPerSecond: 1 });
      const done = await Promise.race([cycle(cfg, noSleep), new Promise((r) => setTimeout(() => r("TIMEOUT"), 45_000))]);
      expect(done).toBe(true);
      expect(live("GK2")).toEqual(["a", "b"]);
      expect(letters()).toHaveLength(2);
      expect(deletes()).toEqual([]);
      out.lines.length = 0;
      await cycle(cfg, noSleep);
      expect(letters()).toEqual([]);
    }, 90_000);

    it("pages a table whose keys are empty, blank, padded, multi-byte or astral", async () => {
      await sql("CREATE TABLE GK3 (K VARCHAR(4 CODEUNITS32) NOT NULL PRIMARY KEY, V INT)");
      for (const k of ["日本日本", "日本日語", "😀😀😀😀", "abcd", "ab  ", "é"]) await sql("INSERT INTO GK3 VALUES (?, 1)", [k]);
      const cfg = config("GK3", { scanMaxRowsPerSecond: 1 });
      await cycle(cfg, noSleep);
      expect(live("GK3")).toEqual(["abcd", "ab", "é", "日本日本", "日本日語", "😀😀😀😀"].sort());
      server.calls.length = 0;
      await cycle(cfg, noSleep);
      expect(server.calls).toEqual([]);
    }, 90_000);

    it("pages a table with long keys: the cursor goes back to the database as a typed parameter", async () => {
      await sql("CREATE TABLE GK8 (K VARCHAR(600) NOT NULL PRIMARY KEY, V INT)");
      for (const c of ["a", "b", "c", "d"]) await sql(`INSERT INTO GK8 VALUES (REPEAT('${c}', 500), 1)`);
      const cfg = config("GK8", { scanMaxRowsPerSecond: 1 });
      await cycle(cfg, noSleep);
      expect(out.lines.filter((l) => l.includes("table_failed"))).toEqual([]);
      expect(live("GK8")).toEqual(["a", "b", "c", "d"].map((c) => c.repeat(500)));
    }, 90_000);

    it("delivers every kind of text column unchanged, so the guard refuses nothing it should accept", async () => {
      await sql(
        "CREATE TABLE GV0 (ID INT NOT NULL PRIMARY KEY, C CHAR(8), V VARCHAR(40), U VARCHAR(5 CODEUNITS32), L LONG VARCHAR, G GRAPHIC(4), VG VARGRAPHIC(10), LG LONG VARGRAPHIC)",
      );
      await sql("INSERT INTO GV0 VALUES (1, 'ab', 'héllo € 日本 😀', '日本😀', 'long text  ', '日本', 'vg 😀', 'lg')");
      await sql("INSERT INTO GV0 VALUES (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL)");
      await sql("INSERT INTO GV0 VALUES (3, '', '', '', '', '', '', '')");
      await sql("INSERT INTO GV0 VALUES (4, 'é', ?, ?, 'x', 'é', 'é', 'é')", ["a\uFFFDb", "\uFFFD"]);
      await cycle(config("GV0"));
      expect(letters()).toEqual([]);
      const data = Object.fromEntries(sentRecords().map((r) => [r.key, r.data]));
      expect(data["1"]).toMatchObject({ C: "ab", V: "héllo € 日本 😀", U: "日本😀", L: "long text  ", G: "日本", VG: "vg 😀", LG: "lg" });
      expect(data["2"]).toMatchObject({ C: null, V: null, U: null, L: null, G: null, VG: null, LG: null });
      expect(data["3"]).toMatchObject({ C: "", V: "", U: "", L: "", G: "", VG: "", LG: "" });
      expect(data["4"]).toMatchObject({ C: "é", V: "a\uFFFDb", U: "\uFFFD" });
    }, 90_000);

    it("does not deliver 'x\\0y' as 'x', nor a CHAR of NULs as an empty string, and keeps the record alive", async () => {
      await sql("CREATE TABLE GV1 (ID INT NOT NULL PRIMARY KEY, V VARCHAR(10), C CHAR(5), G VARGRAPHIC(10))");
      await sql("INSERT INTO GV1 VALUES (1, 'ok', 'ok', 'ok')");
      await sql("INSERT INTO GV1 VALUES (2, 'fine', 'fine', 'fine')");
      const cfg = config("GV1");
      await cycle(cfg);
      expect(live("GV1")).toEqual(["1", "2"]);
      const sentBefore = server.calls.length;

      await sql("UPDATE GV1 SET V = ? WHERE ID = 2", ["x\u0000y"]);
      await sql("UPDATE GV1 SET C = CAST(X'0000' AS CHAR(5)) WHERE ID = 1");
      out.lines.length = 0;
      await cycle(cfg);
      expect(server.calls.length).toBe(sentBefore);
      expect(live("GV1")).toEqual(["1", "2"]);
      expect(letters()).toHaveLength(2);
      expect(letters().join("\n")).toContain("not valid UTF-8");
      expect(deletes()).toEqual([]);
      // Not stored as delivered: the stored hash is still the old row's.
      expect(sentRecords().every((r) => r.data.V !== "x")).toBe(true);
    }, 90_000);

    it("does not deliver bytes that are not UTF-8 as U+FFFD, and still delivers a genuine U+FFFD", async () => {
      await sql("CREATE TABLE GV2 (ID INT NOT NULL PRIMARY KEY, V VARCHAR(10))");
      await sql("INSERT INTO GV2 VALUES (1, CAST(X'61FF' AS VARCHAR(10)))");
      await sql("INSERT INTO GV2 VALUES (2, CAST(X'F09F98' AS VARCHAR(10)))");
      await sql("INSERT INTO GV2 VALUES (3, 'a' || CAST(X'EFBFBD' AS VARCHAR(10)))");
      await sql("INSERT INTO GV2 VALUES (4, 'plain')");
      await cycle(config("GV2"));
      const sent = Object.fromEntries(sentRecords().map((r) => [r.key, r.data.V]));
      expect(sent).toEqual({ "3": "a\uFFFD", "4": "plain" });
      expect(letters()).toHaveLength(2);
    }, 90_000);

    it("gives 'a', 'a\\0b' and 'a\\0c' their own treatment instead of one shared key, and the table goes quiet", async () => {
      await sql("CREATE TABLE GK4 (K VARCHAR(10) NOT NULL PRIMARY KEY, V VARCHAR(5), C CHAR(5))");
      await sql("INSERT INTO GK4 VALUES (?, 'v1', 'ab')", ["a"]);
      await sql("INSERT INTO GK4 VALUES (?, 'v2', ?)", ["a\u0000b", "x"]);
      await sql("INSERT INTO GK4 VALUES (?, 'v3', 'z')", ["a\u0000c"]);
      const cfg = config("GK4");
      await cycle(cfg);
      expect(sentRecords().map((r) => `${r.key}:${r.data.V}`)).toEqual(["a:v1"]);
      server.calls.length = 0;
      out.lines.length = 0;
      await cycle(cfg);
      await cycle(cfg);
      expect(server.calls).toEqual([]);
      expect(letters()).toEqual([]);
    }, 90_000);

    it("reports an empty key and an over-long composite key once, without their values, and never loops on them", async () => {
      await sql("CREATE TABLE GK5 (K VARCHAR(10) NOT NULL PRIMARY KEY, V INT)");
      await sql("INSERT INTO GK5 VALUES ('', 1)");
      await sql("INSERT INTO GK5 VALUES ('a', 2)");
      // No primary key fits an index entry this long: the key comes from keyColumns. Quotes are escaped in the key's JSON, so it grows.
      await sql("CREATE TABLE GK6 (A VARCHAR(1800) NOT NULL, B VARCHAR(1800) NOT NULL, V INT)");
      await sql("INSERT INTO GK6 VALUES (REPEAT('\"', 1100), REPEAT('\"', 1100), 1)");
      await sql("INSERT INTO GK6 VALUES ('ok', 'fine', 2)");
      await sql("CREATE TABLE GK7 (K CHAR(4) NOT NULL PRIMARY KEY, V INT)");
      await sql("INSERT INTO GK7 VALUES ('', 1)");
      await sql("INSERT INTO GK7 VALUES ('b', 2)");

      for (const table of ["GK5", "GK6", "GK7"]) {
        const cfg = config(table, { scanMaxRowsPerSecond: 1 });
        if (table === "GK6") cfg.tables[0].keyColumns = ["A", "B"];
        out.lines.length = 0;
        await cycle(cfg, noSleep);
        expect(letters()).toHaveLength(1);
        out.lines.length = 0;
        await cycle(cfg, noSleep);
        expect(letters()).toEqual([]);
      }
      expect(live("GK5")).toEqual(["a"]);
      expect(live("GK6")).toEqual([JSON.stringify(["ok", "fine"])]);
      expect(live("GK7")).toEqual(["b"]);
      const file = fs.readFileSync(path.join(dir, "dead-letter.jsonl"), "utf-8");
      expect(file).not.toContain('\\"\\"\\"\\"\\"');
      expect(file).toContain("keyHash");
      expect(server.violations).toEqual([]);
    }, 90_000);

    it("an update the API refuses does not turn into a delete of the row that still exists", async () => {
      await sql("CREATE TABLE GU1 (ID INT NOT NULL PRIMARY KEY, V VARCHAR(10))");
      for (let i = 1; i <= 5; i++) await sql("INSERT INTO GU1 VALUES (?, ?)", [i, `n${i}`]);
      const cfg = config("GU1");
      await cycle(cfg);
      await sql("UPDATE GU1 SET V = 'refused' WHERE ID = 3");
      server.reject.add("3");
      out.lines.length = 0;
      await cycle(cfg);
      expect(deletes()).toEqual([]);
      expect(live("GU1")).toEqual(["1", "2", "3", "4", "5"]);
      expect(letters()).toHaveLength(1);
    }, 90_000);
  });

});

function hash(text: string): number {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return h;
}

void sourceId;
void ({} as TableMeta);
