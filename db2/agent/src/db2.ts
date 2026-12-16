import type { ConnectionConfig } from "./config";
import { RefusedError } from "./errors";
import { CatalogConnection, Platform, resolvePlatform } from "./platform";
import { explainTlsError, tlsPreflight } from "./tls";
import { Cell, pageParams, pageSql, PageRequest, ScanPlan, TableMeta } from "./schema";

// The part of the database the sync logic depends on. Kept as an interface so
// sync.ts and capture.ts can be tested without a database.
export interface SourceDb {
  readonly platform: Platform;
  databaseName(): Promise<string>;
  describeTable(schema: string, table: string): Promise<TableMeta>;
  // The server's current time, as "YYYY-MM-DD HH:MM:SS.ffffff".
  serverTime(): Promise<string>;
  // Up to `limit` rows in key order (see pageSql).
  scanPage(plan: ScanPlan, request: PageRequest): Promise<Cell[][]>;
  close(): Promise<void>;
}

// The little of the `ibm_db` driver this file uses.
interface Connection {
  query(query: { sql: string; params?: unknown[] }): Promise<unknown[][]>;
  getInfo(infoType: number): Promise<string | number | null>;
  close(): Promise<unknown>;
}
interface Driver {
  open(connectionString: string, options: { fetchMode: number; connectTimeout: number }): Promise<Connection>;
}

// SQLGetInfo(SQL_DBMS_NAME): the server product, "DB2/LINUXX8664" on Db2 LUW
// for Linux x86_64.
const SQL_DBMS_NAME = 17;
// ibm_db fetch mode: rows as arrays (3) rather than objects (4).
const FETCH_ARRAY = 3;

/**
 * The CLI connection string. The password goes in as it is: the CLI has no
 * quoting for it (a value in braces is sent with the braces), which is why
 * config.ts refuses a ';' in it.
 */
export function connectionString(cfg: ConnectionConfig): string {
  const parts = [
    `DATABASE=${cfg.database}`,
    `HOSTNAME=${cfg.host}`,
    `PORT=${cfg.port}`,
    "PROTOCOL=TCPIP",
    `UID=${cfg.user}`,
    `PWD=${cfg.password}`,
    // Shows up in the server's monitoring (MON_GET_CONNECTION), so a DBA can
    // tell what this session is.
    "ClientApplName=rootkey-db2-connector",
  ];
  if (cfg.ssl) {
    parts.push("SECURITY=SSL");
    if (cfg.certFile) parts.push(`SSLServerCertificate=${cfg.certFile}`);
    // The client checks that the certificate names the host it dialled. The
    // driver does so by default (tested on 12.1.6, a connection to an address
    // the certificate does not list is refused); stated here so that it does not
    // depend on a default, and an old driver that lacks the keyword is the one
    // thing to check (README, "What was verified").
    parts.push("SSLClientHostnameValidation=BASIC");
  }
  return `${parts.join(";")};`;
}

let driver: Driver | undefined;

// The driver is loaded on first use, not at import: the unit tests, and
// anything that only reads configuration, run without it.
function loadDriver(): Driver {
  if (driver) return driver;
  // The client code page. Without this the CLI takes it from the process
  // locale, and a container has none (LANG is unset): the CLI then treats the
  // application as single-byte and converts every non-ASCII character wrongly —
  // read back as U+FFFD, written double-encoded. 1208 is UTF-8, which is what
  // Node.js produces and expects, whatever the database's own code page is.
  // It is set unconditionally, not as a default: any other value corrupts data.
  process.env.DB2CODEPAGE = "1208";
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  driver = require("ibm_db") as Driver;
  return driver;
}

function asCell(value: unknown): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || Buffer.isBuffer(value)) return value;
  return String(value);
}

export interface OpenOptions {
  // Overrides the TLS preflight (tests).
  tlsPreflight?: (host: string, port: number) => Promise<void>;
  // How long the logon may take in all, TLS handshake included. The driver's
  // own connectTimeout covers only the TCP connect.
  connectTimeoutMs?: number;
  // What to do when it does not finish. The default ends the process, see below.
  onHung?: (message: string) => void;
}

const HUNG = "rootkey.connector.fatal";

function endProcess(message: string): void {
  console.error(`${HUNG}: reason="${message}"`);
  // process.exit() would wait for the blocked driver thread, so the process
  // is ended outright. Nothing is lost by it: the state file is a SQLite
  // database in WAL mode and delivery is at-least-once, so the next start
  // continues from the last committed position; the container's restart
  // policy brings the agent back.
  process.kill(process.pid, "SIGKILL");
}

/**
 * Open the connection, with a deadline.
 *
 * A server that accepts the TCP connection and then never answers (a TLS
 * handshake against a port that does not speak TLS is the way to meet this)
 * blocks the driver's logon call without end — tested: no CLI keyword
 * (ConnectTimeout, ReceiveTimeout, TCPIPConnectTimeout) ends it. The call
 * runs on a thread of Node's pool that cannot be cancelled, and a few of
 * those exhaust the pool and freeze the agent. So the agent does not retry
 * after such a hang; it ends and is restarted.
 */
function openWithDeadline(open: () => Promise<Connection>, timeoutMs: number, onHung: (m: string) => void): Promise<Connection> {
  return new Promise<Connection>((resolve, reject) => {
    const message =
      `the Db2 logon did not finish within ${Math.round(timeoutMs / 1000)} s (the server accepts the connection but does not answer; ` +
      `with DB2_SSL on check that the port is a TLS port)`;
    const timer = setTimeout(() => {
      onHung(message);
      reject(new Error(message));
    }, timeoutMs);
    open().then(
      (c) => {
        clearTimeout(timer);
        resolve(c);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export async function openSource(cfg: ConnectionConfig, options: OpenOptions = {}): Promise<SourceDb> {
  if (cfg.ssl) await (options.tlsPreflight ?? tlsPreflight)(cfg.host, cfg.port);
  const connection = await openWithDeadline(
    () =>
      loadDriver()
        .open(connectionString(cfg), {
          fetchMode: FETCH_ARRAY,
          connectTimeout: 30,
        })
        .catch((err: unknown) => {
          throw explainTlsError(err, cfg);
        }),
    options.connectTimeoutMs ?? 90_000,
    options.onHung ?? endProcess,
  );

  try {
    const run = async (sql: string, params: string[] = []): Promise<Cell[][]> => {
      const rows = await connection.query({ sql, params });
      return rows.map((row) => (row as unknown[]).map(asCell));
    };

    // Which platform is this? Decided before anything else is asked, so that
    // an adapter that was never verified is never used by accident.
    const product = String(await connection.getInfo(SQL_DBMS_NAME) ?? "");
    const { platform, warning } = resolvePlatform(cfg.platform, product);
    if (warning) console.warn(`rootkey.db2.platform_mismatch: ${warning}`);

    // The client code page must really be UTF-8. 'é' is one character; if the
    // CLI mistakes the application for single-byte, the database receives two.
    // Counted in Unicode code points, so it holds for any database code page.
    const canary = await run("SELECT CHARACTER_LENGTH(CAST(? AS VARCHAR(8)), CODEUNITS32) FROM SYSIBM.SYSDUMMY1", ["é"]);
    if (String(canary[0]?.[0]) !== "1") {
      throw new RefusedError(
        "The Db2 client is not converting text as UTF-8 (a test string of one character arrived as " +
          `${String(canary[0]?.[0])}). Non-ASCII values would be corrupted, so the agent refuses to run. ` +
          "It sets DB2CODEPAGE=1208 itself; check that nothing overrides the client code page.",
      );
    }

    const catalog: CatalogConnection = { query: run };

    return {
      platform,

      async databaseName(): Promise<string> {
        const rows = await run("SELECT CURRENT SERVER FROM SYSIBM.SYSDUMMY1");
        return String(rows[0][0]).trim();
      },

      describeTable(schema: string, table: string): Promise<TableMeta> {
        return platform.describeTable(catalog, schema, table);
      },

      async serverTime(): Promise<string> {
        const rows = await run(
          "SELECT VARCHAR_FORMAT(CURRENT TIMESTAMP, 'YYYY-MM-DD HH24:MI:SS.FF6') FROM SYSIBM.SYSDUMMY1",
        );
        return String(rows[0][0]);
      },

      scanPage(plan: ScanPlan, request: PageRequest): Promise<Cell[][]> {
        const sql = pageSql(plan, { after: request.after !== undefined, since: request.since !== undefined, limit: request.limit });
        return run(sql, pageParams(plan, request));
      },

      async close(): Promise<void> {
        await connection.close();
      },
    };
  } catch (err) {
    await connection.close().catch(() => {
      // The connection is being discarded either way.
    });
    throw err;
  }
}
