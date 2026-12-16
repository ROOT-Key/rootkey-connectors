// In-memory stand-ins for Db2 and the ROOTKey API, shared by the tests. Not part
// of the build.
import * as http from "http";
import type { SourceDb } from "./db2";
import { luw, Platform } from "./platform";
import type { PageRequest } from "./schema";
import { Cell, ColumnMeta, ScanPlan, TableMeta, WireRecord } from "./schema";
import type { RecordSource } from "./rootkey";

export function column(name: string, typeName: string, extra: Partial<ColumnMeta> = {}): ColumnMeta {
  return { name, typeName, length: 0, scale: 0, bitData: false, notNull: false, rowChange: false, ...extra };
}

type RowValues = Record<string, Cell>;

interface FakeRow {
  values: RowValues;
  // rowchange: the row's ROW CHANGE TIMESTAMP, "YYYY-MM-DD HH:MM:SS.ffffff".
  changedAt: string;
}

// Db2's comparison of keys: numbers by value, text with trailing blanks
// ignored.
function compareText(a: string, b: string): number {
  const x = Number(a);
  const y = Number(b);
  if (a.trim() !== "" && b.trim() !== "" && !Number.isNaN(x) && !Number.isNaN(y)) return x - y;
  const ra = a.replace(/ +$/, "");
  const rb = b.replace(/ +$/, "");
  return ra < rb ? -1 : ra > rb ? 1 : 0;
}

// A character value as the driver would hand it over: a Buffer stands for
// stored bytes that are not UTF-8 (they arrive as U+FFFD).
function textOf(v: Cell | undefined): string {
  return Buffer.isBuffer(v) ? v.toString("utf-8") : String(v);
}

function bytesOf(v: Cell | undefined): Buffer {
  return Buffer.isBuffer(v) ? v : Buffer.from(String(v), "utf-8");
}

export class FakeTable {
  meta: TableMeta;
  rows = new Map<string, FakeRow>();

  constructor(columns: ColumnMeta[], primaryKey: string[], extra: Partial<TableMeta> = {}) {
    this.meta = { objectType: "T", columns, primaryKey, ...extra };
  }

  private keyOf(values: RowValues, keyColumns: string[] = this.meta.primaryKey): string[] {
    return keyColumns.map((k) => textOf(values[k]).replace(/ +$/, ""));
  }

  put(values: RowValues, changedAt = "2026-01-01 00:00:00.000000"): this {
    this.rows.set(JSON.stringify(this.keyOf(values)), { values, changedAt });
    return this;
  }

  remove(...key: string[]): this {
    this.rows.delete(JSON.stringify(key));
    return this;
  }

  page(plan: ScanPlan, request: PageRequest): Cell[][] {
    const compare = (a: string[], b: string[]): number => {
      for (let i = 0; i < a.length; i++) {
        const d = compareText(a[i], b[i]);
        if (d !== 0) return d;
      }
      return 0;
    };
    // The cursor of a CHAR or VARCHAR key is the hex of its bytes.
    const after = request.after?.map((v, i) => (plan.keys[i].hexCursor ? Buffer.from(v, "hex").toString("utf-8") : v));
    return [...this.rows.values()]
      .filter((r) => request.since === undefined || r.changedAt >= request.since)
      .map((r) => ({ r, key: this.keyOf(r.values, plan.keyColumns) }))
      .filter(({ key }) => after === undefined || compare(key, after) > 0)
      .sort((a, b) => compare(a.key, b.key))
      .slice(0, request.limit)
      .map(({ r }) => {
        const cells: Cell[] = [];
        for (const col of plan.columns) {
          const v = r.values[col.name] ?? null;
          if (col.cells.length === 1) cells.push(v);
          else if (col.cells.length >= 3) {
            // A CHAR, VARCHAR or GRAPHIC column: the value, then what the
            // database says about it (characters, bytes, genuine U+FFFD).
            if (v === null) cells.push(null, null, null, ...(col.cells.length === 4 ? ["0"] : []));
            else {
              const text = textOf(v);
              const bytes = bytesOf(v);
              const graphic = col.cells.length === 3;
              const chars = Buffer.isBuffer(v) ? 0 : Array.from(text).length;
              cells.push(
                text,
                String(chars),
                String(graphic ? Buffer.byteLength(text, "utf16le") : bytes.length),
                ...(graphic ? [] : [bytes.includes(Buffer.from([0xef, 0xbf, 0xbd])) ? "1" : "0"]),
              );
            }
          } else if (v === null) cells.push(null, "0");
          else if (Buffer.isBuffer(v)) cells.push(v, String(v.length));
          else cells.push(v, String(Array.from(v).length));
        }
        plan.keys.forEach((k, i) => {
          const v = r.values[plan.keyColumns[i]];
          cells.push(k.hexCursor ? bytesOf(v).toString("hex").toUpperCase() : String(v));
        });
        return cells;
      });
  }
}

export interface FakeDb extends SourceDb {
  tables: Record<string, FakeTable>;
  pages: number;
  // The page requests received, in order.
  requests: Array<{ table: string; request: PageRequest }>;
  closed: boolean;
  clock: string;
}

export function fakeDb(tables: Record<string, FakeTable>, platform: Platform = luw): FakeDb {
  const db: FakeDb = {
    platform,
    tables,
    pages: 0,
    requests: [],
    closed: false,
    clock: "2026-07-01 12:00:00.000000",
    async databaseName() {
      return "TESTDB";
    },
    async describeTable(schema, table) {
      return tables[`${schema}.${table}`]?.meta ?? { columns: [], primaryKey: [] };
    },
    async serverTime() {
      return db.clock;
    },
    async scanPage(plan, request) {
      db.pages++;
      db.requests.push({ table: `${plan.schema}.${plan.table}`, request });
      return tables[`${plan.schema}.${plan.table}`].page(plan, request);
    },
    async close() {
      db.closed = true;
    },
  };
  return db;
}

// A stand-in for the records endpoint: applies batches like the API does (all
// of a batch or none of it) and lets a test make chosen calls fail.
export class FakeApi {
  calls: Array<{ apiKey: string; source: RecordSource; records: WireRecord[] }> = [];
  records = new Map<string, { hash: string; deleted: boolean; versions: number }>();
  fail?: (records: WireRecord[], apiKey: string) => Error | undefined;

  post = async (apiKey: string, source: RecordSource, records: WireRecord[]): Promise<void> => {
    this.calls.push({ apiKey, source, records });
    const err = this.fail?.(records, apiKey);
    if (err) throw err;
    for (const r of records) {
      const id = `${apiKey}:${r.key}`;
      const cur = this.records.get(id);
      if (r.operation === "delete") {
        if (cur) cur.deleted = true;
      } else if (!cur) this.records.set(id, { hash: r.hash, deleted: false, versions: 1 });
      else if (cur.hash !== r.hash || cur.deleted) {
        this.records.set(id, { hash: r.hash, deleted: false, versions: cur.versions + 1 });
      }
    }
  };

  live(apiKey: string): string[] {
    return [...this.records.entries()]
      .filter(([id, r]) => id.startsWith(`${apiKey}:`) && !r.deleted)
      .map(([id]) => id.slice(apiKey.length + 1))
      .sort();
  }

  sent(): WireRecord[] {
    return this.calls.flatMap((c) => c.records);
  }
}

export function quietLog(): { lines: string[]; log: Pick<Console, "log" | "warn" | "error"> } {
  const lines: string[] = [];
  const push = (m: string): void => void lines.push(m);
  return { lines, log: { log: push, warn: push, error: push } };
}

// --- A ROOTKey API over HTTP -----------------------------------------------

export interface WireCall {
  apiKey: string | undefined;
  body: { source: RecordSource; records: WireRecord[] };
  results: Array<{ key: string; status: string }>;
  httpStatus: number;
}

export interface FakeRootkey {
  url: string;
  calls: WireCall[];
  // Contract violations the server noticed (an empty list is what a correct
  // agent produces).
  violations: string[];
  // Keys of records the server refuses with 400 (and so refuses the whole
  // request, as the real API does).
  reject: Set<string>;
  // Status to answer the next requests with, instead of processing them.
  failNext: number[];
  records: Map<string, { hash: string; deleted: boolean; versions: number }>;
  live(apiKey: string): string[];
  close(): Promise<void>;
}

/**
 * A local HTTP server that checks the wire contract of
 * POST /api-v1/connectors/records: JSON, `x-api-key`, between 1 and 100
 * records, upserts with key/hash/scn/data, deletes with key/scn, a `source`
 * of type "db2"; answers with one status per record — created, versioned,
 * unchanged, deleted or not_found — and refuses a request with a bad record
 * with 400 without applying any of it (all-or-nothing).
 */
export async function startFakeRootkey(): Promise<FakeRootkey> {
  const state: FakeRootkey = {
    url: "",
    calls: [],
    violations: [],
    reject: new Set(),
    failNext: [],
    records: new Map(),
    live(apiKey) {
      return [...state.records.entries()]
        .filter(([id, r]) => id.startsWith(`${apiKey}\u0000`) && !r.deleted)
        .map(([id]) => id.slice(apiKey.length + 1))
        .sort();
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const apiKey = req.headers["x-api-key"] as string | undefined;
      const raw = Buffer.concat(chunks).toString("utf-8");
      const bad = (why: string): void => {
        state.violations.push(why);
        reply(400, { error: why });
      };

      if (req.method !== "POST" || req.url !== "/api-v1/connectors/records") return reply(404, {});
      if (!apiKey) return reply(401, { error: "missing x-api-key" });
      if (!String(req.headers["content-type"]).startsWith("application/json")) return bad("content-type is not JSON");
      if (Buffer.byteLength(raw) > 5 * 1024 * 1024) return reply(413, { error: "too large" });
      const failure = state.failNext.shift();
      if (failure !== undefined) return reply(failure, { error: "injected" });

      let body: { source: RecordSource; records: WireRecord[] };
      try {
        body = JSON.parse(raw);
      } catch {
        return bad("body is not JSON");
      }
      const { source, records } = body;
      if (!source || source.type !== "db2") return bad(`source.type is ${source?.type}, not db2`);
      for (const f of ["database", "schema", "table"] as const) {
        if (typeof source[f] !== "string" || source[f] === "") return bad(`source.${f} missing`);
      }
      // The API's limits (ms-b-auth, IngestConnectorRecordsController): identifiers 1-128 characters, 1-32 key columns.
      for (const f of ["database", "schema", "table"] as const) {
        if (source[f].length > 128) return bad(`source.${f} is longer than 128 characters`);
      }
      if (!Array.isArray(source.keyColumns) || source.keyColumns.length === 0) return bad("source.keyColumns missing");
      if (source.keyColumns.length > 32) return bad("source.keyColumns has more than 32 entries");
      if (source.keyColumns.some((c) => typeof c !== "string" || c.length < 1 || c.length > 128)) return bad("source.keyColumns entry is not 1-128 characters");
      if (!Array.isArray(records) || records.length < 1 || records.length > 100) {
        return bad(`${Array.isArray(records) ? records.length : "no"} records, must be 1-100`);
      }
      for (const r of records) {
        // The API's per-record rules (IngestConnectorRecords.findInvalid): a key of 1-4096 characters without a NUL, and no NUL in a value.
        if (typeof r.key !== "string" || r.key === "") return bad("record without a key");
        if (r.key.length > 4096) return bad("key is longer than 4096 characters");
        if (r.key.includes("\u0000")) return bad("key contains a NUL character");
        if (typeof r.scn !== "string" || r.scn.length > 40) return bad(`bad scn ${JSON.stringify(r.scn)}`);
        if (r.operation === "upsert") {
          if (typeof r.hash !== "string" || !r.hash.startsWith("sha256:")) return bad("upsert without a sha256 hash");
          if (typeof r.data !== "object" || r.data === null || Array.isArray(r.data)) return bad("upsert without data");
          for (const [k, v] of Object.entries(r.data)) {
            if (v !== null && typeof v === "object") return bad(`data.${k} is not a flat value`);
            if (typeof v === "string" && v.includes("\u0000")) return bad(`data.${k} contains a NUL character`);
          }
        } else if (r.operation === "delete") {
          if ("data" in r || "hash" in r) return bad("delete carries data or hash");
        } else return bad(`unknown operation ${(r as { operation: string }).operation}`);
      }

      // All or nothing.
      if (records.some((r) => state.reject.has(r.key))) {
        state.calls.push({ apiKey, body, results: [], httpStatus: 400 });
        return reply(400, { error: "record refused" });
      }
      const results = records.map((r) => {
        const id = `${apiKey}\u0000${r.key}`;
        const cur = state.records.get(id);
        if (r.operation === "delete") {
          if (!cur || cur.deleted) return { key: r.key, status: "not_found" };
          cur.deleted = true;
          return { key: r.key, status: "deleted" };
        }
        if (!cur) {
          state.records.set(id, { hash: r.hash, deleted: false, versions: 1 });
          return { key: r.key, status: "created" };
        }
        if (cur.hash === r.hash && !cur.deleted) return { key: r.key, status: "unchanged" };
        state.records.set(id, { hash: r.hash, deleted: false, versions: cur.versions + 1 });
        return { key: r.key, status: "versioned" };
      });
      state.calls.push({ apiKey, body, results, httpStatus: 200 });
      reply(200, { results });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return state;
}
