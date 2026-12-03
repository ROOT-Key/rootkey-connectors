import * as fs from "fs";

export interface TableConfig {
  schema: string;
  table: string;
  // Overrides primary-key discovery. Needed for tables with no PRIMARY KEY
  // constraint; the columns named here must uniquely identify a row.
  keyColumns?: string[];
  // Columns that must never leave the database (e.g. password hashes).
  excludeColumns?: string[];
}

export interface Config {
  rootkeyApiUrl: string;
  rootkeyApiKey: string;
  rootkeyRecordsPath: string;
  oracle: {
    connectString: string;
    user: string;
    password: string;
    configDir?: string;
    walletDir?: string;
    walletPassword?: string;
    clientLibDir?: string;
  };
  databaseLabel?: string;
  tables: TableConfig[];
  pollIntervalSeconds: number;
  fullScanIntervalMinutes: number;
  batchSize: number;
  maxRecordBytes: number;
  stateDir: string;
}

type Env = Record<string, string | undefined>;

// Oracle identifiers are sent to the database inside double quotes, so the only
// characters that could break out of the quoting are the quote itself and NUL.
// Rejecting them here is what makes the generated SQL injection-proof — the
// table list is operator-supplied configuration, but it is still interpolated.
const IDENTIFIER = /^[^"\0]{1,128}$/;

function readSecret(env: Env, name: string, required: boolean): string | undefined {
  const file = env[`${name}_FILE`];
  // Trailing newline only: `echo secret > file` adds one, and it is never part
  // of the secret. Inner whitespace is left alone.
  const value = file ? fs.readFileSync(file, "utf-8").replace(/\r?\n$/, "") : env[name];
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
//   HR.EMPLOYEES,FIN.INVOICES            — names are upper-cased, as Oracle does
//                                          for unquoted identifiers
//   [{"schema":"HR","table":"EMPLOYEES","keyColumns":["ID"],"excludeColumns":["SSN"]}]
//                                        — names are used exactly as written
export function parseTables(raw: string): TableConfig[] {
  const text = raw.trim();
  let tables: TableConfig[];

  if (text.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`ORACLE_TABLES is not valid JSON: ${(err as Error).message}`);
    }
    tables = (parsed as unknown[]).map((entry) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      return {
        schema: checkIdentifier(e.schema, "schema"),
        table: checkIdentifier(e.table, "table"),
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
  for (const t of tables) {
    const id = JSON.stringify([t.schema, t.table]);
    if (seen.has(id)) throw new Error(`ORACLE_TABLES lists ${t.schema}.${t.table} twice`);
    seen.add(id);
  }
  return tables;
}

export function loadConfig(env: Env = process.env): Config {
  const apiUrl = (env.ROOTKEY_API_URL ?? "https://api.rootkey.ai").trim().replace(/\/+$/, "");
  if (!apiUrl.startsWith("https://")) {
    throw new Error("ROOTKEY_API_URL must use https://");
  }
  const recordsPath = (env.ROOTKEY_RECORDS_PATH ?? "/api-v1/connectors/records/").trim();
  if (!recordsPath.startsWith("/")) {
    throw new Error("ROOTKEY_RECORDS_PATH must start with /");
  }

  return {
    rootkeyApiUrl: apiUrl,
    rootkeyApiKey: readSecret(env, "ROOTKEY_API_KEY", true)!,
    rootkeyRecordsPath: recordsPath,
    oracle: {
      connectString: requireEnv(env, "ORACLE_CONNECT_STRING"),
      user: requireEnv(env, "ORACLE_USER"),
      password: readSecret(env, "ORACLE_PASSWORD", true)!,
      configDir: env.ORACLE_CONFIG_DIR?.trim() || undefined,
      walletDir: env.ORACLE_WALLET_DIR?.trim() || undefined,
      walletPassword: readSecret(env, "ORACLE_WALLET_PASSWORD", false),
      clientLibDir: env.ORACLE_CLIENT_LIB_DIR?.trim() || undefined,
    },
    databaseLabel: env.ORACLE_DATABASE_LABEL?.trim() || undefined,
    tables: parseTables(requireEnv(env, "ORACLE_TABLES")),
    pollIntervalSeconds: intEnv(env, "POLL_INTERVAL_SECONDS", 60, 5, 86_400),
    fullScanIntervalMinutes: intEnv(env, "FULL_SCAN_INTERVAL_MINUTES", 1440, 0, 525_600),
    batchSize: intEnv(env, "BATCH_SIZE", 100, 1, 1000),
    maxRecordBytes: intEnv(env, "MAX_RECORD_BYTES", 1_048_576, 1024, 1_048_576),
    stateDir: (env.STATE_DIR ?? "/var/lib/rootkey-oracle").trim(),
  };
}
