import { RefusedError } from "./errors";
import { CatalogConnection, isLuwProduct, luw, resolvePlatform, zos } from "./platform";
import type { Cell } from "./schema";

// A catalog connection that answers by the table the query reads.
function catalog(answers: {
  type?: Cell[][];
  columns?: Cell[][];
  selectError?: Error;
}): CatalogConnection & { queries: Array<{ sql: string; params?: string[] }> } {
  const queries: Array<{ sql: string; params?: string[] }> = [];
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql, params });
      if (/FROM (SYSCAT\.TABLES|SYSIBM\.SYSTABLES)/.test(sql)) return answers.type ?? [];
      if (/FROM (SYSCAT\.COLUMNS|SYSIBM\.SYSCOLUMNS)/.test(sql)) return answers.columns ?? [];
      if (/WHERE 1 = 0/.test(sql)) {
        if (answers.selectError) throw answers.selectError;
        return [];
      }
      throw new Error(`unexpected query ${sql}`);
    },
  };
}

const sqlError = (sqlcode: number): Error => Object.assign(new Error(`SQL${-sqlcode}N`), { sqlcode });

describe("Db2 LUW adapter", () => {
  // Rows exactly as SYSCAT.COLUMNS returned them on the tested Db2 LUW 12.1.6 server
  // (CHAR columns come back blank-padded): COLNAME, TYPESCHEMA, TYPENAME, LENGTH,
  // SCALE, CODEPAGE, NULLS, KEYSEQ, ROWCHANGETIMESTAMP.
  const COLUMNS: Cell[][] = [
    ["ACCT_NO", "SYSIBM  ", "CHARACTER", "8", "0", "1208", "N", "2", "N"],
    ["BANK", "SYSIBM  ", "VARCHAR", "4", "0", "1208", "N", "1", "N"],
    ["BALANCE", "SYSIBM  ", "DECIMAL", "15", "2", "0", "Y", null, "N"],
    ["RAW_ID", "SYSIBM  ", "VARCHAR", "16", "0", "0", "Y", null, "N"],
    ["OPENED", "SYSIBM  ", "TIMESTAMP", "10", "6", "0", "N", null, "N"],
    ["RK_CHANGED", "SYSIBM  ", "TIMESTAMP", "10", "6", "0", "N", null, "Y"],
    ["LIMIT_AMT", "BANKUDT ", "MONEY", "8", "2", "0", "Y", null, "N"],
  ];

  it("reads columns, types and the primary key in key order", async () => {
    const conn = catalog({ type: [["T"]], columns: COLUMNS });
    const meta = await luw.describeTable(conn, "APP", "ACCOUNTS");
    expect(meta.objectType).toBe("T");
    expect(meta.primaryKey).toEqual(["BANK", "ACCT_NO"]);
    expect(meta.columns.map((c) => [c.name, c.typeName, c.length, c.scale, c.bitData, c.notNull, c.rowChange])).toEqual([
      ["ACCT_NO", "CHARACTER", 8, 0, false, true, false],
      ["BANK", "VARCHAR", 4, 0, false, true, false],
      ["BALANCE", "DECIMAL", 15, 2, false, false, false],
      ["RAW_ID", "VARCHAR", 16, 0, true, false, false],
      ["OPENED", "TIMESTAMP", 10, 6, false, true, false],
      ["RK_CHANGED", "TIMESTAMP", 10, 6, false, true, true],
      // A user-defined type is never mistaken for a built-in one.
      ["LIMIT_AMT", "BANKUDT.MONEY", 8, 2, false, false, false],
    ]);
    expect(conn.queries[0]).toEqual({
      sql: "SELECT TYPE FROM SYSCAT.TABLES WHERE TABSCHEMA = ? AND TABNAME = ?",
      params: ["APP", "ACCOUNTS"],
    });
    expect(conn.queries[2].sql).toContain("FROM SYSCAT.COLUMNS WHERE TABSCHEMA = ? AND TABNAME = ? ORDER BY COLNO");
  });

  it("returns an empty description for an object that does not exist", async () => {
    expect(await luw.describeTable(catalog({}), "APP", "NOPE")).toEqual({ columns: [], primaryKey: [] });
  });

  it("reports what a view is without reading its columns", async () => {
    const conn = catalog({ type: [["V"]] });
    expect(await luw.describeTable(conn, "APP", "V1")).toEqual({ objectType: "V", columns: [], primaryKey: [] });
    expect(conn.queries).toHaveLength(1);
  });

  it("reports a table the user may not read (SQL0551N) and passes other errors on", async () => {
    const denied = await luw.describeTable(catalog({ type: [["T"]], selectError: sqlError(-551) }), "APP", "T1");
    expect(denied).toMatchObject({ objectType: "T", selectDenied: true, columns: [] });
    await expect(luw.describeTable(catalog({ type: [["T"]], selectError: sqlError(-30081) }), "APP", "T1")).rejects.toThrow("SQL30081N");
  });

  it("offers rowchange", () => {
    expect(luw.rowChange).toBe(true);
    expect(luw.name).toBe("LUW");
  });
});

describe("Db2 for z/OS adapter (fixtures written from IBM's catalog documentation, never run against z/OS)", () => {
  // SYSIBM.SYSCOLUMNS as documented: NAME, COLTYPE, LENGTH, SCALE, NULLS, KEYSEQ, FOREIGNKEY.
  const COLUMNS: Cell[][] = [
    ["ACCT_NO", "CHAR", "8", "0", "N", "2", "S"],
    ["BANK", "VARCHAR", "4", "0", "N", "1", "M"],
    ["BALANCE", "DECIMAL", "15", "2", "Y", "0", " "],
    ["RATE", "FLOAT", "4", "0", "Y", "0", " "],
    ["FX", "FLOAT", "8", "0", "Y", "0", " "],
    ["RAW_ID", "VARCHAR", "16", "0", "Y", "0", "B"],
    ["OPENED", "TIMESTMP", "10", "6", "N", "0", " "],
    ["OPENED_TZ", "TIMESTZ", "10", "6", "Y", "0", " "],
    ["NOTE", "LONGVAR", "100", "0", "Y", "0", "M"],
    ["NAME_G", "VARG", "20", "0", "Y", "0", " "],
    ["MEMO", "CLOB", "1048576", "0", "Y", "0", "M"],
    ["ROWID_COL", "ROWID", "17", "0", "N", "0", " "],
    ["MONEY_COL", "DISTINCT", "8", "2", "Y", "0", " "],
  ];

  it("reads the SYSIBM catalog and maps its type names to the canonical ones", async () => {
    const conn = catalog({ type: [["T"]], columns: COLUMNS });
    const meta = await zos.describeTable(conn, "BANKAPP", "ACCOUNTS");
    expect(meta.objectType).toBe("T");
    expect(meta.primaryKey).toEqual(["BANK", "ACCT_NO"]);
    expect(meta.columns.map((c) => [c.name, c.typeName, c.bitData, c.notNull])).toEqual([
      ["ACCT_NO", "CHARACTER", false, true],
      ["BANK", "VARCHAR", false, true],
      ["BALANCE", "DECIMAL", false, false],
      ["RATE", "REAL", false, false],
      ["FX", "DOUBLE", false, false],
      ["RAW_ID", "VARCHAR", true, false],
      ["OPENED", "TIMESTAMP", false, true],
      ["OPENED_TZ", "TIMESTZ", false, false],
      ["NOTE", "LONG VARCHAR", false, false],
      ["NAME_G", "VARGRAPHIC", false, false],
      ["MEMO", "CLOB", false, false],
      ["ROWID_COL", "ROWID", false, true],
      ["MONEY_COL", "DISTINCT", false, false],
    ]);
    expect(meta.columns.find((c) => c.name === "OPENED")?.scale).toBe(6);
    expect(conn.queries[0]).toEqual({
      sql: "SELECT TYPE FROM SYSIBM.SYSTABLES WHERE CREATOR = ? AND NAME = ?",
      params: ["BANKAPP", "ACCOUNTS"],
    });
    expect(conn.queries[2].sql).toContain("FROM SYSIBM.SYSCOLUMNS WHERE TBCREATOR = ? AND TBNAME = ? ORDER BY COLNO");
    // Nothing a z/OS table has is taken for a row change timestamp.
    expect(meta.columns.some((c) => c.rowChange)).toBe(false);
  });

  it("does not offer rowchange", () => {
    expect(zos.rowChange).toBe(false);
    expect(zos.name).toBe("ZOS");
  });

  it("handles a missing object, a view and a table the user may not read", async () => {
    expect(await zos.describeTable(catalog({}), "A", "B")).toEqual({ columns: [], primaryKey: [] });
    expect(await zos.describeTable(catalog({ type: [["V"]] }), "A", "B")).toMatchObject({ objectType: "V" });
    expect(await zos.describeTable(catalog({ type: [["T"]], selectError: sqlError(-551) }), "A", "B")).toMatchObject({
      selectDenied: true,
    });
  });
});

describe("telling the platforms apart", () => {
  it.each([
    // Seen on the tested server.
    ["DB2/LINUXX8664", true],
    // Other codes IBM documents for Db2 LUW.
    ["DB2/AIX64", true],
    ["DB2/NT64", true],
    ["DB2/LINUXPPC64LE", true],
    ["DB2/LINUXZ64", true],
    [" DB2/LINUXX8664 ", true],
    // Db2 for i and Db2 for z/OS, as IBM documents them.
    ["DB2/400 SQL", false],
    ["DB2", false],
    ["", false],
    ["Oracle", false],
  ])("%j is LUW: %s", (product, expected) => {
    expect(isLuwProduct(product)).toBe(expected);
  });

  describe("DB2_PLATFORM=auto", () => {
    it("selects LUW when the server says so", () => {
      expect(resolvePlatform("auto", "DB2/LINUXX8664")).toEqual({ platform: luw });
    });

    it.each(["DB2", "DB2/400 SQL", "something else", ""])("refuses to start for %j and says what to set", (product) => {
      let err: unknown;
      try {
        resolvePlatform("auto", product);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RefusedError);
      expect((err as Error).message).toContain(`"${product}"`);
      expect((err as Error).message).toContain("DB2_PLATFORM=ZOS");
      expect((err as Error).message).toContain("Db2 for i is not supported");
    });

    it("never selects the z/OS adapter on its own", () => {
      for (const product of ["DB2", "DB2/LINUXX8664", "DB2/400 SQL", "DB2 z/OS"]) {
        let platform: string | undefined;
        try {
          platform = resolvePlatform("auto", product).platform.name;
        } catch {
          platform = undefined;
        }
        expect(platform).not.toBe("ZOS");
      }
    });
  });

  describe("an explicit choice", () => {
    it("ZOS is used when asked for, and warns when the server looks like LUW", () => {
      expect(resolvePlatform("ZOS", "DB2")).toEqual({ platform: zos, warning: undefined });
      expect(resolvePlatform("ZOS", "DB2/LINUXX8664").warning).toContain("looks like Db2 LUW");
    });

    it("LUW is used when asked for, and warns when the server reports something else", () => {
      expect(resolvePlatform("LUW", "DB2/LINUXX8664")).toEqual({ platform: luw, warning: undefined });
      expect(resolvePlatform("LUW", "DB2").warning).toContain('reports its product as "DB2"');
    });
  });
});
