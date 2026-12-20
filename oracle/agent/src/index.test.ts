import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { loadConfig, Config } from "./config";
import { FatalError } from "./errors";
import { Deps, EVENT_LAG, lagSeconds, MAX_LAG_SECONDS, runCycle, runForever } from "./index";
import type { LogMinerDb } from "./mining";
import type { SourceDb } from "./oracle";
import type { Cell, TableMeta } from "./schema";
import { StateStore } from "./state";

const META: TableMeta = {
  columns: [
    { name: "ID", dataType: "NUMBER" },
    { name: "NAME", dataType: "VARCHAR2" },
  ],
  primaryKey: ["ID"],
};

function fakeDb(overrides: Partial<SourceDb> = {}): SourceDb & { close: jest.Mock } {
  return {
    databaseName: async () => "ORCLPDB1",
    describeTable: async () => META,
    async *scan(): AsyncIterable<Cell[]> {
      yield ["100", "1", "Ana"];
    },
    consistent: async (fn: () => Promise<unknown>) => fn(),
    countRows: async () => 1,
    async *scanKeys(): AsyncIterable<Cell[]> {
      yield ["1"];
    },
    fetchByRowIds: async () => [],
    fetchByKeys: async () => [],
    close: jest.fn(async () => {}),
    ...overrides,
  } as SourceDb & { close: jest.Mock };
}

let dir: string;
let store: StateStore;
let cfg: Config;
let post: jest.Mock;
let log: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };

function deps(db: SourceDb | Error): Deps {
  return {
    openSource: async () => {
      if (db instanceof Error) throw db;
      return db;
    },
    store,
    post,
    retry: { maxAttempts: 1 },
    log,
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-index-"));
  store = new StateStore(dir);
  cfg = loadConfig({
    ORACLE_CONNECT_STRING: "db:1521/ORCLPDB1",
    ORACLE_USER: "u",
    ORACLE_PASSWORD: "p",
    ORACLE_TABLES: JSON.stringify([
      { schema: "HR", table: "EMPLOYEES", apiKey: "rk_hr" },
      { schema: "FIN", table: "INVOICES", apiKey: "rk_fin" },
    ]),
    POLL_INTERVAL_SECONDS: "5",
    STATE_DIR: dir,
  });
  post = jest.fn(async () => {});
  log = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("runCycle", () => {
  it("syncs every table, labels records with the database name and closes the connection", async () => {
    const db = fakeDb();
    expect(await runCycle(cfg, deps(db))).toBe(true);

    expect(post.mock.calls.map(([key, source]) => [key, source.database, source.schema, source.table])).toEqual([
      ["rk_hr", "ORCLPDB1", "HR", "EMPLOYEES"],
      ["rk_fin", "ORCLPDB1", "FIN", "INVOICES"],
    ]);
    expect(db.close).toHaveBeenCalledTimes(1);
    expect(log.log).toHaveBeenCalledWith(
      "Synced HR.EMPLOYEES (full): scanned=1 sent=1 unchanged=0 deleted=0 dead_lettered=0 watermark=100",
    );
  });

  it("stays quiet on an incremental cycle with nothing to send", async () => {
    await runCycle(cfg, deps(fakeDb()));
    log.log.mockClear();
    const empty = fakeDb({ async *scan(): AsyncIterable<Cell[]> {} });
    expect(await runCycle(cfg, deps(empty))).toBe(true);
    expect(log.log).not.toHaveBeenCalled();
  });

  it("uses ORACLE_DATABASE_LABEL instead of asking the database", async () => {
    const databaseName = jest.fn();
    await runCycle({ ...cfg, databaseLabel: "erp-prod" }, deps(fakeDb({ databaseName })));
    expect(databaseName).not.toHaveBeenCalled();
    expect(post.mock.calls[0][1].database).toBe("erp-prod");
  });

  it("reports a failed connection and returns false", async () => {
    expect(await runCycle(cfg, deps(new Error("ORA-12541: no listener")))).toBe(false);
    expect(log.error).toHaveBeenCalledWith(
      'rootkey.oracle.cycle_failed: reason="cannot connect to Oracle: ORA-12541: no listener"',
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("continues with the next table when one fails", async () => {
    const db = fakeDb({
      describeTable: async (schema: string) => {
        if (schema === "HR") throw new Error("ORA-00942: table or view does not exist");
        return META;
      },
    });
    expect(await runCycle(cfg, deps(db))).toBe(false);
    expect(log.error).toHaveBeenCalledWith(
      'rootkey.oracle.table_failed: table=HR.EMPLOYEES reason="ORA-00942: table or view does not exist"',
    );
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1].table).toBe("INVOICES");
    expect(db.close).toHaveBeenCalledTimes(1);
  });

  it("stops the cycle on a FatalError", async () => {
    post.mockRejectedValue(new FatalError("401 invalid API key"));
    const db = fakeDb();
    expect(await runCycle(cfg, deps(db))).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      'rootkey.connector.fatal: table=HR.EMPLOYEES reason="401 invalid API key"',
    );
    expect(db.close).toHaveBeenCalledTimes(1);
  });

  it("reports a failure outside any table and tolerates a failing close", async () => {
    const db = fakeDb({
      databaseName: async () => {
        throw "ORA-03113";
      },
      close: jest.fn(async () => {
        throw new Error("already closed");
      }),
    });
    expect(await runCycle(cfg, deps(db))).toBe(false);
    expect(log.error).toHaveBeenCalledWith('rootkey.oracle.cycle_failed: reason="ORA-03113"');
  });

  it("defaults to the console and the system clock", async () => {
    const spy = jest.spyOn(console, "log").mockImplementation(() => {});
    const before = Date.now();
    await runCycle(cfg, { openSource: async () => fakeDb(), store, post });
    expect(spy).toHaveBeenCalled();
    const state = store.getTable(JSON.stringify(["ORCLPDB1", "HR", "EMPLOYEES"]));
    expect(state.lastFullScanAt).toBeGreaterThanOrEqual(before);
    spy.mockRestore();
  });
});

describe("runCycle in logminer mode", () => {
  function fakeMiner(overrides: Partial<LogMinerDb> = {}): LogMinerDb & { close: jest.Mock } {
    return {
      containerName: async () => "CDB$ROOT",
      prerequisites: async () => ({ logMode: "ARCHIVELOG", supplementalLogMin: "YES" }),
      currentScn: async () => "1000",
      minOpenTransactionScn: async () => undefined,
      logFiles: async () => ({ online: [], archived: [] }),
      async *mine() {},
      close: jest.fn(async () => {}),
      ...overrides,
    } as LogMinerDb & { close: jest.Mock };
  }
  const mining = (db: SourceDb, miner: LogMinerDb | undefined): [Config, Deps] => [
    { ...cfg, captureMode: "logminer" },
    { ...deps(db), openMiner: miner && (async () => miner) },
  ];

  it("snapshots every table through the LogMiner path and closes both connections", async () => {
    const db = fakeDb();
    const miner = fakeMiner();
    expect(await runCycle(...mining(db, miner))).toBe(true);
    expect(post.mock.calls.map(([key]) => key)).toEqual(["rk_hr", "rk_fin"]);
    expect(store.getMining("ORCLPDB1")).toMatchObject({ mineFrom: "1000", commitScn: "1000" });
    expect(log.log).toHaveBeenCalledWith(
      "Synced HR.EMPLOYEES (full): scanned=1 sent=1 unchanged=0 deleted=0 dead_lettered=0 watermark=100",
    );
    expect(db.close).toHaveBeenCalledTimes(1);
    expect(miner.close).toHaveBeenCalledTimes(1);
  });

  // Three cycles: the snapshot, the one that notes the window's end, and the
  // one that mines it and finds a change to row 1 committed at SCN 1005.
  async function mineOneChange(sendSourceCommittedAt: boolean) {
    const sqls: string[] = [];
    const db = fakeDb({
      fetchByRowIds: async (_plan, ids, withRowId) =>
        ids.map((id) => (withRowId ? ["1005", "1", "Ana Maria", id] : ["1005", "1", "Ana Maria"])) as Cell[][],
    });
    let scn = 1000;
    const miner = fakeMiner({
      currentScn: async () => String(scn),
      logFiles: async () => ({
        online: [{ name: "/redo/1.log", thread: 1, sequence: 1, firstChange: "0", nextChange: "18446744073709551615" }],
        archived: [],
      }),
      async *mine(_files, _from, _to, sql) {
        sqls.push(sql);
        const row = ["1005", 3, 0, "AAAB", "HR", "EMPLOYEES", null, null, null];
        yield (sql.includes("COMMIT_TIMESTAMP") ? [...row, "2026-03-05T10:20:30Z"] : row) as never;
      },
    });
    const config: Config = { ...cfg, tables: [cfg.tables[0]], captureMode: "logminer", sendSourceCommittedAt };
    for (let i = 0; i < 3; i++) {
      if (i === 2) post.mockClear();
      expect(await runCycle(config, { ...deps(db), openMiner: async () => miner })).toBe(true);
      scn += 10;
    }
    return { sqls, records: post.mock.calls.flatMap(([, , records]) => records) };
  }

  it("sends the commit time end to end in logminer mode when the setting is on", async () => {
    const { sqls, records } = await mineOneChange(true);
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toContain("COMMIT_TIMESTAMP");
    expect(records).toEqual([
      expect.objectContaining({ operation: "upsert", key: "1", sourceCommittedAt: "2026-03-05T10:20:30.000Z" }),
    ]);
  });

  it("sends nothing new end to end in logminer mode when the setting is off", async () => {
    const { sqls, records } = await mineOneChange(false);
    expect(sqls[0]).not.toContain("COMMIT_TIMESTAMP");
    expect(records).toHaveLength(1);
    expect(records[0]).not.toHaveProperty("sourceCommittedAt");
  });

  it("fails the whole cycle, for every table, when the database is not prepared", async () => {
    const db = fakeDb();
    const miner = fakeMiner({
      prerequisites: async () => ({ logMode: "ARCHIVELOG", supplementalLogMin: "NO" }),
    });
    expect(await runCycle(...mining(db, miner))).toBe(false);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("rootkey.oracle.cycle_failed: reason=\"CAPTURE_MODE=logminer cannot be used"),
    );
    expect(post).not.toHaveBeenCalled();
    expect(miner.close).toHaveBeenCalledTimes(1);
  });

  it("reports a refused connector as fatal", async () => {
    post.mockRejectedValue(new FatalError("410 table deleted"));
    expect(await runCycle(...mining(fakeDb(), fakeMiner()))).toBe(false);
    expect(log.error).toHaveBeenCalledWith('rootkey.connector.fatal: reason="410 table deleted"');
    expect(store.getMining("ORCLPDB1")).toBeUndefined();
  });

  it("reports a missing LogMiner connection", async () => {
    const db = fakeDb();
    expect(await runCycle(...mining(db, undefined))).toBe(false);
    expect(log.error).toHaveBeenCalledWith(
      'rootkey.oracle.cycle_failed: reason="no LogMiner connection configured"',
    );
    expect(db.close).toHaveBeenCalledTimes(1);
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
      const openSource = async () => {
        clock += cycleMs;
        setTimeout(() => stop.abort(), 1);
        return fakeDb();
      };
      await runForever(
        { ...cfg, pollIntervalSeconds: 60 },
        { ...deps(fakeDb()), openSource, now: () => clock, log: { log: jest.fn(), warn, error: jest.fn() } },
        stop.signal,
      );
      expect(warn.mock.calls.some(([m]) => String(m).startsWith(EVENT_LAG))).toBe(warns);
    }
  });
});

describe("runForever", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("polls at the configured interval until aborted", async () => {
    const stop = new AbortController();
    const openSource = jest.fn(async () => fakeDb());
    const done = runForever(cfg, { ...deps(fakeDb()), openSource }, stop.signal);

    await jest.advanceTimersByTimeAsync(0);
    expect(openSource).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(4_999);
    expect(openSource).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(openSource).toHaveBeenCalledTimes(2);

    // Aborting ends the wait immediately rather than after the interval.
    stop.abort();
    await done;
    expect(openSource).toHaveBeenCalledTimes(2);
  });

  it("does not wait at all when aborted during a cycle", async () => {
    const stop = new AbortController();
    const openSource = jest.fn(async () => {
      stop.abort();
      return fakeDb();
    });
    await runForever(cfg, { ...deps(fakeDb()), openSource }, stop.signal);
    expect(openSource).toHaveBeenCalledTimes(1);
  });

  it("does nothing when already aborted", async () => {
    const stop = new AbortController();
    stop.abort();
    const openSource = jest.fn();
    await runForever(cfg, { ...deps(fakeDb()), openSource }, stop.signal);
    expect(openSource).not.toHaveBeenCalled();
  });
});
