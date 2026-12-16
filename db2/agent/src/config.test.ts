import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { loadConfig, parseTables, startupWarnings } from "./config";
import { RefusedError } from "./errors";

const BASE = {
  ROOTKEY_API_KEY: "rk_conn_test",
  DB2_HOST: "db.example.com",
  DB2_DATABASE: "BANKDB",
  DB2_USER: "rkconn",
  DB2_PASSWORD: "pw",
  DB2_TABLES: "app.orders",
};

describe("parseTables", () => {
  it("parses a comma list and upper-cases the names, as Db2 does for unquoted identifiers", () => {
    expect(parseTables(" App.Orders ,", "k")).toEqual([{ schema: "APP", table: "ORDERS", apiKey: "k" }]);
  });

  it.each(["app.or ders", "app.orders-2", 'app."orders"', "app.ord@ers", "a b.t", "app.", ".t", "ap\u00e9.t"])(
    "refuses %j in the short form, which takes letters, digits and _ $ # only",
    (entry) => {
      expect(() => parseTables(entry, "k")).toThrow(/DB2_TABLES: (expected SCHEMA\.TABLE|schema|table)/);
    },
  );

  it("takes _ $ # in the short form, and anything else through the JSON form, exactly as written", () => {
    expect(parseTables("my_s$.t#1", "k")[0]).toMatchObject({ schema: "MY_S$", table: "T#1" });
    expect(parseTables(JSON.stringify([{ schema: "My Schema", table: "a-b", apiKey: "k" }]))[0]).toMatchObject({
      schema: "My Schema",
      table: "a-b",
    });
  });

  it("gives every table its own key, inline or from a file", () => {
    const raw = JSON.stringify([
      { schema: "S", table: "A", apiKey: "rk_a" },
      { schema: "S", table: "B", apiKeyFile: "/run/secrets/b" },
      { schema: "S", table: "C" },
    ]);
    const read = jest.fn().mockReturnValue("rk_b");
    expect(parseTables(raw, "rk_fallback", read).map((t) => t.apiKey)).toEqual(["rk_a", "rk_b", "rk_fallback"]);
    expect(read).toHaveBeenCalledWith("/run/secrets/b");
  });

  it("reads apiKeyFile from disk", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-cfg-"));
    const file = path.join(dir, "key");
    fs.writeFileSync(file, "rk_file\n");
    const raw = JSON.stringify([{ schema: "S", table: "A", apiKeyFile: file }]);
    expect(parseTables(raw)[0].apiKey).toBe("rk_file");
    fs.rmSync(dir, { recursive: true });
  });

  it("refuses two tables with the same key without printing it", () => {
    let err: Error | undefined;
    try {
      parseTables("S.A,S.B", "rk_conn_secret");
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toContain("S.A and S.B use the same Connector API Key");
    expect(err?.message).not.toContain("rk_conn_secret");
  });

  it("parses the JSON form verbatim, with key and exclude columns", () => {
    const raw = JSON.stringify([{ schema: "S", table: "Mixed Case", keyColumns: ["a", "B"], excludeColumns: ["CARD_NO"] }]);
    expect(parseTables(raw, "k")).toEqual([
      { schema: "S", table: "Mixed Case", apiKey: "k", keyColumns: ["a", "B"], excludeColumns: ["CARD_NO"] },
    ]);
  });

  it.each([
    ["", "at least one table"],
    ["orders", "expected SCHEMA.TABLE"],
    ["a.b.c", "expected SCHEMA.TABLE"],
    ['s."x', "is not valid in the SCHEMA.TABLE form"],
    ["[", "not valid JSON"],
    ["[null]", "invalid schema"],
    ['[{"schema":"s","table":"t","keyColumns":[]}]', "non-empty array"],
    ['[{"schema":"s","table":"t","excludeColumns":"x"}]', "non-empty array"],
    ['[{"schema":"s","table":"t","keyColumns":["a\\"b"]}]', "invalid column"],
    ['[{"schema":"s","table":"t","apiKey":"a","apiKeyFile":"b"}]', "both apiKey and apiKeyFile"],
    ['[{"schema":"s","table":"t","apiKeyFile":""}]', "invalid apiKeyFile"],
    ['[{"schema":"s","table":"t","apiKey":5}]', "invalid apiKey"],
    ['[{"schema":"s","table":"t","apiKey":" "}]', "empty API key"],
    ["s.t,s.t", "twice"],
    [`s.${"x".repeat(129)}`, "is not valid in the SCHEMA.TABLE form"],
    [JSON.stringify([{ schema: "s", table: "t", keyColumns: Array.from({ length: 33 }, (_, i) => `c${i}`) }]), "names 33 columns; the ROOTKey API accepts at most 32"],
  ])("rejects %s", (raw, message) => {
    expect(() => parseTables(raw, "k")).toThrow(message);
  });

  it("accepts exactly 32 key columns", () => {
    const raw = JSON.stringify([{ schema: "s", table: "t", keyColumns: Array.from({ length: 32 }, (_, i) => `c${i}`) }]);
    expect(parseTables(raw, "k")[0].keyColumns).toHaveLength(32);
  });

  it("rejects a table left without a key", () => {
    expect(() => parseTables("S.T")).toThrow("has no Connector API Key");
  });
});

describe("loadConfig", () => {
  it("applies the defaults of the contract", () => {
    expect(loadConfig(BASE)).toEqual({
      rootkeyApiUrl: "https://api.rootkey.ai",
      rootkeyRecordsPath: "/api-v1/connectors/records",
      captureMode: "scan",
      db2: {
        host: "db.example.com",
        port: 50000,
        database: "BANKDB",
        user: "rkconn",
        password: "pw",
        ssl: true,
        certFile: undefined,
        platform: "auto",
      },
      databaseLabel: undefined,
      tables: [{ schema: "APP", table: "ORDERS", apiKey: "rk_conn_test" }],
      pollIntervalSeconds: 300,
      fullScanIntervalMinutes: 0,
      batchSize: 100,
      maxRecordBytes: 1_048_576,
      maxDeletePercent: 20,
      scanMaxRowsPerSecond: 0,
      stateDir: "/var/lib/rootkey-db2",
    });
  });

  it("accepts a database label of 128 characters and refuses one of 129 (the API refuses source.database beyond 128)", () => {
    expect(loadConfig({ ...BASE, DB2_DATABASE_LABEL: "x".repeat(128) }).databaseLabel).toHaveLength(128);
    expect(() => loadConfig({ ...BASE, DB2_DATABASE_LABEL: "x".repeat(129) })).toThrow("DB2_DATABASE_LABEL is 129 characters long");
    expect(loadConfig({ ...BASE, DB2_DATABASE_LABEL: "   " }).databaseLabel).toBeUndefined();
  });

  it("reads overrides and strips the trailing slash of the API URL", () => {
    const cfg = loadConfig({
      ...BASE,
      ROOTKEY_API_URL: "https://staging.rootkey.ai/",
      ROOTKEY_RECORDS_PATH: "/v2/records",
      DB2_PORT: "50001",
      DB2_DATABASE_LABEL: "prod-eu",
      POLL_INTERVAL_SECONDS: "30",
      BATCH_SIZE: "50",
      MAX_RECORD_BYTES: "2048",
      MAX_DELETE_PERCENT: "0",
      SCAN_MAX_ROWS_PER_SECOND: "2000",
      STATE_DIR: "/data",
    });
    expect(cfg.rootkeyApiUrl).toBe("https://staging.rootkey.ai");
    expect(cfg.rootkeyRecordsPath).toBe("/v2/records");
    expect(cfg.db2.port).toBe(50001);
    expect(cfg.databaseLabel).toBe("prod-eu");
    expect(cfg.pollIntervalSeconds).toBe(30);
    expect(cfg.batchSize).toBe(50);
    expect(cfg.maxRecordBytes).toBe(2048);
    expect(cfg.maxDeletePercent).toBe(0);
    expect(cfg.scanMaxRowsPerSecond).toBe(2000);
    expect(cfg.stateDir).toBe("/data");
  });

  it("rowchange mode polls every minute and compares in full daily by default", () => {
    const cfg = loadConfig({ ...BASE, CAPTURE_MODE: "RowChange" });
    expect(cfg.captureMode).toBe("rowchange");
    expect(cfg.pollIntervalSeconds).toBe(60);
    expect(cfg.fullScanIntervalMinutes).toBe(1440);
    expect(loadConfig({ ...BASE, CAPTURE_MODE: "rowchange", FULL_SCAN_INTERVAL_MINUTES: "0" }).fullScanIntervalMinutes).toBe(0);
  });

  it("reads secrets from files and drops only the trailing newline", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-cfg-"));
    fs.writeFileSync(path.join(dir, "pw"), " s3cret \r\n");
    fs.writeFileSync(path.join(dir, "key"), "rk_conn_file\n");
    const cfg = loadConfig({
      ...BASE,
      DB2_PASSWORD: undefined,
      DB2_PASSWORD_FILE: path.join(dir, "pw"),
      ROOTKEY_API_KEY: undefined,
      ROOTKEY_API_KEY_FILE: path.join(dir, "key"),
    });
    expect(cfg.db2.password).toBe(" s3cret ");
    expect(cfg.tables[0].apiKey).toBe("rk_conn_file");
    fs.rmSync(dir, { recursive: true });
  });

  it.each([
    [{ ROOTKEY_API_URL: "http://api.rootkey.ai" }, "must use https://"],
    [{ ROOTKEY_RECORDS_PATH: "records" }, "must start with /"],
    [{ CAPTURE_MODE: "cdc" }, 'CAPTURE_MODE must be "scan" or "rowchange"'],
    [{ DB2_HOST: " " }, "Missing required env var: DB2_HOST"],
    [{ DB2_PASSWORD: "" }, "DB2_PASSWORD (or DB2_PASSWORD_FILE)"],
    [{ DB2_PORT: "0" }, "DB2_PORT must be an integer"],
    [{ BATCH_SIZE: "101" }, "BATCH_SIZE must be an integer"],
    [{ POLL_INTERVAL_SECONDS: "1.5" }, "POLL_INTERVAL_SECONDS must be an integer"],
    [{ SCAN_MAX_ROWS_PER_SECOND: "-1" }, "SCAN_MAX_ROWS_PER_SECOND must be an integer"],
    [{ DB2_PLATFORM: "OS400" }, 'DB2_PLATFORM must be "auto", "LUW" or "ZOS"'],
    [{ DB2_SSL: "yes" }, 'DB2_SSL must be "true" or "false"'],
    [{ DB2_DATABASE: "A;PWD=x" }, "DB2_DATABASE must not contain"],
    [{ DB2_USER: "u{" }, "DB2_USER must not contain"],
    [{ DB2_PASSWORD: "pass;word" }, "DB2_PASSWORD must not contain ';'"],
  ])("rejects %j", (env, message) => {
    expect(() => loadConfig({ ...BASE, ...env })).toThrow(message);
  });

  it("accepts the characters a password may carry other than ';' (tested against the CLI)", () => {
    expect(loadConfig({ ...BASE, DB2_PASSWORD: 'pa}s{w=rd"x' }).db2.password).toBe('pa}s{w=rd"x');
  });

  it("falls back to process.env", () => {
    const saved = { ...process.env };
    Object.assign(process.env, BASE);
    try {
      expect(loadConfig().db2.host).toBe("db.example.com");
    } finally {
      process.env = saved;
    }
  });
});

describe("DB2_PLATFORM", () => {
  it.each([
    ["auto", "auto"],
    ["", "auto"],
    ["luw", "LUW"],
    ["ZOS", "ZOS"],
  ])("%j selects %s", (value, expected) => {
    expect(loadConfig({ ...BASE, DB2_PLATFORM: value }).db2.platform).toBe(expected);
  });

  it("refuses IBMI at startup with a message that says what to do", () => {
    let err: unknown;
    try {
      loadConfig({ ...BASE, DB2_PLATFORM: "ibmi" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RefusedError);
    expect((err as Error).message).toContain("Db2 for i is not supported");
  });
});

describe("TLS settings", () => {
  const CERT = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-tls-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("passes DB2_SSL and a readable PEM certificate through", () => {
    const file = path.join(dir, "server.pem");
    fs.writeFileSync(file, CERT);
    const cfg = loadConfig({ ...BASE, DB2_SSL: "true", DB2_SSL_CERT_FILE: file });
    expect(cfg.db2).toMatchObject({ ssl: true, certFile: file });
  });

  it("allows TLS without a certificate file (the driver's own default trust applies)", () => {
    expect(loadConfig({ ...BASE, DB2_SSL: "TRUE" }).db2).toMatchObject({ ssl: true, certFile: undefined });
  });

  it("is on when DB2_SSL is unset, empty or blank", () => {
    expect(loadConfig(BASE).db2.ssl).toBe(true);
    expect(loadConfig({ ...BASE, DB2_SSL: "" }).db2.ssl).toBe(true);
    expect(loadConfig({ ...BASE, DB2_SSL: "  " }).db2.ssl).toBe(true);
  });

  it("is turned off only by an explicit false, in any case", () => {
    expect(loadConfig({ ...BASE, DB2_SSL: "false" }).db2.ssl).toBe(false);
    expect(loadConfig({ ...BASE, DB2_SSL: " FALSE " }).db2.ssl).toBe(false);
  });

  it("does not read 0, no, off or disable as false: a typo must not switch TLS off", () => {
    for (const v of ["0", "no", "off", "disable", "disabled", "none"]) {
      expect(() => loadConfig({ ...BASE, DB2_SSL: v })).toThrow('DB2_SSL must be "true" or "false"');
    }
  });

  it("refuses a certificate file with DB2_SSL=false, which would ignore it and send clear text", () => {
    const file = path.join(dir, "server.pem");
    fs.writeFileSync(file, CERT);
    expect(() => loadConfig({ ...BASE, DB2_SSL: "false", DB2_SSL_CERT_FILE: file })).toThrow("DB2_SSL=false");
  });

  it("makes a relative certificate path absolute", () => {
    const file = path.join(dir, "server.pem");
    fs.writeFileSync(file, CERT);
    const cfg = loadConfig({ ...BASE, DB2_SSL_CERT_FILE: path.relative(process.cwd(), file) });
    expect(cfg.db2.certFile).toBe(file);
  });

  it("refuses a certificate path the connection string cannot carry", () => {
    const file = path.join(dir, "a;b.pem");
    fs.writeFileSync(file, CERT);
    expect(() => loadConfig({ ...BASE, DB2_SSL_CERT_FILE: file })).toThrow("must not contain ';'");
  });

  it("refuses a missing file and a file that is not a PEM certificate", () => {
    expect(() => loadConfig({ ...BASE, DB2_SSL: "true", DB2_SSL_CERT_FILE: path.join(dir, "nope.pem") })).toThrow("cannot be read");
    const junk = path.join(dir, "junk.pem");
    fs.writeFileSync(junk, "not a certificate");
    expect(() => loadConfig({ ...BASE, DB2_SSL: "true", DB2_SSL_CERT_FILE: junk })).toThrow("does not contain a PEM certificate");
  });
});

describe("startupWarnings", () => {
  it("is silent with TLS on, which is the default", () => {
    expect(startupWarnings(loadConfig(BASE))).toEqual([]);
  });

  it("names the opt-out, the host and the consequence, once per start", () => {
    const warnings = startupWarnings(loadConfig({ ...BASE, DB2_SSL: "false", DB2_PORT: "50000", DB2_PASSWORD: "s3cret-xyz" }));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^rootkey\.db2\.tls_disabled: host=db\.example\.com port=50000 /);
    expect(warnings[0]).toContain("password cross the network unencrypted");
    expect(warnings[0]).not.toContain("s3cret-xyz");
  });
});
