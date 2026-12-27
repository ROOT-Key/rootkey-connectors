import * as fs from "fs";
import * as path from "path";
import { RefusedError } from "./errors";

export type CaptureMode = "scan" | "rowchange";
export type PlatformChoice = "auto" | "LUW" | "ZOS";

export interface TableConfig {
  schema: string;
  table: string;
  // Connector API Key of the ROOTKey table this Db2 table is delivered to. One
  // connector is bound to exactly one ROOTKey table, so every source table has
  // its own key.
  apiKey: string;
  // Overrides primary-key discovery. Needed for tables with no PRIMARY KEY
  // constraint; the columns named here must be NOT NULL and uniquely identify
  // a row.
  keyColumns?: string[];
  // Columns that must never leave the database (e.g. card numbers).
  excludeColumns?: string[];
}

export interface ConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  // TLS (SECURITY=SSL), on unless DB2_SSL=false. The Db2 client always
  // verifies the server certificate and that it names `host`; `certFile` is
  // the PEM file (the CA, or the server certificate itself) it verifies with,
  // and without it the driver's own default trust applies.
  ssl: boolean;
  certFile?: string;
  platform: PlatformChoice;
}

export interface Config {
  rootkeyApiUrl: string;
  rootkeyRecordsPath: string;
  captureMode: CaptureMode;
  db2: ConnectionConfig;
  databaseLabel?: string;
  tables: TableConfig[];
  pollIntervalSeconds: number;
  fullScanIntervalMinutes: number;
  batchSize: number;
  maxRecordBytes: number;
  maxDeletePercent: number;
  // 0 = unlimited.
  scanMaxRowsPerSecond: number;
  stateDir: string;
}

type Env = Record<string, string | undefined>;

// Identifiers are sent to the database inside double quotes, so the only
// characters that could break out of the quoting are the quote itself and NUL.
// Rejecting them here is what makes the generated SQL injection-proof — the
// table list is operator-supplied configuration, but it is still interpolated.
// Db2 identifiers are at most 128 bytes.
const IDENTIFIER = /^[^"\0]{1,128}$/;
// The SCHEMA.TABLE short form, the same as the Oracle agent's: ordinary
// (unquoted) names only. Anything else goes through the JSON form.
const SHORT_NAME = /^[A-Za-z0-9_$#]{1,128}$/;

// Trailing newline only: `echo secret > file` adds one, and it is never part of
// the secret. Inner whitespace is left alone.
function readSecretFile(file: string): string {
  return fs.readFileSync(file, "utf-8").replace(/\r?\n$/, "");
}

function readSecret(env: Env, name: string, required: boolean): string | undefined {
  const file = env[`${name}_FILE`];
  const value = file ? readSecretFile(file) : env[name];
  if (!value || value.trim() === "") {
    if (required) throw new Error(`Missing required env var: ${name} (or ${name}_FILE)`);
    return undefined;
  }
  return value;
}

function requireEnv(env: Env, name: string): string {
  const value = env[name];
  if (!value || value.trim() === "") throw new Error(`Missing required env var: ${name}`);
  return value.trim();
}

function intEnv(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

function boolEnv(env: Env, name: string, whenUnset = false): boolean {
  const raw = (env[name] ?? "").trim().toLowerCase();
  if (raw === "") return whenUnset;
  if (raw === "false") return false;
  if (raw === "true") return true;
  throw new Error(`${name} must be "true" or "false", got "${env[name]}"`);
}

function checkIdentifier(value: unknown, what: string): string {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new Error(`DB2_TABLES: invalid ${what} ${JSON.stringify(value)}`);
  }
  return value;
}

// The ROOTKey API takes at most 32 key columns and identifiers of at most 128
// characters in `source`: a request beyond them is refused with 400 whatever
// the records, so the agent would split and dead-letter every batch, every cycle.
const MAX_KEY_COLUMNS = 32;
const MAX_LABEL_LENGTH = 128;

function checkColumnList(value: unknown, what: string, max?: number): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`DB2_TABLES: ${what} must be a non-empty array of column names`);
  }
  if (max !== undefined && value.length > max) {
    throw new Error(`DB2_TABLES: ${what} names ${value.length} columns; the ROOTKey API accepts at most ${max}`);
  }
  return value.map((c) => checkIdentifier(c, `column in ${what}`));
}

function databaseLabel(env: Env): string | undefined {
  const label = env.DB2_DATABASE_LABEL?.trim() || undefined;
  if (label !== undefined && label.length > MAX_LABEL_LENGTH) {
    throw new Error(`DB2_DATABASE_LABEL is ${label.length} characters long; the ROOTKey API accepts at most ${MAX_LABEL_LENGTH}`);
  }
  return label;
}

// Two accepted forms:
//   APP.ORDERS                           — names are upper-cased, as Db2 does for
//                                          unquoted identifiers
//   [{"schema":"APP","table":"ORDERS","apiKeyFile":"/run/secrets/key_app_orders",
//     "keyColumns":["ID"],"excludeColumns":["CARD_NO"]}]
//                                        — names are used exactly as written
//
// `fallbackKey` (ROOTKEY_API_KEY) serves an entry that names no key of its own.
// Because a key is bound to one ROOTKey table, two source tables can never
// share one: that would interleave two tables' rows in a single ROOTKey table.
export function parseTables(
  raw: string,
  fallbackKey?: string,
  readFile: (path: string) => string = readSecretFile,
): TableConfig[] {
  const text = raw.trim();
  let tables: Array<Omit<TableConfig, "apiKey"> & { apiKey?: string }>;

  if (text.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`DB2_TABLES is not valid JSON: ${(err as Error).message}`);
    }
    tables = (parsed as unknown[]).map((entry) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      const schema = checkIdentifier(e.schema, "schema");
      const table = checkIdentifier(e.table, "table");
      if (e.apiKey !== undefined && e.apiKeyFile !== undefined) {
        throw new Error(`DB2_TABLES: ${schema}.${table} sets both apiKey and apiKeyFile`);
      }
      let apiKey: string | undefined;
      if (e.apiKeyFile !== undefined) {
        if (typeof e.apiKeyFile !== "string" || e.apiKeyFile === "") {
          throw new Error(`DB2_TABLES: ${schema}.${table} has an invalid apiKeyFile`);
        }
        apiKey = readFile(e.apiKeyFile);
      } else if (e.apiKey !== undefined) {
        if (typeof e.apiKey !== "string") {
          throw new Error(`DB2_TABLES: ${schema}.${table} has an invalid apiKey`);
        }
        apiKey = e.apiKey;
      }
      if (apiKey !== undefined && apiKey.trim() === "") {
        throw new Error(`DB2_TABLES: ${schema}.${table} has an empty API key`);
      }
      return {
        schema,
        table,
        apiKey,
        keyColumns: checkColumnList(e.keyColumns, "keyColumns", MAX_KEY_COLUMNS),
        excludeColumns: checkColumnList(e.excludeColumns, "excludeColumns"),
      };
    });
  } else {
    tables = text
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .map((entry) => {
        const parts = entry.split(".");
        if (parts.length !== 2) {
          throw new Error(`DB2_TABLES: expected SCHEMA.TABLE, got "${entry}"`);
        }
        const [schema, table] = parts.map((p) => p.trim());
        for (const [what, name] of [["schema", schema], ["table", table]]) {
          if (!SHORT_NAME.test(name)) {
            throw new Error(
              `DB2_TABLES: ${what} "${name}" in "${entry}" is not valid in the SCHEMA.TABLE form ` +
                `(letters, digits, _ $ #, at most 128 characters); use the JSON form, which takes the name exactly as written`,
            );
          }
        }
        return { schema: schema.toUpperCase(), table: table.toUpperCase() };
      });
  }

  if (tables.length === 0) throw new Error("DB2_TABLES must list at least one table");

  const seen = new Set<string>();
  const keys = new Map<string, string>();
  return tables.map((t) => {
    const name = `${t.schema}.${t.table}`;
    const id = JSON.stringify([t.schema, t.table]);
    if (seen.has(id)) throw new Error(`DB2_TABLES lists ${name} twice`);
    seen.add(id);

    const apiKey = t.apiKey ?? fallbackKey;
    if (!apiKey) {
      throw new Error(
        `DB2_TABLES: ${name} has no Connector API Key. Set apiKey or apiKeyFile for it ` +
          `(JSON form), or ROOTKEY_API_KEY when a single table is configured.`,
      );
    }
    const other = keys.get(apiKey);
    if (other) {
      // Names only — never the key.
      throw new Error(
        `DB2_TABLES: ${other} and ${name} use the same Connector API Key. A connector delivers ` +
          `into one ROOTKey table, so each source table needs a connector (and key) of its own.`,
      );
    }
    keys.set(apiKey, name);
    return { ...t, apiKey };
  });
}

// Values that end up inside the CLI connection string. A ';' would start a new
// keyword, so none of these may contain one.
function connectionValue(env: Env, name: string): string {
  const value = requireEnv(env, name);
  if (/[;=\0\r\n{}]/.test(value)) {
    throw new Error(`${name} must not contain ; = { } or line breaks`);
  }
  return value;
}

// DB2_SSL_CERT_FILE must exist, be readable and hold a PEM certificate. A TLS
// setting that quietly turns into a plain-text connection is the failure to
// avoid, so everything that can be checked before connecting is checked here.
function checkCertFile(file: string): void {
  // The path goes into the ';'-separated connection string.
  if (/[;\0\r\n]/.test(file)) {
    throw new Error("DB2_SSL_CERT_FILE must not contain ';' or a line break: the Db2 CLI connection string cannot carry it");
  }
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (err) {
    throw new Error(`DB2_SSL_CERT_FILE ${file} cannot be read: ${(err as Error).message}`);
  }
  if (!/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(text)) {
    throw new Error(`DB2_SSL_CERT_FILE ${file} does not contain a PEM certificate (-----BEGIN CERTIFICATE-----)`);
  }
}

export function loadConfig(env: Env = process.env): Config {
  const apiUrl = (env.ROOTKEY_API_URL ?? "https://api.rootkey.ai").trim().replace(/\/+$/, "");
  if (!apiUrl.startsWith("https://")) {
    throw new Error("ROOTKEY_API_URL must use https://");
  }
  const recordsPath = (env.ROOTKEY_RECORDS_PATH ?? "/api-v1/connectors/records").trim();
  if (!recordsPath.startsWith("/")) {
    throw new Error("ROOTKEY_RECORDS_PATH must start with /");
  }

  const captureMode = (env.CAPTURE_MODE ?? "scan").trim().toLowerCase();
  if (captureMode !== "scan" && captureMode !== "rowchange") {
    throw new Error(`CAPTURE_MODE must be "scan" or "rowchange", got "${env.CAPTURE_MODE}"`);
  }

  const platformRaw = (env.DB2_PLATFORM ?? "").trim();
  const platform = platformRaw === "" || platformRaw.toLowerCase() === "auto" ? "auto" : platformRaw.toUpperCase();
  if (platform === "IBMI") {
    throw new RefusedError(
      "DB2_PLATFORM=IBMI: Db2 for i is not supported by this agent (no catalog adapter exists for it). " +
        "Use LUW (Db2 for Linux, UNIX and Windows) or, unverified, ZOS.",
    );
  }
  if (platform !== "auto" && platform !== "LUW" && platform !== "ZOS") {
    throw new Error(`DB2_PLATFORM must be "auto", "LUW" or "ZOS", got "${env.DB2_PLATFORM}"`);
  }

  // TLS is the default. Turning it off is an explicit choice that main.ts
  // announces at every start (see startupWarnings).
  const ssl = boolEnv(env, "DB2_SSL", true);
  const certFileRaw = env.DB2_SSL_CERT_FILE?.trim() || undefined;
  if (certFileRaw && !ssl) {
    throw new Error(
      "DB2_SSL_CERT_FILE is set but DB2_SSL=false: the connection would be unencrypted and the certificate ignored. " +
        "Remove DB2_SSL=false, or remove DB2_SSL_CERT_FILE.",
    );
  }
  if (certFileRaw) checkCertFile(certFileRaw);
  const certFile = certFileRaw ? path.resolve(certFileRaw) : undefined;

  const password = readSecret(env, "DB2_PASSWORD", true)!;
  // The Db2 CLI takes the password inside a ';'-separated connection string and
  // has no quoting for it (braces are sent literally, which was tested), so a
  // ';' cannot be carried. Say so, instead of failing authentication with a
  // password that looks right.
  if (/[;\0\r\n]/.test(password)) {
    throw new Error("DB2_PASSWORD must not contain ';' or a line break: the Db2 CLI connection string cannot carry it");
  }

  const db2: ConnectionConfig = {
    host: connectionValue(env, "DB2_HOST"),
    port: intEnv(env, "DB2_PORT", 50_000, 1, 65_535),
    database: connectionValue(env, "DB2_DATABASE"),
    user: connectionValue(env, "DB2_USER"),
    password,
    ssl,
    certFile,
    platform,
  };

  // A scan cycle reads every table in full, so it is spaced out; a rowchange
  // cycle only reads rows changed since the previous one.
  return {
    rootkeyApiUrl: apiUrl,
    rootkeyRecordsPath: recordsPath,
    captureMode,
    db2,
    databaseLabel: databaseLabel(env),
    tables: parseTables(requireEnv(env, "DB2_TABLES"), readSecret(env, "ROOTKEY_API_KEY", false)),
    pollIntervalSeconds: intEnv(env, "POLL_INTERVAL_SECONDS", captureMode === "rowchange" ? 60 : 300, 5, 86_400),
    // rowchange mode finds deletes only by a full read, so it defaults to
    // daily. In scan mode every cycle is a full read and this is not used.
    fullScanIntervalMinutes: intEnv(
      env,
      "FULL_SCAN_INTERVAL_MINUTES",
      captureMode === "rowchange" ? 1440 : 0,
      0,
      525_600,
    ),
    // The API refuses a batch of more than 100 records.
    batchSize: intEnv(env, "BATCH_SIZE", 100, 1, 100),
    maxRecordBytes: intEnv(env, "MAX_RECORD_BYTES", 1_048_576, 1024, 1_048_576),
    maxDeletePercent: intEnv(env, "MAX_DELETE_PERCENT", 20, 0, 100),
    scanMaxRowsPerSecond: intEnv(env, "SCAN_MAX_ROWS_PER_SECOND", 0, 0, 10_000_000),
    stateDir: (env.STATE_DIR ?? "/var/lib/rootkey-db2").trim(),
  };
}

/**
 * Lines the agent logs once at every start, before it connects. Today there is
 * one: TLS switched off. It is a warning per start, not per cycle, and it is not
 * silenced by anything but turning TLS back on.
 */
export function startupWarnings(cfg: Config): string[] {
  const warnings: string[] = [];
  if (!cfg.db2.ssl) {
    warnings.push(
      `rootkey.db2.tls_disabled: host=${cfg.db2.host} port=${cfg.db2.port} ` +
        "reason=\"DB2_SSL=false: the rows read from Db2 and the database password cross the network unencrypted " +
        "and the server is not authenticated; set DB2_SSL=true (the default) unless this link is already protected\"",
    );
  }
  return warnings;
}
