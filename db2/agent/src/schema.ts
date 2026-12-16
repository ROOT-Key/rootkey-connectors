import * as crypto from "crypto";
import type { CaptureMode, TableConfig } from "./config";
import { RefusedError } from "./errors";

// A value as it arrives from the driver. Every column is rendered as text (or,
// for binary data, bytes) inside the database, so no driver-dependent number
// parsing or date formatting can leak into the record.
export type Cell = string | Buffer | null;

export type Value = string | number | boolean | null;

// One column as the catalog describes it, reduced to what the connector needs.
// The platform adapters (platform.ts) translate their catalog into this, so
// everything below is the same for Db2 LUW and for z/OS.
export interface ColumnMeta {
  name: string;
  // Canonical type name, in the spelling of SYSCAT.COLUMNS.TYPENAME: SMALLINT,
  // INTEGER, BIGINT, DECIMAL, REAL, DOUBLE, DECFLOAT, CHARACTER, VARCHAR,
  // LONG VARCHAR, CLOB, GRAPHIC, VARGRAPHIC, LONG VARGRAPHIC, DBCLOB, BLOB,
  // DATE, TIME, TIMESTAMP, XML, BOOLEAN. Anything else (a distinct type, a
  // structured type, ROWID, TIMESTAMP WITH TIME ZONE, …) is not supported.
  typeName: string;
  // Declared length: DECIMAL precision, byte length of a character type.
  length: number;
  // DECIMAL scale; TIMESTAMP fractional-second digits.
  scale: number;
  // CHARACTER / VARCHAR / LONG VARCHAR declared FOR BIT DATA.
  bitData: boolean;
  notNull: boolean;
  // Declared as a ROW CHANGE TIMESTAMP column.
  rowChange: boolean;
}

export interface TableMeta {
  // Catalog object type, as the platform reports it ("T" table, "V" view, …).
  // Undefined when the object does not exist.
  objectType?: string;
  // The table exists but the connector user has no SELECT privilege on it.
  selectDenied?: boolean;
  columns: ColumnMeta[];
  // Columns of the PRIMARY KEY, in key order. Empty if the table has none.
  primaryKey: string[];
}

type Kind = "number" | "boolean" | "text";

interface Decoded {
  text: string | null;
  // Set instead of `text` when the value cannot be delivered: it is beyond the
  // API's per-value limit, or what came back is not what the database holds.
  problem?: string;
}

interface PlannedColumn {
  name: string;
  // Declared type for messages, e.g. "DECIMAL(12,2)".
  type: string;
  kind: Kind;
  // SQL expressions this column contributes to the SELECT list (one, or two
  // for large objects: the value and its length).
  cells: string[];
  decode(cells: Cell[]): Decoded;
}

interface KeyColumn {
  name: string;
  typeName: string;
  // Expression that renders the key for the paging cursor (same rendering as
  // the column), and the cast that turns the cursor text back into the type.
  cursorExpr: string;
  paramCast: string;
}

// Limits the ROOTKey API applies to one record. A row beyond them can never be
// accepted, so the agent refuses it itself instead of spending a request (and
// a bisection of the batch) to be told so.
export const MAX_COLUMNS = 100;
export const MAX_STRING_BYTES = 65_536;

export interface ScanPlan {
  schema: string;
  table: string;
  // Same order as the SELECT list.
  columns: PlannedColumn[];
  keyColumns: string[];
  keys: KeyColumn[];
  // Everything the SELECT list holds, in order: the columns' cells, then one
  // paging cursor per key column.
  selectList: string[];
  // The ROW CHANGE TIMESTAMP column the incremental read filters on
  // (rowchange mode).
  rowChange?: { column: string };
  // Columns left out because their type cannot be represented (see README).
  skipped: ColumnMeta[];
  // Columns left out because the ROOTKey API reserves their name.
  reserved: string[];
  // ROW CHANGE TIMESTAMP columns: left out of the record (see README).
  rowChangeColumns: string[];
  // Changes whenever the shape of the records does: a column added, dropped,
  // renamed or retyped, or a different key.
  fingerprint: string;
}

// A row to store: a new record, or a new version of the record with this key.
export interface SourceRecord {
  operation: "upsert";
  key: string;
  hash: string;
  scn: string;
  data: Record<string, Value>;
}

// A row that no longer exists in Db2. ROOTKey marks the record deleted
// (`deletedAt`); the record and its version history stay and can be restored.
export interface DeleteRecord {
  operation: "delete";
  key: string;
  scn: string;
}

export type WireRecord = SourceRecord | DeleteRecord;

// Names the ROOTKey API does not store in a record (a guard against prototype
// pollution): it refuses a record that carries one with 400, naming the
// column. The agent therefore leaves such a column out of the query, like a
// column of an unsupported type, and says so. Same rule as the API's.
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype", "eval", "Function", "setTimeout", "setInterval"]);
export function isReservedName(column: string): boolean {
  return RESERVED_NAMES.has(column) || column.startsWith("__") || column.includes("constructor");
}

function quote(identifier: string): string {
  // A double quote inside a name is written twice.
  return `"${identifier.replace(/"/g, '""')}"`;
}

// --- Rendering -------------------------------------------------------------

// A JSON number only when it survives the round trip exactly. DECIMAL holds
// 31 digits and BIGINT exceeds 2^53, far more than a JavaScript number keeps,
// so a large account number or a high-precision decimal stays a string
// instead of being silently rounded — for an integrity product, a rounded
// value is a corrupted one. NaN and ±Infinity stay strings too.
export function toJsonNumber(text: string): string | number {
  const n = Number(text);
  return Number.isFinite(n) && String(n) === text ? n : text;
}

/**
 * The one spelling of a decimal number the agent uses, for values and keys.
 *
 * Db2 renders `CAST(decimal AS VARCHAR)` without the leading zero (`.50`,
 * `-.05`, `.00`), and which form you get has changed between releases and
 * depends on a database configuration parameter (`dec_to_char_fmt`). Both
 * spellings, and a redundant `+` or trailing point, come out as the same text:
 * `0.50`, `-0.05`, `0.00`. Digits are never added, dropped or rounded.
 * Anything that is not a plain decimal (`1.5E+3`, `NaN`) is returned as it is.
 */
export function normalizeDecimal(text: string): string {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!m || (m[2] === "" && !m[3])) return text;
  const sign = m[1] === "-" ? "-" : "";
  const whole = m[2] === "" ? "0" : m[2];
  return m[3] ? `${sign}${whole}.${m[3]}` : `${sign}${whole}`;
}

/**
 * DOUBLE as the shortest text that reads back as the same double. The 17
 * digits the database is asked for (so that a change in the last bit is seen)
 * are only needed to tell values apart; 0.1 is delivered as 0.1, not as
 * 0.10000000000000001. Nothing is lost: both spellings are the same number.
 */
export function normalizeDouble(text: string): string {
  const n = Number(text);
  return Number.isFinite(n) ? String(n) : text;
}

/** REAL (4 bytes) as the shortest text that reads back as the same REAL. */
export function normalizeReal(text: string): string {
  const n = Number(text);
  if (!Number.isFinite(n)) return text;
  const single = Math.fround(n);
  for (let digits = 1; digits <= 9; digits++) {
    const candidate = Number(single.toPrecision(digits));
    if (Math.fround(candidate) === single) return String(candidate);
  }
  return String(single);
}

const TRAILING_BLANKS = / +$/;

/** Hex text of a byte sequence, upper case, as Db2's HEX() spells it. */
function hex(bytes: Buffer): string {
  return bytes.toString("hex").toUpperCase();
}

const INTEGER_TYPES = new Set(["SMALLINT", "INTEGER", "BIGINT"]);
const CHARACTER_TYPES = new Set(["CHARACTER", "VARCHAR", "LONG VARCHAR"]);
const GRAPHIC_TYPES = new Set(["GRAPHIC", "VARGRAPHIC", "LONG VARGRAPHIC"]);

// Types a key column may have: the ones whose text form is the same on every
// read. See README → "Keys".
const KEY_TYPES = new Set([...INTEGER_TYPES, "DECIMAL", "CHARACTER", "VARCHAR", "DATE", "TIME", "TIMESTAMP"]);

export function typeLabel(col: ColumnMeta): string {
  switch (col.typeName) {
    case "DECIMAL":
      return `DECIMAL(${col.length},${col.scale})`;
    case "TIMESTAMP":
      return `TIMESTAMP(${col.scale})`;
    case "CHARACTER":
    case "VARCHAR":
      return `${col.typeName}(${col.length})${col.bitData ? " FOR BIT DATA" : ""}`;
    default:
      return col.typeName + (col.bitData ? " FOR BIT DATA" : "");
  }
}

function timestampFormat(scale: number): string {
  return scale > 0 ? `YYYY-MM-DD HH24:MI:SS.FF${scale}` : "YYYY-MM-DD HH24:MI:SS";
}

// Large character objects: delivered only up to what the API stores. The test
// is made inside the database, in characters (Unicode code points), so a value
// above the limit is never fetched; what is fetched is checked against the
// length the database reported, so truncation or a wrong client code page can
// never become a hashed value.
function lobColumn(name: string, type: string, source: string): PlannedColumn {
  const cp = `LENGTH(${source}, CODEUNITS32)`;
  return {
    name,
    type,
    kind: "text",
    cells: [`CASE WHEN ${cp} <= ${MAX_STRING_BYTES} THEN ${source} END`, cp],
    decode(cells) {
      const chars = Number(cells[1]);
      if (chars > MAX_STRING_BYTES) {
        return { text: null, problem: `column "${name}" holds ${chars} characters, more than the ${MAX_STRING_BYTES} bytes the API stores in one value` };
      }
      const value = cells[0];
      if (value === null) return { text: null };
      if (typeof value !== "string" || Array.from(value).length !== chars) {
        return { text: null, problem: `column "${name}": the value read does not match the length ${chars} the database reported (truncated or mis-decoded); not delivered` };
      }
      return { text: value };
    },
  };
}

// Binary data: read as bytes, delivered as upper-case hex. HEX() in the
// database is limited to 16 KB and the API to 64 KB per value, so the bytes
// are fetched (only up to 32 KB, which is 64 KB of hex) and encoded here.
function binaryColumn(name: string, type: string, ref: string): PlannedColumn {
  const maxBytes = MAX_STRING_BYTES / 2;
  return {
    name,
    type,
    kind: "text",
    cells: [`CASE WHEN LENGTH(${ref}) <= ${maxBytes} THEN ${ref} END`, `LENGTH(${ref})`],
    decode(cells) {
      const bytes = Number(cells[1]);
      if (bytes > maxBytes) {
        return { text: null, problem: `column "${name}" holds ${bytes} bytes, more than the ${maxBytes} the API stores in one value (sent as ${MAX_STRING_BYTES} characters of hex)` };
      }
      const value = cells[0];
      if (value === null) return { text: null };
      if (!Buffer.isBuffer(value) || value.length !== bytes) {
        return { text: null, problem: `column "${name}": ${Buffer.isBuffer(value) ? value.length : 0} bytes read, the database reported ${bytes}; not delivered` };
      }
      return { text: hex(value) };
    },
  };
}

function simple(
  name: string,
  type: string,
  kind: Kind,
  expr: string,
  finish: (s: string) => string = (s) => s,
): PlannedColumn {
  return {
    name,
    type,
    kind,
    cells: [expr],
    decode(cells) {
      const cell = cells[0];
      if (cell === null) return { text: null };
      return { text: finish(typeof cell === "string" ? cell : cell.toString("utf-8")) };
    },
  };
}

// How a column is rendered, or undefined when its type is not supported.
function planColumn(col: ColumnMeta): PlannedColumn | undefined {
  const ref = `t.${quote(col.name)}`;
  const type = typeLabel(col);
  const t = col.typeName;

  if (INTEGER_TYPES.has(t)) return simple(col.name, type, "number", `CAST(${ref} AS VARCHAR(20))`);
  if (t === "DECIMAL") {
    return simple(col.name, type, "number", `CAST(${ref} AS VARCHAR(${col.length + 3}))`, normalizeDecimal);
  }
  if (t === "DECFLOAT") return simple(col.name, type, "number", `CAST(${ref} AS VARCHAR(50))`, normalizeDecimal);
  if (t === "REAL" || t === "DOUBLE") {
    // CAST(double AS VARCHAR) keeps 15 digits, so 0.1+0.2 and 0.3 read the
    // same and a change in the last bits would go unseen. Through DECFLOAT(34)
    // the value comes out with 17.
    return simple(
      col.name,
      type,
      "number",
      `CAST(CAST(${ref} AS DECFLOAT(34)) AS VARCHAR(60))`,
      t === "REAL" ? normalizeReal : normalizeDouble,
    );
  }
  if (CHARACTER_TYPES.has(t)) {
    if (col.bitData) return binaryColumn(col.name, type, ref);
    // CHARACTER(n) is padded with blanks to its length: the padding is not
    // data, so it is not sent. VARCHAR is sent exactly as stored.
    return simple(col.name, type, "text", t === "CHARACTER" ? `RTRIM(${ref})` : ref);
  }
  if (GRAPHIC_TYPES.has(t)) {
    return simple(col.name, type, "text", t === "GRAPHIC" ? `RTRIM(${ref})` : ref);
  }
  if (t === "CLOB" || t === "DBCLOB") return lobColumn(col.name, type, ref);
  if (t === "BLOB") return binaryColumn(col.name, type, ref);
  if (t === "XML") {
    // Serialised without the XML declaration: with it, the text would carry an
    // encoding that depends on the client.
    return lobColumn(col.name, type, `XMLSERIALIZE(${ref} AS CLOB(2G) EXCLUDING XMLDECLARATION)`);
  }
  if (t === "DATE") return simple(col.name, type, "text", `CHAR(${ref}, ISO)`);
  // JIS is HH:MM:SS; ISO would give HH.MM.SS.
  if (t === "TIME") return simple(col.name, type, "text", `CHAR(${ref}, JIS)`);
  if (t === "TIMESTAMP") {
    return simple(col.name, type, "text", `VARCHAR_FORMAT(${ref}, '${timestampFormat(col.scale)}')`);
  }
  if (t === "BOOLEAN") {
    return {
      ...simple(col.name, type, "boolean", `CAST(${ref} AS VARCHAR(5))`),
      decode(cells) {
        const cell = cells[0];
        return { text: cell === null ? null : String(cell).toUpperCase() === "TRUE" ? "true" : "false" };
      },
    };
  }
  return undefined;
}

function keyColumn(col: ColumnMeta, planned: PlannedColumn): KeyColumn {
  const ref = `t.${quote(col.name)}`;
  const t = col.typeName;
  let paramCast: string;
  let cursorExpr = planned.cells[0];
  if (INTEGER_TYPES.has(t)) paramCast = t;
  else if (t === "DECIMAL") paramCast = `DECIMAL(${col.length},${col.scale})`;
  else if (t === "DATE" || t === "TIME") paramCast = t;
  else if (t === "TIMESTAMP") paramCast = `TIMESTAMP(${col.scale})`;
  else {
    // CHARACTER and VARCHAR compare with blank padding, so the padded or the
    // trimmed text finds the same row. The raw value is used for the cursor.
    paramCast = `VARCHAR(${Math.max(col.length, 1)})`;
    cursorExpr = ref;
  }
  return { name: col.name, typeName: t, cursorExpr, paramCast };
}

function keyProblem(fullName: string, col: ColumnMeta): string | undefined {
  if (KEY_TYPES.has(col.typeName) && !col.bitData) return undefined;
  const why =
    col.typeName === "REAL" || col.typeName === "DOUBLE" || col.typeName === "DECFLOAT"
      ? "approximate numbers have no single text form"
      : col.typeName === "CLOB" || col.typeName === "DBCLOB" || col.typeName === "BLOB" || col.typeName === "XML"
        ? "large objects cannot be compared or paged by"
        : col.bitData
          ? "binary strings (FOR BIT DATA) have blank-padding ambiguities"
          : "its text form is not guaranteed to be the same on every read";
  return (
    `${fullName}: key column "${col.name}" has type ${typeLabel(col)}, which cannot be a key (${why}). ` +
    `Allowed key types: SMALLINT, INTEGER, BIGINT, DECIMAL, CHAR, VARCHAR, DATE, TIME, TIMESTAMP. ` +
    `Name other columns in keyColumns for this table in DB2_TABLES.`
  );
}

function objectKind(type: string): string {
  const names: Record<string, string> = {
    V: "a view",
    A: "an alias",
    N: "a nickname",
    S: "a materialized query table",
    M: "a materialized query table",
    G: "a temporary table",
  };
  return names[type] ?? `of unsupported kind "${type}"`;
}

export function buildScanPlan(
  table: TableConfig,
  meta: TableMeta,
  options: { mode: CaptureMode; rowChangeSupported: boolean },
): ScanPlan {
  const fullName = `${table.schema}.${table.table}`;
  if (meta.objectType === undefined) {
    throw new Error(`${fullName}: table not found (check the name; unquoted names are upper-case)`);
  }
  if (meta.selectDenied) {
    throw new Error(`${fullName}: the connector user has no SELECT privilege on this table`);
  }
  if (meta.objectType !== "T") {
    // A view has no stable row identity; protect the tables underneath it.
    throw new RefusedError(`${fullName} is ${objectKind(meta.objectType)}; only tables can be protected`);
  }

  const byName = new Map(meta.columns.map((c) => [c.name, c]));
  const excluded = new Set(table.excludeColumns ?? []);
  for (const name of excluded) {
    if (!byName.has(name)) throw new RefusedError(`${fullName}: excludeColumns names unknown column "${name}"`);
  }

  const keyNames = table.keyColumns ?? meta.primaryKey;
  if (keyNames.length === 0) {
    throw new RefusedError(
      `${fullName}: no PRIMARY KEY found. Set keyColumns for this table in DB2_TABLES to name the NOT NULL column(s) that uniquely identify a row. ` +
        `A table without a key is not protected.`,
    );
  }

  const rowChangeColumns = meta.columns.filter((c) => c.rowChange).map((c) => c.name);

  const columns: PlannedColumn[] = [];
  const skipped: ColumnMeta[] = [];
  const reserved: string[] = [];
  for (const col of meta.columns) {
    if (excluded.has(col.name)) continue;
    // A ROW CHANGE TIMESTAMP column changes on every UPDATE, including one that
    // changes nothing else, and its value is a property of the write, not of
    // the data. It is used to find changes (rowchange mode) and left out of
    // the record in both modes, so that switching mode re-versions nothing.
    if (col.rowChange) continue;
    if (isReservedName(col.name)) {
      reserved.push(col.name);
      continue;
    }
    const planned = planColumn(col);
    if (!planned) {
      skipped.push(col);
      continue;
    }
    columns.push(planned);
  }

  if (columns.length > MAX_COLUMNS) {
    throw new RefusedError(
      `${fullName}: ${columns.length} columns, but a ROOTKey record holds at most ${MAX_COLUMNS}. ` +
        `List the columns to leave out in excludeColumns.`,
    );
  }
  const plannedByName = new Map(columns.map((c) => [c.name, c]));

  const keys: KeyColumn[] = [];
  for (const name of keyNames) {
    const col = byName.get(name);
    if (!col) throw new RefusedError(`${fullName}: key column "${name}" does not exist`);
    if (excluded.has(name)) throw new RefusedError(`${fullName}: key column "${name}" cannot be excluded`);
    if (col.rowChange) {
      throw new RefusedError(`${fullName}: key column "${name}" is a ROW CHANGE TIMESTAMP column, which changes on every update`);
    }
    if (isReservedName(name)) {
      throw new RefusedError(
        `${fullName}: key column "${name}" has a name the ROOTKey API reserves and cannot be sent. ` +
          `Expose the key under another name (a view is not enough: name a generated column) and use that in keyColumns.`,
      );
    }
    const problem = keyProblem(fullName, col);
    if (problem) throw new RefusedError(problem);
    if (!col.notNull) {
      // NULL never equals NULL: such a row could be neither paged past nor
      // found again by its key.
      throw new RefusedError(`${fullName}: key column "${name}" must be NOT NULL`);
    }
    keys.push(keyColumn(col, plannedByName.get(name)!));
  }

  let rowChange: ScanPlan["rowChange"];
  if (options.mode === "rowchange") {
    if (!options.rowChangeSupported) {
      throw new RefusedError(
        `${fullName}: CAPTURE_MODE=rowchange is not available on this platform in this version of the agent. Use CAPTURE_MODE=scan.`,
      );
    }
    if (rowChangeColumns.length === 0) {
      throw new RefusedError(
        `${fullName}: CAPTURE_MODE=rowchange needs a ROW CHANGE TIMESTAMP column and this table has none. ` +
          `Add one (ALTER TABLE ${quote(table.schema)}.${quote(table.table)} ADD COLUMN RK_CHANGED TIMESTAMP NOT NULL ` +
          `GENERATED ALWAYS FOR EACH ROW ON UPDATE AS ROW CHANGE TIMESTAMP — a unique-less index on it makes the read cheap), ` +
          `or use CAPTURE_MODE=scan.`,
      );
    }
    rowChange = { column: rowChangeColumns[0] };
  }

  const selectList = [...columns.flatMap((c) => c.cells), ...keys.map((k) => k.cursorExpr)];

  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify([columns.map((c) => [c.name, c.type, c.kind]), keyNames]))
    .digest("hex");

  return {
    schema: table.schema,
    table: table.table,
    columns,
    keyColumns: keyNames,
    keys,
    selectList,
    rowChange,
    skipped,
    reserved,
    rowChangeColumns,
    fingerprint,
  };
}

// --- Paging ----------------------------------------------------------------

function relation(plan: ScanPlan): string {
  return `${quote(plan.schema)}.${quote(plan.table)}`;
}

export interface PageRequest {
  // The key (cursor text of each key column) of the last row already read.
  after?: string[];
  // rowchange: only rows whose change timestamp is at or above this.
  since?: string;
  limit: number;
}

/**
 * One page of the table in key order: the planned columns, then the raw text of
 * each key column (what the next page is requested after).
 *
 * Keyset pagination: each page is an index range scan that starts where the
 * previous one ended, so reading a table costs one pass over its primary-key
 * index however large it is, and no cursor or transaction stays open between
 * pages (a scan paced by SCAN_MAX_ROWS_PER_SECOND can last hours). The
 * condition is written out as `a > ? OR (a = ? AND b > ?)` rather than a
 * row-value comparison, which not every Db2 platform accepts. Each parameter
 * is cast to the exact type of its column. WITH CS is the default isolation
 * level, spelled out: a scan must not read uncommitted rows (UR) and must not
 * hold locks beyond the row it is on.
 */
export function pageSql(plan: ScanPlan, request: Pick<PageRequest, "limit"> & { after: boolean; since: boolean }): string {
  const conditions: string[] = [];
  if (request.since && plan.rowChange) {
    conditions.push(`t.${quote(plan.rowChange.column)} >= CAST(? AS TIMESTAMP(6))`);
  }
  if (request.after) {
    const terms = plan.keys.map((k, i) => {
      const equal = plan.keys.slice(0, i).map((e) => `t.${quote(e.name)} = CAST(? AS ${e.paramCast})`);
      return `(${[...equal, `t.${quote(k.name)} > CAST(? AS ${k.paramCast})`].join(" AND ")})`;
    });
    conditions.push(terms.length === 1 ? terms[0] : `(${terms.join(" OR ")})`);
  }
  const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
  const order = plan.keys.map((k) => `t.${quote(k.name)}`).join(", ");
  return (
    `SELECT ${plan.selectList.join(", ")} FROM ${relation(plan)} t${where} ` +
    `ORDER BY ${order} FETCH FIRST ${request.limit} ROWS ONLY FOR READ ONLY WITH CS`
  );
}

// The parameters pageSql() expects, in order.
export function pageParams(plan: ScanPlan, request: PageRequest): string[] {
  const params: string[] = [];
  if (request.since && plan.rowChange) params.push(request.since);
  if (request.after) {
    plan.keys.forEach((_, i) => {
      for (let j = 0; j <= i; j++) params.push(request.after![j]);
    });
  }
  return params;
}

// The key of the last row of a page, to ask for the page after it.
export function pageCursor(plan: ScanPlan, row: Cell[]): string[] {
  const start = plan.columns.reduce((n, c) => n + c.cells.length, 0);
  return plan.keys.map((_, i) => {
    const cell = row[start + i];
    return typeof cell === "string" ? cell : String(cell);
  });
}

// --- Records ---------------------------------------------------------------

function convert(text: string | null, kind: Kind): Value {
  if (text === null) return null;
  if (kind === "number") return toJsonNumber(text);
  if (kind === "boolean") return text === "true";
  return text;
}

// Hash over the column values with keys in sorted order, so it does not depend
// on the physical column order (which changes when a column is dropped and
// re-added) — only on names and values.
export function hashData(data: Record<string, Value>): string {
  const canonical = JSON.stringify(
    Object.keys(data)
      .sort()
      .map((k) => [k, data[k]]),
  );
  return `sha256:${crypto.createHash("sha256").update(canonical, "utf-8").digest("hex")}`;
}

// A single-column key is sent as its plain value ("1042"); a composite key as
// a JSON array, which is unambiguous where a joined string ("A-1" + "2" vs
// "A" + "1-2") would not be. ROOTKey versions a record by the hash of this
// string, so its form is part of the contract.
export function encodeKey(parts: string[]): string {
  return parts.length === 1 ? parts[0] : JSON.stringify(parts);
}

// The text of one key column. Db2 compares CHAR and VARCHAR with blank
// padding: 'abc' and 'abc ' are the same value, a primary key cannot hold both
// (SQL0803N), and a WHERE clause finds either by either. The key is therefore
// spelled without trailing blanks; leading blanks are significant and kept.
function keyPart(col: KeyColumn, text: string): string {
  return col.typeName === "CHARACTER" || col.typeName === "VARCHAR" ? text.replace(TRAILING_BLANKS, "") : text;
}

export interface DecodedRow {
  record: SourceRecord;
  // Set when the row cannot be delivered (see Decoded.problem). The record is
  // still returned: its key identifies the row in the dead-letter file.
  problem?: string;
}

/**
 * Turn one row of the SELECT list into the record to deliver. `scn` is the
 * position the row is delivered as of (see README → API contract).
 */
export function decodeRow(plan: ScanPlan, row: Cell[], scn: string): DecodedRow {
  const data: Record<string, Value> = {};
  const texts = new Map<string, string | null>();
  let problem: string | undefined;
  let at = 0;
  for (const col of plan.columns) {
    const decoded = col.decode(row.slice(at, at + col.cells.length));
    at += col.cells.length;
    if (decoded.problem && !problem) problem = decoded.problem;
    texts.set(col.name, decoded.text);
    data[col.name] = convert(decoded.text, col.kind);
  }
  const parts = plan.keys.map((k) => {
    const text = texts.get(k.name);
    // Key columns are NOT NULL, so a null here means the row is unusable.
    return keyPart(k, text ?? "");
  });
  return {
    record: { operation: "upsert", key: encodeKey(parts), hash: hashData(data), scn, data },
    problem,
  };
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
