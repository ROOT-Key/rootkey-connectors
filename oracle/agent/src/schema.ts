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
  // DATA_TYPE as the dictionary reports it, e.g. "NUMBER", "TIMESTAMP(6)".
  dataType: string;
}

// Limits the ROOTKey API applies to one record. A row beyond them can never be
// accepted, so the agent refuses it itself instead of spending a request (and
// a bisection of the batch) to be told so.
export const MAX_COLUMNS = 100;
export const MAX_STRING_BYTES = 65_536;

export interface ScanPlan {
  schema: string;
  table: string;
  // Rows above an SCN watermark (bind :scn).
  sql: string;
  // The same SELECT without a WHERE clause; rowIdSql() restricts it to rows.
  selectSql: string;
  // Same order as the SELECT list, after the leading ORA_ROWSCN column.
  columns: PlannedColumn[];
  keyColumns: string[];
  // Columns left out because their type cannot be represented (see README).
  skipped: ColumnMeta[];
  // Selected columns whose name the ROOTKey API drops on arrival.
  dropped: string[];
}

// The planned SELECT restricted to `count` rows by ROWID (binds :r0 … :rN).
// Access by ROWID is the cheapest read Oracle has — no index, no scan — which
// is what lets logminer mode re-read changed rows at a cost independent of the
// table's size.
export function rowIdSql(plan: ScanPlan, count: number): string {
  const binds = Array.from({ length: count }, (_, i) => `CHARTOROWID(:r${i})`).join(", ");
  return `${plan.selectSql} WHERE t.ROWID IN (${binds})`;
}

// The API strips these from a record: keys reserved for its own metadata, and
// a guard against prototype pollution.
function isDroppedByApi(column: string): boolean {
  return column.startsWith("__") || column.includes("constructor");
}

// A value as it arrives from the driver. Everything except BLOB is converted to
// text inside the database (see selectExpression), so no driver- or
// locale-dependent formatting can leak into the record.
export type Cell = string | Buffer | null;

// A row to store: a new record, or a new version of the record with this key.
export interface SourceRecord {
  operation: "upsert";
  key: string;
  hash: string;
  scn: string;
  data: Record<string, string | number | null>;
}

// A row that no longer exists in Oracle. ROOTKey marks the record deleted
// (`deletedAt`); the record and its version history stay and can be restored.
export interface DeleteRecord {
  operation: "delete";
  key: string;
  scn: string;
}

export type WireRecord = SourceRecord | DeleteRecord;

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
    columns.push({ name: col.name, kind: expr.kind, dataType: col.dataType.toUpperCase() });
    expressions.push(expr.sql);
  }

  if (columns.length > MAX_COLUMNS) {
    throw new Error(
      `${fullName}: ${columns.length} columns, but a ROOTKey record holds at most ${MAX_COLUMNS}. ` +
        `List the columns to leave out in excludeColumns.`,
    );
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
  const selectSql =
    `SELECT TO_CHAR(t.ORA_ROWSCN), ${expressions.join(", ")} ` +
    `FROM ${quote(table.schema)}.${quote(table.table)} t`;

  return {
    schema: table.schema,
    table: table.table,
    sql: `${selectSql} WHERE t.ORA_ROWSCN > TO_NUMBER(:scn)`,
    selectSql,
    columns,
    keyColumns,
    skipped,
    dropped: columns.map((c) => c.name).filter(isDroppedByApi),
  };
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

// A single-column key is sent as its plain value ("1042"); a composite key — or
// one containing NULL — as a JSON array, which is unambiguous where a joined
// string ("A-1" + "2" vs "A" + "1-2") would not be. ROOTKey versions a record
// by the hash of this string, so its form is part of the contract.
function encodeKey(values: Array<string | number | null>): string {
  return values.length === 1 && values[0] !== null ? String(values[0]) : JSON.stringify(values);
}

// `row` is one fetched row: ORA_ROWSCN first, then plan.columns in order.
export function toRecord(plan: ScanPlan, row: Cell[]): SourceRecord {
  const data: Record<string, string | number | null> = {};
  plan.columns.forEach((col, i) => {
    data[col.name] = convert(row[i + 1], col.kind);
  });
  const key = encodeKey(plan.keyColumns.map((name) => data[name]));
  return { operation: "upsert", key, hash: hashData(data), scn: String(row[0]), data };
}

// The key of a row from the canonical text of its key columns alone, in
// plan.keyColumns order — used when the row itself is gone and only its key
// was recovered from the redo log. Produces exactly what toRecord() does.
export function keyFromText(plan: ScanPlan, values: Array<string | null>): string {
  return encodeKey(
    plan.keyColumns.map((name, i) => {
      const col = plan.columns.find((c) => c.name === name)!;
      return convert(values[i], col.kind);
    }),
  );
}

// The first value of a record the API would refuse for its size, if any.
export function oversizedValue(record: SourceRecord): string | undefined {
  for (const [name, value] of Object.entries(record.data)) {
    if (typeof value === "string" && Buffer.byteLength(value, "utf-8") > MAX_STRING_BYTES) {
      return name;
    }
  }
  return undefined;
}
