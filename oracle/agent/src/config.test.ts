import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { loadConfig, parseTables } from "./config";

const BASE = {
  ROOTKEY_API_KEY: "rk_conn_test",
  ORACLE_CONNECT_STRING: "db.example.com:1521/ORCLPDB1",
  ORACLE_USER: "rootkey_connector",
  ORACLE_PASSWORD: "pw",
  ORACLE_TABLES: "hr.employees",
};

describe("parseTables", () => {
  it("parses a comma list and upper-cases the names", () => {
    expect(parseTables(" hr.employees ,", "k")).toEqual([
      { schema: "HR", table: "EMPLOYEES", apiKey: "k" },
    ]);
  });

  it("gives every table its own key, inline or from a file", () => {
    const raw = JSON.stringify([
      { schema: "HR", table: "A", apiKey: "rk_a" },
      { schema: "HR", table: "B", apiKeyFile: "/run/secrets/b" },
      { schema: "HR", table: "C" },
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
    const raw = JSON.stringify([{ schema: "HR", table: "A", apiKeyFile: file }]);
    expect(parseTables(raw)[0].apiKey).toBe("rk_file");
    fs.rmSync(dir, { recursive: true });
  });

  it("refuses two tables with the same key without printing it", () => {
    const err = (() => {
      try {
        parseTables("hr.a,hr.b", "rk_conn_secret");
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err?.message).toContain("HR.A and HR.B use the same Connector API Key");
    expect(err?.message).not.toContain("rk_conn_secret");
  });

  it("parses the JSON form verbatim, with key and exclude columns", () => {
    const raw = JSON.stringify([
      { schema: "HR", table: "mixedCase", keyColumns: ["A", "B"], excludeColumns: ["SSN"] },
    ]);
    expect(parseTables(raw, "k")).toEqual([
      { schema: "HR", table: "mixedCase", apiKey: "k", keyColumns: ["A", "B"], excludeColumns: ["SSN"] },
    ]);
  });

  it.each([
    ["employees", "expected SCHEMA.TABLE"],
    ["a.b.c", "expected SCHEMA.TABLE"],
    ['hr.emp"loyees', "invalid table"],
    [" , ", "at least one table"],
    ["[]", "at least one table"],
    ["[{", "not valid JSON"],
    ["[null]", "invalid schema"],
    ['[{"schema":"HR","table":"T","keyColumns":[]}]', "keyColumns must be a non-empty array"],
    ['[{"schema":"HR","table":"T","excludeColumns":["a\\"b"]}]', "invalid column in excludeColumns"],
    ["hr.t,HR.T", "twice"],
    ['[{"schema":"HR","table":"T","apiKey":"a","apiKeyFile":"/f"}]', "both apiKey and apiKeyFile"],
    ['[{"schema":"HR","table":"T","apiKey":7}]', "invalid apiKey"],
    ['[{"schema":"HR","table":"T","apiKeyFile":""}]', "invalid apiKeyFile"],
    ['[{"schema":"HR","table":"T","apiKey":" "}]', "empty API key"],
  ])("rejects %s", (raw, message) => {
    expect(() => parseTables(raw, "k")).toThrow(message);
  });

  it("rejects a table left without a key", () => {
    expect(() => parseTables("hr.t")).toThrow("HR.T has no Connector API Key");
  });
});

describe("loadConfig", () => {
  it("sends the source commit time only when asked to", () => {
    expect(loadConfig(BASE).sendSourceCommittedAt).toBe(false);
    expect(loadConfig({ ...BASE, SEND_SOURCE_COMMITTED_AT: "" }).sendSourceCommittedAt).toBe(false);
    expect(loadConfig({ ...BASE, SEND_SOURCE_COMMITTED_AT: "false" }).sendSourceCommittedAt).toBe(false);
    expect(loadConfig({ ...BASE, SEND_SOURCE_COMMITTED_AT: " TRUE " }).sendSourceCommittedAt).toBe(true);
    expect(() => loadConfig({ ...BASE, SEND_SOURCE_COMMITTED_AT: "yes" })).toThrow(
      'SEND_SOURCE_COMMITTED_AT must be "true" or "false"',
    );
  });

  it("applies defaults", () => {
    const cfg = loadConfig(BASE);
    expect(cfg).toMatchObject({
      rootkeyApiUrl: "https://api.rootkey.ai",
      rootkeyRecordsPath: "/api-v1/connectors/records",
      captureMode: "rowscn",
      maxDeletePercent: 20,
      pollIntervalSeconds: 60,
      fullScanIntervalMinutes: 1440,
      batchSize: 100,
      maxRecordBytes: 1_048_576,
      sendSourceCommittedAt: false,
      stateDir: "/var/lib/rootkey-oracle",
      tables: [{ schema: "HR", table: "EMPLOYEES", apiKey: "rk_conn_test" }],
    });
    // Without settings of its own, LogMiner uses the main connection.
    expect(cfg.logminer).toEqual({
      connectString: "db.example.com:1521/ORCLPDB1",
      user: "rootkey_connector",
      password: "pw",
      skipPrerequisiteCheck: false,
    });
    expect(cfg.oracle).toEqual({
      connectString: "db.example.com:1521/ORCLPDB1",
      user: "rootkey_connector",
      password: "pw",
      configDir: undefined,
      walletDir: undefined,
      walletPassword: undefined,
      clientLibDir: undefined,
    });
    expect(cfg.databaseLabel).toBeUndefined();
  });

  it("reads overrides and strips the trailing slash of the API URL", () => {
    const cfg = loadConfig({
      ...BASE,
      ROOTKEY_API_URL: "https://api.eu.rootkey.ai//",
      ROOTKEY_RECORDS_PATH: "/api-v2/records",
      ORACLE_DATABASE_LABEL: "erp-prod",
      ORACLE_CONFIG_DIR: "/opt/tns",
      ORACLE_WALLET_DIR: "/opt/wallet",
      ORACLE_WALLET_PASSWORD: "wpw",
      ORACLE_CLIENT_LIB_DIR: "/opt/instantclient",
      POLL_INTERVAL_SECONDS: "30",
      FULL_SCAN_INTERVAL_MINUTES: "0",
      BATCH_SIZE: "10",
      MAX_RECORD_BYTES: "2048",
      STATE_DIR: "/data",
    });
    expect(cfg.rootkeyApiUrl).toBe("https://api.eu.rootkey.ai");
    expect(cfg.rootkeyRecordsPath).toBe("/api-v2/records");
    expect(cfg.databaseLabel).toBe("erp-prod");
    expect(cfg.oracle).toMatchObject({
      configDir: "/opt/tns",
      walletDir: "/opt/wallet",
      walletPassword: "wpw",
      clientLibDir: "/opt/instantclient",
    });
    expect(cfg).toMatchObject({
      pollIntervalSeconds: 30,
      fullScanIntervalMinutes: 0,
      batchSize: 10,
      maxRecordBytes: 2048,
      stateDir: "/data",
    });
  });

  it("configures logminer mode with its own connection", () => {
    const cfg = loadConfig({
      ...BASE,
      CAPTURE_MODE: " LogMiner ",
      ORACLE_LOGMINER_CONNECT_STRING: "db.example.com:1521/ORCLCDB",
      ORACLE_LOGMINER_USER: "c##rootkey_miner",
      ORACLE_LOGMINER_PASSWORD: "mpw",
      LOGMINER_SKIP_PREREQUISITE_CHECK: "true",
      MAX_DELETE_PERCENT: "100",
    });
    expect(cfg.captureMode).toBe("logminer");
    expect(cfg.logminer).toEqual({
      connectString: "db.example.com:1521/ORCLCDB",
      user: "c##rootkey_miner",
      password: "mpw",
      skipPrerequisiteCheck: true,
    });
    // The redo log carries the deletes, so the periodic full scan is opt-in.
    expect(cfg.fullScanIntervalMinutes).toBe(0);
    expect(cfg.maxDeletePercent).toBe(100);
    expect(loadConfig({ ...BASE, LOGMINER_SKIP_PREREQUISITE_CHECK: "false" }).logminer.skipPrerequisiteCheck).toBe(false);
  });

  it("reads secrets from *_FILE and drops only the trailing newline", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-cfg-"));
    const keyFile = path.join(dir, "key");
    const pwFile = path.join(dir, "pw");
    fs.writeFileSync(keyFile, "rk_from_file\n");
    fs.writeFileSync(pwFile, " pw with spaces \r\n");
    const cfg = loadConfig({
      ...BASE,
      ROOTKEY_API_KEY: undefined,
      ROOTKEY_API_KEY_FILE: keyFile,
      ORACLE_PASSWORD: undefined,
      ORACLE_PASSWORD_FILE: pwFile,
    });
    expect(cfg.tables[0].apiKey).toBe("rk_from_file");
    expect(cfg.oracle.password).toBe(" pw with spaces ");
    fs.rmSync(dir, { recursive: true });
  });

  it.each([
    [{ ROOTKEY_API_KEY: "" }, "HR.EMPLOYEES has no Connector API Key"],
    [{ CAPTURE_MODE: "cdc" }, 'CAPTURE_MODE must be "rowscn" or "logminer"'],
    [{ BATCH_SIZE: "101" }, "BATCH_SIZE must be an integer between 1 and 100"],
    [{ MAX_DELETE_PERCENT: "101" }, "MAX_DELETE_PERCENT must be an integer"],
    [{ LOGMINER_SKIP_PREREQUISITE_CHECK: "yes" }, 'must be "true" or "false"'],
    [{ ORACLE_PASSWORD: undefined }, "ORACLE_PASSWORD"],
    [{ ORACLE_USER: " " }, "ORACLE_USER"],
    [{ ORACLE_CONNECT_STRING: undefined }, "ORACLE_CONNECT_STRING"],
    [{ ORACLE_TABLES: undefined }, "ORACLE_TABLES"],
    [{ ROOTKEY_API_URL: "http://api.rootkey.ai" }, "must use https://"],
    [{ ROOTKEY_RECORDS_PATH: "records" }, "must start with /"],
    [{ POLL_INTERVAL_SECONDS: "1" }, "POLL_INTERVAL_SECONDS must be an integer between 5"],
    // Every change waits for the next cycle: no interval of more than five minutes.
    [{ POLL_INTERVAL_SECONDS: "301" }, "POLL_INTERVAL_SECONDS must be an integer between 5 and 300"],
    [{ POLL_INTERVAL_SECONDS: "86400" }, "POLL_INTERVAL_SECONDS must be an integer between 5 and 300"],
    [{ BATCH_SIZE: "ten" }, "BATCH_SIZE must be an integer"],
    [{ MAX_RECORD_BYTES: "2000000" }, "MAX_RECORD_BYTES must be an integer"],
  ])("rejects %j", (override, message) => {
    expect(() => loadConfig({ ...BASE, ...override })).toThrow(message);
  });

  it("falls back to process.env", () => {
    const saved = { ...process.env };
    Object.assign(process.env, BASE);
    try {
      expect(loadConfig().oracle.user).toBe("rootkey_connector");
    } finally {
      process.env = saved;
    }
  });
});
