import oracledb from "oracledb";
import type { Config } from "./config";
import { LogFile, LogMinerDb, LogMinerGapError, MinedRow } from "./mining";

// ORA- codes that mean "the redo this window needs is not there any more":
// a log file that cannot be opened or is not the file the control file
// describes, or a window that the added files do not cover.
const GAP_ERRORS = new Set([308, 1284, 1291, 1292, 1293, 1295, 1371]);

function asGap(err: unknown): unknown {
  const code = (err as { errorNum?: number }).errorNum;
  if (code !== undefined && GAP_ERRORS.has(code)) {
    return new LogMinerGapError((err as Error).message);
  }
  return err;
}

/**
 * The LogMiner session. Thin wrapper around the driver; the decisions (which
 * files, which window, what the rows mean) are made in mining.ts.
 *
 * In a multitenant 19c database this connection must be to CDB$ROOT with a
 * common user: LogMiner cannot be started inside a PDB before 21c.
 */
export async function openLogMiner(cfg: Config): Promise<LogMinerDb> {
  const connection = await oracledb.getConnection({
    user: cfg.logminer.user,
    password: cfg.logminer.password,
    connectString: cfg.logminer.connectString,
    configDir: cfg.oracle.configDir,
    walletLocation: cfg.oracle.walletDir,
    walletPassword: cfg.oracle.walletPassword,
  });
  connection.module = "rootkey-oracle-connector";

  const array = { outFormat: oracledb.OUT_FORMAT_ARRAY };
  // DBMS_LOGMNR.MINE_VALUE renders values with the session's NLS settings.
  // These are the formats schema.ts uses, so a key recovered from the redo log
  // is spelled exactly like the key of the same row read from the table.
  await connection.execute(
    `ALTER SESSION SET NLS_DATE_FORMAT = 'SYYYY-MM-DD"T"HH24:MI:SS' NLS_NUMERIC_CHARACTERS = '.,'`,
  );

  const one = async (sql: string): Promise<Array<string | null>> => {
    const res = await connection.execute<Array<string | null>>(sql, [], array);
    return res.rows![0];
  };

  return {
    async containerName(): Promise<string> {
      return (await one("SELECT SYS_CONTEXT('USERENV', 'CON_NAME') FROM DUAL"))[0]!;
    },

    async prerequisites() {
      const [logMode, supplementalLogMin] = await one(
        "SELECT LOG_MODE, SUPPLEMENTAL_LOG_DATA_MIN FROM V$DATABASE",
      );
      return { logMode: logMode!, supplementalLogMin: supplementalLogMin! };
    },

    async currentScn(): Promise<string> {
      return (await one("SELECT TO_CHAR(CURRENT_SCN) FROM V$DATABASE"))[0]!;
    },

    // GV$ so that, on RAC, transactions open on the other instances count too.
    async minOpenTransactionScn(): Promise<string | undefined> {
      const [scn] = await one(
        "SELECT TO_CHAR(MIN(START_SCN)) FROM GV$TRANSACTION WHERE START_SCN > 0",
      );
      return scn ?? undefined;
    },

    async logFiles() {
      const toLog = (r: Array<string | number>): LogFile => ({
        name: String(r[0]),
        thread: Number(r[1]),
        sequence: Number(r[2]),
        firstChange: String(r[3]),
        nextChange: String(r[4]),
      });
      const online = await connection.execute<Array<string | number>>(
        `SELECT MIN(f.MEMBER), l.THREAD#, l.SEQUENCE#, TO_CHAR(l.FIRST_CHANGE#), TO_CHAR(l.NEXT_CHANGE#)
           FROM V$LOG l JOIN V$LOGFILE f ON f.GROUP# = l.GROUP#
          WHERE l.STATUS <> 'UNUSED'
          GROUP BY l.THREAD#, l.SEQUENCE#, l.FIRST_CHANGE#, l.NEXT_CHANGE#`,
        [],
        array,
      );
      // Only the current incarnation, and only copies this instance can read.
      const archived = await connection.execute<Array<string | number>>(
        `SELECT MIN(a.NAME), a.THREAD#, a.SEQUENCE#, TO_CHAR(a.FIRST_CHANGE#), TO_CHAR(a.NEXT_CHANGE#)
           FROM V$ARCHIVED_LOG a
          WHERE a.NAME IS NOT NULL AND a.DELETED = 'NO' AND a.STATUS = 'A' AND a.STANDBY_DEST = 'NO'
            AND a.RESETLOGS_CHANGE# = (SELECT RESETLOGS_CHANGE# FROM V$DATABASE)
          GROUP BY a.THREAD#, a.SEQUENCE#, a.FIRST_CHANGE#, a.NEXT_CHANGE#`,
        [],
        array,
      );
      return { online: online.rows!.map(toLog), archived: archived.rows!.map(toLog) };
    },

    async *mine(files: string[], fromScn: string, toScn: string, sql: string): AsyncIterable<MinedRow> {
      try {
        for (const [i, file] of files.entries()) {
          await connection.execute(
            `BEGIN DBMS_LOGMNR.ADD_LOGFILE(:f, ${i === 0 ? "DBMS_LOGMNR.NEW" : "DBMS_LOGMNR.ADDFILE"}); END;`,
            { f: file },
          );
        }
        // The online catalog as dictionary: no dictionary build, no extra
        // redo. COMMITTED_DATA_ONLY: rolled-back work never appears, and
        // transactions come back whole, in commit order.
        await connection.execute(
          `BEGIN DBMS_LOGMNR.START_LOGMNR(
             STARTSCN => TO_NUMBER(:a), ENDSCN => TO_NUMBER(:b),
             OPTIONS => DBMS_LOGMNR.DICT_FROM_ONLINE_CATALOG + DBMS_LOGMNR.COMMITTED_DATA_ONLY); END;`,
          { a: fromScn, b: toScn },
        );
      } catch (err) {
        throw asGap(err);
      }

      try {
        const result = await connection.execute<MinedRow>(sql, [], {
          ...array,
          resultSet: true,
          fetchArraySize: 500,
        });
        const rs = result.resultSet!;
        try {
          for (;;) {
            const rows = await rs.getRows(500);
            if (rows.length === 0) break;
            yield* rows;
          }
        } finally {
          await rs.close();
        }
      } catch (err) {
        throw asGap(err);
      } finally {
        await connection.execute("BEGIN DBMS_LOGMNR.END_LOGMNR; END;").catch(() => {
          // The session is closed at the end of the cycle either way.
        });
      }
    },

    async close(): Promise<void> {
      await connection.close();
    },
  };
}
