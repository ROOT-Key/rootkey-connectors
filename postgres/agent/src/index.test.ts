import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Config } from "./config";
import { FatalError } from "./errors";
import {
  Deps,
  EVENT_CYCLE_FAILED,
  EVENT_FATAL,
  EVENT_LAG,
  EVENT_TABLE_FAILED,
  lagSeconds,
  MAX_LAG_SECONDS,
  runCycle,
  runForever,
} from "./index";
import { StateStore } from "./state";
import { column, FakeApi, FakeDb, fakeDb, FakeSlot, fakeSlot, FakeTable, quietLog, wal } from "./testkit";

const CONNECTION = { host: "h", port: 5432, database: "appdb", user: "u", password: "p" };

function config(extra: Partial<Config> = {}): Config {
  return {
    rootkeyApiUrl: "https://api.rootkey.ai",
    rootkeyRecordsPath: "/api-v1/connectors/records",
    captureMode: "scan",
    postgres: CONNECTION,
    replication: { ...CONNECTION, slot: "rk_slot", publication: "rk_pub" },
    tables: [
      { schema: "shop", table: "a", apiKey: "rk_a" },
      { schema: "shop", table: "b", apiKey: "rk_b" },
    ],
    pollIntervalSeconds: 5,
    fullScanIntervalMinutes: 0,
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    maxDeletePercent: 20,
    sendSourceCommittedAt: false,
    stateDir: "/unused",
    ...extra,
  };
}

let dir: string;
let store: StateStore;
let api: FakeApi;
let db: FakeDb;
let slot: FakeSlot;
let out: ReturnType<typeof quietLog>;

const table = (): FakeTable =>
  new FakeTable([column("id", "int4", { notNull: true }), column("v", "text")], ["id"]);

function deps(extra: Partial<Deps> = {}): Deps {
  return {
    openSource: async () => db,
    openSlot: async () => slot,
    store,
    post: api.post,
    retry: { maxAttempts: 1 },
    log: out.log,
    ...extra,
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-index-"));
  store = new StateStore(dir);
  api = new FakeApi();
  out = quietLog();
  db = fakeDb({ "shop.a": table().put(["1", "x"]), "shop.b": table().put(["1", "y"], ["2", "z"]) });
  slot = fakeSlot();
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("runCycle: source commit time", () => {
  const AT = "2026-03-05T10:20:30.123Z";

  it("sends the time end to end in scan mode when the setting is on, and not when it is off", async () => {
    db.tables["shop.a"].commitTimes.set(JSON.stringify(["1"]), AT);
    await runCycle(config(), deps());
    expect(api.sent().every((r) => !("sourceCommittedAt" in r))).toBe(true);

    // A fresh state directory: the same rows are delivered again, now with the time.
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-index-"));
    store = new StateStore(dir);
    api.calls = [];
    expect(await runCycle(config({ sendSourceCommittedAt: true }), deps())).toBe(true);
    expect(api.calls[0].records[0]).toMatchObject({ operation: "upsert", key: "1", sourceCommittedAt: AT });
    // The other table's rows have no time on the server: the time the agent
    // saw them, so that no operation goes without one.
    expect(api.calls[1].records.every((r) => typeof r.sourceCommittedAt === "string")).toBe(true);
  });

  it("sends the time end to end in logical mode", async () => {
    const cfg = config({ captureMode: "logical", sendSourceCommittedAt: true });
    await runCycle(cfg, deps());
    api.calls = [];
    db.tables["shop.a"].put(["2", "new"]);
    db.tables["shop.a"].xmins.set(JSON.stringify(["2"]), 501);
    slot.commitAt(
      new Date(AT),
      501,
      "0/200",
      wal.relation(1, "shop", "a", ["id", "v"]),
      wal.insert(1, ["2", "new"]),
    );
    expect(await runCycle(cfg, deps())).toBe(true);
    expect(api.sent()).toEqual([expect.objectContaining({ operation: "upsert", key: "2", sourceCommittedAt: AT })]);
  });
});

describe("runCycle (scan mode)", () => {
  it("syncs every table, reports what was sent and closes the connection", async () => {
    expect(await runCycle(config(), deps())).toBe(true);
    expect(out.lines).toEqual([
      "Synced shop.a (full): scanned=1 sent=1 unchanged=0 deleted=0 dead_lettered=0",
      "Synced shop.b (full): scanned=2 sent=2 unchanged=0 deleted=0 dead_lettered=0",
    ]);
    expect(api.calls[0].source.database).toBe("appdb");
    expect(db.closed).toBe(true);

    // A cycle with nothing to deliver is silent.
    out.lines.length = 0;
    expect(await runCycle(config(), deps())).toBe(true);
    expect(out.lines).toEqual([]);
  });

  it("labels the database when asked to", async () => {
    await runCycle(config({ databaseLabel: "prod-eu" }), deps());
    expect(api.calls[0].source.database).toBe("prod-eu");
  });

  it("reports a connection failure and tries again next cycle", async () => {
    const ok = await runCycle(
      config(),
      deps({
        openSource: async () => {
          throw new Error("ECONNREFUSED");
        },
      }),
    );
    expect(ok).toBe(false);
    expect(out.lines).toEqual([
      `${EVENT_CYCLE_FAILED}: reason="cannot connect to PostgreSQL: ECONNREFUSED"`,
    ]);
  });

  it("keeps going after one table fails", async () => {
    delete db.tables["shop.a"];
    expect(await runCycle(config(), deps())).toBe(false);
    expect(out.lines[0]).toContain(`${EVENT_TABLE_FAILED}: table=shop.a reason="shop.a: table not found`);
    expect(api.live("rk_b")).toEqual(["1", "2"]);
  });

  it("stops at a fatal API answer", async () => {
    api.fail = () => new FatalError("401 bad key");
    expect(await runCycle(config(), deps())).toBe(false);
    expect(out.lines).toEqual([`${EVENT_FATAL}: table=shop.a reason="401 bad key"`]);
    expect(api.calls).toHaveLength(1);
  });

  it("reports a failure outside any table, also when it is not an Error", async () => {
    db.databaseName = async () => {
      throw "boom";
    };
    db.close = async () => {
      throw new Error("already closed");
    };
    expect(await runCycle(config(), deps())).toBe(false);
    expect(out.lines).toEqual([`${EVENT_CYCLE_FAILED}: reason="boom"`]);
  });

  it("uses console and the system clock by default", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const d = deps();
    delete d.log;
    expect(await runCycle(config(), d)).toBe(true);
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });
});

describe("runCycle (logical mode)", () => {
  const logical = () => config({ captureMode: "logical" });

  it("runs the capture cycle on both connections and closes them", async () => {
    expect(await runCycle(logical(), deps())).toBe(true);
    expect(out.lines).toEqual([
      "Replication slot rk_slot created at 0/100",
      "Synced shop.a (full): scanned=1 sent=1 unchanged=0 deleted=0 dead_lettered=0",
      "Synced shop.b (full): scanned=2 sent=2 unchanged=0 deleted=0 dead_lettered=0",
    ]);
    expect(db.closed).toBe(true);
    expect(slot.closed).toBe(true);
  });

  it("fails the whole cycle on any error", async () => {
    db.info.walLevel = "replica";
    expect(await runCycle(logical(), deps())).toBe(false);
    expect(out.lines[0]).toContain(`${EVENT_CYCLE_FAILED}: reason="wal_level is "replica"`);
    expect(slot.closed).toBe(true);
  });

  it("marks a fatal API answer as fatal", async () => {
    api.fail = () => new FatalError("410 gone");
    expect(await runCycle(logical(), deps())).toBe(false);
    expect(out.lines).toContain(`${EVENT_FATAL}: reason="410 gone"`);
  });

  it("needs a replication connection", async () => {
    expect(await runCycle(logical(), deps({ openSlot: undefined }))).toBe(false);
    expect(out.lines).toEqual([`${EVENT_CYCLE_FAILED}: reason="no replication connection configured"`]);
  });
});

describe("lag budget", () => {
  it("adds the pause to the time a cycle took", () => {
    expect(lagSeconds(55_000, 60)).toBe(115);
    expect(lagSeconds(0, 300)).toBe(300);
  });

  it("warns when a cycle is so long that a change can wait more than the budget, and stays quiet otherwise", async () => {
    for (const [cycleMs, warns] of [
      [10_000, false],
      [(MAX_LAG_SECONDS - 60) * 1000, false],
      [(MAX_LAG_SECONDS - 60) * 1000 + 1000, true],
    ] as const) {
      const stop = new AbortController();
      let clock = 0;
      const warn = jest.fn();
      const d = deps({
        log: { log: jest.fn(), warn, error: jest.fn() },
        now: () => clock,
        openSource: async () => {
          clock += cycleMs;
          setTimeout(() => stop.abort(), 1);
          return db;
        },
      });
      await runForever(config({ pollIntervalSeconds: 60 }), d, stop.signal);
      expect(warn.mock.calls.some(([m]) => String(m).startsWith(EVENT_LAG))).toBe(warns);
    }
  });
});

describe("runForever", () => {
  it("runs cycles until aborted", async () => {
    const stop = new AbortController();
    let cycles = 0;
    const d = deps({
      openSource: async () => {
        if (++cycles === 3) stop.abort();
        return db;
      },
    });
    await runForever(config({ pollIntervalSeconds: 0.001 }), d, stop.signal);
    expect(cycles).toBe(3);
  });

  it("wakes from the pause when aborted, and does nothing once aborted", async () => {
    const stop = new AbortController();
    const d = deps({
      openSource: async () => {
        setTimeout(() => stop.abort(), 5);
        return db;
      },
    });
    const started = Date.now();
    await runForever(config({ pollIntervalSeconds: 60 }), d, stop.signal);
    expect(Date.now() - started).toBeLessThan(5000);
    await runForever(config(), deps(), stop.signal);
  });
});
