import { createPacer, sleepFor } from "./pacing";

describe("createPacer", () => {
  function clock() {
    const state = { now: 1_000, slept: [] as number[] };
    return {
      state,
      now: () => state.now,
      sleep: async (ms: number) => {
        state.slept.push(ms);
        state.now += ms;
      },
    };
  }

  it("does nothing when unlimited", async () => {
    const c = clock();
    const pacer = createPacer(0, c.now, c.sleep);
    await pacer.after(1_000_000);
    expect(c.state.slept).toEqual([]);
  });

  it("holds the average rate at the cap, by waiting until row n is due", async () => {
    const c = clock();
    const pacer = createPacer(100, c.now, c.sleep);
    await pacer.after(100); // 100 rows at 100/s: due 1 s after the start
    expect(c.state.slept).toEqual([1000]);
    await pacer.after(50); // 150 rows: due at 1.5 s, it is 1 s: wait 500 ms
    expect(c.state.slept).toEqual([1000, 500]);
    expect(c.state.now - 1_000).toBe(1500);
  });

  it("does not wait when the work itself was slower than the cap, and never bursts to catch up", async () => {
    const c = clock();
    const pacer = createPacer(100, c.now, c.sleep);
    c.state.now += 5_000; // 100 rows took 5 s (a slow API)
    await pacer.after(100);
    expect(c.state.slept).toEqual([]);
    // The next 100 rows are only due at 2 s after the start, which is long past: no wait ...
    await pacer.after(100);
    expect(c.state.slept).toEqual([]);
  });

  it("sleeps for real", async () => {
    const started = Date.now();
    await sleepFor(20);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });

  it("uses the system clock and sleep by default", async () => {
    const pacer = createPacer(1000);
    const started = Date.now();
    await pacer.after(30); // 30 rows at 1000/s: 30 ms
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });
});
