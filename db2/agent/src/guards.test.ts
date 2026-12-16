/**
 * Rows the driver cannot hand over faithfully (a NUL, bytes that are not UTF-8),
 * keys the API cannot take (empty, too long, NUL), and what a refused record
 * must never do (turn into a delete). Unit tests with stand-ins; the same cases
 * run against a real Db2 in integration.test.ts.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { syncTable } from "./capture";
import { PermanentError } from "./errors";
import { Cell, buildScanPlan, decodeRow, MAX_KEY_LENGTH, ScanPlan, sameCursor } from "./schema";
import { StateStore } from "./state";
import { EVENT_DEAD_LETTER, keyRef, readTable, sourceId, SyncOptions, openTableSession } from "./sync";
import { column, FakeApi, fakeDb, FakeTable, quietLog } from "./testkit";

const TABLE = { schema: "APP", table: "T", apiKey: "rk_t" };
const ID = sourceId("TESTDB", TABLE);

let dir: string;
let store: StateStore;
let api: FakeApi;
let out: ReturnType<typeof quietLog>;
let table: FakeTable;

const opts = (extra: Partial<SyncOptions> = {}): SyncOptions => ({
  database: "TESTDB",
  captureMode: "scan",
  batchSize: 100,
  maxRecordBytes: 1_048_576,
  maxDeletePercent: 20,
  fullScanIntervalMs: 0,
  maxRowsPerSecond: 0,
  now: () => 1_000_000,
  retry: { maxAttempts: 1 },
  log: out.log,
  ...extra,
});
const deps = () => ({ db: fakeDb({ "APP.T": table }), store, post: api.post });
const sync = (extra: Partial<SyncOptions> = {}) => syncTable(deps(), TABLE, opts(extra));
const deadLetterFile = (): string => {
  const f = path.join(dir, "dead-letter.jsonl");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf-8") : "";
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-guards-"));
  store = new StateStore(dir);
  api = new FakeApi();
  out = quietLog();
  table = new FakeTable([column("K", "VARCHAR", { length: 30, notNull: true }), column("V", "VARCHAR", { length: 30 })], ["K"]);
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const planOf = (columns: ReturnType<typeof column>[], key: string[]): ScanPlan =>
  buildScanPlan(TABLE, { objectType: "T", columns, primaryKey: key }, { mode: "scan", rowChangeSupported: true });

// The cells of one VARCHAR column as the planned SELECT returns them: the text,
// then what the database says about it (characters, bytes, genuine U+FFFD).
const vc = (text: string, fffd = "0"): Cell[] => [text, String(Array.from(text).length), String(Buffer.byteLength(text)), fffd];
const hexOf = (text: string): string => Buffer.from(text).toString("hex").toUpperCase();

describe("a character value the driver changed is not delivered", () => {
  const p = planOf([column("ID", "INTEGER", { notNull: true }), column("V", "VARCHAR", { length: 20 })], ["ID"]);
  const row = (v: Cell, chars: string | null, octets: string | null, fffd: string | null): Cell[] => ["1", v, chars, octets, fffd, "1"];

  it("accepts a value that matches what the database holds", () => {
    const text = "héllo € 日本 😀";
    expect(decodeRow(p, row(text, String(Array.from(text).length), String(Buffer.byteLength(text)), "0"), "s").problem).toBeUndefined();
    expect(decodeRow(p, row(null, null, null, null), "s").record.data.V).toBeNull();
  });

  it("refuses a value cut at a NUL: 'x\\0y' arrives as 'x'", () => {
    const r = decodeRow(p, row("x", "3", "3", "0"), "s");
    expect(r.problem).toContain('column "V"');
    expect(r.problem).toContain("NUL or bytes that are not valid UTF-8");
  });

  it("refuses an empty text that the database says holds characters (a CHAR of NULs)", () => {
    expect(decodeRow(p, row("", "3", "3", "0"), "s").problem).toBeDefined();
  });

  it("refuses bytes that are not UTF-8: X'61FF' arrives as 'a\\uFFFD'", () => {
    // Db2 counts 2 bytes and 2 characters; the replacement character is 3 bytes in UTF-8.
    expect(decodeRow(p, row("a�", "2", "2", "0"), "s").problem).toBeDefined();
    // Three truncated bytes become one U+FFFD of three bytes; the database knows it holds no U+FFFD.
    expect(decodeRow(p, row("�", "0", "3", "0"), "s").problem).toBeDefined();
    // Even when length and size happen to agree, a U+FFFD the database does not hold is a decoding artefact.
    expect(decodeRow(p, row("a�", "2", "4", "0"), "s").problem).toBeDefined();
  });

  it("delivers a U+FFFD that really is in the data", () => {
    expect(decodeRow(p, row("a�", "2", "4", "1"), "s")).toMatchObject({ problem: undefined, record: { data: { V: "a�" } } });
  });

  it("refuses a NUL even if the lengths agree", () => {
    expect(decodeRow(p, row("a\u0000", "2", "2", "0"), "s").problem).toBeDefined();
  });

  it("checks GRAPHIC by characters and UTF-16 bytes", () => {
    const g = planOf([column("ID", "INTEGER", { notNull: true }), column("G", "VARGRAPHIC", { length: 10 })], ["ID"]);
    expect(decodeRow(g, ["1", "日本😀", "3", "8", "1"], "s").problem).toBeUndefined();
    expect(decodeRow(g, ["1", "日", "3", "8", "1"], "s").problem).toBeDefined();
  });

  it("never hashes or delivers it, but keeps the row alive", async () => {
    table.put({ K: "1", V: "ok" }).put({ K: "2", V: "fine" });
    await sync();
    expect(api.live("rk_t")).toEqual(["1", "2"]);
    // The row is now 'x\0y' in Db2: the fake hands over what the driver would.
    const db = fakeDb({ "APP.T": table });
    const page = table.page.bind(table);
    table.page = (plan, request) =>
      page(plan, request).map((cells) => (cells[0] === "2" ? [...cells.slice(0, 4), "x", "3", "3", "0", ...cells.slice(8)] : cells));
    api.calls = [];
    const stats = await syncTable({ db, store, post: api.post }, TABLE, opts());
    expect(stats).toMatchObject({ sent: 0, deleted: 0, deadLettered: 1 });
    expect(api.live("rk_t")).toEqual(["1", "2"]);
    expect(api.calls).toEqual([]);
  });
});

describe("a key the API cannot take", () => {
  // K (4 cells), V (1 cell), then the hex cursor of K.
  const p = planOf([column("K", "VARCHAR", { length: 20, notNull: true }), column("V", "INTEGER")], ["K"]);
  const decode = (text: string, hex = hexOf(text)) => decodeRow(p, [...vc(text), "1", hex], "s");

  it("takes the key from the hex of the stored bytes, not from the driver's text", () => {
    const r = decode("a");
    expect(r.keyProblem).toBeUndefined();
    expect(r.record.key).toBe("a");
    // The driver cut 'a\0b' at the NUL; the hex says what is really stored.
    const cut = decodeRow(p, ["a", "3", "3", "0", "1", "610062"], "s");
    expect(cut.keyProblem).toContain("NUL");
    expect(cut.keyProblem).not.toContain("a'");
  });

  it("refuses bytes that are not valid UTF-8", () => {
    expect(decodeRow(p, ["a\uFFFD", "2", "2", "0", "1", "61FF"], "s").keyProblem).toContain("not valid UTF-8");
    expect(decodeRow(p, ["\uFFFD", "0", "3", "0", "1", "F09F98"], "s").keyProblem).toContain("not valid UTF-8");
  });

  it("refuses an empty or all-blank key, and spells the others without trailing blanks", () => {
    expect(decode("").keyProblem).toContain("empty");
    expect(decode("   ").keyProblem).toContain("empty");
    expect(decode(" a ").record.key).toBe(" a");
    expect(decode(" a ").keyProblem).toBeUndefined();
  });

  it("refuses a key longer than the API takes, counted in characters", () => {
    expect(decode("x".repeat(MAX_KEY_LENGTH + 1)).keyProblem).toContain("4096");
    expect(decode("x".repeat(MAX_KEY_LENGTH)).keyProblem).toBeUndefined();
    // 4096 two-byte characters are 4096 characters, accepted.
    expect(decode("é".repeat(MAX_KEY_LENGTH)).keyProblem).toBeUndefined();
  });

  it("counts a composite key by its encoded length, and refuses a NUL in any part", () => {
    const c = planOf([column("A", "VARCHAR", { length: 3000, notNull: true }), column("B", "VARCHAR", { length: 3000, notNull: true })], ["A", "B"]);
    const part = "y".repeat(2500);
    expect(decodeRow(c, [...vc(part), ...vc(part), hexOf(part), hexOf(part)], "s").keyProblem).toContain("above the 4096");
    expect(decodeRow(c, [...vc("y".repeat(1000)), ...vc("y".repeat(1000)), hexOf("y".repeat(1000)), hexOf("y".repeat(1000))], "s").keyProblem).toBeUndefined();
    expect(decodeRow(c, ["a", "3", "3", "0", ...vc("b"), "610062", "62"], "s").keyProblem).toContain("NUL");
  });

  it("keeps the value of the key column itself under the same checks", () => {
    expect(decodeRow(p, ["a", "3", "3", "0", "1", "610062"], "s").problem).toContain('column "K"');
  });

  it("is never named by its value", () => {
    const r = decodeRow(p, ["secret@example.com", "3", "3", "0", "1", hexOf("secret@example.com\u0000")], "s");
    expect(r.keyProblem).not.toContain("secret");
  });
});

describe("a row with a key the API cannot take", () => {
  it("is reported once, never sent, never stored, and does not touch another row's state", async () => {
    table.put({ K: "a", V: "1" }).put({ K: "a\u0000b", V: "2" }).put({ K: "a\u0000c", V: "3" }).put({ K: "   ", V: "4" }).put({ K: "z", V: "5" });
    const stats = await sync();
    expect(stats).toMatchObject({ scanned: 5, sent: 2, deleted: 0, deadLettered: 3 });
    expect(api.live("rk_t")).toEqual(["a", "z"]);
    expect(store.countLive(ID)).toBe(2);
    expect(out.lines.filter((l) => l.includes(EVENT_DEAD_LETTER))).toHaveLength(3);

    // The next cycle sends nothing and says nothing about them.
    out.lines.length = 0;
    api.calls = [];
    const again = await sync();
    expect(again).toMatchObject({ sent: 0, deleted: 0, deadLettered: 0 });
    expect(out.lines.filter((l) => l.includes(EVENT_DEAD_LETTER))).toEqual([]);
    expect(api.calls).toEqual([]);

    // The row 'a' that does exist survives the disappearance of its look-alikes.
    table.remove("a\u0000b");
    await sync();
    expect(api.live("rk_t")).toEqual(["a", "z"]);
  });

  it("does not stop 'a' being deleted when 'a' is gone but 'a\\0b' remains", async () => {
    table.put({ K: "a", V: "1" }).put({ K: "a\u0000b", V: "2" });
    await sync();
    table.remove("a");
    const stats = await sync();
    expect(stats.deleted).toBe(1);
    expect(api.live("rk_t")).toEqual([]);
  });

  it("keeps the key out of the log and the dead-letter file, naming it by a hash and a length", async () => {
    const secret = "ana.silva@example.com";
    table.put({ K: `${secret}\u0000`, V: "1" }).put({ K: "   ", V: "2" }).put({ K: "ok", V: "x" });
    await sync();
    const logged = out.lines.join("\n");
    expect(logged).not.toContain(secret);
    expect(deadLetterFile()).not.toContain(secret);
    const first = JSON.parse(deadLetterFile().trim().split("\n")[0]);
    expect(first.keyHash).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(first.reason).toContain("reported once");
    expect(first).not.toHaveProperty("key");
  });

  it("leaves a row that was delivered when its key was fine and stays fine", async () => {
    table.put({ K: "1", V: "a" });
    await sync();
    await sync();
    expect(api.live("rk_t")).toEqual(["1"]);
    expect(store.isRefused(ID, "anything")).toBe(false);
  });
});

describe("keyRef", () => {
  it("names a key by a prefix of its SHA-256 and its length", () => {
    const r = keyRef("1042");
    expect(r).toEqual({ keyHash: "sha256:" + require("crypto").createHash("sha256").update("1042").digest("hex").slice(0, 16), keyLength: 4 });
    expect(keyRef("a").keyHash).not.toBe(keyRef("b").keyHash);
  });
});

describe("a record the API refuses is never mistaken for a deleted row", () => {
  beforeEach(() => {
    for (let i = 1; i <= 5; i++) table.put({ K: String(i), V: `n${i}` });
  });

  it("an UPDATE refused with 400 keeps the record alive and is offered again", async () => {
    await sync();
    expect(api.live("rk_t")).toEqual(["1", "2", "3", "4", "5"]);
    table.put({ K: "3", V: "new" });
    api.fail = (records) => (records.some((r) => r.operation === "upsert" && r.key === "3") ? new PermanentError("400 refused") : undefined);
    const stats = await sync();
    expect(stats).toMatchObject({ deleted: 0, deadLettered: 1 });
    expect(api.sent().filter((r) => r.operation === "delete")).toEqual([]);
    expect(api.live("rk_t")).toEqual(["1", "2", "3", "4", "5"]);

    // Once the cause is gone, the new version is delivered.
    api.fail = undefined;
    api.calls = [];
    await sync();
    expect(api.sent().map((r) => `${r.operation}:${r.key}`)).toEqual(["upsert:3"]);
  });

  it("holds when the refused row is in the middle of a batch that is split", async () => {
    await sync();
    for (let i = 1; i <= 5; i++) table.put({ K: String(i), V: `changed${i}` });
    api.fail = (records) => (records.some((r) => r.key === "4") ? new PermanentError("400 refused") : undefined);
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 4, deleted: 0, deadLettered: 1 });
    expect(api.live("rk_t")).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("a refused delete is still stepped over, and a refused brand-new row is not stamped", async () => {
    api.fail = (records) => (records.some((r) => r.key === "2") ? new PermanentError("400") : undefined);
    const stats = await sync();
    expect(stats).toMatchObject({ sent: 4, deadLettered: 1 });
    expect(store.getHash(ID, "2")).toBeUndefined();
  });
});

describe("reading that makes no progress fails the table", () => {
  it("stops with a clear error when a page ends where the previous one ended", async () => {
    table.put({ K: "1", V: "a" }).put({ K: "2", V: "b" });
    const db = fakeDb({ "APP.T": table });
    // A server that ignores the cursor and returns the same two rows every time.
    const first = await db.scanPage((await openTableSession({ db, store, post: api.post }, TABLE, opts())).plan, { limit: 2 });
    db.scanPage = async () => first;
    const session = await openTableSession({ db, store, post: api.post }, TABLE, opts());
    await expect(readTable({ db, store, post: api.post }, session, opts({ pageRows: 2 }), { scn: "s" })).rejects.toThrow(/made no progress/);
  });

  it("compares cursors", () => {
    expect(sameCursor(undefined, ["a"])).toBe(false);
    expect(sameCursor(["a"], ["a"])).toBe(true);
    expect(sameCursor(["a"], ["a", "b"])).toBe(false);
    expect(sameCursor(["a", "b"], ["a", "c"])).toBe(false);
  });
});
