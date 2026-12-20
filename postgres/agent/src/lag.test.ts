import {
  checkScanSizes,
  EVENT_LAG,
  EVENT_TABLES_TOO_LARGE,
  lagSeconds,
  lagWarning,
  MAX_LAG_SECONDS,
  SCAN_ROWS_PER_SECOND,
} from "./lag";
import { fakeDb } from "./testkit";

const TABLES = [
  { schema: "shop", table: "orders", apiKey: "rk_a" },
  { schema: "shop", table: "items", apiKey: "rk_b" },
];

describe("lagSeconds", () => {
  it("adds the pause to the time a cycle took", () => {
    expect(lagSeconds(55_000, 60)).toBe(115);
    expect(lagSeconds(0, 300)).toBe(300);
  });
});

describe("lagWarning", () => {
  const summary = {
    tables: [
      { name: "shop.items", rows: 40_000_000, ms: 380_000 },
      { name: "shop.orders", rows: 1_000, ms: 1_000 },
      { name: "shop.tiny", rows: 5, ms: 10 },
      { name: "shop.mid", rows: 2_000_000, ms: 19_000 },
    ],
  };

  describe("Happy Path", () => {
    it("names the slowest tables, the numbers and what to do, in scan mode", () => {
      const text = lagWarning({ captureMode: "scan", pollIntervalSeconds: 60 }, 400_000, summary);
      expect(text.startsWith(`${EVENT_LAG}: capture=scan cycle_seconds=400 poll_seconds=60 `)).toBe(true);
      expect(text).toContain("worst_case_delay_seconds=460 budget_seconds=300");
      // The three slowest, slowest first.
      expect(text).toContain(
        "slowest_tables=[shop.items(rows=40000000 seconds=380), shop.mid(rows=2000000 seconds=19), shop.orders(rows=1000 seconds=1)]",
      );
      expect(text).not.toContain("shop.tiny");
      expect(text).toContain("CAPTURE_MODE=logical");
      expect(text).toContain("PostgreSQL 13 or later");
      expect(text).toContain("wal_level=logical");
      expect(text).toContain("REPLICATION");
      expect(text).toContain("sql/create-replication-user.sql");
      expect(text).toContain("PostgreSQL 12 or earlier");
    });

    it("points at the writes, the database and the API, not at the capture mode, in logical mode", () => {
      const text = lagWarning({ captureMode: "logical", pollIntervalSeconds: 10 }, 320_000, {
        tables: [{ name: "shop.items", rows: 9_000_000, ms: 0 }],
      });
      expect(text).toContain("capture=logical cycle_seconds=320 poll_seconds=10 worst_case_delay_seconds=330");
      expect(text).toContain("volume of changes");
      expect(text).not.toContain("CAPTURE_MODE=logical");
    });
  });

  describe("Edge Cases", () => {
    it("still says what happened when the cycle did not get far enough to report a table", () => {
      const text = lagWarning({ captureMode: "scan", pollIntervalSeconds: 60 }, 400_000, { tables: [] });
      expect(text).not.toContain("slowest_tables");
      expect(text).toContain("cycle_seconds=400");
    });
  });
});

describe("checkScanSizes", () => {
  const poll = 60;
  const cfg = (over = {}) => ({ captureMode: "scan" as const, pollIntervalSeconds: poll, tables: TABLES, ...over });
  const warnAbout = async (estimates: Record<string, number>, over = {}) => {
    const db = fakeDb({});
    db.estimates = estimates;
    const warn = jest.fn();
    await checkScanSizes(cfg(over), { openSource: async () => db, log: { warn } });
    return { warn, db };
  };
  // The rows at which a cycle plus the pause pass the budget.
  const limit = (MAX_LAG_SECONDS - poll) * SCAN_ROWS_PER_SECOND;

  describe("Happy Path", () => {
    it("warns before the first cycle when the tables are too large, with the sizes and what to do", async () => {
      const { warn } = await warnAbout({ "shop.orders": 30_000_000, "shop.items": 2_000_000 });
      expect(warn).toHaveBeenCalledTimes(1);
      const text = warn.mock.calls[0][0] as string;
      expect(text.startsWith(`${EVENT_TABLES_TOO_LARGE}: estimated_rows=32000000 `)).toBe(true);
      expect(text).toContain("estimated_cycle_seconds=711");
      expect(text).toContain("worst_case_delay_seconds=771");
      expect(text).toContain("largest_tables=[shop.orders(estimated_rows=30000000), shop.items(estimated_rows=2000000)]");
      expect(text).toContain("CAPTURE_MODE=logical");
    });

    it("stays quiet for tables a scan handles well, and closes the connection either way", async () => {
      const { warn, db } = await warnAbout({ "shop.orders": 1_000_000, "shop.items": 5_000_000 });
      expect(warn).not.toHaveBeenCalled();
      expect(db.closed).toBe(true);
    });
  });

  describe("Error Scenarios", () => {
    it("says nothing in logical mode, where the cost follows the changes", async () => {
      const { warn } = await warnAbout({ "shop.orders": 500_000_000 }, { captureMode: "logical" });
      expect(warn).not.toHaveBeenCalled();
    });

    it("says nothing, and does not throw, when the database cannot be reached", async () => {
      const warn = jest.fn();
      await expect(
        checkScanSizes(cfg(), {
          openSource: async () => {
            throw new Error("ECONNREFUSED");
          },
          log: { warn },
        }),
      ).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    });

    it("ignores a table whose estimate cannot be read", async () => {
      const db = fakeDb({});
      db.estimatedRows = async (_schema, table) => {
        if (table === "orders") throw new Error("permission denied");
        return 1_000;
      };
      const warn = jest.fn();
      await checkScanSizes(cfg(), { openSource: async () => db, log: { warn } });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe("Edge Cases", () => {
    it("counts every table together, since a cycle reads them one after the other", async () => {
      const each = Math.floor(limit / 2) + 1000;
      const { warn } = await warnAbout({ "shop.orders": each, "shop.items": each });
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("warns just above the limit and not at it", async () => {
      expect((await warnAbout({ "shop.orders": limit })).warn).not.toHaveBeenCalled();
      expect((await warnAbout({ "shop.orders": limit + SCAN_ROWS_PER_SECOND })).warn).toHaveBeenCalledTimes(1);
    });

    it("counts a table with no estimate as nothing", async () => {
      const { warn } = await warnAbout({});
      expect(warn).not.toHaveBeenCalled();
    });

    it("allows less rows the longer the pause", async () => {
      const { warn } = await warnAbout({ "shop.orders": limit - 1000 }, { pollIntervalSeconds: 280 });
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});
