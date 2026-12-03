import oracledb from "oracledb";
import type { Config } from "./config";
import type { Cell, TableMeta } from "./schema";

// The part of the database the sync logic depends on. Kept as an interface so
// sync.ts can be tested without a database.
export interface SourceDb {
  databaseName(): Promise<string>;
  describeTable(schema: string, table: string): Promise<TableMeta>;
  // Rows whose ORA_ROWSCN is greater than `fromScn`, as one read-consistent
  // result set.
  scan(sql: string, fromScn: string): AsyncIterable<Cell[]>;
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

    async *scan(sql: string, fromScn: string): AsyncIterable<Cell[]> {
      const result = await connection.execute<Cell[]>(
        sql,
        { scn: fromScn },
        { ...options, resultSet: true, fetchArraySize: 500 },
      );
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
    },

    async close(): Promise<void> {
      await connection.close();
    },
  };
}
