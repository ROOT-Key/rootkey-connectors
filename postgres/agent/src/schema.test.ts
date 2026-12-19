import {
  buildScanPlan,
  ColumnMeta,
  formatLsn,
  fromLookup,
  hashData,
  isReservedName,
  keyFromText,
  lookupSql,
  lookupVersion,
  oversizedValue,
  COMMIT_TIME_SQL,
  normalizeCommitTime,
  pageCursor,
  pageSql,
  rowCommitTime,
  parseLsn,
  TableMeta,
  toJsonNumber,
  toRecord,
} from "./schema";

const TABLE = { schema: "shop", table: "orders", apiKey: "k" };

export function col(name: string, baseType: string, extra: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
    type: baseType,
    castType: baseType,
    baseType,
    baseSchema: "pg_catalog",
    typtype: "b",
    isArray: false,
    notNull: false,
    ...extra,
  };
}

function meta(columns: ColumnMeta[], extra: Partial<TableMeta> = {}): TableMeta {
  return {
    relkind: "r",
    isPartition: false,
    columns,
    primaryKey: ["id"],
    replicaIdentity: "d",
    replicaIdentityColumns: ["id"],
    inPublication: true,
    ...extra,
  };
}

const ID = col("id", "int8", { notNull: true, type: "bigint", castType: "bigint" });

describe("buildScanPlan", () => {
  it("renders every supported type as canonical text", () => {
    const plan = buildScanPlan(
      TABLE,
      meta([
        ID,
        col("name", "text"),
        col("amount", "numeric", { type: "numeric(12,2)" }),
        col("ok", "bool"),
        col("price", "money"),
        col("at", "timestamptz"),
        col("raw", "bytea"),
        col("doc", "jsonb"),
        col("tags", "text", { isArray: true, type: "text[]" }),
        col("st", "status", { typtype: "e", baseSchema: "shop" }),
        col("r", "int4range", { typtype: "r" }),
        col("mr", "int4multirange", { typtype: "m" }),
        col("ci", "citext", { baseSchema: "public" }),
        col("cis", "citext", { baseSchema: "public", isArray: true }),
      ]),
    );
    expect(plan.columns.map((c) => [c.name, c.kind])).toEqual([
      ["id", "number"],
      ["name", "text"],
      ["amount", "number"],
      ["ok", "boolean"],
      ["price", "number"],
      ["at", "text"],
      ["raw", "text"],
      ["doc", "text"],
      ["tags", "text"],
      ["st", "text"],
      ["r", "text"],
      ["mr", "text"],
      ["ci", "text"],
      ["cis", "text"],
    ]);
    expect(plan.expressions[0]).toBe('(t."id")::text');
    expect(plan.expressions[4]).toBe('(t."price")::numeric::text');
    expect(plan.keyColumns).toEqual(["id"]);
    expect(plan.skipped).toEqual([]);
  });

  it("skips types whose text form is not stable", () => {
    const plan = buildScanPlan(
      TABLE,
      meta([
        ID,
        col("comp", "addr", { typtype: "c", baseSchema: "shop" }),
        col("geom", "geometry", { baseSchema: "public" }),
        col("geoms", "geometry", { baseSchema: "public", isArray: true }),
        col("rc", "regclass"),
        col("monies", "money", { isArray: true }),
        col("rng", "myrange", { typtype: "r", baseSchema: "shop" }),
        col("ranges", "int4range", { typtype: "r", isArray: true }),
        col("pseudo", "anyelement", { typtype: "p" }),
      ]),
    );
    expect(plan.columns.map((c) => c.name)).toEqual(["id"]);
    expect(plan.skipped.map((c) => c.name)).toEqual([
      "comp", "geom", "geoms", "rc", "monies", "rng", "ranges", "pseudo",
    ]);
  });

  it("honours excludeColumns and keyColumns and leaves out names the API reserves", () => {
    const plan = buildScanPlan(
      { ...TABLE, keyColumns: ["a", "b"], excludeColumns: ["secret"] },
      meta(
        [
          col("a", "int4", { notNull: true }),
          col("b", "text", { notNull: true }),
          col("secret", "text"),
          col("__v", "int4"),
          col("constructor_name", "text"),
          col("prototype", "text"),
          col("eval", "text"),
          col("evaluation", "text"),
        ],
        { primaryKey: [] },
      ),
    );
    expect(plan.columns.map((c) => c.name)).toEqual(["a", "b", "evaluation"]);
    expect(plan.expressions).toHaveLength(3);
    expect(plan.keyColumns).toEqual(["a", "b"]);
    expect(plan.reserved).toEqual(["__v", "constructor_name", "prototype", "eval"]);
  });

  it.each(["__proto__", "constructor", "prototype", "eval", "Function", "setTimeout", "setInterval", "__x", "my_constructor_id"])(
    "treats %s as a reserved name",
    (name) => expect(isReservedName(name)).toBe(true),
  );

  it.each(["_x", "Constructor", "function", "evaluate", "id"])("does not treat %s as reserved", (name) =>
    expect(isReservedName(name)).toBe(false),
  );

  it("refuses a key column with a reserved name", () => {
    expect(() =>
      buildScanPlan({ ...TABLE, keyColumns: ["__id"] }, meta([col("__id", "int4", { notNull: true })], { primaryKey: [] })),
    ).toThrow(/key column "__id" has a name the ROOTKey API reserves/);
  });

  it("does not count reserved-name columns towards the 100-column limit", () => {
    const cols = [ID, ...Array.from({ length: 99 }, (_, i) => col(`c${i}`, "text")), col("__extra", "text")];
    expect(buildScanPlan(TABLE, meta(cols)).columns).toHaveLength(100);
  });

  it("changes its fingerprint with the shape of the records", () => {
    const a = buildScanPlan(TABLE, meta([ID, col("v", "text")]));
    const same = buildScanPlan(TABLE, meta([ID, col("v", "text")]));
    const retyped = buildScanPlan(TABLE, meta([ID, col("v", "int4", { type: "integer" })]));
    const added = buildScanPlan(TABLE, meta([ID, col("v", "text"), col("w", "text")]));
    expect(same.fingerprint).toBe(a.fingerprint);
    expect(retyped.fingerprint).not.toBe(a.fingerprint);
    expect(added.fingerprint).not.toBe(a.fingerprint);
  });

  it.each([
    [meta([], { relkind: undefined }), {}, "table not found"],
    [meta([], { selectDenied: true }), {}, "no SELECT privilege"],
    [meta([ID], { relkind: "v" }), {}, "is a view; only tables"],
    [meta([ID], { relkind: "m" }), {}, "is a materialized view"],
    [meta([ID], { relkind: "f" }), {}, "is a foreign table"],
    [meta([ID], { relkind: "x" }), {}, 'of unsupported kind "x"'],
    [meta([ID]), { excludeColumns: ["nope"] }, 'unknown column "nope"'],
    [meta([ID], { primaryKey: [] }), {}, "no PRIMARY KEY constraint found"],
    [meta([ID]), { keyColumns: ["nope"] }, 'key column "nope" does not exist'],
    [meta([ID]), { excludeColumns: ["id"] }, 'key column "id" cannot be excluded'],
    [meta([col("id", "regclass", { notNull: true })]), {}, "has unsupported type regclass"],
    [meta([col("id", "int4")]), {}, 'key column "id" must be NOT NULL'],
    [
      meta([ID, ...Array.from({ length: 100 }, (_, i) => col(`c${i}`, "text"))]),
      {},
      "101 columns, but a ROOTKey record holds at most 100",
    ],
  ])("refuses an unusable table (%#)", (m, extra, message) => {
    expect(() => buildScanPlan({ ...TABLE, ...extra }, m as TableMeta)).toThrow(message);
  });
});

describe("SQL", () => {
  const plan = buildScanPlan(
    { schema: "Sh", table: "It ems", apiKey: "k" },
    meta(
      [
        col("order_id", "int4", { notNull: true, castType: "integer" }),
        col("m", "money", { notNull: true }),
        col("sku", "text"),
      ],
      { primaryKey: ["order_id", "m"] },
    ),
  );

  it("pages by key", () => {
    expect(pageSql(plan, true, 1000)).toBe(
      'SELECT (t."order_id")::text, (t."m")::numeric::text, (t."sku")::text, ' +
        '(t."order_id")::text, (t."m")::text FROM "Sh"."It ems" t ' +
        'ORDER BY t."order_id", t."m" LIMIT 1000',
    );
    expect(pageSql(plan, false, 5)).toContain(
      'WHERE (t."order_id", t."m") > ($1::integer, $2::money) ORDER BY',
    );
    expect(pageCursor(plan, ["1", "2.00", "x", "1", "$2.00"])).toEqual(["1", "$2.00"]);
  });

  it("asks for the commit time only when told to, as the last column", () => {
    // Off: the statement is exactly what it has always been.
    expect(pageSql(plan, true, 10, false)).toBe(pageSql(plan, true, 10));
    expect(pageSql(plan, true, 10)).not.toContain("pg_xact_commit_timestamp");
    const withTime = pageSql(plan, true, 10, true);
    expect(withTime).toContain(
      `(t."order_id")::text, (t."m")::text, ${COMMIT_TIME_SQL} FROM "Sh"."It ems" t ORDER BY`,
    );
    // In UTC and in milliseconds, whatever the session's TimeZone.
    expect(COMMIT_TIME_SQL).toContain("pg_xact_commit_timestamp(t.xmin) AT TIME ZONE 'UTC'");
    expect(COMMIT_TIME_SQL).toContain("MS");
    // The page cursor is still the key, not the time that follows it.
    expect(pageCursor(plan, ["1", "2.00", "x", "1", "$2.00", "2026-01-01T00:00:00.000Z"])).toEqual(["1", "$2.00"]);
  });

  it("reads the commit time of a row, or nothing", () => {
    const row = ["1", "2.00", "x", "1", "$2.00"];
    expect(rowCommitTime(plan, row)).toBeUndefined();
    expect(rowCommitTime(plan, [...row, null])).toBeUndefined();
    expect(rowCommitTime(plan, [...row, "2026-03-05T10:20:30.123Z"])).toBe("2026-03-05T10:20:30.123Z");
    expect(rowCommitTime(plan, [...row, "not a time"])).toBeUndefined();
  });

  it("normalizes a commit time to ISO 8601 UTC with milliseconds", () => {
    expect(normalizeCommitTime("2026-03-05T10:20:30Z")).toBe("2026-03-05T10:20:30.000Z");
    expect(normalizeCommitTime("2026-03-05T11:20:30.5+01:00")).toBe("2026-03-05T10:20:30.500Z");
    expect(normalizeCommitTime("")).toBeUndefined();
    expect(normalizeCommitTime("0001-01-01T00:00:00Z")).toBeUndefined();
    expect(normalizeCommitTime(null)).toBeUndefined();
    expect(normalizeCommitTime(undefined)).toBeUndefined();
  });

  it("looks rows up by key, rendering the requested key canonically", () => {
    expect(lookupSql(plan)).toBe(
      'SELECT (t.tableoid IS NOT NULL)::text, (k.c0)::text, (k.c1)::numeric::text, ' +
        '(t."order_id")::text, (t."m")::numeric::text, (t."sku")::text ' +
        "FROM (SELECT u.ord, u.c0::integer AS c0, u.c1::money AS c1 " +
        "FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS u(c0, c1, ord)) k " +
        'LEFT JOIN "Sh"."It ems" t ON t."order_id" = k.c0 AND t."m" = k.c1 ORDER BY k.ord',
    );
  });

  it("asks for the row's version after its columns, leaving the plain statement as it was", () => {
    const plain = lookupSql(plan);
    expect(lookupSql(plan, { commitTime: false })).toBe(
      plain.replace(`(t."sku")::text FROM`, `(t."sku")::text, (t.xmin)::text FROM`),
    );
    expect(lookupSql(plan, { commitTime: true })).toBe(
      plain.replace(`(t."sku")::text FROM`, `(t."sku")::text, (t.xmin)::text, ${COMMIT_TIME_SQL} FROM`),
    );
  });

  it("reads the version of a looked-up row", () => {
    // found, 2 key cells, 3 columns, then xmin and the time.
    const row = ["true", "1", "2", "a", "b", "c", "4294967295", "2026-03-05T10:20:30.123Z"];
    expect(lookupVersion(plan, row)).toEqual({ xmin: 4294967295, commitTime: "2026-03-05T10:20:30.123Z" });
    expect(lookupVersion(plan, row.slice(0, 7))).toEqual({ xmin: 4294967295, commitTime: undefined });
    expect(lookupVersion(plan, [...row.slice(0, 6), null, null])).toEqual({ xmin: undefined, commitTime: undefined });
    expect(lookupVersion(plan, [...row.slice(0, 6), "not a number", "garbage"])).toEqual({
      xmin: undefined,
      commitTime: undefined,
    });
  });
});

describe("records", () => {
  const plan = buildScanPlan(
    TABLE,
    meta([ID, col("amount", "numeric"), col("ok", "bool"), col("name", "text")]),
  );
  const composite = buildScanPlan(
    { ...TABLE, keyColumns: ["a", "b"] },
    meta([col("a", "int4", { notNull: true }), col("b", "text", { notNull: true })]),
  );

  it("keeps a number only when it round-trips exactly", () => {
    expect(toJsonNumber("42")).toBe(42);
    expect(toJsonNumber("-0.5")).toBe(-0.5);
    expect(toJsonNumber("1e+30")).toBe(1e30);
    expect(toJsonNumber("-0")).toBe("-0");
    expect(toJsonNumber("1234.50")).toBe("1234.50");
    expect(toJsonNumber("9007199254740993")).toBe("9007199254740993");
    expect(toJsonNumber("NaN")).toBe("NaN");
    expect(toJsonNumber("Infinity")).toBe("Infinity");
  });

  it("builds a record from a row", () => {
    const record = toRecord(plan, ["7", "10.5", "true", null, "ignored"], "0/1A");
    expect(record).toEqual({
      operation: "upsert",
      key: "7",
      hash: hashData({ id: 7, amount: 10.5, ok: true, name: null }),
      scn: "0/1A",
      data: { id: 7, amount: 10.5, ok: true, name: null },
    });
    expect(toRecord(plan, ["7", "10.5", "false", null], "0/1A").data.ok).toBe(false);
  });

  it("hashes independently of column order", () => {
    expect(hashData({ a: 1, b: "x" })).toBe(hashData({ b: "x", a: 1 }));
    expect(hashData({ a: 1 })).not.toBe(hashData({ a: "1" }));
    expect(hashData({ a: 1 })).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("encodes composite keys as a JSON array, identically from text", () => {
    const record = toRecord(composite, ["1", "x-1"], "0/1");
    expect(record.key).toBe('[1,"x-1"]');
    expect(keyFromText(composite, ["1", "x-1"])).toBe(record.key);
    expect(keyFromText(plan, ["9007199254740993"])).toBe("9007199254740993");
  });

  it("interprets a lookup row", () => {
    expect(fromLookup(composite, ["true", "1", "x", "1", "x"], "0/2")).toEqual({
      found: true,
      record: toRecord(composite, ["1", "x"], "0/2"),
    });
    expect(fromLookup(composite, ["false", "1", "x", null, null], "0/2")).toEqual({
      found: false,
      key: '[1,"x"]',
    });
  });

  it("finds a value the API would refuse", () => {
    const record = toRecord(plan, ["1", "1", "true", "é".repeat(32_769)], "0/1");
    expect(oversizedValue(record)).toBe("name");
    expect(oversizedValue(toRecord(plan, ["1", "1", "true", "x".repeat(65_536)], "0/1"))).toBeUndefined();
  });
});

describe("WAL positions", () => {
  it("parses and formats", () => {
    expect(parseLsn("0/16B3748")).toBe(0x16b3748n);
    expect(parseLsn("16/B374D848")).toBe((0x16n << 32n) | 0xb374d848n);
    expect(formatLsn(parseLsn("16/B374D848"))).toBe("16/B374D848");
    expect(formatLsn(0n)).toBe("0/0");
    expect(() => parseLsn("nope")).toThrow("invalid WAL position");
  });
});
