import * as fs from "fs";
import * as path from "path";
import { DatabaseSync, StatementSync } from "node:sqlite";

export interface TableState {
  // Epoch milliseconds of the last completed full scan. Undefined until the
  // first one completes, and again whenever the table has to be resynchronised.
  lastFullScanAt?: number;
  // Generation of the last full scan that started. Every row a full scan reads
  // is stamped with its generation; the live rows left with an older stamp
  // when the scan completes are the rows that no longer exist in Db2.
  scanGeneration: number;
  // Fingerprint of the scan plan the stored hashes were computed with.
  fingerprint?: string;
  // Set when the last full scan held deletions back (mass-delete valve): the
  // MAX_DELETE_PERCENT that was in force.
  deletesHeld?: number;
  // rowchange mode: the server's CURRENT TIMESTAMP (text) at the start of the
  // last read that completed. Incremental reads start a little before it.
  watermark?: string;
}

export interface DeadLetter {
  timestamp: string;
  source: string;
  // Never the key itself, which can be personal data: a prefix of its SHA-256
  // ("sha256:" + 16 hex digits) and its length in characters. See README.
  keyHash: string;
  keyLength: number;
  operation: string;
  hash?: string;
  scn: string;
  reason: string;
}

// Local, durable state of the connector:
//
//  - per table: when it was last compared in full, and with which plan;
//  - per row: the hash of the last version ROOTKey accepted, and whether
//    ROOTKey has been told the row was deleted.
//
// The per-row hash is what makes the connector safe to be approximate
// everywhere else: a scan re-reads every row, an incremental read overlaps the
// previous one, an UPDATE may set a column to the value it already had. In
// every case the row is only sent if its hash differs from the stored one.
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
  private readonly isRefusedStmt: StatementSync;
  private readonly addRefusedStmt: StatementSync;

  constructor(stateDir: string) {
    // 0700: the state holds the primary-key values of every protected row.
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.deadLetterPath = path.join(stateDir, "dead-letter.jsonl");
    this.db = new DatabaseSync(path.join(stateDir, "state.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS source_tables (
        source            TEXT PRIMARY KEY,
        last_full_scan_at INTEGER,
        scan_generation   INTEGER NOT NULL DEFAULT 0,
        fingerprint       TEXT,
        deletes_held      INTEGER,
        watermark         TEXT
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS row_hashes (
        source     TEXT NOT NULL,
        key        TEXT NOT NULL,
        hash       TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0,
        deleted    INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (source, key)
      ) WITHOUT ROWID;
      -- Rows that have no key the API can take (empty, too long, NUL, not
      -- UTF-8). Remembered by the SHA-256 of what identifies them, so that each
      -- is dead-lettered once and not on every cycle; never the key itself.
      CREATE TABLE IF NOT EXISTS refused_rows (
        source TEXT NOT NULL,
        id     TEXT NOT NULL,
        PRIMARY KEY (source, id)
      ) WITHOUT ROWID;
    `);
    this.isRefusedStmt = this.db.prepare("SELECT 1 AS x FROM refused_rows WHERE source = ? AND id = ?");
    this.addRefusedStmt = this.db.prepare("INSERT OR IGNORE INTO refused_rows (source, id) VALUES (?, ?)");

    this.getTableStmt = this.db.prepare(
      `SELECT last_full_scan_at, scan_generation, fingerprint, deletes_held, watermark
         FROM source_tables WHERE source = ?`,
    );
    this.setTableStmt = this.db.prepare(
      `INSERT INTO source_tables (source, last_full_scan_at, scan_generation, fingerprint, deletes_held, watermark)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (source) DO UPDATE SET
         last_full_scan_at = excluded.last_full_scan_at, scan_generation = excluded.scan_generation,
         fingerprint = excluded.fingerprint, deletes_held = excluded.deletes_held,
         watermark = excluded.watermark`,
    );
    this.getRowStmt = this.db.prepare(
      "SELECT hash, deleted FROM row_hashes WHERE source = ? AND key = ?",
    );
    this.setHashStmt = this.db.prepare(
      `INSERT INTO row_hashes (source, key, hash, generation, deleted) VALUES (?, ?, ?, ?, 0)
       ON CONFLICT (source, key) DO UPDATE SET
         hash = excluded.hash, generation = excluded.generation, deleted = 0`,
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
      | {
          last_full_scan_at: number | null;
          scan_generation: number;
          fingerprint: string | null;
          deletes_held: number | null;
          watermark: string | null;
        }
      | undefined;
    return {
      lastFullScanAt: row?.last_full_scan_at ?? undefined,
      scanGeneration: row?.scan_generation ?? 0,
      fingerprint: row?.fingerprint ?? undefined,
      deletesHeld: row?.deletes_held ?? undefined,
      watermark: row?.watermark ?? undefined,
    };
  }

  setTable(source: string, state: TableState): void {
    this.setTableStmt.run(
      source,
      state.lastFullScanAt ?? null,
      state.scanGeneration,
      state.fingerprint ?? null,
      state.deletesHeld ?? null,
      state.watermark ?? null,
    );
  }

  // Forget that the table was ever compared in full, so the next cycle reads
  // it again. The row hashes stay: they are what keeps that scan from
  // re-sending the rows ROOTKey already holds.
  requireFullScan(source: string): void {
    this.setTable(source, { ...this.getTable(source), lastFullScanAt: undefined });
  }

  // The hash of the live record ROOTKey holds for this row, or undefined when
  // the row is unknown or ROOTKey was told it is deleted — in both cases the
  // row has to be sent.
  getHash(source: string, key: string): string | undefined {
    const row = this.getRowStmt.get(source, key) as { hash: string; deleted: number } | undefined;
    return row && row.deleted === 0 ? row.hash : undefined;
  }

  // One transaction per accepted batch: either every row of the batch is
  // remembered as sent or none is, so a crash can never leave a row recorded as
  // delivered when it was not.
  setHashes(source: string, rows: Array<{ key: string; hash: string }>, generation: number): void {
    this.transaction(() => {
      for (const row of rows) this.setHashStmt.run(source, row.key, row.hash, generation);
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

  // Has a row with no usable key (see refused_rows) been reported before?
  isRefused(source: string, id: string): boolean {
    return this.isRefusedStmt.get(source, id) !== undefined;
  }

  addRefused(source: string, id: string): void {
    this.addRefusedStmt.run(source, id);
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
