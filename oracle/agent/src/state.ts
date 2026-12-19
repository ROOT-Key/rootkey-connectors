import * as fs from "fs";
import * as path from "path";
import { DatabaseSync, StatementSync } from "node:sqlite";

export interface TableState {
  // Highest ORA_ROWSCN seen so far, as a decimal string. Undefined until the
  // first scan completes.
  watermark?: string;
  // Epoch milliseconds of the last completed full scan.
  lastFullScanAt?: number;
  // Generation of the last full scan that started. Every row a full scan reads
  // is stamped with its generation; the live rows left with an older stamp
  // when the scan completes are the rows that no longer exist in Oracle.
  scanGeneration: number;
}

// Position in the redo stream, per database (logminer mode).
export interface MiningState {
  // Where the next LogMiner window starts. Lags behind `commitScn` whenever a
  // transaction was still open when that position was taken.
  mineFrom: string;
  // Every transaction committed at or below this SCN has been delivered.
  commitScn: string;
  // The database's current SCN as the last cycle observed it: where the next
  // window ends. A window never reaches up to "now" — see mining.ts.
  observedScn: string;
  // The start position taken together with `observedScn`; it becomes
  // `mineFrom` once the window ending at `observedScn` has been delivered.
  observedMineFrom: string;
}

export interface DeadLetter {
  timestamp: string;
  source: string;
  key: string;
  // "upsert" or "delete". Absent in entries written by earlier versions.
  operation?: string;
  hash?: string;
  scn: string;
  // Present only when the record carried a commit time.
  sourceCommittedAt?: string;
  reason: string;
}

// Local, durable state of the connector:
//
//  - per table: the SCN watermark the next incremental scan starts from;
//  - per row: the hash of the last version ROOTKey accepted, and whether
//    ROOTKey has been told the row was deleted;
//  - per database (logminer mode): the position in the redo stream.
//
// The per-row hash is what makes the connector safe to be approximate
// everywhere else. ORA_ROWSCN is tracked per block unless the table was created
// with ROWDEPENDENCIES, so changing one row marks its block neighbours as
// changed too; a crash can replay a scan or a LogMiner window; a full scan
// re-reads everything. In every case the row is only sent if its hash differs
// from the stored one.
//
// It is a SQLite file rather than a JSON blob because it holds one entry per
// source row: it has to be updated in small transactions without rewriting the
// whole file, and it must not have to fit in memory.
export class StateStore {
  private readonly db: DatabaseSync;
  private readonly deadLetterPath: string;
  private readonly getTableStmt: StatementSync;
  private readonly setTableStmt: StatementSync;
  private readonly getRowStmt: StatementSync;
  private readonly setHashStmt: StatementSync;
  private readonly markSeenStmt: StatementSync;
  private readonly markDeletedStmt: StatementSync;
  private readonly countLiveStmt: StatementSync;
  private readonly countUnseenStmt: StatementSync;
  private readonly listUnseenStmt: StatementSync;
  private readonly getMiningStmt: StatementSync;
  private readonly setMiningStmt: StatementSync;

  constructor(stateDir: string) {
    // 0700: the state holds the primary-key values of every protected row.
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.deadLetterPath = path.join(stateDir, "dead-letter.jsonl");
    this.db = new DatabaseSync(path.join(stateDir, "state.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS source_tables (
        source            TEXT PRIMARY KEY,
        watermark         TEXT,
        last_full_scan_at INTEGER,
        scan_generation   INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS row_hashes (
        source     TEXT NOT NULL,
        key        TEXT NOT NULL,
        hash       TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0,
        deleted    INTEGER NOT NULL DEFAULT 0,
        scn        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (source, key)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mining_state (
        database           TEXT PRIMARY KEY,
        mine_from          TEXT NOT NULL,
        commit_scn         TEXT NOT NULL,
        observed_scn       TEXT NOT NULL,
        observed_mine_from TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
    this.migrate();

    this.getTableStmt = this.db.prepare(
      "SELECT watermark, last_full_scan_at, scan_generation FROM source_tables WHERE source = ?",
    );
    this.setTableStmt = this.db.prepare(
      `INSERT INTO source_tables (source, watermark, last_full_scan_at, scan_generation)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (source) DO UPDATE SET
         watermark = excluded.watermark, last_full_scan_at = excluded.last_full_scan_at,
         scan_generation = excluded.scan_generation`,
    );
    this.getRowStmt = this.db.prepare(
      "SELECT hash, deleted, scn FROM row_hashes WHERE source = ? AND key = ?",
    );
    // SCNs are 8-byte integers; a JavaScript number is exact only up to 2^53.
    this.getRowStmt.setReadBigInts(true);
    this.setHashStmt = this.db.prepare(
      `INSERT INTO row_hashes (source, key, hash, generation, deleted, scn) VALUES (?, ?, ?, ?, 0, ?)
       ON CONFLICT (source, key) DO UPDATE SET
         hash = excluded.hash, generation = excluded.generation, deleted = 0, scn = excluded.scn`,
    );
    this.markSeenStmt = this.db.prepare(
      "UPDATE row_hashes SET generation = ? WHERE source = ? AND key = ?",
    );
    this.markDeletedStmt = this.db.prepare(
      "UPDATE row_hashes SET deleted = 1 WHERE source = ? AND key = ?",
    );
    this.countLiveStmt = this.db.prepare(
      "SELECT COUNT(*) AS n FROM row_hashes WHERE source = ? AND deleted = 0",
    );
    this.countUnseenStmt = this.db.prepare(
      "SELECT COUNT(*) AS n FROM row_hashes WHERE source = ? AND deleted = 0 AND generation <> ?",
    );
    this.listUnseenStmt = this.db.prepare(
      `SELECT key FROM row_hashes
        WHERE source = ? AND deleted = 0 AND generation <> ? AND key > ?
        ORDER BY key LIMIT ?`,
    );
    this.getMiningStmt = this.db.prepare(
      `SELECT mine_from, commit_scn, observed_scn, observed_mine_from
         FROM mining_state WHERE database = ?`,
    );
    this.setMiningStmt = this.db.prepare(
      `INSERT INTO mining_state (database, mine_from, commit_scn, observed_scn, observed_mine_from)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (database) DO UPDATE SET
         mine_from = excluded.mine_from, commit_scn = excluded.commit_scn,
         observed_scn = excluded.observed_scn, observed_mine_from = excluded.observed_mine_from`,
    );
  }

  // Brings a state file written by an earlier version up to the current
  // layout. Adding a column with a default does not rewrite the table, so this
  // is instant even with millions of rows.
  private migrate(): void {
    const columns = (table: string): Set<string> =>
      new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
    if (!columns("source_tables").has("scan_generation")) {
      this.db.exec("ALTER TABLE source_tables ADD COLUMN scan_generation INTEGER NOT NULL DEFAULT 0");
    }
    const rows = columns("row_hashes");
    if (!rows.has("generation")) {
      this.db.exec("ALTER TABLE row_hashes ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
    }
    if (!rows.has("deleted")) {
      this.db.exec("ALTER TABLE row_hashes ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0");
    }
    if (!rows.has("scn")) {
      this.db.exec("ALTER TABLE row_hashes ADD COLUMN scn INTEGER NOT NULL DEFAULT 0");
    }
  }

  private transaction(work: () => void): void {
    this.db.exec("BEGIN");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getTable(source: string): TableState {
    const row = this.getTableStmt.get(source) as
      | { watermark: string | null; last_full_scan_at: number | null; scan_generation: number }
      | undefined;
    return {
      watermark: row?.watermark ?? undefined,
      lastFullScanAt: row?.last_full_scan_at ?? undefined,
      scanGeneration: row?.scan_generation ?? 0,
    };
  }

  setTable(source: string, state: TableState): void {
    this.setTableStmt.run(
      source,
      state.watermark ?? null,
      state.lastFullScanAt ?? null,
      state.scanGeneration,
    );
  }

  // The hash ROOTKey holds for this row, or undefined when the row is unknown
  // or ROOTKey was told it is deleted — in both cases the row has to be sent.
  getHash(source: string, key: string): string | undefined {
    return this.getLive(source, key)?.hash;
  }

  // The live record ROOTKey holds for this key: the hash of its latest version
  // and the SCN of the row when that version was read. Undefined when ROOTKey
  // holds no live record for the key.
  getLive(source: string, key: string): { hash: string; scn: bigint } | undefined {
    const row = this.getRowStmt.get(source, key) as
      | { hash: string; deleted: bigint; scn: bigint }
      | undefined;
    return row && row.deleted === 0n ? { hash: row.hash, scn: row.scn } : undefined;
  }

  // One transaction per accepted batch: either every row of the batch is
  // remembered as sent or none is, so a crash can never leave a row recorded as
  // delivered when it was not.
  setHashes(
    source: string,
    rows: Array<{ key: string; hash: string; scn: string }>,
    generation: number,
  ): void {
    this.transaction(() => {
      for (const row of rows) {
        this.setHashStmt.run(source, row.key, row.hash, generation, BigInt(row.scn));
      }
    });
  }

  // Stamps rows a full scan read but did not need to send.
  markSeen(source: string, keys: string[], generation: number): void {
    this.transaction(() => {
      for (const key of keys) this.markSeenStmt.run(generation, source, key);
    });
  }

  markDeleted(source: string, keys: string[]): void {
    this.transaction(() => {
      for (const key of keys) this.markDeletedStmt.run(source, key);
    });
  }

  countLive(source: string): number {
    return (this.countLiveStmt.get(source) as { n: number }).n;
  }

  // Live rows the full scan of `generation` did not read.
  countUnseen(source: string, generation: number): number {
    return (this.countUnseenStmt.get(source, generation) as { n: number }).n;
  }

  // A page of those rows' keys, in key order, strictly after `afterKey` — paged
  // so that a table with millions of deleted rows never has to fit in memory.
  listUnseen(source: string, generation: number, afterKey: string, limit: number): string[] {
    return (
      this.listUnseenStmt.all(source, generation, afterKey, limit) as Array<{ key: string }>
    ).map((r) => r.key);
  }

  getMining(database: string): MiningState | undefined {
    const row = this.getMiningStmt.get(database) as
      | { mine_from: string; commit_scn: string; observed_scn: string; observed_mine_from: string }
      | undefined;
    return row
      ? {
          mineFrom: row.mine_from,
          commitScn: row.commit_scn,
          observedScn: row.observed_scn,
          observedMineFrom: row.observed_mine_from,
        }
      : undefined;
  }

  setMining(database: string, state: MiningState): void {
    this.setMiningStmt.run(
      database,
      state.mineFrom,
      state.commitScn,
      state.observedScn,
      state.observedMineFrom,
    );
  }

  // Deliberately carries no column values: the dead-letter file is plain text
  // on the agent's disk and is read by operators, so it identifies the row and
  // says why it was rejected, and nothing more.
  appendDeadLetter(entry: DeadLetter): void {
    fs.appendFileSync(this.deadLetterPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }

  close(): void {
    this.db.close();
  }
}
