import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { loadConfig, Config } from "./config";
import { FatalError } from "./errors";
import { Deps, runCycle, runForever } from "./index";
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
    ROOTKEY_API_KEY: "k",
    ORACLE_CONNECT_STRING: "db:1521/ORCLPDB1",
    ORACLE_USER: "u",
    ORACLE_PASSWORD: "p",
    ORACLE_TABLES: "hr.employees,fin.invoices",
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

    expect(post.mock.calls.map(([source]) => [source.database, source.schema, source.table])).toEqual([
      ["ORCLPDB1", "HR", "EMPLOYEES"],
      ["ORCLPDB1", "FIN", "INVOICES"],
    ]);
    expect(db.close).toHaveBeenCalledTimes(1);
    expect(log.log).toHaveBeenCalledWith(
      "Synced HR.EMPLOYEES (full): scanned=1 sent=1 unchanged=0 dead_lettered=0 watermark=100",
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
    expect(post.mock.calls[0][0].database).toBe("erp-prod");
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
    expect(post.mock.calls[0][0].table).toBe("INVOICES");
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
