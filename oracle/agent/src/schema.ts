import * as crypto from "crypto";
import type { TableConfig } from "./config";

// One row of ALL_TAB_COLUMNS, reduced to what the connector needs.
export interface ColumnMeta {
  name: string;
  dataType: string;
}

export interface TableMeta {
  columns: ColumnMeta[];
  // Columns of the PRIMARY KEY constraint, in constraint order. Empty if the
  // table has none.
  primaryKey: string[];
}

type Kind = "number" | "text" | "binary";

interface PlannedColumn {
  name: string;
  kind: Kind;
}

export interface ScanPlan {
  schema: string;
  table: string;
  sql: string;
  // Same order as the SELECT list, after the leading ORA_ROWSCN column.
  columns: PlannedColumn[];
  keyColumns: string[];
  // Columns left out because their type cannot be represented (see README).
  skipped: ColumnMeta[];
}

// A value as it arrives from the driver. Everything except BLOB is converted to
// text inside the database (see selectExpression), so no driver- or
// locale-dependent formatting can leak into the record.
export type Cell = string | Buffer | null;

export interface SourceRecord {
  key: string;
  hash: string;
  scn: string;
  data: Record<string, string | number | null>;
}

function quote(identifier: string): string {
  return `"${identifier}"`;
}

const DATE_FMT = `SYYYY-MM-DD"T"HH24:MI:SS`;

// Returns the SQL expression that renders a column as canonical text, or
// undefined when the type is not supported.
//
// The formats are fixed here rather than inherited from the session because the
// record's hash is computed over this text: if NLS_DATE_FORMAT or the decimal
// separator were taken from the session, the same row would hash differently on
// a machine with a different locale and every row would be re-sent as a
// "change".
function selectExpression(col: ColumnMeta): { sql: string; kind: Kind } | undefined {
  const ref = `t.${quote(col.name)}`;
  const type = col.dataType.toUpperCase();

  if (type === "NUMBER" || type === "FLOAT" || type === "BINARY_FLOAT" || type === "BINARY_DOUBLE") {
    return { sql: `TO_CHAR(${ref}, 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,''')`, kind: "number" };
  }
  if (type === "VARCHAR2" || type === "NVARCHAR2" || type === "CHAR" || type === "NCHAR") {
    return { sql: ref, kind: "text" };
  }
  if (type === "CLOB" || type === "NCLOB") {
    return { sql: ref, kind: "text" };
  }
  if (type === "DATE") {
    // The S in SYYYY keeps BC dates distinguishable; it renders as a leading
    // space for AD dates, which LTRIM removes.
    return { sql: `LTRIM(TO_CHAR(${ref}, '${DATE_FMT}'))`, kind: "text" };
  }
  if (/^TIMESTAMP(\(\d+\))? WITH LOCAL TIME ZONE$/.test(type)) {
    // Stored normalised to the database time zone and displayed in the session
    // time zone — so render it in UTC, the only form that does not depend on
    // where the agent runs. CASE, because NULL || 'Z' is 'Z' in Oracle.
    return {
      sql: `CASE WHEN ${ref} IS NOT NULL THEN LTRIM(TO_CHAR(SYS_EXTRACT_UTC(${ref}), '${DATE_FMT}.FF9')) || 'Z' END`,
      kind: "text",
    };
  }
  if (/^TIMESTAMP(\(\d+\))? WITH TIME ZONE$/.test(type)) {
    return { sql: `LTRIM(TO_CHAR(${ref}, '${DATE_FMT}.FF9TZH:TZM'))`, kind: "text" };
  }
  if (/^TIMESTAMP(\(\d+\))?$/.test(type)) {
    return { sql: `LTRIM(TO_CHAR(${ref}, '${DATE_FMT}.FF9'))`, kind: "text" };
  }
  if (type.startsWith("INTERVAL ")) {
    return { sql: `TO_CHAR(${ref})`, kind: "text" };
  }
  if (type === "RAW") {
    return { sql: `RAWTOHEX(${ref})`, kind: "text" };
  }
  if (type === "ROWID" || type === "UROWID") {
    return { sql: `ROWIDTOCHAR(${ref})`, kind: "text" };
  }
  if (type === "BLOB") {
    return { sql: ref, kind: "binary" };
  }
  // LONG, LONG RAW, BFILE, XMLTYPE, object types, collections, SDO_GEOMETRY, …
  return undefined;
}

const LOB_TYPES = new Set(["CLOB", "NCLOB", "BLOB"]);

export function buildScanPlan(table: TableConfig, meta: TableMeta): ScanPlan {
  const fullName = `${table.schema}.${table.table}`;
  if (meta.columns.length === 0) {
    throw new Error(
      `${fullName}: table not found or not readable by the connector user (check the name and the READ grant)`,
    );
  }

  const byName = new Map(meta.columns.map((c) => [c.name, c]));
  const excluded = new Set(table.excludeColumns ?? []);
  for (const name of excluded) {
    if (!byName.has(name)) throw new Error(`${fullName}: excludeColumns names unknown column "${name}"`);
  }

  const keyColumns = table.keyColumns ?? meta.primaryKey;
  if (keyColumns.length === 0) {
    throw new Error(
      `${fullName}: no PRIMARY KEY constraint found. Set keyColumns for this table in ORACLE_TABLES to name the column(s) that uniquely identify a row.`,
    );
  }

  const columns: PlannedColumn[] = [];
  const expressions: string[] = [];
  const skipped: ColumnMeta[] = [];
  for (const col of meta.columns) {
    if (excluded.has(col.name)) continue;
    const expr = selectExpression(col);
    if (!expr) {
      skipped.push(col);
      continue;
    }
    columns.push({ name: col.name, kind: expr.kind });
    expressions.push(expr.sql);
  }

  for (const name of keyColumns) {
    const col = byName.get(name);
    if (!col) throw new Error(`${fullName}: key column "${name}" does not exist`);
    if (excluded.has(name)) throw new Error(`${fullName}: key column "${name}" cannot be excluded`);
    if (LOB_TYPES.has(col.dataType.toUpperCase()) || !columns.some((c) => c.name === name)) {
      throw new Error(`${fullName}: key column "${name}" has unsupported type ${col.dataType}`);
    }
  }

  // ORA_ROWSCN is fetched as text: with the 8-byte SCN format (COMPATIBLE >=
  // 12.2) it can exceed the range a JavaScript number represents exactly.
  const sql =
    `SELECT TO_CHAR(t.ORA_ROWSCN), ${expressions.join(", ")} ` +
    `FROM ${quote(table.schema)}.${quote(table.table)} t ` +
    `WHERE t.ORA_ROWSCN > TO_NUMBER(:scn)`;

  return { schema: table.schema, table: table.table, sql, columns, keyColumns, skipped };
}

// TO_CHAR(…, 'TM9') omits the leading zero of fractions: 0.5 arrives as ".5".
function normalizeNumber(text: string): string {
  if (text.startsWith(".")) return `0${text}`;
  if (text.startsWith("-.")) return `-0${text.slice(1)}`;
  return text;
}

// A JSON number only when it survives the round trip exactly. NUMBER holds 38
// significant digits and a JavaScript number about 15–17, so a large account
// number or a high-precision decimal stays a string instead of being silently
// rounded — for an integrity product, a rounded value is a corrupted one.
function toJsonNumber(text: string): string | number {
  const normalized = normalizeNumber(text);
  const n = Number(normalized);
  return Number.isFinite(n) && String(n) === normalized ? n : normalized;
}

function convert(cell: Cell, kind: Kind): string | number | null {
  if (cell === null || cell === undefined) return null;
  if (Buffer.isBuffer(cell)) return cell.toString("base64");
  return kind === "number" ? toJsonNumber(cell) : cell;
}

// Hash over the column values with keys in sorted order, so it does not depend
// on the physical column order (which changes when a column is dropped and
// re-added) — only on names and values.
export function hashData(data: Record<string, string | number | null>): string {
  const canonical = JSON.stringify(
    Object.keys(data)
      .sort()
      .map((k) => [k, data[k]]),
  );
  return `sha256:${crypto.createHash("sha256").update(canonical, "utf-8").digest("hex")}`;
}

// `row` is one fetched row: ORA_ROWSCN first, then plan.columns in order.
export function toRecord(plan: ScanPlan, row: Cell[]): SourceRecord {
  const data: Record<string, string | number | null> = {};
  plan.columns.forEach((col, i) => {
    data[col.name] = convert(row[i + 1], col.kind);
  });

  // A single-column key is sent as its plain value ("1042"); a composite key —
  // or one containing NULL — as a JSON array, which is unambiguous where a
  // joined string ("A-1" + "2" vs "A" + "1-2") would not be.
  const keyValues = plan.keyColumns.map((name) => data[name]);
  const key =
    keyValues.length === 1 && keyValues[0] !== null
      ? String(keyValues[0])
      : JSON.stringify(keyValues);

  return { key, hash: hashData(data), scn: String(row[0]), data };
}
