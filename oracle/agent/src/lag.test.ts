import { EVENT_LAG, lagSeconds, lagWarning } from "./lag";

describe("lagSeconds", () => {
  it("adds the pause to the time a cycle took", () => {
    expect(lagSeconds(55_000, 60)).toBe(115);
    expect(lagSeconds(0, 300)).toBe(300);
  });
});

describe("lagWarning", () => {
  const summary = {
    tables: [
      { name: "HR.ORDERS", ms: 380_000 },
      { name: "HR.CONFIG", ms: 1_000 },
      { name: "HR.TINY", ms: 10 },
      { name: "HR.MID", ms: 19_000 },
    ],
  };

  describe("Happy Path", () => {
    it("names the slowest tables, the numbers and what to do, in rowscn mode", () => {
      const text = lagWarning({ captureMode: "rowscn", pollIntervalSeconds: 60 }, 400_000, summary);
      expect(text.startsWith(`${EVENT_LAG}: capture=rowscn cycle_seconds=400 poll_seconds=60 `)).toBe(true);
      expect(text).toContain("worst_case_delay_seconds=460 budget_seconds=300");
      expect(text).toContain("slowest_tables=[HR.ORDERS(seconds=380), HR.MID(seconds=19), HR.CONFIG(seconds=1)]");
      expect(text).not.toContain("HR.TINY");
      expect(text).toContain("CAPTURE_MODE=logminer");
      expect(text).toContain("ARCHIVELOG");
      expect(text).toContain("supplemental logging");
      expect(text).toContain("ORA_ROWSCN cannot be indexed");
    });

    it("points at the redo volume, the database and the API, not at the capture mode, in logminer mode", () => {
      const text = lagWarning({ captureMode: "logminer", pollIntervalSeconds: 60 }, 320_000, { tables: [] });
      expect(text).toContain("capture=logminer cycle_seconds=320 poll_seconds=60 worst_case_delay_seconds=380");
      expect(text).toContain("redo");
      expect(text).not.toContain("CAPTURE_MODE=logminer");
    });
  });

  describe("Edge Cases", () => {
    it("still says what happened when the cycle did not get far enough to report a table", () => {
      const text = lagWarning({ captureMode: "rowscn", pollIntervalSeconds: 60 }, 400_000, { tables: [] });
      expect(text).not.toContain("slowest_tables");
    });
  });
});
