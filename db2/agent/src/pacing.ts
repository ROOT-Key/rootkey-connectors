// SCAN_MAX_ROWS_PER_SECOND: a scan costs the customer CPU on the database
// server (MIPS on z/OS), so the rate at which it reads can be capped.

export interface Pacer {
  // Call after reading `rows` rows; resolves once reading the next page would
  // keep the average rate at or below the cap.
  after(rows: number): Promise<void>;
}

export function sleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A pacer for one read pass. The cap is on the average since the pass
 * started: row number n may not be read before n / maxRowsPerSecond seconds
 * have passed. A slow ROOTKey API therefore never makes the scan "catch up"
 * with a burst above the cap, and a fast one is held to it. `0` is unlimited.
 */
export function createPacer(
  maxRowsPerSecond: number,
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = sleepFor,
): Pacer {
  const start = now();
  let total = 0;
  return {
    async after(rows: number): Promise<void> {
      if (maxRowsPerSecond <= 0) return;
      total += rows;
      const due = start + (total / maxRowsPerSecond) * 1000;
      const wait = due - now();
      if (wait > 0) await sleep(wait);
    },
  };
}
