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
    expect(store.getTable("t")).toEqual({ watermark: undefined, lastFullScanAt: undefined });
    expect(store.getHash("t", "1")).toBeUndefined();
  });

  it("stores and overwrites table state", () => {
    store.setTable("t", { watermark: "100" });
    expect(store.getTable("t")).toEqual({ watermark: "100", lastFullScanAt: undefined });
    store.setTable("t", { watermark: "18446744073709551615", lastFullScanAt: 1_700_000_000_000 });
    expect(store.getTable("t")).toEqual({
      watermark: "18446744073709551615",
      lastFullScanAt: 1_700_000_000_000,
    });
  });

  it("stores and overwrites row hashes, per source", () => {
    store.setHashes("t", [
      { key: "1", hash: "h1" },
      { key: "2", hash: "h2" },
    ]);
    store.setHashes("t", [{ key: "1", hash: "h1b" }]);
    expect(store.getHash("t", "1")).toBe("h1b");
    expect(store.getHash("t", "2")).toBe("h2");
    expect(store.getHash("other", "1")).toBeUndefined();
  });

  it("rolls back the whole batch when one row fails", () => {
    expect(() =>
      store.setHashes("t", [
        { key: "1", hash: "h1" },
        { key: "2", hash: null as unknown as string },
      ]),
    ).toThrow();
    expect(store.getHash("t", "1")).toBeUndefined();
  });

  it("survives a restart", () => {
    store.setTable("t", { watermark: "7", lastFullScanAt: 5 });
    store.setHashes("t", [{ key: "1", hash: "h1" }]);
    store.close();
    store = new StateStore(path.join(dir, "nested", "state"));
    expect(store.getTable("t")).toEqual({ watermark: "7", lastFullScanAt: 5 });
    expect(store.getHash("t", "1")).toBe("h1");
  });

  it("appends dead letters as JSON lines readable only by the owner", () => {
    const entry = { timestamp: "t", source: "HR.T", key: "1", hash: "h", scn: "9", reason: "r" };
    store.appendDeadLetter(entry);
    store.appendDeadLetter({ ...entry, key: "2" });
    const file = path.join(dir, "nested", "state", "dead-letter.jsonl");
    const lines = fs.readFileSync(file, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([entry, { ...entry, key: "2" }]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
