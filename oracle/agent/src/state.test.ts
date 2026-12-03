import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";
import { StateStore } from "./state";

let dir: string;
let store: StateStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-state-"));
  store = new StateStore(path.join(dir, "nested", "state"));
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const row = (key: string, hash: string, scn = "1") => ({ key, hash, scn });

describe("StateStore", () => {
  it("returns empty state for an unknown table", () => {
    expect(store.getTable("t")).toEqual({
      watermark: undefined,
      lastFullScanAt: undefined,
      scanGeneration: 0,
    });
    expect(store.getHash("t", "1")).toBeUndefined();
    expect(store.getLive("t", "1")).toBeUndefined();
    expect(store.getMining("db")).toBeUndefined();
  });

  it("stores and overwrites table state", () => {
    store.setTable("t", { watermark: "100", scanGeneration: 1 });
    expect(store.getTable("t")).toEqual({
      watermark: "100",
      lastFullScanAt: undefined,
      scanGeneration: 1,
    });
    const next = {
      watermark: "18446744073709551615",
      lastFullScanAt: 1_700_000_000_000,
      scanGeneration: 2,
    };
    store.setTable("t", next);
    expect(store.getTable("t")).toEqual(next);
  });

  it("stores and overwrites row hashes, per source", () => {
    store.setHashes("t", [row("1", "h1"), row("2", "h2")], 1);
    store.setHashes("t", [row("1", "h1b", "9007199254740993")], 1);
    expect(store.getHash("t", "1")).toBe("h1b");
    // Beyond 2^53: the SCN must come back exact.
    expect(store.getLive("t", "1")).toEqual({ hash: "h1b", scn: 9007199254740993n });
    expect(store.getHash("t", "2")).toBe("h2");
    expect(store.getHash("other", "1")).toBeUndefined();
  });

  it("rolls back the whole batch when one row fails", () => {
    expect(() =>
      store.setHashes("t", [row("1", "h1"), row("2", null as unknown as string)], 1),
    ).toThrow();
    expect(store.getHash("t", "1")).toBeUndefined();
  });

  it("finds the rows a full scan did not read", () => {
    store.setHashes("t", [row("a", "h"), row("b", "h"), row("c", "h"), row("d", "h")], 1);
    store.setHashes("other", [row("z", "h")], 1);
    // Generation 2 reads a (unchanged) and c (changed); b and d are gone.
    store.markSeen("t", ["a"], 2);
    store.setHashes("t", [row("c", "h2")], 2);
    expect(store.countLive("t")).toBe(4);
    expect(store.countUnseen("t", 2)).toBe(2);
    expect(store.listUnseen("t", 2, "", 1)).toEqual(["b"]);
    expect(store.listUnseen("t", 2, "b", 10)).toEqual(["d"]);
    expect(store.listUnseen("t", 2, "d", 10)).toEqual([]);
  });

  it("remembers a delete until the key is sent again", () => {
    store.setHashes("t", [row("a", "h"), row("b", "h")], 1);
    store.markDeleted("t", ["a"]);
    expect(store.getHash("t", "a")).toBeUndefined();
    expect(store.getLive("t", "a")).toBeUndefined();
    expect(store.countLive("t")).toBe(1);
    // A deleted row is not "missing" for the next full scan.
    expect(store.countUnseen("t", 2)).toBe(1);
    expect(store.listUnseen("t", 2, "", 10)).toEqual(["b"]);
    store.setHashes("t", [row("a", "h")], 2);
    expect(store.getHash("t", "a")).toBe("h");
  });

  it("stores the position in the redo stream per database", () => {
    const state = { mineFrom: "5", commitScn: "9", observedScn: "12", observedMineFrom: "11" };
    store.setMining("db", state);
    store.setMining("db2", { ...state, mineFrom: "1" });
    store.setMining("db", { ...state, commitScn: "10" });
    expect(store.getMining("db")).toEqual({ ...state, commitScn: "10" });
    expect(store.getMining("db2")?.mineFrom).toBe("1");
  });

  it("survives a restart", () => {
    store.setTable("t", { watermark: "7", lastFullScanAt: 5, scanGeneration: 3 });
    store.setHashes("t", [row("1", "h1")], 3);
    store.close();
    store = new StateStore(path.join(dir, "nested", "state"));
    expect(store.getTable("t")).toEqual({ watermark: "7", lastFullScanAt: 5, scanGeneration: 3 });
    expect(store.getHash("t", "1")).toBe("h1");
  });

  it("upgrades a state file written before deletes were tracked", () => {
    const old = path.join(dir, "old");
    fs.mkdirSync(old);
    const db = new DatabaseSync(path.join(old, "state.db"));
    db.exec(`
      CREATE TABLE source_tables (
        source TEXT PRIMARY KEY, watermark TEXT, last_full_scan_at INTEGER
      ) WITHOUT ROWID;
      CREATE TABLE row_hashes (
        source TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (source, key)
      ) WITHOUT ROWID;
      INSERT INTO source_tables VALUES ('t', '42', 1000);
      INSERT INTO row_hashes VALUES ('t', '1', 'h1'), ('t', '2', 'h2');
    `);
    db.close();

    const upgraded = new StateStore(old);
    try {
      expect(upgraded.getTable("t")).toEqual({
        watermark: "42",
        lastFullScanAt: 1000,
        scanGeneration: 0,
      });
      // Existing rows are live and count as unseen by the first full scan
      // until it reads them — so a row deleted before the upgrade is found.
      expect(upgraded.getLive("t", "1")).toEqual({ hash: "h1", scn: 0n });
      expect(upgraded.countUnseen("t", 1)).toBe(2);
      upgraded.markDeleted("t", ["2"]);
      expect(upgraded.countLive("t")).toBe(1);
    } finally {
      upgraded.close();
    }
    // Opening it again changes nothing.
    new StateStore(old).close();
  });

  it("appends dead letters as JSON lines readable only by the owner", () => {
    const entry = { timestamp: "t", source: "HR.T", key: "1", operation: "upsert", hash: "h", scn: "9", reason: "r" };
    store.appendDeadLetter(entry);
    store.appendDeadLetter({ ...entry, key: "2" });
    const file = path.join(dir, "nested", "state", "dead-letter.jsonl");
    const lines = fs.readFileSync(file, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([entry, { ...entry, key: "2" }]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
