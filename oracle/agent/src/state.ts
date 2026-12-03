import * as fs from "fs";
import * as path from "path";
import { DatabaseSync, StatementSync } from "node:sqlite";

export interface TableState {
  // Highest ORA_ROWSCN seen so far, as a decimal string. Undefined until the
  // first scan completes.
  watermark?: string;
  // Epoch milliseconds of the last completed full scan.
  lastFullScanAt?: number;
}

export interface DeadLetter {
  timestamp: string;
  source: string;
  key: string;
  hash: string;
  scn: string;
  reason: string;
}

// Local, durable state of the connector. Two things live here:
//
//  - per table: the SCN watermark the next incremental scan starts from;
//  - per row: the hash of the last version ROOTKey accepted.
//
// The per-row hash is what makes the connector safe to be approximate
// everywhere else. ORA_ROWSCN is tracked per block unless the table was created
// with ROWDEPENDENCIES, so changing one row marks its block neighbours as
// changed too; a crash can replay a scan; a full scan re-reads everything. In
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
  private readonly getHashStmt: StatementSync;
  private readonly setHashStmt: StatementSync;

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
        last_full_scan_at INTEGER
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS row_hashes (
        source TEXT NOT NULL,
        key    TEXT NOT NULL,
        hash   TEXT NOT NULL,
        PRIMARY KEY (source, key)
      ) WITHOUT ROWID;
    `);
    this.getTableStmt = this.db.prepare(
      "SELECT watermark, last_full_scan_at FROM source_tables WHERE source = ?",
    );
    this.setTableStmt = this.db.prepare(
      `INSERT INTO source_tables (source, watermark, last_full_scan_at) VALUES (?, ?, ?)
       ON CONFLICT (source) DO UPDATE SET
         watermark = excluded.watermark, last_full_scan_at = excluded.last_full_scan_at`,
    );
    this.getHashStmt = this.db.prepare("SELECT hash FROM row_hashes WHERE source = ? AND key = ?");
    this.setHashStmt = this.db.prepare(
      `INSERT INTO row_hashes (source, key, hash) VALUES (?, ?, ?)
       ON CONFLICT (source, key) DO UPDATE SET hash = excluded.hash`,
    );
  }

  getTable(source: string): TableState {
    const row = this.getTableStmt.get(source) as
      | { watermark: string | null; last_full_scan_at: number | null }
      | undefined;
    return {
      watermark: row?.watermark ?? undefined,
      lastFullScanAt: row?.last_full_scan_at ?? undefined,
    };
  }

  setTable(source: string, state: TableState): void {
    this.setTableStmt.run(source, state.watermark ?? null, state.lastFullScanAt ?? null);
  }

  getHash(source: string, key: string): string | undefined {
    const row = this.getHashStmt.get(source, key) as { hash: string } | undefined;
    return row?.hash;
  }

  // One transaction per accepted batch: either every row of the batch is
  // remembered as sent or none is, so a crash can never leave a row recorded as
  // delivered when it was not.
  setHashes(source: string, rows: Array<{ key: string; hash: string }>): void {
    this.db.exec("BEGIN");
    try {
      for (const row of rows) this.setHashStmt.run(source, row.key, row.hash);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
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
