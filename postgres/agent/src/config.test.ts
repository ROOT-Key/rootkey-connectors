import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { loadConfig, parseTables } from "./config";

const BASE = {
  ROOTKEY_API_KEY: "rk_conn_test",
  POSTGRES_HOST: "db.example.com",
  POSTGRES_DATABASE: "appdb",
  POSTGRES_USER: "rootkey_connector",
  POSTGRES_PASSWORD: "pw",
  POSTGRES_TABLES: "public.orders",
};

describe("parseTables", () => {
  it("parses a comma list and lower-cases the names", () => {
    expect(parseTables(" Public.Orders ,", "k")).toEqual([
      { schema: "public", table: "orders", apiKey: "k" },
    ]);
  });

  it("gives every table its own key, inline or from a file", () => {
    const raw = JSON.stringify([
      { schema: "s", table: "a", apiKey: "rk_a" },
      { schema: "s", table: "b", apiKeyFile: "/run/secrets/b" },
      { schema: "s", table: "c" },
    ]);
    const read = jest.fn().mockReturnValue("rk_b");
    expect(parseTables(raw, "rk_fallback", read).map((t) => t.apiKey)).toEqual([
      "rk_a",
      "rk_b",
      "rk_fallback",
    ]);
    expect(read).toHaveBeenCalledWith("/run/secrets/b");
  });

  it("reads apiKeyFile from disk", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-cfg-"));
    const file = path.join(dir, "key");
    fs.writeFileSync(file, "rk_file\n");
    const raw = JSON.stringify([{ schema: "s", table: "a", apiKeyFile: file }]);
    expect(parseTables(raw)[0].apiKey).toBe("rk_file");
    fs.rmSync(dir, { recursive: true });
  });

  it("refuses two tables with the same key without printing it", () => {
    let err: Error | undefined;
    try {
      parseTables("s.a,s.b", "rk_conn_secret");
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toContain("s.a and s.b use the same Connector API Key");
    expect(err?.message).not.toContain("rk_conn_secret");
  });

  it("parses the JSON form verbatim, with key and exclude columns", () => {
    const raw = JSON.stringify([
      { schema: "S", table: "Mixed Case", keyColumns: ["a", "b"], excludeColumns: ["ssn"] },
    ]);
    expect(parseTables(raw, "k")).toEqual([
      {
        schema: "S",
        table: "Mixed Case",
        apiKey: "k",
        keyColumns: ["a", "b"],
        excludeColumns: ["ssn"],
      },
    ]);
  });

  it.each([
    ["", "at least one table"],
    ["orders", "expected schema.table"],
    ["a.b.c", "expected schema.table"],
    ['s."x', "invalid table"],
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
    [`s.${"x".repeat(64)}`, "invalid table"],
  ])("rejects %s", (raw, message) => {
    expect(() => parseTables(raw, "k")).toThrow(message);
  });

  it("rejects a table left without a key", () => {
    expect(() => parseTables("s.t")).toThrow("has no Connector API Key");
  });
});

describe("loadConfig", () => {
  it("polls every minute in scan mode and every ten seconds in logical mode, and never less often than every five minutes", () => {
    expect(loadConfig(BASE).pollIntervalSeconds).toBe(60);
    expect(loadConfig({ ...BASE, CAPTURE_MODE: "logical" }).pollIntervalSeconds).toBe(10);
    expect(loadConfig({ ...BASE, POLL_INTERVAL_SECONDS: "300" }).pollIntervalSeconds).toBe(300);
  });

  it("applies defaults", () => {
    const cfg = loadConfig(BASE);
    expect(cfg).toEqual({
      rootkeyApiUrl: "https://api.rootkey.ai",
      rootkeyRecordsPath: "/api-v1/connectors/records",
      captureMode: "scan",
      postgres: {
        host: "db.example.com",
        port: 5432,
        database: "appdb",
        user: "rootkey_connector",
        password: "pw",
        ssl: { rejectUnauthorized: true, ca: undefined },
      },
      replication: {
        host: "db.example.com",
        port: 5432,
        database: "appdb",
        user: "rootkey_connector",
        password: "pw",
        ssl: { rejectUnauthorized: true, ca: undefined },
        slot: "rootkey_connector",
        publication: "rootkey_connector",
      },
      databaseLabel: undefined,
      tables: [{ schema: "public", table: "orders", apiKey: "rk_conn_test" }],
      pollIntervalSeconds: 60,
      fullScanIntervalMinutes: 0,
      batchSize: 100,
      maxRecordBytes: 1_048_576,
      maxDeletePercent: 20,
      sendSourceCommittedAt: false,
      stateDir: "/var/lib/rootkey-postgres",
    });
  });

  it("reads overrides and strips the trailing slash of the API URL", () => {
    const cfg = loadConfig({
      ...BASE,
      ROOTKEY_API_URL: "https://staging.rootkey.ai/",
      ROOTKEY_RECORDS_PATH: "/v2/records",
      POSTGRES_PORT: "6432",
      POSTGRES_SSL_MODE: "require",
      POSTGRES_DATABASE_LABEL: "prod-eu",
      POLL_INTERVAL_SECONDS: "30",
      BATCH_SIZE: "50",
      MAX_RECORD_BYTES: "2048",
      MAX_DELETE_PERCENT: "0",
      STATE_DIR: "/data",
    });
    expect(cfg.rootkeyApiUrl).toBe("https://staging.rootkey.ai");
    expect(cfg.rootkeyRecordsPath).toBe("/v2/records");
    expect(cfg.postgres.port).toBe(6432);
    expect(cfg.postgres.ssl).toEqual({ rejectUnauthorized: false, ca: undefined });
    expect(cfg.databaseLabel).toBe("prod-eu");
    expect(cfg.pollIntervalSeconds).toBe(30);
    expect(cfg.batchSize).toBe(50);
    expect(cfg.maxRecordBytes).toBe(2048);
    expect(cfg.maxDeletePercent).toBe(0);
    expect(cfg.stateDir).toBe("/data");
  });

  it("sends the source commit time only when asked to", () => {
    expect(loadConfig(BASE).sendSourceCommittedAt).toBe(false);
    expect(loadConfig({ ...BASE, SEND_SOURCE_COMMITTED_AT: "" }).sendSourceCommittedAt).toBe(false);
    expect(loadConfig({ ...BASE, SEND_SOURCE_COMMITTED_AT: "false" }).sendSourceCommittedAt).toBe(false);
    expect(loadConfig({ ...BASE, SEND_SOURCE_COMMITTED_AT: " TRUE " }).sendSourceCommittedAt).toBe(true);
    expect(() => loadConfig({ ...BASE, SEND_SOURCE_COMMITTED_AT: "yes" })).toThrow(
      'SEND_SOURCE_COMMITTED_AT must be "true" or "false"',
    );
  });

  it("configures logical mode with its own role, slot and publication", () => {
    const cfg = loadConfig({
      ...BASE,
      CAPTURE_MODE: "Logical",
      POSTGRES_SSL_MODE: "disable",
      POSTGRES_REPLICATION_USER: "rootkey_replication",
      POSTGRES_REPLICATION_PASSWORD: "pw2",
      REPLICATION_SLOT: "rk_slot",
      PUBLICATION: "rk_pub",
      FULL_SCAN_INTERVAL_MINUTES: "1440",
    });
    expect(cfg.captureMode).toBe("logical");
    expect(cfg.postgres.ssl).toBeUndefined();
    expect(cfg.replication).toMatchObject({
      host: "db.example.com",
      user: "rootkey_replication",
      password: "pw2",
      slot: "rk_slot",
      publication: "rk_pub",
    });
    expect(cfg.pollIntervalSeconds).toBe(10);
    expect(cfg.fullScanIntervalMinutes).toBe(1440);
  });

  it("reads secrets and the CA from files and drops only the trailing newline", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-cfg-"));
    fs.writeFileSync(path.join(dir, "pw"), " s3cret \r\n");
    fs.writeFileSync(path.join(dir, "key"), "rk_conn_file\n");
    fs.writeFileSync(path.join(dir, "ca"), "PEM");
    const cfg = loadConfig({
      ...BASE,
      POSTGRES_PASSWORD: undefined,
      POSTGRES_PASSWORD_FILE: path.join(dir, "pw"),
      ROOTKEY_API_KEY: undefined,
      ROOTKEY_API_KEY_FILE: path.join(dir, "key"),
      POSTGRES_SSL_CA_FILE: path.join(dir, "ca"),
    });
    expect(cfg.postgres.password).toBe(" s3cret ");
    expect(cfg.replication.password).toBe(" s3cret ");
    expect(cfg.tables[0].apiKey).toBe("rk_conn_file");
    expect(cfg.postgres.ssl).toEqual({ rejectUnauthorized: true, ca: "PEM" });
    fs.rmSync(dir, { recursive: true });
  });

  it.each([
    [{ ROOTKEY_API_URL: "http://api.rootkey.ai" }, "must use https://"],
    [{ ROOTKEY_RECORDS_PATH: "records" }, "must start with /"],
    [{ CAPTURE_MODE: "cdc" }, 'CAPTURE_MODE must be "scan" or "logical"'],
    [{ POSTGRES_SSL_MODE: "prefer" }, "POSTGRES_SSL_MODE must be"],
    [{ POSTGRES_HOST: " " }, "Missing required env var: POSTGRES_HOST"],
    [{ POSTGRES_PASSWORD: "" }, "POSTGRES_PASSWORD (or POSTGRES_PASSWORD_FILE)"],
    [{ POSTGRES_PORT: "0" }, "POSTGRES_PORT must be an integer"],
    [{ BATCH_SIZE: "101" }, "BATCH_SIZE must be an integer"],
    [{ POLL_INTERVAL_SECONDS: "1.5" }, "POLL_INTERVAL_SECONDS must be an integer"],
    // Every change waits for the next cycle: no interval of more than five minutes.
    [{ POLL_INTERVAL_SECONDS: "301" }, "POLL_INTERVAL_SECONDS must be an integer between 5 and 300"],
    [{ POLL_INTERVAL_SECONDS: "3600" }, "POLL_INTERVAL_SECONDS must be an integer between 5 and 300"],
    [{ CAPTURE_MODE: "logical", POLL_INTERVAL_SECONDS: "600" }, "POLL_INTERVAL_SECONDS must be an integer between 5 and 300"],
    [{ REPLICATION_SLOT: "Bad-Name" }, "REPLICATION_SLOT must be"],
    [{ PUBLICATION: "" + "x".repeat(64) }, "PUBLICATION must be"],
  ])("rejects %j", (env, message) => {
    expect(() => loadConfig({ ...BASE, ...env })).toThrow(message);
  });

  it("falls back to process.env", () => {
    const saved = { ...process.env };
    Object.assign(process.env, BASE);
    try {
      expect(loadConfig().postgres.host).toBe("db.example.com");
    } finally {
      process.env = saved;
    }
  });
});
