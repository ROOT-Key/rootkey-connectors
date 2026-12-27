import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Config } from "./config";
import { FatalError, RefusedError } from "./errors";
import {
  Deps,
  EVENT_CYCLE_FAILED,
  EVENT_FATAL,
  EVENT_NO_DELETE_DETECTION,
  EVENT_TABLE_FAILED,
  preflight,
  runCycle,
  runForever,
} from "./index";
import { StateStore } from "./state";
import { column, FakeApi, fakeDb, FakeDb, FakeTable, quietLog } from "./testkit";

let dir: string;
let store: StateStore;
let api: FakeApi;
let out: ReturnType<typeof quietLog>;
let db: FakeDb;

function config(extra: Partial<Config> = {}): Config {
  return {
    rootkeyApiUrl: "https://api.test",
    rootkeyRecordsPath: "/api-v1/connectors/records",
    captureMode: "scan",
    db2: { host: "h", port: 50000, database: "TESTDB", user: "u", password: "p", ssl: false, platform: "auto" },
    tables: [
      { schema: "SHOP", table: "ORDERS", apiKey: "rk_o" },
      { schema: "SHOP", table: "ITEMS", apiKey: "rk_i" },
    ],
    pollIntervalSeconds: 1,
    fullScanIntervalMinutes: 0,
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    maxDeletePercent: 20,
    scanMaxRowsPerSecond: 0,
    stateDir: dir,
    ...extra,
  };
}

const mk = (name: string, n = 2): FakeTable => {
  const t = new FakeTable([column("ID", "INTEGER", { notNull: true }), column("V", "VARCHAR", { length: 9 })], ["ID"]);
  for (let i = 1; i <= n; i++) t.put({ ID: String(i), V: name });
  return t;
};

function deps(extra: Partial<Deps> = {}): Deps {
  return {
    openSource: async () => db,
    store,
    post: api.post,
    retry: { maxAttempts: 1 },
    log: out.log,
    ...extra,
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-idx-"));
  store = new StateStore(dir);
  api = new FakeApi();
  out = quietLog();
  db = fakeDb({ "SHOP.ORDERS": mk("o"), "SHOP.ITEMS": mk("i", 3) });
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("runCycle", () => {
  it("syncs every table with its own key, logs what was delivered, closes the connection", async () => {
    expect(await runCycle(config(), deps())).toBe(true);
    expect(api.calls.map((c) => [c.apiKey, c.source.table, c.records.length])).toEqual([
      ["rk_o", "ORDERS", 2],
      ["rk_i", "ITEMS", 3],
    ]);
    expect(out.lines).toEqual([
      "Synced SHOP.ORDERS (full): scanned=2 sent=2 unchanged=0 deleted=0 dead_lettered=0",
      "Synced SHOP.ITEMS (full): scanned=3 sent=3 unchanged=0 deleted=0 dead_lettered=0",
    ]);
    expect(db.closed).toBe(true);
    // The database name that goes into the source is the label when set.
    api.calls = [];
    db.tables["SHOP.ORDERS"].put({ ID: "9", V: "n" });
    await runCycle(config({ databaseLabel: "prod-bank" }), deps());
    expect(api.calls[0].source.database).toBe("prod-bank");
  });

  it("stays quiet when nothing changed", async () => {
    await runCycle(config(), deps());
    out.lines.length = 0;
    expect(await runCycle(config(), deps())).toBe(true);
    expect(out.lines).toEqual([]);
  });

  it("keeps the other tables going when one fails", async () => {
    delete (db.tables as Record<string, FakeTable | undefined>)["SHOP.ORDERS"];
    db.describeTable = async (schema, table) => {
      if (table === "ORDERS") throw new Error("SQL0204N ORDERS is an undefined name");
      return db.tables[`${schema}.${table}`].meta;
    };
    expect(await runCycle(config(), deps())).toBe(false);
    expect(out.lines.some((l) => l.startsWith(`${EVENT_TABLE_FAILED}: table=SHOP.ORDERS reason="SQL0204N`))).toBe(true);
    expect(api.live("rk_i")).toEqual(["1", "2", "3"]);
  });

  it("stops the cycle on a fatal API error, with the fatal marker", async () => {
    api.fail = () => new FatalError("401 bad key");
    expect(await runCycle(config(), deps())).toBe(false);
    expect(out.lines).toEqual([`${EVENT_FATAL}: table=SHOP.ORDERS reason="401 bad key"`]);
    expect(api.calls).toHaveLength(1);
  });

  it("logs a cycle failure when the database cannot be reached, and tries again next time", async () => {
    let up = false;
    const d = deps({
      openSource: async () => {
        if (!up) throw new Error("SQL30081N communication error");
        return db;
      },
    });
    expect(await runCycle(config(), d)).toBe(false);
    expect(out.lines).toEqual([`${EVENT_CYCLE_FAILED}: reason="cannot connect to Db2: SQL30081N communication error"`]);
    up = true;
    expect(await runCycle(config(), d)).toBe(true);
  });

  it("reports an error outside a table (the database name) as a cycle failure and still closes", async () => {
    db.databaseName = async () => {
      throw new Error("boom");
    };
    db.close = async () => {
      throw new Error("close failed");
    };
    expect(await runCycle(config(), deps())).toBe(false);
    expect(out.lines).toEqual([`${EVENT_CYCLE_FAILED}: reason="boom"`]);

    db.databaseName = async () => {
      throw new FatalError("nope");
    };
    out.lines.length = 0;
    await runCycle(config(), deps());
    expect(out.lines).toEqual([`${EVENT_FATAL}: reason="nope"`]);
  });

  it("logs a non-Error failure as text", async () => {
    db.describeTable = async () => {
      throw "plain string";
    };
    await runCycle(config(), deps());
    expect(out.lines[0]).toContain('reason="plain string"');
  });

  it("uses the console and the system clock when none are given", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const d = deps();
    delete d.log;
    await runCycle(config(), d);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("passes the capture mode, pacing and full-scan interval on", async () => {
    const sleeps: number[] = [];
    const cfg = config({ scanMaxRowsPerSecond: 1, tables: [{ schema: "SHOP", table: "ORDERS", apiKey: "rk_o" }] });
    let t = 0;
    await runCycle(cfg, deps({ now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } }));
    expect(db.requests.map((r) => r.request.limit)).toEqual([1, 1, 1]);
    expect(sleeps).toEqual([1000, 1000]);
  });
});

describe("preflight", () => {
  it("passes for a setup that works, without sending anything", async () => {
    await preflight(config(), deps());
    expect(api.calls).toEqual([]);
    expect(db.closed).toBe(true);
    expect(out.lines).toEqual([]);
  });

  it("refuses a table without a key", async () => {
    db.tables["SHOP.ITEMS"] = new FakeTable([column("ID", "INTEGER", { notNull: true })], []);
    const err = await preflight(config(), deps()).catch((e) => e);
    expect(err).toBeInstanceOf(RefusedError);
    expect(err.message).toContain("SHOP.ITEMS");
    expect(db.closed).toBe(true);
  });

  it("refuses a platform that contradicts the server", async () => {
    const d = deps({
      openSource: async () => {
        throw new RefusedError("DB2_PLATFORM=auto cannot be used: the server reports DB2/400 SQL");
      },
    });
    await expect(preflight(config(), d)).rejects.toThrow(RefusedError);
  });

  it("starts anyway when the database is down, and says so", async () => {
    await preflight(config(), deps({ openSource: async () => { throw new Error("down"); } }));
    expect(out.lines[0]).toContain("will retry every cycle: down");
  });

  it("starts anyway when one table cannot be read yet", async () => {
    db.describeTable = async (s, t) => {
      if (t === "ORDERS") throw new Error("no privilege");
      return db.tables[`${s}.${t}`].meta;
    };
    await preflight(config(), deps());
    expect(out.lines).toEqual([`${EVENT_TABLE_FAILED}: table=SHOP.ORDERS reason="no privilege"`]);
  });

  it("refuses rowchange for a table without a ROW CHANGE TIMESTAMP column", async () => {
    const err = await preflight(config({ captureMode: "rowchange", fullScanIntervalMinutes: 60 }), deps()).catch((e) => e);
    expect(err).toBeInstanceOf(RefusedError);
    expect(err.message).toContain("ROW CHANGE TIMESTAMP");
  });

  it("warns that rowchange without a periodic full scan never finds a delete", async () => {
    for (const t of Object.values(db.tables)) t.meta.columns.push(column("RCT", "TIMESTAMP", { scale: 6, notNull: true, rowChange: true }));
    await preflight(config({ captureMode: "rowchange" }), deps());
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]).toContain(EVENT_NO_DELETE_DETECTION);
    out.lines.length = 0;
    await preflight(config({ captureMode: "rowchange", fullScanIntervalMinutes: 1440 }), deps());
    expect(out.lines).toEqual([]);
  });

  it("uses the console when none is given", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const d = deps({ openSource: async () => { throw new Error("down"); } });
    delete d.log;
    await preflight(config(), d);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("tolerates a failing close", async () => {
    db.close = async () => {
      throw new Error("x");
    };
    await expect(preflight(config(), deps())).resolves.toBeUndefined();
  });
});

describe("runForever", () => {
  it("runs cycles until aborted, waiting the poll interval between them", async () => {
    jest.useFakeTimers();
    try {
      const abort = new AbortController();
      let opened = 0;
      const d = deps({
        openSource: async () => {
          opened++;
          return db;
        },
      });
      const done = runForever(config({ pollIntervalSeconds: 10 }), d, abort.signal);
      await jest.advanceTimersByTimeAsync(0);
      expect(opened).toBe(1);
      await jest.advanceTimersByTimeAsync(9_999);
      expect(opened).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(opened).toBe(2);
      abort.abort();
      await done;
      expect(opened).toBe(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not start when already aborted, and stops promptly when aborted during the wait", async () => {
    const abort = new AbortController();
    abort.abort();
    await runForever(config(), deps(), abort.signal);
    expect(api.calls).toEqual([]);

    const abort2 = new AbortController();
    const started = Date.now();
    const done = runForever(config({ pollIntervalSeconds: 3600 }), deps(), abort2.signal);
    setTimeout(() => abort2.abort(), 50);
    await done;
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
