import { RefusedError } from "./errors";
import {
  buildScanPlan,
  Cell,
  decodeRow,
  encodeKey,
  hashData,
  isReservedName,
  MAX_COLUMNS,
  normalizeDecimal,
  normalizeDouble,
  normalizeReal,
  oversizedValue,
  pageCursor,
  pageParams,
  pageSql,
  ScanPlan,
  TableMeta,
  toJsonNumber,
  typeLabel,
} from "./schema";
import { column } from "./testkit";

const TABLE = { schema: "APP", table: "ORDERS", apiKey: "k" };

function meta(columns: ReturnType<typeof column>[], primaryKey = ["ID"], extra: Partial<TableMeta> = {}): TableMeta {
  return { objectType: "T", columns, primaryKey, ...extra };
}
const ID = column("ID", "INTEGER", { notNull: true, length: 4 });

function plan(columns: ReturnType<typeof column>[], key = ["ID"], mode: "scan" | "rowchange" = "scan"): ScanPlan {
  return buildScanPlan(TABLE, meta(columns, key), { mode, rowChangeSupported: true });
}

describe("normalizeDecimal", () => {
  it.each([
    [".50", "0.50"],
    ["-.05", "-0.05"],
    [".00", "0.00"],
    ["0.50", "0.50"],
    ["100", "100"],
    ["-1234.500", "-1234.500"],
    ["+1.5", "1.5"],
    ["7.", "7"],
    ["123456789012345678901.1234567890", "123456789012345678901.1234567890"],
    ["0", "0"],
    // Not a plain decimal: untouched.
    ["1.5E+3", "1.5E+3"],
    ["NaN", "NaN"],
    ["Infinity", "Infinity"],
    [".", "."],
    ["", ""],
  ])("%j -> %j", (input, expected) => {
    expect(normalizeDecimal(input)).toBe(expected);
  });
});

describe("normalizeDouble / normalizeReal", () => {
  it.each([
    ["0.10000000000000001", "0.1"],
    ["0.30000000000000004", "0.30000000000000004"],
    ["123456789012345680", "123456789012345680"],
    ["1.0000000000000000E-300", "1e-300"],
    ["0", "0"],
    ["-2.5", "-2.5"],
    ["Infinity", "Infinity"],
    ["NaN", "NaN"],
  ])("DOUBLE %j -> %j", (input, expected) => {
    expect(normalizeDouble(input)).toBe(expected);
  });

  it.each([
    ["1.10000002384185791015625", "1.1"],
    ["3.4028234663852886E+38", "3.4028235e+38"],
    ["1.1754943508222875E-38", "1.1754944e-38"],
    ["0.5", "0.5"],
    ["16777216", "16777216"],
    ["-0.100000001490116119384765625", "-0.1"],
    ["NaN", "NaN"],
  ])("REAL %j -> %j", (input, expected) => {
    expect(normalizeReal(input)).toBe(expected);
    // The shortest text reads back as the same 4-byte value.
    if (Number.isFinite(Number(input))) expect(Math.fround(Number(expected))).toBe(Math.fround(Number(input)));
  });

  it("never returns more than 9 significant digits for a REAL", () => {
    for (const x of [0.1, 1 / 3, 16777217, 1e-10, 123456.789]) {
      const f = Math.fround(x);
      expect(normalizeReal(String(f)).replace(/[^0-9]/g, "").replace(/^0+/, "").length).toBeLessThanOrEqual(10);
    }
  });
});

describe("toJsonNumber", () => {
  it("keeps a number only when it survives the round trip", () => {
    expect(toJsonNumber("1042")).toBe(1042);
    expect(toJsonNumber("-5")).toBe(-5);
    expect(toJsonNumber("0.5")).toBe(0.5);
    expect(toJsonNumber("9223372036854775807")).toBe("9223372036854775807");
    expect(toJsonNumber("9007199254740993")).toBe("9007199254740993");
    expect(toJsonNumber("1234.50")).toBe("1234.50");
    expect(toJsonNumber("0.00")).toBe("0.00");
    expect(toJsonNumber("NaN")).toBe("NaN");
    expect(toJsonNumber("1E+300")).toBe("1E+300");
  });
});

describe("hashing and keys", () => {
  it("hashes name/value pairs in name order, not column order", () => {
    expect(hashData({ b: 1, a: "x" })).toBe(hashData({ a: "x", b: 1 }));
    expect(hashData({ a: 1 })).not.toBe(hashData({ a: "1" }));
    expect(hashData({ a: null })).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("encodes a single key plainly and a composite key as a JSON array", () => {
    expect(encodeKey(["1042"])).toBe("1042");
    expect(encodeKey(["A-1", "2"])).toBe('["A-1","2"]');
    expect(encodeKey(["A", "1-2"])).not.toBe(encodeKey(["A-1", "2"]));
  });

  it("knows the names the API reserves", () => {
    for (const n of ["__v", "constructor", "my_constructor_x", "eval", "Function", "setTimeout"]) {
      expect(isReservedName(n)).toBe(true);
    }
    expect(isReservedName("ORDER_ID")).toBe(false);
  });

  it("finds a value the API would refuse for its size", () => {
    const rec = (v: string) => ({ operation: "upsert" as const, key: "1", hash: "h", scn: "s", data: { A: 1, B: v } });
    expect(oversizedValue(rec("x".repeat(65_536)))).toBeUndefined();
    expect(oversizedValue(rec("x".repeat(65_537)))).toBe("B");
    expect(oversizedValue(rec("é".repeat(32_769)))).toBe("B");
  });
});

describe("the SQL that renders each type", () => {
  const sqlOf = (col: ReturnType<typeof column>): string[] => plan([ID, col]).columns[1].cells;

  it("renders numbers as text inside the database, never through the driver", () => {
    expect(sqlOf(column("N", "BIGINT"))).toEqual(['CAST(t."N" AS VARCHAR(20))']);
    expect(sqlOf(column("N", "SMALLINT"))).toEqual(['CAST(t."N" AS VARCHAR(20))']);
    expect(sqlOf(column("N", "DECIMAL", { length: 12, scale: 2 }))).toEqual(['CAST(t."N" AS VARCHAR(15))']);
    expect(sqlOf(column("N", "DECIMAL", { length: 31, scale: 10 }))).toEqual(['CAST(t."N" AS VARCHAR(34))']);
    expect(sqlOf(column("N", "DECFLOAT", { length: 16 }))).toEqual(['CAST(t."N" AS VARCHAR(50))']);
    expect(sqlOf(column("N", "DOUBLE"))).toEqual(['CAST(CAST(t."N" AS DECFLOAT(34)) AS VARCHAR(60))']);
    expect(sqlOf(column("N", "REAL"))).toEqual(['CAST(CAST(t."N" AS DECFLOAT(34)) AS VARCHAR(60))']);
  });

  it("renders dates and times in one explicit format each", () => {
    expect(sqlOf(column("D", "DATE"))).toEqual(['CHAR(t."D", ISO)']);
    expect(sqlOf(column("D", "TIME"))).toEqual(['CHAR(t."D", JIS)']);
    expect(sqlOf(column("D", "TIMESTAMP", { scale: 6 }))).toEqual([`VARCHAR_FORMAT(t."D", 'YYYY-MM-DD HH24:MI:SS.FF6')`]);
    expect(sqlOf(column("D", "TIMESTAMP", { scale: 12 }))).toEqual([`VARCHAR_FORMAT(t."D", 'YYYY-MM-DD HH24:MI:SS.FF12')`]);
    expect(sqlOf(column("D", "TIMESTAMP", { scale: 0 }))).toEqual([`VARCHAR_FORMAT(t."D", 'YYYY-MM-DD HH24:MI:SS')`]);
  });

  it("drops the padding of CHAR and GRAPHIC, and keeps VARCHAR as stored", () => {
    expect(sqlOf(column("S", "CHARACTER", { length: 10 }))[0]).toBe('RTRIM(t."S")');
    expect(sqlOf(column("S", "VARCHAR", { length: 10 }))[0]).toBe('t."S"');
    expect(sqlOf(column("S", "GRAPHIC", { length: 5 }))[0]).toBe('RTRIM(t."S")');
    expect(sqlOf(column("S", "VARGRAPHIC", { length: 5 }))[0]).toBe('t."S"');
  });

  it("asks the database what a character value holds, so that the driver's text can be checked", () => {
    expect(sqlOf(column("S", "VARCHAR", { length: 10 }))).toEqual([
      't."S"',
      'LENGTH(t."S", CODEUNITS32)',
      'LENGTH(t."S", OCTETS)',
      `CASE WHEN LOCATE(CAST(X'EFBFBD' AS VARCHAR(3)), t."S") > 0 THEN 1 ELSE 0 END`,
    ]);
    expect(sqlOf(column("S", "CHARACTER", { length: 10 }))[1]).toBe('LENGTH(RTRIM(t."S"), CODEUNITS32)');
    // GRAPHIC is UTF-16 inside the database: no U+FFFD probe.
    expect(sqlOf(column("S", "VARGRAPHIC", { length: 5 }))).toHaveLength(3);
    // LONG VARCHAR / LONG VARGRAPHIC cannot be given to those functions as they are: they are guarded as large objects.
    expect(sqlOf(column("S", "LONG VARCHAR"))).toEqual([
      'CASE WHEN LENGTH(CAST(t."S" AS CLOB(32700)), CODEUNITS32) <= 65536 THEN CAST(t."S" AS CLOB(32700)) END',
      'LENGTH(CAST(t."S" AS CLOB(32700)), CODEUNITS32)',
    ]);
    expect(sqlOf(column("S", "LONG VARGRAPHIC"))[0]).toContain('CAST(t."S" AS DBCLOB(16350))');
  });

  it("guards large objects inside the database and reports their length", () => {
    expect(sqlOf(column("C", "CLOB"))).toEqual([
      'CASE WHEN LENGTH(t."C", CODEUNITS32) <= 65536 THEN t."C" END',
      'LENGTH(t."C", CODEUNITS32)',
    ]);
    expect(sqlOf(column("C", "DBCLOB"))[1]).toBe('LENGTH(t."C", CODEUNITS32)');
    expect(sqlOf(column("B", "BLOB"))).toEqual(['CASE WHEN LENGTH(t."B") <= 32768 THEN t."B" END', 'LENGTH(t."B")']);
    expect(sqlOf(column("B", "VARCHAR", { length: 10, bitData: true }))[1]).toBe('LENGTH(t."B")');
    expect(sqlOf(column("X", "XML"))[0]).toContain("XMLSERIALIZE(t.\"X\" AS CLOB(2G) EXCLUDING XMLDECLARATION)");
  });

  it("renders a boolean", () => {
    expect(sqlOf(column("F", "BOOLEAN"))).toEqual(['CAST(t."F" AS VARCHAR(5))']);
  });

  it("labels types for messages", () => {
    expect(typeLabel(column("A", "DECIMAL", { length: 12, scale: 2 }))).toBe("DECIMAL(12,2)");
    expect(typeLabel(column("A", "TIMESTAMP", { scale: 6 }))).toBe("TIMESTAMP(6)");
    expect(typeLabel(column("A", "VARCHAR", { length: 20, bitData: true }))).toBe("VARCHAR(20) FOR BIT DATA");
    expect(typeLabel(column("A", "BLOB"))).toBe("BLOB");
    expect(typeLabel(column("A", "XML", { bitData: true }))).toBe("XML FOR BIT DATA");
  });
});

describe("planning a table", () => {
  it("refuses a table that is missing, unreadable or not a table", () => {
    const build = (m: TableMeta) => buildScanPlan(TABLE, m, { mode: "scan", rowChangeSupported: true });
    expect(() => build({ columns: [], primaryKey: [] })).toThrow("table not found (check the name; unquoted names are upper-case)");
    expect(() => build({ objectType: "T", selectDenied: true, columns: [], primaryKey: [] })).toThrow("no SELECT privilege");
    expect(() => build({ objectType: "V", columns: [], primaryKey: [] })).toThrow(RefusedError);
    expect(() => build({ objectType: "V", columns: [], primaryKey: [] })).toThrow("is a view");
    expect(() => build({ objectType: "A", columns: [], primaryKey: [] })).toThrow("is an alias");
    expect(() => build({ objectType: "Q", columns: [], primaryKey: [] })).toThrow('unsupported kind "Q"');
  });

  it("refuses a table without a key, naming the table, and accepts keyColumns instead", () => {
    const cols = [column("A", "INTEGER", { notNull: true }), column("B", "VARCHAR", { length: 5 })];
    let err: unknown;
    try {
      buildScanPlan(TABLE, meta(cols, []), { mode: "scan", rowChangeSupported: true });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RefusedError);
    expect((err as Error).message).toContain("APP.ORDERS: no PRIMARY KEY found");
    expect((err as Error).message).toContain("keyColumns");
    const p = buildScanPlan({ ...TABLE, keyColumns: ["A"] }, meta(cols, []), { mode: "scan", rowChangeSupported: true });
    expect(p.keyColumns).toEqual(["A"]);
  });

  describe("key types", () => {
    const allowed: Array<[string, Partial<ReturnType<typeof column>>]> = [
      ["SMALLINT", {}],
      ["INTEGER", {}],
      ["BIGINT", {}],
      ["DECIMAL", { length: 10, scale: 2 }],
      ["CHARACTER", { length: 8 }],
      ["VARCHAR", { length: 30 }],
      ["DATE", {}],
      ["TIME", {}],
      ["TIMESTAMP", { scale: 6 }],
    ];
    it.each(allowed)("accepts %s", (typeName, extra) => {
      const k = column("K", typeName, { notNull: true, ...extra });
      const p = plan([k, column("V", "VARCHAR", { length: 4 })], ["K"]);
      expect(p.keyColumns).toEqual(["K"]);
    });

    const refused: Array<[string, Partial<ReturnType<typeof column>>]> = [
      ["REAL", {}],
      ["DOUBLE", {}],
      ["DECFLOAT", { length: 16 }],
      ["CLOB", {}],
      ["DBCLOB", {}],
      ["BLOB", {}],
      ["XML", {}],
      ["GRAPHIC", { length: 4 }],
      ["VARGRAPHIC", { length: 4 }],
      ["BOOLEAN", {}],
      ["LONG VARCHAR", {}],
      ["VARCHAR", { length: 4, bitData: true }],
      ["CHARACTER", { length: 4, bitData: true }],
      ["MYSCHEMA.MONEY_T", {}],
    ];
    it.each(refused)("refuses %s with a message that lists what is allowed", (typeName, extra) => {
      const k = column("K", typeName, { notNull: true, ...extra });
      let err: unknown;
      try {
        plan([k, column("V", "VARCHAR", { length: 4 })], ["K"]);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RefusedError);
      expect((err as Error).message).toContain('APP.ORDERS: key column "K" has type');
      expect((err as Error).message).toContain("Allowed key types: SMALLINT, INTEGER, BIGINT, DECIMAL, CHAR, VARCHAR, DATE, TIME, TIMESTAMP");
    });

    it("explains why for approximate numbers, large objects and binary strings", () => {
      const why = (c: ReturnType<typeof column>): string => {
        try {
          plan([c, column("V", "VARCHAR", { length: 4 })], [c.name]);
        } catch (e) {
          return (e as Error).message;
        }
        return "";
      };
      expect(why(column("K", "DOUBLE", { notNull: true }))).toContain("approximate numbers have no single text form");
      expect(why(column("K", "CLOB", { notNull: true }))).toContain("large objects");
      expect(why(column("K", "VARCHAR", { notNull: true, bitData: true }))).toContain("FOR BIT DATA");
    });
  });

  it("requires NOT NULL key columns, existing ones, not excluded, not reserved, not a change timestamp", () => {
    const build = (table: Partial<typeof TABLE> & { keyColumns?: string[]; excludeColumns?: string[] }, cols: ReturnType<typeof column>[], pk: string[]) =>
      buildScanPlan({ ...TABLE, ...table }, meta(cols, pk), { mode: "scan", rowChangeSupported: true });
    expect(() => build({ keyColumns: ["A"] }, [column("A", "INTEGER")], [])).toThrow('key column "A" must be NOT NULL');
    expect(() => build({ keyColumns: ["Z"] }, [column("A", "INTEGER", { notNull: true })], [])).toThrow('key column "Z" does not exist');
    expect(() => build({ excludeColumns: ["A"] }, [column("A", "INTEGER", { notNull: true })], ["A"])).toThrow('key column "A" cannot be excluded');
    expect(() => build({}, [column("__id", "INTEGER", { notNull: true })], ["__id"])).toThrow("reserves");
    expect(() =>
      build({}, [column("RCT", "TIMESTAMP", { notNull: true, scale: 6, rowChange: true })], ["RCT"]),
    ).toThrow("ROW CHANGE TIMESTAMP");
    expect(() => build({ excludeColumns: ["NOPE"] }, [ID], ["ID"])).toThrow('excludeColumns names unknown column "NOPE"');
  });

  it("leaves out excluded, reserved-name, unsupported and change-timestamp columns, and says which", () => {
    const p = plan([
      ID,
      column("CARD_NO", "VARCHAR", { length: 16 }),
      column("constructor_name", "VARCHAR", { length: 5 }),
      column("TZ", "TIMESTAMP WITH TIME ZONE"),
      column("OWNER", "MYSCHEMA.MONEY_T"),
      column("RCT", "TIMESTAMP", { scale: 6, rowChange: true, notNull: true }),
      column("NAME", "VARCHAR", { length: 40 }),
    ]);
    expect(p.columns.map((c) => c.name)).toEqual(["ID", "CARD_NO", "NAME"]);
    expect(p.skipped.map((c) => c.name)).toEqual(["TZ", "OWNER"]);
    expect(p.reserved).toEqual(["constructor_name"]);
    expect(p.rowChangeColumns).toEqual(["RCT"]);
    const excluded = buildScanPlan(
      { ...TABLE, excludeColumns: ["CARD_NO"] },
      meta([ID, column("CARD_NO", "VARCHAR", { length: 16 }), column("NAME", "VARCHAR", { length: 40 })]),
      { mode: "scan", rowChangeSupported: true },
    );
    expect(excluded.columns.map((c) => c.name)).toEqual(["ID", "NAME"]);
    expect(excluded.selectList.join(" ")).not.toContain("CARD_NO");
  });

  it("refuses a table with more columns than a record can hold", () => {
    const cols = [ID, ...Array.from({ length: MAX_COLUMNS }, (_, i) => column(`C${i}`, "INTEGER"))];
    expect(() => plan(cols)).toThrow(`${MAX_COLUMNS + 1} columns, but a ROOTKey record holds at most ${MAX_COLUMNS}`);
  });

  it("changes its fingerprint when the shape of the records changes", () => {
    const a = plan([ID, column("V", "VARCHAR", { length: 5 })]);
    expect(plan([ID, column("V", "VARCHAR", { length: 5 })]).fingerprint).toBe(a.fingerprint);
    expect(plan([ID, column("V", "VARCHAR", { length: 6 })]).fingerprint).not.toBe(a.fingerprint);
    expect(plan([ID, column("W", "VARCHAR", { length: 5 })]).fingerprint).not.toBe(a.fingerprint);
  });

  describe("rowchange", () => {
    const RCT = column("RCT", "TIMESTAMP", { scale: 6, rowChange: true, notNull: true });
    it("needs a ROW CHANGE TIMESTAMP column and says how to add one", () => {
      let err: unknown;
      try {
        plan([ID, column("V", "VARCHAR", { length: 5 })], ["ID"], "rowchange");
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RefusedError);
      expect((err as Error).message).toContain("APP.ORDERS: CAPTURE_MODE=rowchange needs a ROW CHANGE TIMESTAMP column and this table has none");
      expect((err as Error).message).toContain("GENERATED ALWAYS FOR EACH ROW ON UPDATE AS ROW CHANGE TIMESTAMP");
    });

    it("plans the incremental read on the column", () => {
      const p = plan([ID, RCT], ["ID"], "rowchange");
      expect(p.rowChange).toEqual({ column: "RCT" });
      expect(plan([ID, RCT], ["ID"], "scan").rowChange).toBeUndefined();
    });

    it("refuses a platform that does not offer it", () => {
      expect(() => buildScanPlan(TABLE, meta([ID, RCT]), { mode: "rowchange", rowChangeSupported: false })).toThrow(
        "not available on this platform",
      );
    });
  });
});

// A CHAR or VARCHAR key goes back to the database as hex of its bytes.
const HEXPARAM = (n: number): string => `CAST(CAST(HEXTORAW(CAST(? AS VARCHAR(${2 * n}))) AS VARCHAR(${n}) FOR BIT DATA) AS VARCHAR(${n}))`;

describe("paging SQL", () => {
  const one = plan([ID, column("V", "VARCHAR", { length: 5 })]);
  const composite = plan(
    [column("A", "VARCHAR", { length: 10, notNull: true }), column("B", "DECIMAL", { length: 9, scale: 2, notNull: true }), column("C", "DATE", { notNull: true }), column("V", "INTEGER")],
    ["A", "B", "C"],
  );

  it("reads the first page without a condition, in key order, at the default isolation", () => {
    expect(pageSql(one, { after: false, since: false, limit: 1000 })).toBe(
      'SELECT CAST(t."ID" AS VARCHAR(20)), t."V", LENGTH(t."V", CODEUNITS32), LENGTH(t."V", OCTETS), ' +
        `CASE WHEN LOCATE(CAST(X'EFBFBD' AS VARCHAR(3)), t."V") > 0 THEN 1 ELSE 0 END, CAST(t."ID" AS VARCHAR(20)) FROM "APP"."ORDERS" t ` +
        'ORDER BY t."ID" FETCH FIRST 1000 ROWS ONLY FOR READ ONLY WITH CS',
    );
  });

  it("continues after the last key with a cast to the exact type", () => {
    expect(pageSql(one, { after: true, since: false, limit: 10 })).toContain('WHERE (t."ID" > CAST(? AS INTEGER))');
  });

  it("spells a composite key out as OR of ANDs, not as a row comparison", () => {
    const sql = pageSql(composite, { after: true, since: false, limit: 10 });
    expect(sql).toContain(
      `WHERE ((t."A" > ${HEXPARAM(10)}) OR (t."A" = ${HEXPARAM(10)} AND t."B" > CAST(? AS DECIMAL(9,2))) OR ` +
        `(t."A" = ${HEXPARAM(10)} AND t."B" = CAST(? AS DECIMAL(9,2)) AND t."C" > CAST(? AS DATE)))`,
    );
    expect(sql).not.toMatch(/\(t\."A", t\."B"/);
    expect(sql).toContain('ORDER BY t."A", t."B", t."C"');
    expect(pageParams(composite, { after: ["x", "1.50", "2026-01-01"], limit: 1 })).toEqual([
      "x",
      "x", "1.50",
      "x", "1.50", "2026-01-01",
    ]);
  });

  it("filters on the change timestamp in rowchange mode", () => {
    const p = plan([ID, column("RCT", "TIMESTAMP", { scale: 6, rowChange: true, notNull: true })], ["ID"], "rowchange");
    const sql = pageSql(p, { after: true, since: true, limit: 5 });
    expect(sql).toContain('WHERE t."RCT" >= CAST(? AS TIMESTAMP(6)) AND (t."ID" > CAST(? AS INTEGER))');
    expect(pageParams(p, { since: "2026-01-01 00:00:00.000000", after: ["7"], limit: 5 })).toEqual(["2026-01-01 00:00:00.000000", "7"]);
    expect(pageParams(p, { since: "2026-01-01 00:00:00.000000", limit: 5 })).toEqual(["2026-01-01 00:00:00.000000"]);
    // A scan-mode plan has no timestamp column to filter on.
    expect(pageSql(one, { after: false, since: true, limit: 5 })).not.toContain("WHERE");
    expect(pageParams(one, { since: "x", limit: 5 })).toEqual([]);
  });

  it("casts a timestamp key to its precision and a character key to its length", () => {
    const p = plan([column("K", "TIMESTAMP", { scale: 12, notNull: true }), column("S", "CHARACTER", { length: 8, notNull: true })], ["K", "S"]);
    const sql = pageSql(p, { after: true, since: false, limit: 5 });
    expect(sql).toContain("CAST(? AS TIMESTAMP(12))");
    expect(sql).toContain(HEXPARAM(8));
    // The cursor of a CHARACTER key is the hex of the stored bytes (padding included), not the driver's text.
    expect(p.selectList.slice(-2)).toEqual([`VARCHAR_FORMAT(t."K", 'YYYY-MM-DD HH24:MI:SS.FF12')`, 'HEX(t."S")']);
  });

  it("takes the cursor from the cells after the columns'", () => {
    const withLob = plan([ID, column("C", "CLOB")]);
    // ID, C value, C length, then the key cursor.
    expect(pageCursor(withLob, ["7", "text", "4", "7"])).toEqual(["7"]);
    // composite: A (text, 3 checks), B, C, V (a number), then the three cursors; A's is its hex.
    expect(pageCursor(composite, ["x", "1", "1", "0", "1.50", "2026-01-01", "5", "7820", "1.50", "2026-01-01"])).toEqual(["7820", "1.50", "2026-01-01"]);
    expect(pageCursor(one, ["1", "a", "1", "1", "0", null] as Cell[])).toEqual(["null"]);
  });
});

// What the planned SELECT returns for a CHAR/VARCHAR value: the text, then what the
// database says about it (characters, bytes, genuine U+FFFD).
const vc = (v: string | null): Cell[] =>
  v === null ? [null, null, null, null] : [v, String(Array.from(v).length), String(Buffer.byteLength(v)), v.includes("\uFFFD") ? "1" : "0"];
const hexOf = (v: string): string => Buffer.from(v).toString("hex").toUpperCase();

describe("decoding a row", () => {
  const rows = (p: ScanPlan, cells: Cell[]) => decodeRow(p, cells, "2026-07-01 12:00:00.000000");

  it("builds the record: typed values, plain key, hash over name/value pairs", () => {
    const p = plan([
      ID,
      column("TOTAL", "DECIMAL", { length: 12, scale: 2 }),
      column("BIG", "BIGINT"),
      column("PAID", "BOOLEAN"),
      column("NAME", "VARCHAR", { length: 20 }),
      column("NOTE", "VARCHAR", { length: 20 }),
    ]);
    const { record, problem } = rows(p, ["1042", ".50", "9223372036854775807", "TRUE", ...vc("Ana Silva"), ...vc(null), "1042"]);
    expect(problem).toBeUndefined();
    expect(record).toMatchObject({
      operation: "upsert",
      key: "1042",
      scn: "2026-07-01 12:00:00.000000",
      data: { ID: 1042, TOTAL: "0.50", BIG: "9223372036854775807", PAID: true, NAME: "Ana Silva", NOTE: null },
    });
    expect(record.hash).toBe(hashData(record.data));
    expect(rows(p, ["1042", "100.00", "1", "FALSE", ...vc("x"), ...vc("y"), "1042"]).record.data.PAID).toBe(false);
  });

  it("spells every DECIMAL spelling Db2 may produce the same way", () => {
    const p = plan([ID, column("D", "DECIMAL", { length: 9, scale: 2 })]);
    const a = rows(p, ["1", ".50", "1"]).record;
    const b = rows(p, ["1", "0.50", "1"]).record;
    expect(a.data.D).toBe("0.50");
    expect(a.hash).toBe(b.hash);
    expect(rows(p, ["1", "-.05", "1"]).record.data.D).toBe(-0.05); // round-trips exactly, so a JSON number
  });

  it("uses the canonical text of a DECIMAL key, not a JSON number", () => {
    const p = plan([column("K", "DECIMAL", { length: 9, scale: 2, notNull: true })], ["K"]);
    expect(rows(p, [".50", ".50"]).record.key).toBe("0.50");
    expect(rows(p, ["100.00", "100.00"]).record.key).toBe("100.00");
  });

  it("spells CHAR and VARCHAR keys without trailing blanks and keeps leading ones", () => {
    const p = plan([column("K", "VARCHAR", { length: 10, notNull: true }), column("V", "INTEGER")], ["K"]);
    const row = (k: string) => rows(p, [...vc(k), "1", hexOf(k)]).record;
    expect(row("abc  ").key).toBe("abc");
    expect(row("abc").key).toBe("abc");
    expect(row(" abc").key).toBe(" abc");
    expect(row("ABC").key).toBe("ABC");
    // The value itself is sent as stored.
    expect(row("abc  ").data.K).toBe("abc  ");
    const c = plan([column("K", "CHARACTER", { length: 10, notNull: true })], ["K"]);
    expect(rows(c, [...vc("abc"), hexOf("abc       ")]).record.key).toBe("abc");
  });

  it("builds a composite key as a JSON array", () => {
    const p = plan([column("A", "VARCHAR", { length: 5, notNull: true }), column("B", "INTEGER", { notNull: true })], ["A", "B"]);
    expect(rows(p, [...vc("A-1"), "2", hexOf("A-1"), "2"]).record.key).toBe('["A-1","2"]');
  });

  it("delivers a large object up to the limit and refuses what is above it, without hashing a wrong value", () => {
    const p = plan([ID, column("C", "CLOB")]);
    const ok = rows(p, ["1", "héllo", "5", "1"]);
    expect(ok.problem).toBeUndefined();
    expect(ok.record.data.C).toBe("héllo");
    expect(rows(p, ["1", null, "0", "1"]).record.data.C).toBeNull();

    const big = rows(p, ["1", null, "70000", "1"]);
    expect(big.problem).toContain('column "C" holds 70000 characters');
    expect(big.record.data.C).toBeNull();

    // A value that does not match the length the database reported (truncated by the
    // driver, or decoded with the wrong code page) is never delivered.
    expect(rows(p, ["1", "h�llo", "6", "1"]).problem).toContain("does not match the length 6");
    expect(rows(p, ["1", Buffer.from("x"), "1", "1"]).problem).toContain("does not match");
    // Counted in code points: an astral character is one.
    expect(rows(p, ["1", "a😀", "2", "1"]).problem).toBeUndefined();
  });

  it("delivers binary data as upper-case hex, with the same checks", () => {
    const p = plan([ID, column("B", "BLOB"), column("F", "VARCHAR", { length: 4, bitData: true })]);
    const r = rows(p, ["1", Buffer.from([0xde, 0xad, 0xbe, 0xef]), "4", Buffer.from([0x41, 0x42]), "2", "1"]);
    expect(r.problem).toBeUndefined();
    expect(r.record.data).toMatchObject({ B: "DEADBEEF", F: "4142" });
    expect(rows(p, ["1", null, "40000", null, "0", "1"]).problem).toContain('column "B" holds 40000 bytes');
    expect(rows(p, ["1", Buffer.from([1]), "4", null, "0", "1"]).problem).toContain("1 bytes read, the database reported 4");
    expect(rows(p, ["1", "text", "4", null, "0", "1"]).problem).toContain("0 bytes read");
    expect(rows(p, ["1", null, "0", null, "0", "1"]).record.data).toMatchObject({ B: null, F: null });
  });

  it("reports only the first problem of a row", () => {
    const p = plan([ID, column("C", "CLOB"), column("D", "CLOB")]);
    expect(rows(p, ["1", null, "70000", null, "80000", "1"]).problem).toContain('column "C"');
  });

  it("reads a text cell that arrived as bytes", () => {
    const p = plan([ID, column("V", "VARCHAR", { length: 5 })]);
    const as = (v: string | Buffer) => ["1", ...[typeof v === "string" ? v : v, ...vc("héllo").slice(1)], "1"];
    expect(rows(p, as(Buffer.from("héllo"))).record.data.V).toBe("héllo");
    expect(rows(p, as(Buffer.from("héllo"))).record.hash).toBe(rows(p, as("héllo")).record.hash);
  });
});

describe("quoting", () => {
  it("writes a double quote inside a name twice", () => {
    const p = plan([ID, column('a"b', "VARCHAR", { length: 5 })]);
    expect(pageSql(p, { after: false, since: false, limit: 1 })).toContain('t."a""b"');
  });
});
