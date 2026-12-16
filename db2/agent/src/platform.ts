import type { PlatformChoice } from "./config";
import { RefusedError } from "./errors";
import type { Cell, ColumnMeta, TableMeta } from "./schema";

// What a platform adapter needs from the database: run a catalog query and
// return the rows as arrays of cells.
export interface CatalogConnection {
  query(sql: string, params?: string[]): Promise<Cell[][]>;
}

export type PlatformName = "LUW" | "ZOS";

/**
 * Everything that differs between Db2 platforms: how the catalog is read
 * (columns, types, primary key) and what the platform can do. Reading the data
 * itself is plain SQL that LUW and z/OS share (see schema.ts).
 */
export interface Platform {
  readonly name: PlatformName;
  // Whether CAPTURE_MODE=rowchange is available.
  readonly rowChange: boolean;
  describeTable(conn: CatalogConnection, schema: string, table: string): Promise<TableMeta>;
}

function quote(identifier: string): string {
  // A double quote inside a name is written twice.
  return `"${identifier.replace(/"/g, '""')}"`;
}

function text(cell: Cell | undefined): string {
  return cell === null || cell === undefined ? "" : String(cell).trim();
}

function num(cell: Cell | undefined): number {
  return cell === null || cell === undefined ? 0 : Number(cell);
}

// SQL0551N: the authorization ID does not have the privilege to perform the
// operation on the object. Same code on every Db2 platform.
function isPrivilegeError(err: unknown): boolean {
  return (err as { sqlcode?: number }).sqlcode === -551;
}

// Finds out whether the user may read the table, without reading a row.
async function canSelect(conn: CatalogConnection, schema: string, table: string): Promise<boolean> {
  try {
    await conn.query(`SELECT 1 FROM ${quote(schema)}.${quote(table)} WHERE 1 = 0`);
    return true;
  } catch (err) {
    if (isPrivilegeError(err)) return false;
    throw err;
  }
}

// --- Db2 for Linux, UNIX and Windows ----------------------------------------

/**
 * Db2 LUW: the SYSCAT views. Implemented and tested against Db2 LUW 12.1.6.
 *
 * SYSCAT.COLUMNS holds everything in one place: the type (TYPESCHEMA is
 * SYSIBM for built-in types), LENGTH (DECIMAL precision, bytes for strings),
 * SCALE (DECIMAL scale, TIMESTAMP fractional digits), CODEPAGE (0 marks FOR BIT
 * DATA), NULLS, KEYSEQ (position in the primary key, null outside it) and
 * ROWCHANGETIMESTAMP.
 */
export const luw: Platform = {
  name: "LUW",
  rowChange: true,

  async describeTable(conn, schema, table): Promise<TableMeta> {
    const found = await conn.query(
      "SELECT TYPE FROM SYSCAT.TABLES WHERE TABSCHEMA = ? AND TABNAME = ?",
      [schema, table],
    );
    if (found.length === 0) return { columns: [], primaryKey: [] };
    const objectType = text(found[0][0]);
    if (objectType !== "T") return { objectType, columns: [], primaryKey: [] };

    if (!(await canSelect(conn, schema, table))) {
      return { objectType, selectDenied: true, columns: [], primaryKey: [] };
    }

    const rows = await conn.query(
      `SELECT COLNAME, TYPESCHEMA, TYPENAME, LENGTH, SCALE, CODEPAGE, NULLS, KEYSEQ, ROWCHANGETIMESTAMP
         FROM SYSCAT.COLUMNS WHERE TABSCHEMA = ? AND TABNAME = ? ORDER BY COLNO`,
      [schema, table],
    );
    const columns: ColumnMeta[] = [];
    const key: Array<{ name: string; seq: number }> = [];
    for (const r of rows) {
      const name = text(r[0]);
      const builtin = text(r[1]) === "SYSIBM";
      const typeName = text(r[2]);
      const codepage = num(r[5]);
      columns.push({
        name,
        // A user-defined type is never one of ours, whatever it is called.
        typeName: builtin ? typeName : `${text(r[1])}.${typeName}`,
        length: num(r[3]),
        scale: num(r[4]),
        bitData: builtin && (typeName === "CHARACTER" || typeName === "VARCHAR" || typeName === "LONG VARCHAR") && codepage === 0,
        notNull: text(r[6]) === "N",
        rowChange: text(r[8]) === "Y",
      });
      if (r[7] !== null && r[7] !== undefined) key.push({ name, seq: num(r[7]) });
    }
    key.sort((a, b) => a.seq - b.seq);
    return { objectType, columns, primaryKey: key.map((k) => k.name) };
  },
};

// --- Db2 for z/OS -----------------------------------------------------------

// SYSIBM.SYSCOLUMNS.COLTYPE → the canonical names of ColumnMeta.typeName.
// From the Db2 for z/OS catalog documentation (SYSIBM.SYSCOLUMNS); NOT tested
// against a z/OS system.
const ZOS_TYPES: Record<string, string> = {
  SMALLINT: "SMALLINT",
  INTEGER: "INTEGER",
  BIGINT: "BIGINT",
  DECIMAL: "DECIMAL",
  FLOAT: "DOUBLE", // refined by LENGTH below: 4 is REAL
  DECFLOAT: "DECFLOAT",
  CHAR: "CHARACTER",
  VARCHAR: "VARCHAR",
  LONGVAR: "LONG VARCHAR",
  GRAPHIC: "GRAPHIC",
  VARG: "VARGRAPHIC",
  LONGVARG: "LONG VARGRAPHIC",
  CLOB: "CLOB",
  DBCLOB: "DBCLOB",
  BLOB: "BLOB",
  DATE: "DATE",
  TIME: "TIME",
  TIMESTMP: "TIMESTAMP",
  XML: "XML",
};

/**
 * Db2 for z/OS: the SYSIBM catalog tables (SYSTABLES, SYSCOLUMNS). Written
 * from IBM's documentation and exercised against fixtures only; **not tested
 * against a z/OS system.** It is never selected automatically: it needs
 * DB2_PLATFORM=ZOS.
 *
 * What differs from LUW:
 *  - tables are SYSIBM.SYSTABLES (CREATOR, NAME, TYPE), columns
 *    SYSIBM.SYSCOLUMNS (TBCREATOR, TBNAME, NAME, COLTYPE, LENGTH, SCALE, NULLS,
 *    KEYSEQ, FOREIGNKEY);
 *  - KEYSEQ is 0 outside the primary key (null on LUW);
 *  - FOREIGNKEY = 'B' marks a string column FOR BIT DATA;
 *  - LENGTH of a DECIMAL is its precision; of a FLOAT, 4 (REAL) or 8 (DOUBLE);
 *  - TIMESTAMP is COLTYPE TIMESTMP and its SCALE is the fractional-second
 *    precision; TIMESTAMP WITH TIME ZONE is TIMESTZ, which is not supported;
 *  - distinct types report COLTYPE DISTINCT and are not supported.
 *
 * rowchange is not offered: where a ROW CHANGE TIMESTAMP column is recorded in
 * the z/OS catalog could not be confirmed, and guessing would mean silently
 * missing changes.
 */
export const zos: Platform = {
  name: "ZOS",
  rowChange: false,

  async describeTable(conn, schema, table): Promise<TableMeta> {
    const found = await conn.query("SELECT TYPE FROM SYSIBM.SYSTABLES WHERE CREATOR = ? AND NAME = ?", [schema, table]);
    if (found.length === 0) return { columns: [], primaryKey: [] };
    const objectType = text(found[0][0]);
    if (objectType !== "T") return { objectType, columns: [], primaryKey: [] };

    if (!(await canSelect(conn, schema, table))) {
      return { objectType, selectDenied: true, columns: [], primaryKey: [] };
    }

    const rows = await conn.query(
      `SELECT NAME, COLTYPE, LENGTH, SCALE, NULLS, KEYSEQ, FOREIGNKEY
         FROM SYSIBM.SYSCOLUMNS WHERE TBCREATOR = ? AND TBNAME = ? ORDER BY COLNO`,
      [schema, table],
    );
    const columns: ColumnMeta[] = [];
    const key: Array<{ name: string; seq: number }> = [];
    for (const r of rows) {
      const name = text(r[0]);
      const coltype = text(r[1]);
      let typeName = ZOS_TYPES[coltype] ?? coltype;
      const length = num(r[2]);
      if (coltype === "FLOAT" && length === 4) typeName = "REAL";
      columns.push({
        name,
        typeName,
        length,
        scale: num(r[3]),
        bitData: (typeName === "CHARACTER" || typeName === "VARCHAR" || typeName === "LONG VARCHAR") && text(r[6]) === "B",
        notNull: text(r[4]) === "N",
        rowChange: false,
      });
      if (num(r[5]) > 0) key.push({ name, seq: num(r[5]) });
    }
    key.sort((a, b) => a.seq - b.seq);
    return { objectType, columns, primaryKey: key.map((k) => k.name) };
  },
};

// --- Choosing the adapter ---------------------------------------------------

// What the CLI driver reports as the server product (SQLGetInfo
// SQL_DBMS_NAME). Db2 LUW reports "DB2/" and a platform code — DB2/LINUXX8664
// was seen on the tested server; DB2/AIX64, DB2/NT64, DB2/LINUXPPC64LE and
// DB2/LINUXZ64 are the other codes IBM documents. IBM documents "DB2/400 SQL"
// for Db2 for i and plain "DB2" for Db2 for z/OS. Only the first is accepted
// automatically.
export function isLuwProduct(product: string): boolean {
  return /^DB2\/(?!400)\S+/i.test(product.trim());
}

export interface ResolvedPlatform {
  platform: Platform;
  // Something to tell the operator: an explicit choice that contradicts what
  // the server reports. The choice is still honoured.
  warning?: string;
}

/**
 * Pick the adapter. With DB2_PLATFORM=auto only Db2 LUW is ever selected, and
 * only because the server says so: for anything else the agent refuses to
 * start, so that nobody gets an adapter that was never verified without
 * having asked for it.
 */
export function resolvePlatform(choice: PlatformChoice, product: string): ResolvedPlatform {
  const luwLike = isLuwProduct(product);
  if (choice === "auto") {
    if (luwLike) return { platform: luw };
    throw new RefusedError(
      `The server reports its product as "${product}", which is not Db2 for Linux, UNIX and Windows. ` +
        `This agent selects the Db2 LUW adapter automatically and nothing else. If this is Db2 for z/OS, set ` +
        `DB2_PLATFORM=ZOS to use the z/OS adapter, which is unverified (see the README); Db2 for i is not supported.`,
    );
  }
  if (choice === "LUW") {
    return {
      platform: luw,
      warning: luwLike ? undefined : `DB2_PLATFORM=LUW but the server reports its product as "${product}".`,
    };
  }
  return {
    platform: zos,
    warning: luwLike
      ? `DB2_PLATFORM=ZOS but the server reports its product as "${product}", which looks like Db2 LUW. ` +
        `The catalog queries are likely to fail.`
      : undefined,
  };
}
