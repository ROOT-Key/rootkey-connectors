import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  checkServer,
  checkTable,
  decodeMessage,
  EVENT_GAP,
  EVENT_SCHEMA_CHANGED,
  EVENT_TRUNCATE,
  LogicalOptions,
  pgTimestampToIso,
  ReplicationInfo,
  runLogical,
  TOAST,
  VISIBILITY_SQL,
} from "./logical";
import { StateStore } from "./state";
import { EVENT_MASS_DELETE, sourceId, TableSession } from "./sync";
import { column, FakeApi, FakeDb, fakeDb, FakeSlot, fakeSlot, FakeTable, quietLog, wal } from "./testkit";

const ORDERS = { schema: "shop", table: "orders", apiKey: "rk_conn_orders" };
const ITEMS = { schema: "shop", table: "items", apiKey: "rk_conn_items" };
const SLOT_KEY = JSON.stringify(["appdb", "rk_slot"]);

describe("decodeMessage", () => {
  it("decodes begin and commit", () => {
    expect(decodeMessage(wal.begin(4_000_000_000))).toEqual({ type: "begin", xid: 4_000_000_000 });
    expect(decodeMessage(wal.commit("16/B374D848"))).toEqual({ type: "commit", endLsn: "16/B374D848" });
  });

  it("reads the commit time of a transaction from its begin message", () => {
    const at = new Date("2026-03-05T10:20:30.123Z");
    expect(decodeMessage(wal.begin(7, at))).toEqual({ type: "begin", xid: 7, committedAt: "2026-03-05T10:20:30.123Z" });
    // A zero timestamp is how an absent one is written: no time, not 2000-01-01.
    expect(decodeMessage(wal.begin(7))).toMatchObject({ committedAt: undefined });
  });

  it("converts a pgoutput timestamp (microseconds since 2000-01-01 UTC)", () => {
    expect(pgTimestampToIso(1n)).toBe("2000-01-01T00:00:00.000Z");
    // 2026-03-05 10:20:30.123456 UTC, as microseconds after 2000-01-01 (computed independently).
    expect(pgTimestampToIso(826_021_230_123_456n)).toBe("2026-03-05T10:20:30.123Z");
    expect(pgTimestampToIso(0n)).toBeUndefined();
    // Negative (before 2000) is stored in two's complement: not a commit time.
    expect(pgTimestampToIso(2n ** 64n - 5n)).toBeUndefined();
    // Beyond the range of a Date.
    expect(pgTimestampToIso(2n ** 62n)).toBeUndefined();
  });

  it("decodes a relation, naming pg_catalog when the namespace is empty", () => {
    expect(decodeMessage(wal.relation(16385, "shop", "ordérs", ["id", "v"]))).toEqual({
      type: "relation",
      id: 16385,
      schema: "shop",
      table: "ordérs",
      columns: ["id", "v"],
    });
    expect(decodeMessage(wal.relation(1, "", "pg_class", []))).toMatchObject({ schema: "pg_catalog" });
  });

  it("decodes row changes with text, NULL and unchanged TOAST values", () => {
    expect(decodeMessage(wal.insert(7, ["1", null, "é"]))).toEqual({
      type: "insert",
      relation: 7,
      new: ["1", null, "é"],
    });
    expect(decodeMessage(wal.update(7, ["1", "TOAST"]))).toEqual({
      type: "update",
      relation: 7,
      old: undefined,
      new: ["1", TOAST],
    });
    expect(decodeMessage(wal.update(7, ["2", "x"], ["1", null]))).toEqual({
      type: "update",
      relation: 7,
      old: ["1", null],
      new: ["2", "x"],
    });
    expect(decodeMessage(wal.update(7, ["2", "x"], ["1", "y"], "O"))).toMatchObject({ old: ["1", "y"] });
    expect(decodeMessage(wal.delete(7, ["1", null]))).toEqual({ type: "delete", relation: 7, old: ["1", null] });
    expect(decodeMessage(wal.truncate(7, 8))).toEqual({ type: "truncate", relations: [7, 8] });
  });

  it("ignores messages it does not act on and rejects what it cannot read", () => {
    expect(decodeMessage(wal.origin())).toEqual({ type: "other" });
    expect(decodeMessage(Buffer.from("Y"))).toEqual({ type: "other" });
    const binary = Buffer.concat([Buffer.from("I"), Buffer.alloc(4), Buffer.from("N"), Buffer.from([0, 1]), Buffer.from("b")]);
    expect(() => decodeMessage(binary)).toThrow('unsupported tuple format "b"');
    expect(() => decodeMessage(Buffer.concat([Buffer.from("R"), Buffer.alloc(4), Buffer.from("abc")]))).toThrow(
      "unterminated string",
    );
  });

  it("checks visibility on the reading snapshot", () => {
    expect(VISIBILITY_SQL).toContain("txid_current_snapshot()");
    expect(VISIBILITY_SQL).toContain("$1::bigint[]");
  });
});

describe("prerequisites", () => {
  const good: ReplicationInfo = {
    inRecovery: false,
    walLevel: "logical",
    version: 160004,
    publication: { insert: true, update: true, delete: true, truncate: true, viaRoot: true },
  };

  it("accepts a correctly prepared server", () => {
    expect(() => checkServer(good, "pub")).not.toThrow();
  });

  it.each([
    [{ version: 120011 }, "needs PostgreSQL 13 or later"],
    [{ inRecovery: true }, "must connect to the primary"],
    [{ walLevel: "replica" }, 'wal_level is "replica"'],
    [{ publication: undefined }, 'publication "pub" does not exist'],
    [
      { publication: { ...good.publication!, delete: false, truncate: false } },
      "does not publish delete, truncate",
    ],
  ])("refuses %j", (change, message) => {
    expect(() => checkServer({ ...good, ...change }, "pub")).toThrow(message);
  });

  const session = (meta: Partial<TableSession["meta"]>, keyColumns = ["id"]): TableSession =>
    ({
      name: "shop.orders",
      plan: { keyColumns },
      meta: {
        relkind: "r",
        isPartition: false,
        replicaIdentity: "d",
        replicaIdentityColumns: ["id"],
        inPublication: true,
        ...meta,
      },
    }) as unknown as TableSession;

  it("accepts a published table with a usable identity", () => {
    expect(() => checkTable(session({}), good, "pub")).not.toThrow();
    expect(() => checkTable(session({ replicaIdentity: "f" }, ["a"]), good, "pub")).not.toThrow();
    expect(() => checkTable(session({ relkind: "p" }), good, "pub")).not.toThrow();
  });

  const noRoot = { ...good, publication: { ...good.publication!, viaRoot: false } };
  it.each([
    [session({ inPublication: false }), good, 'is not in publication "pub"'],
    [session({ relkind: "p", inPublication: false }), noRoot, "publish_via_partition_root = true"],
    [session({ isPartition: true }), good, "configure the partitioned table instead"],
    [session({ replicaIdentity: "n" }), good, "REPLICA IDENTITY NOTHING"],
    [session({}, ["id", "line"]), good, 'does not carry key column(s) "line"'],
    [session({ replicaIdentityColumns: [] }), good, "replica identity covers no columns"],
  ])("refuses an unusable table (%#)", (s, info, message) => {
    expect(() => checkTable(s, info, "pub")).toThrow(message);
  });

  it("accepts a partition published under its own name", () => {
    expect(() => checkTable(session({ isPartition: true }), noRoot, "pub")).not.toThrow();
  });
});

describe("runLogical", () => {
  let dir: string;
  let store: StateStore;
  let api: FakeApi;
  let db: FakeDb;
  let slot: FakeSlot;
  let orders: FakeTable;
  let items: FakeTable;
  let out: ReturnType<typeof quietLog>;
  let now: number;

  const opts = (extra: Partial<LogicalOptions> = {}): LogicalOptions => ({
    database: "appdb",
    batchSize: 100,
    maxRecordBytes: 1_048_576,
    maxDeletePercent: 20,
    fullScanIntervalMs: 0,
    now: () => now,
    retry: { maxAttempts: 1 },
    log: out.log,
    slot: "rk_slot",
    publication: "rk_pub",
    ...extra,
  });
  const run = (extra: Partial<LogicalOptions> = {}, tables = [ORDERS, ITEMS]) =>
    runLogical({ db, slot, store, post: api.post }, tables, opts(extra));
  const sent = () => api.sent().map((r) => [r.operation, r.key]);
  const R_ORDERS = wal.relation(1, "shop", "orders", ["id", "v"]);
  const R_ITEMS = wal.relation(2, "shop", "items", ["order_id", "line", "sku"]);

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-logical-"));
    store = new StateStore(dir);
    api = new FakeApi();
    out = quietLog();
    now = 10_000_000;
    orders = new FakeTable([column("id", "int4", { notNull: true }), column("v", "text")], ["id"]).put(
      ["1", "a"],
      ["2", "b"],
    );
    items = new FakeTable(
      [
        column("order_id", "int4", { notNull: true }),
        column("line", "int4", { notNull: true }),
        column("sku", "text"),
      ],
      ["order_id", "line"],
    ).put(["1", "1", "x"]);
    db = fakeDb({ "shop.orders": orders, "shop.items": items });
    slot = fakeSlot();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // First cycle done, API call log cleared.
  const started = async (): Promise<void> => {
    await run();
    api.calls = [];
    out.lines.length = 0;
  };

  it("creates the slot before the first scan and loads every table", async () => {
    const order: string[] = [];
    const create = slot.create;
    slot.create = async (name) => {
      order.push("create");
      return create(name);
    };
    const page = db.scanPage;
    db.scanPage = async (...args) => {
      order.push("scan");
      return page(...args);
    };
    const result = await run();
    expect(order).toEqual(["create", "scan", "scan"]);
    expect(result.tables.map((t) => [t.name, t.stats.mode, t.stats.sent])).toEqual([
      ["shop.orders", "full", 2],
      ["shop.items", "full", 1],
    ]);
    expect(api.live("rk_conn_orders")).toEqual(["1", "2"]);
    expect(api.live("rk_conn_items")).toEqual(["[1,1]"]);
    expect(store.getSlot(SLOT_KEY)).toEqual({ confirmedLsn: "0/100", pendingLsn: undefined });
    expect(out.lines).toContain("Replication slot rk_slot created at 0/100");
  });

  it("checks prerequisites before touching the slot", async () => {
    db.info.walLevel = "replica";
    await expect(run()).rejects.toThrow("wal_level");
    db.info.walLevel = "logical";
    items.meta.inPublication = false;
    await expect(run()).rejects.toThrow("not in publication");
    expect(slot.created).toBe(0);
  });

  it("delivers the current state of every changed row and then advances the slot", async () => {
    await started();
    orders.put(["3", "c"], ["1", "A"]).remove(["2"]);
    items.put(["1", "2", "y"]);
    slot.commit(501, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]), wal.update(1, ["1", "A"]));
    slot.commit(502, "0/300", R_ORDERS, wal.delete(1, ["2", null]), R_ITEMS, wal.insert(2, ["1", "2", "y"]));
    const result = await run();
    expect(sent()).toEqual([
      ["upsert", "3"],
      ["upsert", "1"],
      ["delete", "2"],
      ["upsert", "[1,2]"],
    ]);
    // Delivered as of the WAL position of the change.
    expect(api.sent()[0].scn).toBe("0/1FF");
    expect(db.reads[0].xids).toEqual([501, 502]);
    expect(slot.advances).toEqual(["0/300"]);
    expect(result.confirmedLsn).toBe("0/300");
    expect(result.tables[0].stats).toMatchObject({ mode: "changes", scanned: 2, sent: 2, deleted: 1 });
    expect(store.getSlot(SLOT_KEY)).toEqual({ confirmedLsn: "0/300", pendingLsn: undefined });

    // Nothing new: nothing read, nothing sent, slot stays.
    api.calls = [];
    await run();
    expect(api.calls).toEqual([]);
    expect(slot.advances).toEqual(["0/300"]);
  });

  it("turns a key change into a delete of the old key and an upsert of the new", async () => {
    await started();
    orders.remove(["2"]).put(["20", "b"]);
    items.remove(["1", "1"]).put(["1", "9", "x"]);
    slot.commit(
      7,
      "0/200",
      R_ORDERS,
      wal.update(1, ["20", "b"], ["2", null]),
      R_ITEMS,
      wal.update(2, ["1", "9", "x"], ["1", "1", "x"], "O"),
    );
    await run();
    expect(sent()).toEqual([
      ["upsert", "20"],
      ["delete", "2"],
      ["upsert", "[1,9]"],
      ["delete", "[1,1]"],
    ]);
  });

  it("delivers the complete row when the WAL leaves out an unchanged TOAST value", async () => {
    await started();
    orders.put(["1", "a-long-value-kept-out-of-line"]);
    slot.commit(7, "0/200", R_ORDERS, wal.update(1, ["1", "TOAST"]));
    await run();
    expect(api.sent()).toMatchObject([{ key: "1", data: { id: 1, v: "a-long-value-kept-out-of-line" } }]);
  });

  it("coalesces several changes to one row and suppresses no-op updates", async () => {
    await started();
    orders.put(["1", "third"]);
    slot.commit(7, "0/200", R_ORDERS, wal.update(1, ["1", "second"]), wal.update(1, ["1", "third"]));
    slot.commit(8, "0/300", R_ORDERS, wal.update(1, ["2", "b"]));
    await run();
    expect(api.sent()).toMatchObject([{ key: "1", data: { v: "third" } }]);
    expect(db.reads.flatMap((r) => r.keys)).toEqual([["1"], ["2"]]);
  });

  it("works through a large backlog in chunks and windows", async () => {
    await started();
    for (let i = 10; i < 20; i++) {
      orders.put([String(i), "n"]);
      slot.commit(i, `0/${(0x200 + i).toString(16)}`, R_ORDERS, wal.insert(1, [String(i), "n"]));
    }
    await run({ chunkKeys: 3, windowChanges: 4 });
    expect(api.live("rk_conn_orders")).toHaveLength(12);
    expect(db.reads.length).toBeGreaterThanOrEqual(4);
    // After the first cycle's window: five of two transactions, then the empty one.
    expect(slot.advances).toEqual(["0/20B", "0/20D", "0/20F", "0/211", "0/213"]);
    expect(slot.windows).toBe(7);
  });

  it("reads only up to the position observed at the start of the cycle", async () => {
    await started();
    orders.put(["3", "c"]);
    slot.commit(7, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]));
    const flush = slot.flushLsn;
    slot.flushLsn = async () => {
      const at = await flush();
      // Commits while the cycle runs.
      orders.put(["4", "d"]);
      slot.commit(8, "0/300", R_ORDERS, wal.insert(1, ["4", "d"]));
      return at;
    };
    await run();
    expect(sent()).toEqual([["upsert", "3"]]);
    expect(slot.advances).toEqual(["0/200"]);
    slot.flushLsn = flush;
    await run();
    expect(api.live("rk_conn_orders")).toContain("4");
  });

  it("moves the slot past WAL that holds nothing for it", async () => {
    await started();
    slot.flushed = "0/900";
    await run();
    expect(slot.advances).toEqual(["0/900"]);
    expect(api.calls).toEqual([]);
  });

  it("ignores relations that are not configured and tuples without a key", async () => {
    await started();
    slot.commit(
      7,
      "0/200",
      wal.relation(9, "shop", "other", ["id"]),
      wal.insert(9, ["1"]),
      wal.insert(99, ["1"]),
      R_ORDERS,
      wal.update(1, ["1", "a"], [null, "a"]),
    );
    await run();
    expect(db.reads.flatMap((r) => r.keys)).toEqual([["1"]]);
    expect(api.calls).toEqual([]);
  });

  it("re-reads a table after TRUNCATE, holding back a mass delete", async () => {
    for (let i = 10; i < 210; i++) orders.put([String(i), "x"]);
    await started();
    orders.rows.clear();
    orders.put(["1", "again"]);
    slot.commit(7, "0/200", R_ORDERS, wal.truncate(1, 99), wal.insert(1, ["1", "again"]));
    const result = await run();
    expect(out.lines).toContain(
      `${EVENT_TRUNCATE}: table=shop.orders lsn=0/1FF — the table is read again in full`,
    );
    expect(out.lines.some((l) => l.startsWith(EVENT_MASS_DELETE))).toBe(true);
    expect(result.tables[0].stats.mode).toBe("full");
    expect(api.live("rk_conn_orders")).toHaveLength(202);
    expect(slot.advances).toEqual(["0/200"]);

    // Still held on the next cycle; not re-read before an hour has passed.
    const pages = db.pages;
    await run();
    expect(db.pages).toBe(pages);
    now += 3_600_000;
    await run();
    expect(db.pages).toBeGreaterThan(pages);
    expect(api.live("rk_conn_orders")).toHaveLength(202);

    // Raising MAX_DELETE_PERCENT releases the deletes at once.
    await run({ maxDeletePercent: 100 });
    expect(api.live("rk_conn_orders")).toEqual(["1"]);
    expect(store.getTable(sourceId("appdb", ORDERS)).deletesHeld).toBeUndefined();
  });

  it("re-reads a table when a change does not carry its key", async () => {
    await started();
    orders.put(["5", "e"]);
    slot.commit(7, "0/200", R_ORDERS, wal.update(1, ["TOAST", "e"]));
    slot.commit(8, "0/300", wal.relation(2, "shop", "items", ["order_id", "sku"]), wal.insert(2, ["1", "z"]));
    const result = await run();
    expect(result.tables.map((t) => t.stats.mode)).toEqual(["full", "full"]);
    expect(api.live("rk_conn_orders")).toContain("5");
  });

  it("does not advance the slot when delivery fails, and replays without duplicates", async () => {
    await started();
    orders.put(["3", "c"], ["4", "d"]);
    slot.commit(7, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]));
    slot.commit(8, "0/300", R_ORDERS, wal.insert(1, ["4", "d"]));
    api.fail = () => new Error("503");
    await expect(run()).rejects.toThrow("503");
    expect(slot.advances).toEqual([]);

    // Delivered, but the process dies before the slot is advanced.
    api.fail = undefined;
    slot.failAdvance = new Error("crash");
    await expect(run()).rejects.toThrow("crash");
    expect(api.live("rk_conn_orders")).toEqual(["1", "2", "3", "4"]);
    expect(store.getSlot(SLOT_KEY)).toEqual({ confirmedLsn: "0/100", pendingLsn: "0/300" });

    slot.failAdvance = undefined;
    api.calls = [];
    await run();
    expect(api.calls).toEqual([]);
    expect(slot.advances).toEqual(["0/300"]);
    expect(out.lines.some((l) => l.startsWith(EVENT_GAP))).toBe(false);
  });

  it("accepts a slot that was advanced just before a crash", async () => {
    await started();
    store.setSlot(SLOT_KEY, { confirmedLsn: "0/100", pendingLsn: "0/180" });
    slot.current!.confirmedLsn = "0/180";
    await run();
    expect(out.lines.some((l) => l.startsWith(EVENT_GAP))).toBe(false);
    expect(store.getSlot(SLOT_KEY)).toEqual({ confirmedLsn: "0/180", pendingLsn: undefined });
  });

  it.each([
    ["the slot no longer exists", (s: FakeSlot) => void (s.current = undefined), 0],
    [
      "the slot was invalidated",
      (s: FakeSlot) => void (s.current = { ...s.current!, walStatus: "lost" }),
      1,
    ],
    [
      "the slot was invalidated",
      (s: FakeSlot) => void (s.current = { ...s.current!, confirmedLsn: null }),
      1,
    ],
    [
      "the slot is not at the position the connector confirmed",
      (s: FakeSlot) => void (s.current = { ...s.current!, confirmedLsn: "0/777" }),
      1,
    ],
  ])("reports a gap and reads every table again when %s", async (reason, breakIt, drops) => {
    await started();
    breakIt(slot);
    // Changes the lost stretch of WAL would have carried.
    orders.put(["3", "missed"]).remove(["2"]);
    slot.flushed = "0/800";
    const result = await run();
    expect(out.lines.find((l) => l.startsWith(EVENT_GAP))).toContain(reason);
    expect(slot.dropped).toBe(drops);
    expect(slot.created).toBe(2);
    expect(result.tables.map((t) => t.stats.mode)).toEqual(["full", "full"]);
    expect(sent()).toEqual([
      ["upsert", "3"],
      ["delete", "2"],
    ]);
    expect(store.getSlot(SLOT_KEY)?.confirmedLsn).toBe("0/800");
  });

  it("adopts an existing slot on a fresh state and compares every table", async () => {
    await slot.create("rk_slot");
    store.setTable(sourceId("appdb", ORDERS), { lastFullScanAt: 1, scanGeneration: 3 });
    const result = await run();
    expect(slot.created).toBe(1);
    expect(out.lines).toContain("Replication slot rk_slot adopted at 0/100");
    expect(result.tables.map((t) => t.stats.mode)).toEqual(["full", "full"]);
  });

  it("refuses a slot of another kind", async () => {
    slot.current = { plugin: "wal2json", database: "appdb", walStatus: "reserved", confirmedLsn: "0/1" };
    await expect(run()).rejects.toThrow("is not a pgoutput logical slot");
    slot.current = { plugin: null, database: null, walStatus: "reserved", confirmedLsn: null };
    await expect(run()).rejects.toThrow("is not a pgoutput logical slot");
  });

  it("reads a table again when its shape changed", async () => {
    await started();
    orders.meta.columns.push(column("extra", "int4"));
    for (const cells of orders.rows.values()) cells.push("7");
    const result = await run();
    expect(out.lines).toContain(`${EVENT_SCHEMA_CHANGED}: table=shop.orders — the table is read again in full`);
    expect(result.tables[0].stats).toMatchObject({ mode: "full", sent: 2 });
    expect(api.sent()[0]).toMatchObject({ data: { extra: 7 } });
  });

  it("runs the periodic full scan when one is configured", async () => {
    await started();
    const hourly = { fullScanIntervalMs: 3_600_000 };
    expect((await run(hourly)).tables[0].stats.mode).toBe("changes");
    now += 3_600_000;
    expect((await run(hourly)).tables[0].stats.mode).toBe("full");
  });

  it("fails on a window without a commit rather than skipping it", async () => {
    await started();
    slot.log.push({ endLsn: "0/200", messages: [wal.begin(1), R_ORDERS, wal.insert(1, ["1", "a"])] });
    slot.flushed = "0/200";
    await expect(run()).rejects.toThrow("without a commit");
    expect(slot.advances).toEqual([]);
  });

  it("stops when the slot would not move", async () => {
    await started();
    // A commit that is not beyond the confirmed position.
    const changes = slot.changes;
    let calls = 0;
    slot.changes = async function* (...args) {
      calls++;
      yield { lsn: "0/50", data: wal.begin(1) };
      yield { lsn: "0/50", data: wal.commit("0/50") };
      void changes;
      void args;
    };
    await run();
    expect(calls).toBe(1);
  });

  describe("source commit time", () => {
    const T1 = new Date("2026-03-05T10:20:30.123Z");
    const T2 = new Date("2026-03-05T10:20:45.500Z");
    const T3 = new Date("2026-03-05T10:21:00.000Z");
    const on = { sendSourceCommittedAt: true };
    const times = () => Object.fromEntries(api.sent().map((r) => [`${r.operation} ${r.key}`, r.sourceCommittedAt]));
    // What an operation with no known commit time carries: when the agent saw it.
    const observed = () => new Date(now).toISOString();
    // The version a row has in the table: the transaction that wrote it and,
    // where the server records them, the time that transaction committed.
    const wrote = (table: FakeTable, key: string[], xid: number, at?: Date): void => {
      table.xmins.set(JSON.stringify(key), xid);
      if (at) table.commitTimes.set(JSON.stringify(key), at.toISOString());
    };

    describe("Happy Path", () => {
      it("sends the commit time of the transaction that changed each key", async () => {
        db.commitTimestamps = false;
        await run(on);
        api.calls = [];
        orders.put(["3", "c"]).remove(["2"]);
        items.put(["1", "2", "y"]);
        wrote(orders, ["3"], 501);
        wrote(items, ["1", "2"], 502);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]));
        slot.commitAt(T2, 502, "0/300", R_ORDERS, wal.delete(1, ["2", null]), R_ITEMS, wal.insert(2, ["1", "2", "y"]));
        await run(on);
        expect(times()).toEqual({
          "upsert 3": T1.toISOString(),
          "delete 2": T2.toISOString(),
          "upsert [1,2]": T2.toISOString(),
        });
      });

      it("uses the last transaction of the window that changed a key", async () => {
        db.commitTimestamps = false;
        await run(on);
        api.calls = [];
        orders.put(["1", "latest"]);
        wrote(orders, ["1"], 502);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.update(1, ["1", "first"]));
        slot.commitAt(T3, 502, "0/300", R_ORDERS, wal.update(1, ["1", "latest"]));
        slot.commitAt(T2, 503, "0/400", R_ITEMS, wal.insert(2, ["1", "1", "x"]));
        await run(on);
        expect(times()["upsert 1"]).toBe(T3.toISOString());
      });

      it("gives a key that changed identity both the old key's delete and the new key's upsert the same time", async () => {
        db.commitTimestamps = false;
        await run(on);
        api.calls = [];
        orders.remove(["1"]).put(["10", "a"]);
        wrote(orders, ["10"], 501);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.update(1, ["10", "a"], ["1", null]));
        await run(on);
        expect(times()).toEqual({ "delete 1": T1.toISOString(), "upsert 10": T1.toISOString() });
      });

      it("sends the server's own commit time of the row when it keeps one", async () => {
        // Exact whatever the WAL window says: the time belongs to the version read.
        await run(on);
        api.calls = [];
        orders.put(["1", "now"]);
        wrote(orders, ["1"], 777, T3);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.update(1, ["1", "now"]));
        await run(on);
        expect(times()["upsert 1"]).toBe(T3.toISOString());
        expect(db.reads.at(-1)?.version).toEqual({ commitTime: true });
      });

      it("leaves the time out of the hash", async () => {
        await run();
        const plain = api.sent().map((r) => (r.operation === "upsert" ? r.hash : undefined));
        orders.put(["1", "a"]);
        wrote(orders, ["1"], 501);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.update(1, ["1", "a"]));
        api.calls = [];
        await run(on);
        // Same row, same hash: ROOTKey already holds it, so nothing is sent.
        expect(api.calls).toEqual([]);
        expect(plain.filter(Boolean).length).toBeGreaterThan(0);
      });
    });

    describe("Error Scenarios", () => {
      it("sends no time while the setting is off, and does not read the row's version", async () => {
        await run();
        api.calls = [];
        orders.put(["3", "c"]).remove(["2"]);
        wrote(orders, ["3"], 501, T1);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]), wal.delete(1, ["2", null]));
        await run();
        expect(sent()).toEqual([
          ["upsert", "3"],
          ["delete", "2"],
        ]);
        expect(api.sent().every((r) => !("sourceCommittedAt" in r))).toBe(true);
        expect(db.reads.every((r) => r.version === undefined)).toBe(true);
      });

      it("sends the time it saw the change when the transaction carries no time", async () => {
        db.commitTimestamps = false;
        await run(on);
        api.calls = [];
        orders.put(["3", "c"]).remove(["2"]);
        wrote(orders, ["3"], 501);
        slot.commit(501, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]), wal.delete(1, ["2", null]));
        await run(on);
        expect(sent()).toEqual([
          ["upsert", "3"],
          ["delete", "2"],
        ]);
        expect(times()).toEqual({ "upsert 3": observed(), "delete 2": observed() });
      });

      it("still delivers, with the time of the WAL, when the check for commit timestamps fails", async () => {
        db.commitTimestampsAvailable = async () => {
          throw new Error("connection reset");
        };
        await run(on);
        api.calls = [];
        orders.put(["3", "c"]);
        wrote(orders, ["3"], 501, T3);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]));
        await run(on);
        expect(times()).toEqual({ "upsert 3": T1.toISOString() });
        expect(db.reads.at(-1)?.version).toEqual({ commitTime: false });
      });
    });

    describe("Edge Cases", () => {
      it("does not carry a time over from one transaction to the next", async () => {
        db.commitTimestamps = false;
        await run(on);
        api.calls = [];
        orders.put(["3", "c"], ["1", "A"]);
        wrote(orders, ["3"], 501);
        wrote(orders, ["1"], 502);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]));
        // The second transaction has no time of its own.
        slot.commit(502, "0/300", R_ORDERS, wal.update(1, ["1", "A"]));
        await run(on);
        expect(times()).toEqual({ "upsert 3": T1.toISOString(), "upsert 1": observed() });
      });

      it("takes the time of the key's latest change even when that one has none", async () => {
        db.commitTimestamps = false;
        await run(on);
        api.calls = [];
        orders.put(["1", "A"]);
        wrote(orders, ["1"], 502);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.update(1, ["1", "x"]));
        slot.commit(502, "0/300", R_ORDERS, wal.update(1, ["1", "A"]));
        await run(on);
        // The older time would describe a version the row no longer has.
        expect(times()["upsert 1"]).toBe(observed());
      });

      it("sends the time of a delete whose transaction is known, whatever else is in the window", async () => {
        await run(on);
        api.calls = [];
        orders.remove(["1"]);
        slot.commitAt(T2, 501, "0/200", R_ORDERS, wal.delete(1, ["1", null]));
        await run(on);
        expect(api.sent()).toEqual([
          expect.objectContaining({ operation: "delete", key: "1", sourceCommittedAt: T2.toISOString() }),
        ]);
      });

      it("sends the time it saw a row written again after the window, when the server keeps no commit times", async () => {
        // The WAL window ends before the row is read. A commit in between is
        // in the row but not in the window, so the window's time does not
        // describe the row: the time it was seen is sent instead (an upper
        // bound, never one earlier than the row). The next cycle sees that
        // commit, reads the same row, finds the same hash and sends nothing.
        db.commitTimestamps = false;
        await run(on);
        api.calls = [];
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.update(1, ["1", "x"]));
        orders.put(["1", "changed again after the window"]);
        wrote(orders, ["1"], 999);
        await run(on);
        expect(api.sent()).toEqual([
          expect.objectContaining({ key: "1", data: { id: 1, v: "changed again after the window" } }),
        ]);
        expect(times()["upsert 1"]).toBe(observed());

        api.calls = [];
        slot.commitAt(T3, 999, "0/300", R_ORDERS, wal.update(1, ["1", "changed again after the window"]));
        await run(on);
        expect(api.sent()).toEqual([]);
      });

      it("sends the exact time of a row written again after the window when the server keeps commit times", async () => {
        await run(on);
        api.calls = [];
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.update(1, ["1", "x"]));
        orders.put(["1", "changed again after the window"]);
        wrote(orders, ["1"], 999, T3);
        await run(on);
        expect(times()["upsert 1"]).toBe(T3.toISOString());
      });

      it("sends the time it saw a row written by a subtransaction when the server keeps no commit times", async () => {
        // The WAL names the top-level transaction; the row carries the id of
        // the savepoint that wrote it, so the two cannot be matched.
        db.commitTimestamps = false;
        await run(on);
        api.calls = [];
        orders.put(["3", "c"]);
        wrote(orders, ["3"], 502);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]));
        await run(on);
        expect(times()).toEqual({ "upsert 3": observed() });
      });

      it("sends the time of a subtransaction's row when the server keeps commit times", async () => {
        await run(on);
        api.calls = [];
        orders.put(["3", "c"]);
        wrote(orders, ["3"], 502, T1);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]));
        await run(on);
        expect(times()).toEqual({ "upsert 3": T1.toISOString() });
      });

      it("falls back to the WAL's time for a row written before commit times were kept", async () => {
        // The server keeps them now, but this transaction predates that: NULL.
        await run(on);
        api.calls = [];
        orders.put(["3", "c"]);
        wrote(orders, ["3"], 501);
        slot.commitAt(T1, 501, "0/200", R_ORDERS, wal.insert(1, ["3", "c"]));
        await run(on);
        expect(times()).toEqual({ "upsert 3": T1.toISOString() });
      });

      it("sends the commit time of a row of the first scan when the server keeps one", async () => {
        orders.commitTimes.set(JSON.stringify(["1"]), "2026-01-01T00:00:00.000Z");
        await run(on);
        const first = api.sent().find((r) => r.operation === "upsert" && r.key === "1");
        expect(first?.sourceCommittedAt).toBe("2026-01-01T00:00:00.000Z");
      });
    });
  });

  it("uses console by default", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const o = opts();
    delete o.log;
    await runLogical({ db, slot, store, post: api.post }, [ORDERS], o);
    expect(log).toHaveBeenCalledWith("Replication slot rk_slot created at 0/100");
    log.mockRestore();
  });
});
