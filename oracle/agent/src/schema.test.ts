import {
  isReservedName,
  buildScanPlan,
  hashData,
  keyBinds,
  keyFromText,
  keySql,
  oversizedValue,
  parseLobLocatorKey,
  normalizeCommitTime,
  rowIdSql,
  toRecord,
  TableMeta,
} from "./schema";

const T = { schema: "HR", table: "EMPLOYEES", apiKey: "k" };

function meta(columns: Array<[string, string]>, primaryKey: string[] = ["ID"]): TableMeta {
  return { columns: columns.map(([name, dataType]) => ({ name, dataType })), primaryKey };
}

describe("buildScanPlan", () => {
  it("renders every supported type as locale-independent text", () => {
    const plan = buildScanPlan(
      T,
      meta([
        ["ID", "NUMBER"],
        ["F", "FLOAT"],
        ["BD", "BINARY_DOUBLE"],
        ["NAME", "VARCHAR2"],
        ["NOTES", "CLOB"],
        ["D", "DATE"],
        ["TS", "TIMESTAMP(6)"],
        ["TSTZ", "TIMESTAMP(6) WITH TIME ZONE"],
        ["TSLTZ", "TIMESTAMP(3) WITH LOCAL TIME ZONE"],
        ["IV", "INTERVAL DAY(2) TO SECOND(6)"],
        ["R", "RAW"],
        ["RID", "ROWID"],
        ["PHOTO", "BLOB"],
      ]),
    );
    expect(plan.sql).toBe(
      `SELECT TO_CHAR(t.ORA_ROWSCN), ` +
        `TO_CHAR(t."ID", 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,'''), ` +
        `TO_CHAR(t."F", 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,'''), ` +
        `TO_CHAR(t."BD", 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,'''), ` +
        `t."NAME", ` +
        `t."NOTES", ` +
        `LTRIM(TO_CHAR(t."D", 'SYYYY-MM-DD"T"HH24:MI:SS')), ` +
        `LTRIM(TO_CHAR(t."TS", 'SYYYY-MM-DD"T"HH24:MI:SS.FF9')), ` +
        `LTRIM(TO_CHAR(t."TSTZ", 'SYYYY-MM-DD"T"HH24:MI:SS.FF9TZH:TZM')), ` +
        `CASE WHEN t."TSLTZ" IS NOT NULL THEN LTRIM(TO_CHAR(SYS_EXTRACT_UTC(t."TSLTZ"), 'SYYYY-MM-DD"T"HH24:MI:SS.FF9')) || 'Z' END, ` +
        `TO_CHAR(t."IV"), ` +
        `RAWTOHEX(t."R"), ` +
        `ROWIDTOCHAR(t."RID"), ` +
        `t."PHOTO" ` +
        `FROM "HR"."EMPLOYEES" t WHERE t.ORA_ROWSCN > TO_NUMBER(:scn)`,
    );
    expect(plan.keyColumns).toEqual(["ID"]);
    expect(plan.skipped).toEqual([]);
  });

  it("skips unsupported types and honours excludeColumns", () => {
    const plan = buildScanPlan(
      { ...T, excludeColumns: ["SSN"] },
      meta([
        ["ID", "NUMBER"],
        ["SSN", "VARCHAR2"],
        ["DOC", "XMLTYPE"],
        ["OLD", "LONG"],
      ]),
    );
    expect(plan.columns).toEqual([{ name: "ID", kind: "number", dataType: "NUMBER" }]);
    expect(plan.skipped.map((c) => c.name)).toEqual(["DOC", "OLD"]);
    expect(plan.skipped.every((c) => c.reason === "unsupported_type")).toBe(true);
    expect(plan.sql).not.toContain("SSN");
  });

  it("prefers configured keyColumns over the primary key", () => {
    const plan = buildScanPlan(
      { ...T, keyColumns: ["A", "B"] },
      meta(
        [
          ["A", "VARCHAR2"],
          ["B", "NUMBER"],
        ],
        [],
      ),
    );
    expect(plan.keyColumns).toEqual(["A", "B"]);
  });

  it.each([
    [T, meta([]), "table not found or not readable"],
    [T, meta([["A", "NUMBER"]], []), "no PRIMARY KEY constraint found"],
    [{ ...T, excludeColumns: ["NOPE"] }, meta([["ID", "NUMBER"]]), 'unknown column "NOPE"'],
    [{ ...T, keyColumns: ["NOPE"] }, meta([["ID", "NUMBER"]]), 'key column "NOPE" does not exist'],
    [{ ...T, excludeColumns: ["ID"] }, meta([["ID", "NUMBER"]]), "cannot be excluded"],
    [{ ...T, keyColumns: ["C"] }, meta([["C", "CLOB"]]), "unsupported type CLOB"],
    [{ ...T, keyColumns: ["X"] }, meta([["X", "XMLTYPE"]]), "unsupported type XMLTYPE"],
  ])("rejects an unusable table definition (%#)", (table, m, message) => {
    expect(() => buildScanPlan(table, m)).toThrow(message);
  });
});

describe("toRecord", () => {
  const plan = buildScanPlan(
    T,
    meta([
      ["ID", "NUMBER"],
      ["N", "NUMBER"],
      ["NAME", "VARCHAR2"],
      ["PHOTO", "BLOB"],
    ]),
  );

  it("converts cells and uses the single key column as the key", () => {
    const rec = toRecord(plan, ["1763786", "42", ".5", "Ana", Buffer.from([0, 255, 16])]);
    expect(rec).toEqual({
      operation: "upsert",
      key: "42",
      scn: "1763786",
      hash: hashData({ ID: 42, N: 0.5, NAME: "Ana", PHOTO: "AP8Q" }),
      data: { ID: 42, N: 0.5, NAME: "Ana", PHOTO: "AP8Q" },
    });
  });

  it.each([
    ["-.25", -0.25],
    ["0", 0],
    ["-17", -17],
    ["1234.5", 1234.5],
    // Beyond what a double represents exactly: kept as text, never rounded.
    ["12345678901234567890123456789012345678", "12345678901234567890123456789012345678"],
    ["0.1234567890123456789", "0.1234567890123456789"],
    [".1234567890123456789", "0.1234567890123456789"],
    ["1.0E+125", "1.0E+125"],
    ["Nan", "Nan"],
    ["Inf", "Inf"],
  ])("number %s becomes %p", (text, expected) => {
    expect(toRecord(plan, ["1", "1", text, null, null]).data.N).toBe(expected);
  });

  it("maps NULL to null", () => {
    expect(toRecord(plan, ["1", "1", null, null, null]).data).toEqual({
      ID: 1,
      N: null,
      NAME: null,
      PHOTO: null,
    });
  });

  it("encodes composite and NULL keys as a JSON array", () => {
    const composite = buildScanPlan(
      { ...T, keyColumns: ["A", "B"] },
      meta([
        ["A", "VARCHAR2"],
        ["B", "NUMBER"],
      ]),
    );
    expect(toRecord(composite, ["1", "A-1", "2"]).key).toBe('["A-1",2]');
    expect(toRecord(composite, ["1", "A", "1-2"]).key).toBe('["A","1-2"]');

    const single = buildScanPlan({ ...T, keyColumns: ["A"] }, meta([["A", "VARCHAR2"]]));
    expect(toRecord(single, ["1", null]).key).toBe("[null]");
  });
});

describe("hashData", () => {
  it("does not depend on column order", () => {
    expect(hashData({ A: 1, B: "x" })).toBe(hashData({ B: "x", A: 1 }));
  });

  it("distinguishes values, types and NULL", () => {
    const inputs: Array<Record<string, string | number | null>> = [
      { A: 1 },
      { A: "1" },
      { A: null },
      { A: 2 },
      { B: 1 },
    ];
    const hashes = inputs.map((d) => hashData(d));
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(hashes[0]).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("limits of the ROOTKey API", () => {
  it("refuses a table with more than 100 columns, and accepts it once columns are excluded", () => {
    const columns = Array.from({ length: 101 }, (_, i): [string, string] => [`C${i}`, "NUMBER"]);
    expect(() => buildScanPlan({ ...T, keyColumns: ["C0"] }, meta(columns))).toThrow(
      "101 columns, but a ROOTKey record holds at most 100",
    );
    const plan = buildScanPlan({ ...T, keyColumns: ["C0"], excludeColumns: ["C100"] }, meta(columns));
    expect(plan.columns).toHaveLength(100);
  });

  it("leaves out the columns whose name the API reserves, with the API's own case rule", () => {
    const reserved = ["__INTERNAL", "__proto__", "constructor_id", "prototype", "eval", "Function", "setTimeout", "setInterval"];
    const allowed = ["CONSTRUCTOR", "CONSTRUCTOR_NAME", "PROTOTYPE", "EVAL", "FUNCTION", "_X", "X__"];
    const plan = buildScanPlan(
      T,
      meta([["ID", "NUMBER"], ...[...reserved, ...allowed].map((n): [string, string] => [n, "NUMBER"])]),
    );
    expect(plan.skipped).toEqual(reserved.map((name) => ({ name, dataType: "NUMBER", reason: "reserved_name" })));
    expect(plan.columns.map((c) => c.name)).toEqual(["ID", ...allowed]);
    for (const name of reserved) expect(plan.selectSql).not.toContain(`"${name}"`);
    expect(reserved.every(isReservedName)).toBe(true);
    expect(allowed.some(isReservedName)).toBe(false);
  });

  it("does not count reserved columns against the 100-column limit", () => {
    const columns: Array<[string, string]> = Array.from({ length: 100 }, (_, i) => [`C${i}`, "NUMBER"]);
    const plan = buildScanPlan({ ...T, keyColumns: ["C0"] }, meta([...columns, ["__V", "NUMBER"]]));
    expect(plan.columns).toHaveLength(100);
  });

  it("refuses a key column whose name the API reserves", () => {
    expect(() =>
      buildScanPlan({ ...T, keyColumns: ["constructor_id"] }, meta([["constructor_id", "NUMBER"], ["N", "NUMBER"]])),
    ).toThrow('HR.EMPLOYEES: key column "constructor_id" has a name the ROOTKey API reserves and cannot be sent');
    expect(() => buildScanPlan(T, { columns: [{ name: "__ID", dataType: "NUMBER" }], primaryKey: ["__ID"] })).toThrow(
      "reserves",
    );
  });

  it("finds a value above 65,536 bytes, counted in UTF-8", () => {
    const plan = buildScanPlan(
      T,
      meta([
        ["ID", "NUMBER"],
        ["NAME", "VARCHAR2"],
      ]),
    );
    const record = (name: string) => toRecord(plan, ["1", "1", name]);
    expect(oversizedValue(record("x".repeat(65_536)))).toBeUndefined();
    expect(oversizedValue(record("x".repeat(65_537)))).toBe("NAME");
    expect(oversizedValue(record("é".repeat(32_769)))).toBe("NAME");
  });
});

describe("reading rows by ROWID", () => {
  it("restricts the planned SELECT to the given rows", () => {
    const plan = buildScanPlan(T, meta([["ID", "VARCHAR2"]]));
    expect(rowIdSql(plan, 2)).toBe(
      `SELECT TO_CHAR(t.ORA_ROWSCN), t."ID" FROM "HR"."EMPLOYEES" t ` +
        `WHERE t.ROWID IN (CHARTOROWID(:r0), CHARTOROWID(:r1))`,
    );
  });
});

describe("source commit time", () => {
  it("can read the ROWID of every row back, as the last column", () => {
    const plan = buildScanPlan(T, meta([["ID", "VARCHAR2"]]));
    expect(rowIdSql(plan, 1, true)).toBe(
      `SELECT TO_CHAR(t.ORA_ROWSCN), t."ID", ROWIDTOCHAR(t.ROWID) FROM "HR"."EMPLOYEES" t ` +
        `WHERE t.ROWID IN (CHARTOROWID(:r0))`,
    );
    // Without the flag, exactly the statement it always was.
    expect(rowIdSql(plan, 1, false)).toBe(rowIdSql(plan, 1));
    expect(plan.sql).not.toContain("ROWID");
  });

  it("normalizes a commit time to ISO 8601 UTC with milliseconds, or drops it", () => {
    expect(normalizeCommitTime("2026-03-05T10:20:30Z")).toBe("2026-03-05T10:20:30.000Z");
    expect(normalizeCommitTime("2026-03-05T11:20:30+01:00")).toBe("2026-03-05T10:20:30.000Z");
    expect(normalizeCommitTime("")).toBeUndefined();
    expect(normalizeCommitTime(null)).toBeUndefined();
    expect(normalizeCommitTime(undefined)).toBeUndefined();
    expect(normalizeCommitTime("0001-01-01T00:00:00Z")).toBeUndefined();
    expect(normalizeCommitTime("soon")).toBeUndefined();
  });

  it("is no part of what toRecord builds or hashes", () => {
    const plan = buildScanPlan(T, meta([["ID", "VARCHAR2"]]));
    const record = toRecord(plan, ["100", "a"]);
    expect(Object.keys(record)).toEqual(["operation", "key", "hash", "scn", "data"]);
  });
});

describe("keys and count of a table", () => {
  it("reads only the key columns, rendered as the full read renders them, and counts the rows", () => {
    const plan = buildScanPlan(
      { ...T, keyColumns: ["B", "A"] },
      meta([
        ["A", "VARCHAR2"],
        ["B", "NUMBER"],
        ["X", "CLOB"],
      ]),
    );
    const from = 'FROM "HR"."EMPLOYEES" t';
    expect(plan.countSql).toBe(`SELECT COUNT(*) ${from}`);
    // The same expressions the full read uses for these columns, in key order.
    const number = `TO_CHAR(t."B", 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,''')`;
    expect(plan.selectSql).toContain(number);
    expect(plan.keysSql).toBe(`SELECT ${number}, t."A" ${from}`);
    expect(plan.keysSql).not.toContain("ORA_ROWSCN");
    expect(plan.keysSql).not.toContain('"X"');
    // And a row of it becomes the key the full read produces.
    expect(keyFromText(plan, ["1", "A-1"])).toBe(toRecord(plan, ["9", "A-1", "1", "x"]).key);
  });
});

describe("keyFromText", () => {
  it("builds the same key as toRecord from the key columns alone", () => {
    const plan = buildScanPlan(
      { ...T, keyColumns: ["B", "A"] },
      meta([
        ["A", "VARCHAR2"],
        ["B", "NUMBER"],
        ["X", "VARCHAR2"],
      ]),
    );
    expect(keyFromText(plan, [".5", "A-1"])).toBe(toRecord(plan, ["1", "A-1", ".5", "x"]).key);
    expect(keyFromText(plan, [".5", "A-1"])).toBe('[0.5,"A-1"]');

    const single = buildScanPlan(
      T,
      meta([
        ["ID", "NUMBER"],
        ["X", "VARCHAR2"],
      ]),
    );
    expect(keyFromText(single, ["12345678901234567890"])).toBe("12345678901234567890");
    expect(keyFromText(single, ["42"])).toBe(toRecord(single, ["1", "42", "x"]).key);
  });
});

describe("lookups by key", () => {
  const docs = buildScanPlan(
    { schema: "HR", table: "DOCS", apiKey: "k" },
    {
      columns: [
        { name: "DAY", dataType: "DATE" },
        { name: "CODE", dataType: "CHAR" },
        { name: "N", dataType: "NUMBER" },
        { name: "TAG", dataType: "VARCHAR2" },
        { name: "BODY", dataType: "CLOB" },
      ],
      primaryKey: ["DAY", "CODE", "N", "TAG"],
    },
  );
  const redo = (where: string): string =>
    `DECLARE \n loc_c CLOB; \n buf_c VARCHAR2(6156); \nBEGIN\n select "BODY" into loc_c from "HR"."DOCS"${where} for update;\n`;

  it("reads the key from the WHERE clause of a LOB locator selection", () => {
    // Text taken from V$LOGMNR_CONTENTS.SQL_REDO of a real database.
    const where =
      ` where "DAY" = TO_DATE(' 2024-02-29T00:00:00', 'SYYYY-MM-DD"T"HH24:MI:SS') and "CODE" = 'AB  ' ` +
      `and "N" = '.5' and "TAG" = 'it''s "x" and y = ''z'''`;
    expect(parseLobLocatorKey(docs, redo(where))).toEqual([
      "2024-02-29T00:00:00",
      "AB  ",
      ".5",
      `it's "x" and y = 'z'`,
    ]);
    const bc =
      ` where "DAY" = TO_DATE('-0044-03-15T00:00:00', 'SYYYY-MM-DD"T"HH24:MI:SS') and "CODE" = 'ZZZZ' ` +
      `and "N" = '-1234567.25' and "TAG" = 't' and "OTHER" = '3'`;
    expect(parseLobLocatorKey(docs, redo(bc))).toEqual(["-0044-03-15T00:00:00", "ZZZZ", "-1234567.25", "t"]);
  });

  const day = `"DAY" = TO_DATE(' 2024-02-29T00:00:00', 'SYYYY-MM-DD"T"HH24:MI:SS')`;
  it.each([
    ["no WHERE clause (no primary-key supplemental logging)", redo("")],
    ["a key column is missing", redo(` where ${day} and "CODE" = 'AB  '`)],
    [
      "another date format",
      redo(` where "DAY" = TO_DATE('29-FEB-24', 'DD-MON-RR') and "CODE" = 'AB  ' and "N" = '1' and "TAG" = 't'`),
    ],
    ["an unquoted value", redo(` where ${day} and "CODE" = 'AB  ' and "N" = 1 and "TAG" = 't'`)],
    ["a truncated statement", `select "BODY" into loc_c from "HR"."DOCS" where ${day} and "CODE" = 'AB`],
    ["another table", `select "BODY" into loc_c from "HR"."OTHER" where "N" = '1' for update;`],
    ["nothing", null],
  ])("gives up on %s", (_name, sql) => {
    expect(parseLobLocatorKey(docs, sql)).toBeUndefined();
  });

  it("builds a typed predicate and its binds", () => {
    expect(keySql(docs, 2)).toBe(
      `${docs.selectSql} WHERE ` +
        `(t."DAY" = TO_DATE(:k0_0, 'SYYYY-MM-DD"T"HH24:MI:SS') AND t."CODE" = :k0_1 AND ` +
        `t."N" = TO_NUMBER(:k0_2, :f0_2, 'NLS_NUMERIC_CHARACTERS=''.,''') AND t."TAG" = :k0_3) OR ` +
        `(t."DAY" = TO_DATE(:k1_0, 'SYYYY-MM-DD"T"HH24:MI:SS') AND t."CODE" = :k1_1 AND ` +
        `t."N" = TO_NUMBER(:k1_2, :f1_2, 'NLS_NUMERIC_CHARACTERS=''.,''') AND t."TAG" = :k1_3)`,
    );
    expect(keyBinds(docs, ["2024-02-29T00:00:00", "AB  ", "-1234567.25", "t"], 1)).toEqual({
      k1_0: "2024-02-29T00:00:00",
      k1_1: "AB  ",
      k1_2: "-1234567.25",
      f1_2: "9999999D99",
      k1_3: "t",
    });
    expect(keyBinds(docs, ["2024-02-29T00:00:00", "AB  ", ".5", "t"], 0)!.f0_2).toBe("D9");
    expect(keyBinds(docs, ["2024-02-29T00:00:00", "AB  ", "42", "t"], 0)!.f0_2).toBe("99");
  });

  it.each([
    ["an exponent", ["2024-02-29T00:00:00", "AB  ", "1E+40", "t"]],
    ["an empty number", ["2024-02-29T00:00:00", "AB  ", "-", "t"]],
    ["a date in another form", ["29-FEB-24", "AB  ", "1", "t"]],
    ["a missing part", ["2024-02-29T00:00:00", null, "1", "t"]],
  ])("refuses to look up %s", (_name, key) => {
    expect(keyBinds(docs, key, 0)).toBeUndefined();
  });
});
