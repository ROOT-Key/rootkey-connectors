import oracledb from "oracledb";
import type { Config } from "./config";
import { Cell, keyBinds, keySql, rowIdSql, ScanPlan, TableMeta } from "./schema";

// The part of the database the sync logic depends on. Kept as an interface so
// sync.ts can be tested without a database.
export interface SourceDb {
  databaseName(): Promise<string>;
  describeTable(schema: string, table: string): Promise<TableMeta>;
  // Rows whose ORA_ROWSCN is greater than `fromScn`, as one read-consistent
  // result set.
  scan(sql: string, fromScn: string): AsyncIterable<Cell[]>;
  // Reads inside one transaction that sees the database as of a single moment:
  // what `fn` reads with scan() and countRows() is mutually consistent, which
  // is what lets a row count be compared with the rows just read.
  consistent<T>(fn: () => Promise<T>): Promise<T>;
  // The number of rows the table holds now.
  countRows(plan: ScanPlan): Promise<number>;
  // The key columns of every row (see ScanPlan.keysSql), one array per row.
  scanKeys(plan: ScanPlan): AsyncIterable<Cell[]>;
  // The current values of the rows at these ROWIDs, in no particular order.
  // A ROWID that no longer holds a row simply yields nothing. With `withRowId`
  // each row ends with its ROWID as text.
  fetchByRowIds(plan: ScanPlan, rowIds: string[], withRowId?: boolean): Promise<Cell[][]>;
  // The current values of the rows with these keys (canonical text of each
  // key column, in plan.keyColumns order; every key accepted by keyBinds()).
  // A key that no longer exists simply yields nothing.
  fetchByKeys(plan: ScanPlan, keys: string[][]): Promise<Cell[][]>;
  close(): Promise<void>;
}

let clientInitialised = false;

export async function openSource(cfg: Config["oracle"]): Promise<SourceDb> {
  // node-oracledb runs in Thin mode by default: pure JavaScript, no Oracle
  // Client libraries to install. Thick mode is opt-in, for databases that
  // require something Thin mode does not implement (notably Native Network
  // Encryption — see README).
  if (cfg.clientLibDir && !clientInitialised) {
    oracledb.initOracleClient({ libDir: cfg.clientLibDir, configDir: cfg.configDir });
    clientInitialised = true;
  }

  const connection = await oracledb.getConnection({
    user: cfg.user,
    password: cfg.password,
    connectString: cfg.connectString,
    configDir: cfg.configDir,
    walletLocation: cfg.walletDir,
    walletPassword: cfg.walletPassword,
  });
  // Shows up in V$SESSION, so a DBA can tell what this session is.
  connection.module = "rootkey-oracle-connector";

  const options: oracledb.ExecuteOptions = {
    outFormat: oracledb.OUT_FORMAT_ARRAY,
    // LOBs as values rather than Lob streams. Rows are bounded by the 1 MB
    // record limit anyway; a row with a larger LOB is dead-lettered.
    fetchTypeHandler: (meta) => {
      if (meta.dbType === oracledb.DB_TYPE_CLOB || meta.dbType === oracledb.DB_TYPE_NCLOB) {
        return { type: oracledb.STRING };
      }
      if (meta.dbType === oracledb.DB_TYPE_BLOB) return { type: oracledb.BUFFER };
      return undefined;
    },
  };

  async function* stream(sql: string, binds: Record<string, string>): AsyncIterable<Cell[]> {
    const result = await connection.execute<Cell[]>(sql, binds, {
      ...options,
      resultSet: true,
      fetchArraySize: 500,
    });
    const rs = result.resultSet!;
    try {
      for (;;) {
        const rows = await rs.getRows(500);
        if (rows.length === 0) break;
        yield* rows;
      }
    } finally {
      await rs.close();
    }
  }

  return {
    async databaseName(): Promise<string> {
      // CON_NAME is the PDB name in a multitenant database and the database
      // name otherwise. SYS_CONTEXT needs no privilege.
      const res = await connection.execute<[string]>(
        "SELECT SYS_CONTEXT('USERENV', 'CON_NAME') FROM DUAL",
        [],
        { outFormat: oracledb.OUT_FORMAT_ARRAY },
      );
      return res.rows![0][0];
    },

    async describeTable(schema: string, table: string): Promise<TableMeta> {
      // ALL_TAB_COLUMNS rather than ALL_TAB_COLS: it leaves out hidden and
      // system-generated columns. The ALL_ views only show objects the
      // connector user was granted access to — no dictionary privilege needed.
      const cols = await connection.execute<[string, string]>(
        `SELECT column_name, data_type FROM all_tab_columns
          WHERE owner = :owner AND table_name = :tab ORDER BY column_id`,
        { owner: schema, tab: table },
        { outFormat: oracledb.OUT_FORMAT_ARRAY },
      );
      const pk = await connection.execute<[string]>(
        `SELECT cc.column_name
           FROM all_constraints c
           JOIN all_cons_columns cc
             ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
          WHERE c.owner = :owner AND c.table_name = :tab AND c.constraint_type = 'P'
          ORDER BY cc.position`,
        { owner: schema, tab: table },
        { outFormat: oracledb.OUT_FORMAT_ARRAY },
      );
      return {
        columns: cols.rows!.map(([name, dataType]) => ({ name, dataType })),
        primaryKey: pk.rows!.map(([name]) => name),
      };
    },

    async consistent<T>(fn: () => Promise<T>): Promise<T> {
      // READ ONLY: every statement of the transaction sees the data as of the
      // moment it began, and the transaction takes no locks and writes no undo.
      await connection.execute("SET TRANSACTION READ ONLY");
      try {
        return await fn();
      } finally {
        // Ends the transaction; there is nothing to keep or undo.
        await connection.rollback();
      }
    },

    async countRows(plan: ScanPlan): Promise<number> {
      const res = await connection.execute<[number]>(plan.countSql, [], {
        outFormat: oracledb.OUT_FORMAT_ARRAY,
      });
      return Number(res.rows![0][0]);
    },

    async *scanKeys(plan: ScanPlan): AsyncIterable<Cell[]> {
      yield* stream(plan.keysSql, {});
    },

    scan(sql: string, fromScn: string): AsyncIterable<Cell[]> {
      return stream(sql, { scn: fromScn });
    },

    async fetchByRowIds(plan: ScanPlan, rowIds: string[], withRowId = false): Promise<Cell[][]> {
      const read = async (ids: string[]): Promise<Cell[][]> => {
        const binds: Record<string, string> = {};
        ids.forEach((id, i) => {
          binds[`r${i}`] = id;
        });
        try {
          const result = await connection.execute<Cell[]>(
            rowIdSql(plan, ids.length, withRowId),
            binds,
            options,
          );
          return result.rows ?? [];
        } catch (err) {
          // ORA-01410 "invalid ROWID": the ROWID belongs to a segment the
          // table no longer has (it was truncated, moved or re-created since
          // the change was logged). That row is not there to read — the same
          // outcome as a deleted row, except that Oracle fails the whole
          // statement, so the rest of the batch is read one by one.
          if ((err as { errorNum?: number }).errorNum !== 1410) throw err;
          if (ids.length === 1) return [];
          const rows: Cell[][] = [];
          for (const id of ids) rows.push(...(await read([id])));
          return rows;
        }
      };
      return read(rowIds);
    },

    async fetchByKeys(plan: ScanPlan, keys: string[][]): Promise<Cell[][]> {
      if (keys.length === 0) return [];
      const binds: Record<string, string> = {};
      keys.forEach((key, i) => Object.assign(binds, keyBinds(plan, key, i)));
      const result = await connection.execute<Cell[]>(keySql(plan, keys.length), binds, options);
      return result.rows ?? [];
    },

    async close(): Promise<void> {
      await connection.close();
    },
  };
}
