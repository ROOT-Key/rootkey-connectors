import * as fs from "fs";

export type CaptureMode = "scan" | "logical";

export interface TableConfig {
  schema: string;
  table: string;
  // Connector API Key of the ROOTKey table this PostgreSQL table is delivered
  // to. One connector is bound to exactly one ROOTKey table, so every source
  // table has its own key.
  apiKey: string;
  // Overrides primary-key discovery. Needed for tables with no PRIMARY KEY
  // constraint; the columns named here must be NOT NULL and uniquely identify
  // a row.
  keyColumns?: string[];
  // Columns that must never leave the database (e.g. password hashes).
  excludeColumns?: string[];
}

export interface ConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  // undefined: no TLS. Otherwise TLS, verifying the server certificate (and
  // its host name) unless rejectUnauthorized is false.
  ssl?: { rejectUnauthorized: boolean; ca?: string };
}

export interface Config {
  rootkeyApiUrl: string;
  rootkeyRecordsPath: string;
  captureMode: CaptureMode;
  postgres: ConnectionConfig;
  // Logical mode: the connection that owns the replication slot. Same server
  // and database as above; only the role may differ (it needs REPLICATION).
  // Defaults to the main role.
  replication: ConnectionConfig & { slot: string; publication: string };
  databaseLabel?: string;
  tables: TableConfig[];
  pollIntervalSeconds: number;
  fullScanIntervalMinutes: number;
  batchSize: number;
  maxRecordBytes: number;
  maxDeletePercent: number;
  // Send `sourceCommittedAt` on each operation: the commit time of the change
  // where the agent knows it, else the time it saw the change. Off by default:
  // a ROOTKey API that does not know the field may refuse the batch.
  sendSourceCommittedAt: boolean;
  stateDir: string;
}

type Env = Record<string, string | undefined>;

// Identifiers are sent to the database inside double quotes, so the only
// characters that could break out of the quoting are the quote itself and NUL.
// Rejecting them here is what makes the generated SQL injection-proof — the
// table list is operator-supplied configuration, but it is still interpolated.
// PostgreSQL truncates identifiers at 63 bytes.
const IDENTIFIER = /^[^"\0]{1,63}$/;

// Slot and publication names: what PostgreSQL accepts for a replication slot.
const SLOT_NAME = /^[a-z0-9_]{1,63}$/;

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
    throw new Error(`POSTGRES_TABLES: invalid ${what} ${JSON.stringify(value)}`);
  }
  return value;
}

function checkColumnList(value: unknown, what: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`POSTGRES_TABLES: ${what} must be a non-empty array of column names`);
  }
  return value.map((c) => checkIdentifier(c, `column in ${what}`));
}

// Two accepted forms:
//   public.orders                        — names are lower-cased, as PostgreSQL
//                                          does for unquoted identifiers
//   [{"schema":"public","table":"Orders","apiKeyFile":"/run/secrets/orders",
//     "keyColumns":["id"],"excludeColumns":["ssn"]}]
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
      throw new Error(`POSTGRES_TABLES is not valid JSON: ${(err as Error).message}`);
    }
    tables = (parsed as unknown[]).map((entry) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      const schema = checkIdentifier(e.schema, "schema");
      const table = checkIdentifier(e.table, "table");
      if (e.apiKey !== undefined && e.apiKeyFile !== undefined) {
        throw new Error(`POSTGRES_TABLES: ${schema}.${table} sets both apiKey and apiKeyFile`);
      }
      let apiKey: string | undefined;
      if (e.apiKeyFile !== undefined) {
        if (typeof e.apiKeyFile !== "string" || e.apiKeyFile === "") {
          throw new Error(`POSTGRES_TABLES: ${schema}.${table} has an invalid apiKeyFile`);
        }
        apiKey = readFile(e.apiKeyFile);
      } else if (e.apiKey !== undefined) {
        if (typeof e.apiKey !== "string") {
          throw new Error(`POSTGRES_TABLES: ${schema}.${table} has an invalid apiKey`);
        }
        apiKey = e.apiKey;
      }
      if (apiKey !== undefined && apiKey.trim() === "") {
        throw new Error(`POSTGRES_TABLES: ${schema}.${table} has an empty API key`);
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
          throw new Error(`POSTGRES_TABLES: expected schema.table, got "${entry}"`);
        }
        return {
          schema: checkIdentifier(parts[0].trim().toLowerCase(), "schema"),
          table: checkIdentifier(parts[1].trim().toLowerCase(), "table"),
        };
      });
  }

  if (tables.length === 0) throw new Error("POSTGRES_TABLES must list at least one table");

  const seen = new Set<string>();
  const keys = new Map<string, string>();
  return tables.map((t) => {
    const name = `${t.schema}.${t.table}`;
    const id = JSON.stringify([t.schema, t.table]);
    if (seen.has(id)) throw new Error(`POSTGRES_TABLES lists ${name} twice`);
    seen.add(id);

    const apiKey = t.apiKey ?? fallbackKey;
    if (!apiKey) {
      throw new Error(
        `POSTGRES_TABLES: ${name} has no Connector API Key. Set apiKey or apiKeyFile for it ` +
          `(JSON form), or ROOTKEY_API_KEY when a single table is configured.`,
      );
    }
    const other = keys.get(apiKey);
    if (other) {
      // Names only — never the key.
      throw new Error(
        `POSTGRES_TABLES: ${other} and ${name} use the same Connector API Key. A connector delivers ` +
          `into one ROOTKey table, so each source table needs a connector (and key) of its own.`,
      );
    }
    keys.set(apiKey, name);
    return { ...t, apiKey };
  });
}

function slotName(env: Env, name: string): string {
  const value = (env[name] ?? "rootkey_connector").trim();
  if (!SLOT_NAME.test(value)) {
    throw new Error(`${name} must be 1-63 characters of a-z, 0-9 and _, got "${value}"`);
  }
  return value;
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
  if (captureMode !== "scan" && captureMode !== "logical") {
    throw new Error(`CAPTURE_MODE must be "scan" or "logical", got "${env.CAPTURE_MODE}"`);
  }

  // Secure by default: the password and every protected row cross this
  // connection.
  const sslMode = (env.POSTGRES_SSL_MODE ?? "verify-full").trim().toLowerCase();
  if (sslMode !== "disable" && sslMode !== "require" && sslMode !== "verify-full") {
    throw new Error(
      `POSTGRES_SSL_MODE must be "disable", "require" or "verify-full", got "${env.POSTGRES_SSL_MODE}"`,
    );
  }
  const caFile = env.POSTGRES_SSL_CA_FILE?.trim();
  const ssl =
    sslMode === "disable"
      ? undefined
      : {
          rejectUnauthorized: sslMode === "verify-full",
          ca: caFile ? fs.readFileSync(caFile, "utf-8") : undefined,
        };

  const postgres: ConnectionConfig = {
    host: requireEnv(env, "POSTGRES_HOST"),
    port: intEnv(env, "POSTGRES_PORT", 5432, 1, 65_535),
    database: requireEnv(env, "POSTGRES_DATABASE"),
    user: requireEnv(env, "POSTGRES_USER"),
    password: readSecret(env, "POSTGRES_PASSWORD", true)!,
    ssl,
  };

  return {
    rootkeyApiUrl: apiUrl,
    rootkeyRecordsPath: recordsPath,
    captureMode,
    postgres,
    replication: {
      ...postgres,
      user: env.POSTGRES_REPLICATION_USER?.trim() || postgres.user,
      password: readSecret(env, "POSTGRES_REPLICATION_PASSWORD", false) ?? postgres.password,
      slot: slotName(env, "REPLICATION_SLOT"),
      publication: slotName(env, "PUBLICATION"),
    },
    databaseLabel: env.POSTGRES_DATABASE_LABEL?.trim() || undefined,
    tables: parseTables(requireEnv(env, "POSTGRES_TABLES"), readSecret(env, "ROOTKEY_API_KEY", false)),
    // A scan cycle reads every table in full, so it is spaced out more than a
    // logical cycle, which only reads the WAL written since the previous one.
    // Neither may be spaced further than five minutes: the interval is the
    // delay of every change (README → "What the time means").
    pollIntervalSeconds: intEnv(
      env,
      "POLL_INTERVAL_SECONDS",
      captureMode === "logical" ? 10 : 60,
      5,
      300,
    ),
    // Logical mode only: the WAL already carries every change, deletes
    // included, so a periodic full comparison is opt-in. In scan mode every
    // cycle is a full comparison and this setting is not used.
    fullScanIntervalMinutes: intEnv(env, "FULL_SCAN_INTERVAL_MINUTES", 0, 0, 525_600),
    // The API refuses a batch of more than 100 records.
    batchSize: intEnv(env, "BATCH_SIZE", 100, 1, 100),
    maxRecordBytes: intEnv(env, "MAX_RECORD_BYTES", 1_048_576, 1024, 1_048_576),
    maxDeletePercent: intEnv(env, "MAX_DELETE_PERCENT", 20, 0, 100),
    sendSourceCommittedAt: boolEnv(env, "SEND_SOURCE_COMMITTED_AT"),
    stateDir: (env.STATE_DIR ?? "/var/lib/rootkey-postgres").trim(),
  };
}
