import * as fs from "fs";

export type CaptureMode = "rowscn" | "logminer";

export interface TableConfig {
  schema: string;
  table: string;
  // Connector API Key of the ROOTKey table this Oracle table is delivered to.
  // One connector is bound to exactly one ROOTKey table, so every Oracle table
  // has its own key.
  apiKey: string;
  // Overrides primary-key discovery. Needed for tables with no PRIMARY KEY
  // constraint; the columns named here must uniquely identify a row.
  keyColumns?: string[];
  // Columns that must never leave the database (e.g. password hashes).
  excludeColumns?: string[];
}

export interface Config {
  rootkeyApiUrl: string;
  rootkeyRecordsPath: string;
  captureMode: CaptureMode;
  oracle: {
    connectString: string;
    user: string;
    password: string;
    configDir?: string;
    walletDir?: string;
    walletPassword?: string;
    clientLibDir?: string;
  };
  // Connection used to run LogMiner. In a multitenant 19c database this must
  // be CDB$ROOT with a common user, while rows are read in the PDB through the
  // connection above. Defaults to the main connection (non-CDB databases).
  logminer: {
    connectString: string;
    user: string;
    password: string;
    // Start even though the database does not meet the prerequisites. Meant
    // for test databases (Oracle XE cannot enable supplemental logging).
    skipPrerequisiteCheck: boolean;
  };
  databaseLabel?: string;
  tables: TableConfig[];
  pollIntervalSeconds: number;
  fullScanIntervalMinutes: number;
  batchSize: number;
  maxRecordBytes: number;
  maxDeletePercent: number;
  // Send `sourceCommittedAt` on each operation: the commit time of the change
  // where the agent knows it (logminer mode), else the time it saw the change.
  // Off by default: a ROOTKey API that does not know the field may refuse the
  // batch.
  sendSourceCommittedAt: boolean;
  stateDir: string;
}

type Env = Record<string, string | undefined>;

// Oracle identifiers are sent to the database inside double quotes, so the only
// characters that could break out of the quoting are the quote itself and NUL.
// Rejecting them here is what makes the generated SQL injection-proof — the
// table list is operator-supplied configuration, but it is still interpolated.
const IDENTIFIER = /^[^"\0]{1,128}$/;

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

function boolEnv(env: Env, name: string): boolean {
  const raw = (env[name] ?? "").trim().toLowerCase();
  if (raw === "" || raw === "false") return false;
  if (raw === "true") return true;
  throw new Error(`${name} must be "true" or "false", got "${env[name]}"`);
}

function checkIdentifier(value: unknown, what: string): string {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new Error(`ORACLE_TABLES: invalid ${what} ${JSON.stringify(value)}`);
  }
  return value;
}

function checkColumnList(value: unknown, what: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`ORACLE_TABLES: ${what} must be a non-empty array of column names`);
  }
  return value.map((c) => checkIdentifier(c, `column in ${what}`));
}

// Two accepted forms:
//   HR.EMPLOYEES                         — names are upper-cased, as Oracle does
//                                          for unquoted identifiers
//   [{"schema":"HR","table":"EMPLOYEES","apiKeyFile":"/run/secrets/hr_employees",
//     "keyColumns":["ID"],"excludeColumns":["SSN"]}]
//                                        — names are used exactly as written
//
// `fallbackKey` (ROOTKEY_API_KEY) serves an entry that names no key of its own.
// Because a key is bound to one ROOTKey table, two Oracle tables can never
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
      throw new Error(`ORACLE_TABLES is not valid JSON: ${(err as Error).message}`);
    }
    tables = (parsed as unknown[]).map((entry) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      const schema = checkIdentifier(e.schema, "schema");
      const table = checkIdentifier(e.table, "table");
      if (e.apiKey !== undefined && e.apiKeyFile !== undefined) {
        throw new Error(`ORACLE_TABLES: ${schema}.${table} sets both apiKey and apiKeyFile`);
      }
      let apiKey: string | undefined;
      if (e.apiKeyFile !== undefined) {
        if (typeof e.apiKeyFile !== "string" || e.apiKeyFile === "") {
          throw new Error(`ORACLE_TABLES: ${schema}.${table} has an invalid apiKeyFile`);
        }
        apiKey = readFile(e.apiKeyFile);
      } else if (e.apiKey !== undefined) {
        if (typeof e.apiKey !== "string") {
          throw new Error(`ORACLE_TABLES: ${schema}.${table} has an invalid apiKey`);
        }
        apiKey = e.apiKey;
      }
      if (apiKey !== undefined && apiKey.trim() === "") {
        throw new Error(`ORACLE_TABLES: ${schema}.${table} has an empty API key`);
      }
      return {
        schema,
        table,
        apiKey,
        keyColumns: checkColumnList(e.keyColumns, "keyColumns"),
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
          throw new Error(`ORACLE_TABLES: expected SCHEMA.TABLE, got "${entry}"`);
        }
        return {
          schema: checkIdentifier(parts[0].trim().toUpperCase(), "schema"),
          table: checkIdentifier(parts[1].trim().toUpperCase(), "table"),
        };
      });
  }

  if (tables.length === 0) throw new Error("ORACLE_TABLES must list at least one table");

  const seen = new Set<string>();
  const keys = new Map<string, string>();
  return tables.map((t) => {
    const name = `${t.schema}.${t.table}`;
    const id = JSON.stringify([t.schema, t.table]);
    if (seen.has(id)) throw new Error(`ORACLE_TABLES lists ${name} twice`);
    seen.add(id);

    const apiKey = t.apiKey ?? fallbackKey;
    if (!apiKey) {
      throw new Error(
        `ORACLE_TABLES: ${name} has no Connector API Key. Set apiKey or apiKeyFile for it ` +
          `(JSON form), or ROOTKEY_API_KEY when a single table is configured.`,
      );
    }
    const other = keys.get(apiKey);
    if (other) {
      // Names only — never the key.
      throw new Error(
        `ORACLE_TABLES: ${other} and ${name} use the same Connector API Key. A connector delivers ` +
          `into one ROOTKey table, so each Oracle table needs a connector (and key) of its own.`,
      );
    }
    keys.set(apiKey, name);
    return { ...t, apiKey };
  });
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

  const captureMode = (env.CAPTURE_MODE ?? "rowscn").trim().toLowerCase();
  if (captureMode !== "rowscn" && captureMode !== "logminer") {
    throw new Error(`CAPTURE_MODE must be "rowscn" or "logminer", got "${env.CAPTURE_MODE}"`);
  }

  const oracle = {
    connectString: requireEnv(env, "ORACLE_CONNECT_STRING"),
    user: requireEnv(env, "ORACLE_USER"),
    password: readSecret(env, "ORACLE_PASSWORD", true)!,
    configDir: env.ORACLE_CONFIG_DIR?.trim() || undefined,
    walletDir: env.ORACLE_WALLET_DIR?.trim() || undefined,
    walletPassword: readSecret(env, "ORACLE_WALLET_PASSWORD", false),
    clientLibDir: env.ORACLE_CLIENT_LIB_DIR?.trim() || undefined,
  };

  return {
    rootkeyApiUrl: apiUrl,
    rootkeyRecordsPath: recordsPath,
    captureMode,
    oracle,
    logminer: {
      connectString: env.ORACLE_LOGMINER_CONNECT_STRING?.trim() || oracle.connectString,
      user: env.ORACLE_LOGMINER_USER?.trim() || oracle.user,
      password: readSecret(env, "ORACLE_LOGMINER_PASSWORD", false) ?? oracle.password,
      skipPrerequisiteCheck: boolEnv(env, "LOGMINER_SKIP_PREREQUISITE_CHECK"),
    },
    databaseLabel: env.ORACLE_DATABASE_LABEL?.trim() || undefined,
    tables: parseTables(requireEnv(env, "ORACLE_TABLES"), readSecret(env, "ROOTKEY_API_KEY", false)),
    // At most five minutes: the interval is the delay of every change
    // (README → "What the time means").
    pollIntervalSeconds: intEnv(env, "POLL_INTERVAL_SECONDS", 60, 5, 300),
    // In logminer mode the redo stream already carries every change, deletes
    // included; the periodic full scan is opt-in there.
    fullScanIntervalMinutes: intEnv(
      env,
      "FULL_SCAN_INTERVAL_MINUTES",
      captureMode === "logminer" ? 0 : 1440,
      0,
      525_600,
    ),
    // The API refuses a batch of more than 100 records.
    batchSize: intEnv(env, "BATCH_SIZE", 100, 1, 100),
    maxRecordBytes: intEnv(env, "MAX_RECORD_BYTES", 1_048_576, 1024, 1_048_576),
    maxDeletePercent: intEnv(env, "MAX_DELETE_PERCENT", 20, 0, 100),
    sendSourceCommittedAt: boolEnv(env, "SEND_SOURCE_COMMITTED_AT"),
    stateDir: (env.STATE_DIR ?? "/var/lib/rootkey-oracle").trim(),
  };
}
