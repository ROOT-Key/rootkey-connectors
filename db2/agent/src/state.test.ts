import * as fs from "fs";
import * as os from "os";
import * as path from "path";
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

describe("StateStore", () => {
  it("returns empty state for an unknown table", () => {
    expect(store.getTable("t")).toEqual({
      lastFullScanAt: undefined,
      scanGeneration: 0,
      fingerprint: undefined,
      deletesHeld: undefined,
      watermark: undefined,
    });
    expect(store.getHash("t", "1")).toBeUndefined();
    expect(store.countLive("t")).toBe(0);
  });

  it("round-trips table state and can ask for a new full scan", () => {
    const state = {
      lastFullScanAt: 123,
      scanGeneration: 4,
      fingerprint: "f",
      deletesHeld: 20,
      watermark: "2026-07-01 12:30:00.123456",
    };
    store.setTable("t", state);
    expect(store.getTable("t")).toEqual(state);
    store.requireFullScan("t");
    expect(store.getTable("t")).toEqual({ ...state, lastFullScanAt: undefined });
    store.requireFullScan("unknown");
    expect(store.getTable("unknown").scanGeneration).toBe(0);
  });

  it("stores hashes per source and forgets deleted rows", () => {
    store.setHashes("t", [{ key: "1", hash: "a" }, { key: "2", hash: "b" }], 1);
    store.setHashes("u", [{ key: "1", hash: "z" }], 1);
    expect(store.getHash("t", "1")).toBe("a");
    expect(store.getHash("u", "1")).toBe("z");
    store.markDeleted("t", ["1"]);
    expect(store.getHash("t", "1")).toBeUndefined();
    expect(store.countLive("t")).toBe(1);
    // Re-inserted: live again.
    store.setHashes("t", [{ key: "1", hash: "c" }], 1);
    expect(store.getHash("t", "1")).toBe("c");
  });

  it("finds the rows a scan generation did not see, in pages", () => {
    store.setHashes("t", ["a", "b", "c", "d"].map((key) => ({ key, hash: "h" })), 1);
    store.markSeen("t", ["b"], 2);
    store.setHashes("t", [{ key: "d", hash: "h2" }], 2);
    expect(store.countUnseen("t", 2)).toBe(2);
    expect(store.listUnseen("t", 2, "", 1)).toEqual(["a"]);
    expect(store.listUnseen("t", 2, "a", 10)).toEqual(["c"]);
    store.markDeleted("t", ["a", "c"]);
    expect(store.countUnseen("t", 2)).toBe(0);
  });

  it("rolls a failed batch back as a whole", () => {
    expect(() =>
      store.setHashes("t", [{ key: "1", hash: "a" }, { key: "2", hash: null as unknown as string }], 1),
    ).toThrow();
    expect(store.getHash("t", "1")).toBeUndefined();
  });

  it("persists across reopen and keeps files private", () => {
    store.setHashes("t", [{ key: "1", hash: "a" }], 1);
    store.close();
    store = new StateStore(path.join(dir, "nested", "state"));
    expect(store.getHash("t", "1")).toBe("a");
    expect(fs.statSync(path.join(dir, "nested", "state")).mode & 0o777).toBe(0o700);
  });

  it("appends dead letters as JSON lines without column values", () => {
    const entry = {
      timestamp: "2026-01-01T00:00:00.000Z",
      source: "s.t",
      keyHash: "sha256:0123456789abcdef",
      keyLength: 1,
      operation: "upsert",
      hash: "sha256:x",
      scn: "0/1",
      reason: "too big",
    };
    store.appendDeadLetter(entry);
    store.appendDeadLetter({ ...entry, keyLength: 2 });
    const file = path.join(dir, "nested", "state", "dead-letter.jsonl");
    const lines = fs.readFileSync(file, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([entry, { ...entry, keyLength: 2 }]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("remembers rows with no usable key, per source, across a restart", () => {
    expect(store.isRefused("s1", "abc")).toBe(false);
    store.addRefused("s1", "abc");
    store.addRefused("s1", "abc");
    expect(store.isRefused("s1", "abc")).toBe(true);
    expect(store.isRefused("s2", "abc")).toBe(false);
    store.close();
    store = new StateStore(path.join(dir, "nested", "state"));
    expect(store.isRefused("s1", "abc")).toBe(true);
  });
});
