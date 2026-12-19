import * as crypto from "crypto";
import type { TableConfig } from "./config";

// One column as the catalog describes it, reduced to what the connector needs.
export interface ColumnMeta {
  name: string;
  // Declared type for messages, e.g. "numeric(12,2)", "public.citext".
  type: string;
  // The declared type without modifiers, as a valid cast target.
  castType: string;
  // The underlying type after resolving domains — for an array, of its
  // elements: catalog name ("int4", "timestamptz"), schema, and pg_type.typtype
  // ("b" base, "e" enum, "r" range, "m" multirange, "c" composite, "d" domain,
  // "p" pseudo).
  baseType: string;
  baseSchema: string;
  typtype: string;
  isArray: boolean;
  notNull: boolean;
}

export interface TableMeta {
  // pg_class.relkind: "r" table, "p" partitioned table, "v" view, "m"
  // materialized view, "f" foreign table, … Undefined when the table does not
  // exist or the connector role may not read it.
  relkind?: string;
  // The table exists but the connector role has no SELECT privilege on it.
  selectDenied?: boolean;
  // The table is itself a partition of another table.
  isPartition: boolean;
  columns: ColumnMeta[];
  // Columns of the PRIMARY KEY constraint, in constraint order. Empty if the
  // table has none.
  primaryKey: string[];
  // pg_class.relreplident: "d" default (primary key), "i" index, "f" full,
  // "n" nothing — and the columns it makes the WAL carry for an UPDATE/DELETE.
  replicaIdentity: string;
  replicaIdentityColumns: string[];
  // Logical mode: whether the configured publication publishes this table.
  inPublication: boolean;
}

type Kind = "number" | "boolean" | "text";

interface PlannedColumn {
  name: string;
  kind: Kind;
  type: string;
  castType: string;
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
  // The canonical-text SELECT expressions of `columns`, over alias t.
  expressions: string[];
  // Columns left out because their type cannot be represented (see README).
  skipped: ColumnMeta[];
  // Columns left out because the ROOTKey API reserves their name.
  reserved: string[];
  // Changes whenever the shape of the records does: a column added, dropped,
  // renamed or retyped, or a different key.
  fingerprint: string;
}

// Names the ROOTKey API does not store in a record (a guard against prototype
// pollution): it refuses a record that carries one with 400, naming the
// column. The agent therefore leaves such a column out of the query, like a
// column of an unsupported type, and says so. Same rule as the API's.
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype", "eval", "Function", "setTimeout", "setInterval"]);
export function isReservedName(column: string): boolean {
  return RESERVED_NAMES.has(column) || column.startsWith("__") || column.includes("constructor");
}

// A value as it arrives from the driver. Every column is converted to text
// inside the database (see selectExpression), so no driver-dependent parsing
// or formatting can leak into the record.
export type Cell = string | null;

export type Value = string | number | boolean | null;

// A row to store: a new record, or a new version of the record with this key.
export interface SourceRecord {
  operation: "upsert";
  key: string;
  hash: string;
  scn: string;
  data: Record<string, Value>;
  // When the change was committed, on the database's own clock (ISO 8601, UTC).
  // Informational, optional, and only set when the agent knows it (see README →
  // "What the time means"). Never part of `data`, so never part of the hash.
  sourceCommittedAt?: string;
}

// A row that no longer exists in PostgreSQL. ROOTKey marks the record deleted
// (`deletedAt`); the record and its version history stay and can be restored.
export interface DeleteRecord {
  operation: "delete";
  key: string;
  scn: string;
  sourceCommittedAt?: string;
}

export type WireRecord = SourceRecord | DeleteRecord;

function quote(identifier: string): string {
  return `"${identifier}"`;
}

// Built-in types (schema pg_catalog) that render as text. Their output
// functions are deterministic given the session settings the agent pins on
// every connection (see SESSION_SETTINGS), which is what makes the hash of a
// row stable from one session, host or server version to the next.
const TEXT_TYPES = new Set([
  "text", "varchar", "bpchar", "name", "char",
  "uuid",
  "date", "time", "timetz", "timestamp", "timestamptz", "interval",
  "bytea",
  "json", "jsonb", "jsonpath", "xml",
  "inet", "cidr", "macaddr", "macaddr8",
  "bit", "varbit",
  "tsvector", "tsquery",
  "point", "line", "lseg", "box", "path", "polygon", "circle",
  "pg_lsn",
]);

const NUMBER_TYPES = new Set(["int2", "int4", "int8", "oid", "numeric", "float4", "float8"]);

// Extension types whose text form is canonical. Anything else that is not
// built in (PostGIS geometry, vector, custom base types, …) is skipped: its
// output format belongs to the extension and may change between versions.
const EXTENSION_TEXT_TYPES = new Set(["citext", "ltree", "hstore"]);

// The session settings every connection of the agent runs under. Text
// rendering in PostgreSQL depends on them; pinning them is what makes a value
// read today byte-identical to the same value read by another session.
export const SESSION_SETTINGS =
  "SET search_path = pg_catalog; " +
  "SET DateStyle = 'ISO, YMD'; " +
  "SET IntervalStyle = 'iso_8601'; " +
  "SET TimeZone = 'UTC'; " +
  "SET extra_float_digits = 1; " +
  "SET bytea_output = 'hex'; " +
  "SET xmloption = 'content'";

// Returns how a column is rendered as canonical text — the SQL around a column
// reference and the JSON kind of the result — or undefined when the type is
// not supported.
function rendering(col: ColumnMeta): { wrap: (ref: string) => string; kind: Kind } | undefined {
  const asText = (ref: string): string => `(${ref})::text`;
  const builtin = col.baseSchema === "pg_catalog";

  if (col.typtype === "e") return { wrap: asText, kind: "text" };
  if ((col.typtype === "r" || col.typtype === "m") && !col.isArray) {
    // A range or multirange of a built-in type (int4range, tstzrange, …).
    return builtin ? { wrap: asText, kind: "text" } : undefined;
  }
  if (col.typtype !== "b") return undefined; // composite, pseudo, nested domain

  if (col.isArray) {
    // One text value in PostgreSQL's array syntax. money is left out: its
    // elements would be rendered with the server's lc_monetary.
    const supported =
      (builtin && (TEXT_TYPES.has(col.baseType) || NUMBER_TYPES.has(col.baseType) || col.baseType === "bool")) ||
      (!builtin && EXTENSION_TEXT_TYPES.has(col.baseType));
    return supported ? { wrap: asText, kind: "text" } : undefined;
  }
  if (!builtin) {
    return EXTENSION_TEXT_TYPES.has(col.baseType) ? { wrap: asText, kind: "text" } : undefined;
  }
  if (NUMBER_TYPES.has(col.baseType)) return { wrap: asText, kind: "number" };
  if (col.baseType === "bool") return { wrap: asText, kind: "boolean" };
  if (col.baseType === "money") {
    // money prints with the currency symbol and separators of lc_monetary;
    // numeric is the locale-independent form of the same value.
    return { wrap: (ref) => `(${ref})::numeric::text`, kind: "number" };
  }
  if (TEXT_TYPES.has(col.baseType)) return { wrap: asText, kind: "text" };
  // regclass & co. (rendering depends on search_path), xid/cid/tid, aclitem, …
  return undefined;
}

function relkindName(relkind: string): string {
  const names: Record<string, string> = {
    v: "a view",
    m: "a materialized view",
    f: "a foreign table",
    S: "a sequence",
    i: "an index",
    I: "an index",
    c: "a composite type",
    t: "a TOAST table",
  };
  return names[relkind] ?? `of unsupported kind "${relkind}"`;
}

export function buildScanPlan(table: TableConfig, meta: TableMeta): ScanPlan {
  const fullName = `${table.schema}.${table.table}`;
  if (meta.relkind === undefined) {
    throw new Error(`${fullName}: table not found (check the name; unquoted names are lower-case)`);
  }
  if (meta.selectDenied) {
    throw new Error(`${fullName}: the connector role has no SELECT privilege on this table`);
  }
  if (meta.relkind !== "r" && meta.relkind !== "p") {
    // A view has no stable row identity and no WAL of its own; protect the
    // tables underneath it instead.
    throw new Error(`${fullName} is ${relkindName(meta.relkind)}; only tables can be protected`);
  }

  const byName = new Map(meta.columns.map((c) => [c.name, c]));
  const excluded = new Set(table.excludeColumns ?? []);
  for (const name of excluded) {
    if (!byName.has(name)) throw new Error(`${fullName}: excludeColumns names unknown column "${name}"`);
  }

  const keyColumns = table.keyColumns ?? meta.primaryKey;
  if (keyColumns.length === 0) {
    throw new Error(
      `${fullName}: no PRIMARY KEY constraint found. Set keyColumns for this table in POSTGRES_TABLES to name the NOT NULL column(s) that uniquely identify a row.`,
    );
  }

  const columns: PlannedColumn[] = [];
  const expressions: string[] = [];
  const skipped: ColumnMeta[] = [];
  const wraps = new Map<string, (ref: string) => string>();
  const reserved: string[] = [];
  for (const col of meta.columns) {
    if (excluded.has(col.name)) continue;
    if (isReservedName(col.name)) {
      reserved.push(col.name);
      continue;
    }
    const how = rendering(col);
    if (!how) {
      skipped.push(col);
      continue;
    }
    columns.push({ name: col.name, kind: how.kind, type: col.type, castType: col.castType });
    expressions.push(how.wrap(`t.${quote(col.name)}`));
    wraps.set(col.name, how.wrap);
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
    if (isReservedName(name)) {
      throw new Error(
        `${fullName}: key column "${name}" has a name the ROOTKey API reserves and cannot be sent. ` +
          `Expose the key under another name (a generated column, for example) and name it in keyColumns.`,
      );
    }
    if (!wraps.has(name)) {
      throw new Error(`${fullName}: key column "${name}" has unsupported type ${col.type}`);
    }
    if (!col.notNull) {
      // NULL never equals NULL: such a row could be neither paged past nor
      // found again by its key.
      throw new Error(`${fullName}: key column "${name}" must be NOT NULL`);
    }
  }

  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify([columns.map((c) => [c.name, c.type, c.kind]), keyColumns]))
    .digest("hex");

  return {
    schema: table.schema,
    table: table.table,
    columns,
    keyColumns,
    expressions,
    skipped,
    reserved,
    fingerprint,
  };
}

function planned(plan: ScanPlan, name: string): PlannedColumn {
  return plan.columns.find((c) => c.name === name)!;
}

function relation(plan: ScanPlan): string {
  return `${quote(plan.schema)}.${quote(plan.table)}`;
}

/**
 * One page of the table in primary-key order: the planned columns, then the
 * raw text of each key column (what the next page is requested after).
 *
 * `first` asks for the beginning of the table; otherwise the statement takes
 * one text parameter per key column — the key of the last row already read.
 * Keyset pagination: each page is an index range scan that starts where the
 * previous one ended, so reading a table costs one pass over its primary-key
 * index however large it is, and no transaction or cursor stays open between
 * pages.
 *
 * `withCommitTime` appends one last column: the commit time of the transaction
 * that wrote the row version being read (see COMMIT_TIME_SQL). Without it the
 * statement is exactly the one the agent has always run.
 */
export function pageSql(plan: ScanPlan, first: boolean, limit: number, withCommitTime = false): string {
  const keys = plan.keyColumns.map((k) => `t.${quote(k)}`);
  const params = plan.keyColumns.map((k, i) => `$${i + 1}::${planned(plan, k).castType}`);
  const where = first ? "" : ` WHERE (${keys.join(", ")}) > (${params.join(", ")})`;
  const select = [
    ...plan.expressions,
    ...keys.map((k) => `(${k})::text`),
    ...(withCommitTime ? [COMMIT_TIME_SQL] : []),
  ];
  return (
    `SELECT ${select.join(", ")} ` +
    `FROM ${relation(plan)} t${where} ORDER BY ${keys.join(", ")} LIMIT ${limit}`
  );
}

// The parameters of the page after `row` (a row returned by pageSql).
export function pageCursor(plan: ScanPlan, row: Cell[]): string[] {
  const from = plan.columns.length;
  return row.slice(from, from + plan.keyColumns.length) as string[];
}

// The commit time of the transaction that wrote this version of the row (xmin
// is the transaction that created the version, so for an updated row it is the
// last update). NULL — and so no time — when PostgreSQL does not hold it: the
// transaction committed before track_commit_timestamp was switched on, or is so
// old that the server has discarded its commit timestamp. Raises an error when
// track_commit_timestamp is off, which is why the statement is only built after
// that setting has been checked (see SourceDb.commitTimestampsAvailable).
// Millisecond precision, like Date#toISOString, whatever the session's
// TimeZone.
export const COMMIT_TIME_SQL =
  `to_char(pg_xact_commit_timestamp(t.xmin) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// The commit time carried by a row of pageSql(…, withCommitTime = true), or
// undefined when the row has none (the column is absent or NULL).
export function rowCommitTime(plan: ScanPlan, row: Cell[]): string | undefined {
  return normalizeCommitTime(row[plan.columns.length + plan.keyColumns.length]);
}

// An ISO 8601 UTC timestamp with milliseconds, or undefined for anything that
// is not a valid date. A time that cannot be read is dropped, never repaired.
export function normalizeCommitTime(text: string | null | undefined): string | undefined {
  if (text === null || text === undefined) return undefined;
  const date = new Date(Date.parse(text));
  const year = date.getUTCFullYear();
  return Number.isNaN(year) || year < 1970 || year > 9999 ? undefined : date.toISOString();
}

/**
 * The current state of the rows with the given keys. Takes one text[]
 * parameter per key column (parallel arrays); returns, for every requested
 * key and in request order: whether the row exists ("true"/"false"), the
 * canonical text of each key column, then the planned columns (NULL when the
 * row does not exist).
 *
 * The key is rendered from the *requested* value by the same expression that
 * renders the column, so the key of a row that is gone comes out exactly as
 * it did when the row was read.
 */
export function lookupSql(plan: ScanPlan, version?: { commitTime: boolean }): string {
  const n = plan.keyColumns.length;
  const names = plan.keyColumns.map((_, i) => `c${i}`);
  const casts = plan.keyColumns.map((k, i) => `u.c${i}::${planned(plan, k).castType} AS c${i}`);
  const canonical = plan.keyColumns.map((k, i) => {
    const index = plan.columns.findIndex((c) => c.name === k);
    // The column's own expression, pointed at the requested value.
    return plan.expressions[index].replace(`t.${quote(k)}`, `k.c${i}`);
  });
  const join = plan.keyColumns.map((k, i) => `t.${quote(k)} = k.c${i}`).join(" AND ");
  const arrays = Array.from({ length: n }, (_, i) => `$${i + 1}::text[]`).join(", ");
  return (
    `SELECT (t.tableoid IS NOT NULL)::text, ` +
    `${[
      ...canonical,
      ...plan.expressions,
      ...(version ? ["(t.xmin)::text"] : []),
      ...(version?.commitTime ? [COMMIT_TIME_SQL] : []),
    ].join(", ")} ` +
    `FROM (SELECT u.ord, ${casts.join(", ")} ` +
    `FROM unnest(${arrays}) WITH ORDINALITY AS u(${[...names, "ord"].join(", ")})) k ` +
    `LEFT JOIN ${relation(plan)} t ON ${join} ORDER BY k.ord`
  );
}

// A JSON number only when it survives the round trip exactly. numeric holds
// far more digits than a JavaScript number (about 15–17), and int8 exceeds
// 2^53, so a large account number or a high-precision decimal stays a string
// instead of being silently rounded — for an integrity product, a rounded
// value is a corrupted one. NaN and ±Infinity stay strings too.
export function toJsonNumber(text: string): string | number {
  const n = Number(text);
  return Number.isFinite(n) && String(n) === text ? n : text;
}

function convert(cell: Cell, kind: Kind): Value {
  if (cell === null || cell === undefined) return null;
  if (kind === "number") return toJsonNumber(cell);
  if (kind === "boolean") return cell === "true";
  return cell;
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
function encodeKey(values: Value[]): string {
  return values.length === 1 && values[0] !== null ? String(values[0]) : JSON.stringify(values);
}

// `row` holds plan.columns in order (anything after them is ignored). `scn` is
// the WAL position the row is delivered as of.
export function toRecord(plan: ScanPlan, row: Cell[], scn: string): SourceRecord {
  const data: Record<string, Value> = {};
  plan.columns.forEach((col, i) => {
    data[col.name] = convert(row[i], col.kind);
  });
  const key = encodeKey(plan.keyColumns.map((name) => data[name]));
  return { operation: "upsert", key, hash: hashData(data), scn, data };
}

// The key of a row from the canonical text of its key columns alone, in
// plan.keyColumns order — used when the row itself is gone. Produces exactly
// what toRecord() does.
export function keyFromText(plan: ScanPlan, values: Cell[]): string {
  return encodeKey(plan.keyColumns.map((name, i) => convert(values[i], planned(plan, name).kind)));
}

// The version of the row a lookupSql(plan, version) row holds: the transaction
// that wrote it (xmin, 32 bits, as the WAL names transactions) and, when the
// statement asked for it, that transaction's commit time. Both are absent for a
// key whose row does not exist.
export interface RowVersion {
  xmin?: number;
  commitTime?: string;
}

export function lookupVersion(plan: ScanPlan, row: Cell[]): RowVersion {
  const at = 1 + plan.keyColumns.length + plan.columns.length;
  const xmin = row[at] === null || row[at] === undefined ? undefined : Number(row[at]);
  return {
    xmin: xmin !== undefined && Number.isInteger(xmin) ? xmin : undefined,
    commitTime: normalizeCommitTime(row[at + 1]),
  };
}

// One row returned by lookupSql, interpreted.
export function fromLookup(
  plan: ScanPlan,
  row: Cell[],
  scn: string,
): { found: true; record: SourceRecord } | { found: false; key: string } {
  const n = plan.keyColumns.length;
  if (row[0] === "true") return { found: true, record: toRecord(plan, row.slice(1 + n), scn) };
  return { found: false, key: keyFromText(plan, row.slice(1, 1 + n)) };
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

// --- WAL positions ---------------------------------------------------------

const LSN = /^[0-9A-Fa-f]{1,8}\/[0-9A-Fa-f]{1,8}$/;

// "16/B374D848" → 64-bit position.
export function parseLsn(text: string): bigint {
  if (!LSN.test(text)) throw new Error(`invalid WAL position "${text}"`);
  const [high, low] = text.split("/");
  return (BigInt(`0x${high}`) << 32n) | BigInt(`0x${low}`);
}

export function formatLsn(value: bigint): string {
  return `${(value >> 32n).toString(16).toUpperCase()}/${(value & 0xffffffffn).toString(16).toUpperCase()}`;
}
