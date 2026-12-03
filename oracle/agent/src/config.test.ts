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
    expect(parseTables(" hr.employees , Fin.Invoices ,")).toEqual([
      { schema: "HR", table: "EMPLOYEES" },
      { schema: "FIN", table: "INVOICES" },
    ]);
  });

  it("parses the JSON form verbatim, with key and exclude columns", () => {
    const raw = JSON.stringify([
      { schema: "HR", table: "mixedCase", keyColumns: ["A", "B"], excludeColumns: ["SSN"] },
    ]);
    expect(parseTables(raw)).toEqual([
      { schema: "HR", table: "mixedCase", keyColumns: ["A", "B"], excludeColumns: ["SSN"] },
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
  ])("rejects %s", (raw, message) => {
    expect(() => parseTables(raw)).toThrow(message);
  });
});

describe("loadConfig", () => {
  it("applies defaults", () => {
    const cfg = loadConfig(BASE);
    expect(cfg).toMatchObject({
      rootkeyApiUrl: "https://api.rootkey.ai",
      rootkeyApiKey: "rk_conn_test",
      rootkeyRecordsPath: "/api-v1/connectors/records/",
      pollIntervalSeconds: 60,
      fullScanIntervalMinutes: 1440,
      batchSize: 100,
      maxRecordBytes: 1_048_576,
      stateDir: "/var/lib/rootkey-oracle",
      tables: [{ schema: "HR", table: "EMPLOYEES" }],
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
    expect(cfg.rootkeyApiKey).toBe("rk_from_file");
    expect(cfg.oracle.password).toBe(" pw with spaces ");
    fs.rmSync(dir, { recursive: true });
  });

  it.each([
    [{ ROOTKEY_API_KEY: "" }, "ROOTKEY_API_KEY (or ROOTKEY_API_KEY_FILE)"],
    [{ ORACLE_PASSWORD: undefined }, "ORACLE_PASSWORD"],
    [{ ORACLE_USER: " " }, "ORACLE_USER"],
    [{ ORACLE_CONNECT_STRING: undefined }, "ORACLE_CONNECT_STRING"],
    [{ ORACLE_TABLES: undefined }, "ORACLE_TABLES"],
    [{ ROOTKEY_API_URL: "http://api.rootkey.ai" }, "must use https://"],
    [{ ROOTKEY_RECORDS_PATH: "records" }, "must start with /"],
    [{ POLL_INTERVAL_SECONDS: "1" }, "POLL_INTERVAL_SECONDS must be an integer between 5"],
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
