import { buildScanPlan, hashData, toRecord, TableMeta } from "./schema";

const T = { schema: "HR", table: "EMPLOYEES" };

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
    expect(plan.columns).toEqual([{ name: "ID", kind: "number" }]);
    expect(plan.skipped.map((c) => c.name)).toEqual(["DOC", "OLD"]);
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
