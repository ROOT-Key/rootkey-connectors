# Oracle Database Connector

Protects the rows of selected Oracle Database 19c tables in ROOTKey. A small agent (TypeScript, Node.js 22) runs in your network, reads the tables you list with a read-only database user, and sends every new or changed row to the ROOTKey API as a versioned record. When a row is deleted in Oracle, its record is **marked deleted** in ROOTKey — it is not removed: the record and its whole version history stay, and it can be restored.

> **Status: preview.** The agent needs a ROOTKey API that serves `POST /api-v1/connectors/records` as described under [API contract](#api-contract-v2). Against an API without it, the agent logs `rootkey.connector.fatal` on every poll and delivers nothing. It loses nothing either: no position advances until ROOTKey has accepted the rows.

**Why the full row is sent:** ROOTKey's cyber resilience guarantee covers recovery — not just detection. A hash alone can tell you a row was tampered with; it cannot give you the row back. Each record therefore carries the row's column values, and every change becomes a new version of that record.

## What you deploy

Unlike the cloud-storage connectors in this repository, there is no Terraform module: an Oracle database can be on-premises, on OCI, or on any cloud, so the connector is a single container that runs wherever it can reach both the database listener and `api.rootkey.ai`.

| Path | Purpose |
|---|---|
| [`agent/`](agent/) | The connector (source, tests, `Dockerfile`). |
| [`sql/create-connector-user.sql`](sql/create-connector-user.sql) | Creates the read-only database user. Needed in both capture modes. |
| [`sql/create-logminer-user.sql`](sql/create-logminer-user.sql) | Prerequisites and grants for `CAPTURE_MODE=logminer`. |
| [`docker-compose.example.yml`](docker-compose.example.yml) | Hardened example deployment (non-root, read-only filesystem, secrets as files). |
| [`.env.example`](.env.example) | Configuration template. |

**One connector = one Oracle table = one ROOTKey table.** A connector created in the ROOTKey dashboard delivers into exactly one ROOTKey table, so every Oracle table you protect has a connector, and a Connector API Key, of its own. One agent can serve many tables; it refuses to start if two of them would share a key.

## Capture modes

The agent finds changes in one of two ways. Choose per agent with `CAPTURE_MODE`.

| | `rowscn` (default) | `logminer` |
|---|---|---|
| How changes are found | Every poll scans the table for rows whose `ORA_ROWSCN` is above a watermark. | Reads the redo log through LogMiner; re-reads only the rows it names. |
| Cost of a poll | A full table scan, whatever changed (`ORA_ROWSCN` cannot be indexed), plus one `COUNT(*)` — answered from the primary-key index, so cheaper than the scan it comes with. | Proportional to the redo generated since the last poll — by the whole database, not only by the protected tables. Independent of table size. |
| Deletes | Found on the next poll by comparing the row count with the one ROOTKey holds (see [Deletes](#deletes)): within one poll interval. | Found from the log, within about two poll intervals. |
| Changes to your database | None. A user with `CREATE SESSION` and `READ` on the tables. | `ARCHIVELOG` mode, database-wide minimal supplemental logging, and a user allowed to run LogMiner (in a CDB: a common user in the root, which can read the redo of every PDB). |
| Full table reads | First run, then every `FULL_SCAN_INTERVAL_MINUTES`. | First run only — and again after a gap in the redo log or DDL on the table. |
| Use it for | Tables up to a few million rows: reference data, configuration, contracts. Databases where nothing may be changed. | Large or busy tables — tens or hundreds of millions of rows — and wherever a delete must be reflected promptly. |

For a 100-million-row table `rowscn` is the wrong mode: every poll would read all of it. Use `logminer`.

### Choosing a capture mode

The deciding number is how long a change may wait. In both modes it is the pause (`POLL_INTERVAL_SECONDS`, never more than 300 s) plus the length of a cycle, and the cycle is where they differ: `rowscn` scans every table in full on every poll, `logminer` reads the redo generated since the last one.

| Your situation | Use |
|---|---|
| A few million rows or fewer in all, and nothing on the database may be changed | `rowscn` (the default; 60 s pause). The poll is a full scan of each table plus one count. |
| More rows than that, a busy table, or you need the exact commit time of each change | `logminer`. A cycle follows the redo, not the table; deletes are found from the log. |
| `ARCHIVELOG` mode, supplemental logging or a LogMiner user cannot be set up | `rowscn` only: keep the tables few and small enough for the delay you accept. |

The agent never changes mode by itself: `logminer` needs `ARCHIVELOG` mode, database-wide supplemental logging and a user allowed to run LogMiner, all of which are changes only your DBA can make. Instead, after any cycle that makes a change wait more than five minutes, it logs `rootkey.oracle.lag_budget_exceeded` with the slowest tables and what to do. To switch, set `CAPTURE_MODE=logminer` (and the `ORACLE_LOGMINER_*` settings if the LogMiner user is not the main one) and restart: the first cycle reads every table once, sending only what ROOTKey does not already hold.

### What `logminer` mode costs, honestly

- **The first run reads every row and sends it.** That is bounded by the API, not by Oracle: the agent sends one request of at most 100 records at a time, so at *r* requests per second it delivers 100·*r* rows per second. Measured against a real ROOTKey backend on a 4-vCPU development machine, one agent delivered **50–90 rows per second** (about 2 s per 100-record request, one request at a time per table): roughly 3–6 hours for 1 million rows, and weeks for 100 million. That is a test figure, not a production guarantee — plan the initial load of a very large table with ROOTKey before starting it. After the first run only changed rows are sent. An interrupted snapshot resumes without re-sending what was accepted (it still re-reads the table).
- **Local state grows with the table**: one entry per protected row. Measured: **152 bytes per row** with 10-digit numeric keys — about **15 GB for 100 million rows** (more with long keys). On the test machine the state took 1 million inserts in 7.6 s and 200,000 lookups in 1.2 s; put `STATE_DIR` on a local SSD, not on network storage.
- **A change reaches ROOTKey up to two poll intervals after its commit.** A cycle never mines up to "now", only up to the SCN the previous cycle saw (a commit can have an SCN before its redo is on disk).
- **A transaction left open holds the read position back.** LogMiner returns a transaction when it commits, so mining must restart from the first change of the oldest transaction still open. A session that sits idle inside a transaction for hours makes every cycle re-read hours of redo (nothing is sent twice). Kill such sessions, as you would for undo retention.
- **LogMiner runs in the database** and uses its CPU and memory while a window is read. Point the agent at a physical standby if the primary must not carry it — not verified by us; see below.
- **DDL on a protected table** (`TRUNCATE`, `ALTER TABLE … MOVE`, partition maintenance, adding a column) triggers one full read of that table, because the log then no longer says which rows changed. So does a large LOB write on a table without primary-key supplemental logging (see below).

### What was verified, and what was not

Verified against real multitenant Oracle databases, mining from `CDB$ROOT` and reading rows in the PDB, with the SQL scripts of this repository run as they are and **supplemental logging on** — **Oracle Database 21c Express Edition** (21.0.0.0.0) and **Oracle AI Database 26ai Free** (23.26.4.0.0) — in both capture modes:

- initial snapshot; INSERT, UPDATE and DELETE with single and composite keys of type `NUMBER`, `VARCHAR2`, `CHAR` and `DATE`;
- an `UPDATE` that changes a primary-key value: single key, each part and all parts of a composite key, two rows swapping keys in one transaction (the old key is marked deleted, the new one created), and a rolled-back key change (nothing is sent);
- LOB columns: an `UPDATE` that rewrites a large `CLOB`, an `INSERT` with one, and writes through `DBMS_LOB` — with and without primary-key supplemental logging on the table (see [`logminer` mode](#logminer-mode));
- delete followed by re-insert of the same key; a transaction open across several cycles and then committed; ROLLBACK; an API outage in the middle of a window (nothing lost, nothing sent twice);
- archived logs removed while the agent was down (gap → resync → mining resumes); `TRUNCATE`, `ALTER TABLE … MOVE`, an index rebuild;
- in `rowscn` mode, delete detection and the mass-delete safety valve;
- the example deployment itself (`docker-compose.example.yml`, built image, secrets as files, non-root, read-only filesystem), in both modes, on 21c XE;
- a table with columns whose names the API reserves (they are left out, the rest of the row is delivered);
- with the mining user under a Unified Auditing policy and a profile with `SESSIONS_PER_USER 2` (26ai Free; on 21c XE the policy could be created but that image wrote no audit records at all).

An earlier round ran on XE 18c, which cannot enable supplemental logging; nothing in this list relies on it.

**Not verified — test these in your own environment before relying on them:**

- **Oracle 19c itself, RAC, Data Guard standbys (mining on a standby), ASM.** No 19c image was available to us. The code handles several redo threads and reads the log list from `V$LOG` / `V$ARCHIVED_LOG`, but it has only run against single-instance 18c XE, 21c XE and 26ai Free. Those are not 19c.
- **A non-multitenant database** (variant 2a of `create-logminer-user.sql`): every test database was a CDB.
- Key columns of other types (`TIMESTAMP`, `RAW`, `NVARCHAR2`, …) are **refused** in `logminer` mode rather than guessed at: the key of a deleted row is recovered from the redo log and must be spelled exactly like the key the table scan produced.

**Observed, and worth knowing:**

- **Narrowing `CONTAINER_DATA` does not restrict LogMiner.** With `ALTER USER c##rootkey_miner SET CONTAINER_DATA = (CDB$ROOT, <pdb>) CONTAINER = CURRENT` the agent keeps working, and `GV$TRANSACTION` then shows only that PDB — but `V$LOGMNR_CONTENTS` still returned the changes of another PDB, `SQL_REDO` included (same result with `FOR SYS.V_$LOGMNR_CONTENTS`; 21c XE and 26ai Free). The mining user can read the redo of the whole CDB whatever `CONTAINER_DATA` says.
- **A Resource Manager consumer group cannot cap the mining user in a multitenant database.** Its session lives in `CDB$ROOT`, where `DBMS_RESOURCE_MANAGER.CREATE_CONSUMER_GROUP` fails with `ORA-65046: operation not allowed from outside a pluggable database`. Inside the PDB the same statements work, and the row-reading user's sessions do land in the group (26ai Free; 21c XE has no Resource Manager).

If any of this matters for a table, run a periodic full scan as a safety net in `logminer` mode too (`FULL_SCAN_INTERVAL_MINUTES`, e.g. `10080` for weekly).

## How it works

### `rowscn` mode

1. **Find candidates.** Every poll, per table, the agent runs one query: all rows whose `ORA_ROWSCN` is above the table's watermark. `ORA_ROWSCN` is the SCN of the last commit that touched the row.
2. **Drop false positives.** Each row is rendered to canonical text inside the database and hashed (SHA-256). If the hash equals the one stored for that primary key, the row is skipped.
3. **Send.** Changed rows are posted in batches. Only after ROOTKey accepts a batch are its hashes stored.
4. **Advance.** When the whole scan has succeeded, the watermark moves to the highest `ORA_ROWSCN` seen.

Why `ORA_ROWSCN` and not an `UPDATED_AT` column: a timestamp watermark silently loses rows written by a transaction that was still open when the poll ran — the row carries the time of the statement, and becomes visible only after the watermark has moved past it. `ORA_ROWSCN` is assigned at **commit**, so a row that becomes visible later always has an SCN above the watermark. It also needs no column, no index, and no change to your schema.

Why the hash is needed: unless a table was created with `ROWDEPENDENCIES`, Oracle tracks `ORA_ROWSCN` per **block**, so updating one row marks its block neighbours as changed too. The hash makes that harmless — the neighbours are read, compared and skipped.

### `logminer` mode

1. **Snapshot.** On the first run the agent notes the database's current SCN and the start of the oldest open transaction, then reads every table once.
2. **Mine.** Each cycle adds the redo log files covering the next SCN window to a LogMiner session (`DBMS_LOGMNR.ADD_LOGFILE`; 19c has no continuous mining) and reads the committed changes of the protected tables, using the online catalog as dictionary.
3. **Re-read, don't decode.** For an INSERT or UPDATE the log is only used to learn *which* row changed (its `ROWID`). The row is then read from the table with the same query a scan uses and goes through the same hash comparison — so a record is identical whichever mode captured it, and a change LogMiner cannot decode is still captured.
4. **Deletes by key.** A deleted row cannot be read, so its key is recovered from the undo data in the log and a delete is sent for it.
5. **Advance.** Only when the whole window has been delivered does the position move.

**Tables with LOB columns.** With supplemental logging on, LogMiner reports some changes of such a table without a `ROWID`: an `INSERT` or `UPDATE` that writes a LOB stored out of line (roughly, above 4,000 bytes), and any write through `DBMS_LOB`. The agent then finds the row by its key instead. The log names the key only if the table logs it: run `ALTER TABLE … ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS` on every protected table that has a `CLOB`, `NCLOB` or `BLOB` column. Without it nothing is lost, but each such change makes the agent read the whole table again (`rootkey.oracle.logminer_resync`).

In a multitenant database LogMiner must run in `CDB$ROOT` (19c), so the agent holds two connections: a common user in the root for mining, and the ordinary connector user in the PDB for reading rows.

### Deletes

A delete is sent as its own operation and ROOTKey marks the record deleted (`deletedAt`). The record and its history remain and can be restored; if the same key is inserted again later, it becomes a new live record. The agent remembers which keys it has reported deleted, so a delete is sent once and a re-inserted row is sent again even if its values are identical to the deleted one.

In `rowscn` mode a deleted row leaves nothing to find — there is no row to carry an `ORA_ROWSCN` — so every poll compares counts instead. The rows of the poll and `SELECT COUNT(*)` are read in one read-only transaction, so both describe the same moment. After the poll's rows are delivered, ROOTKey holds every row Oracle holds, plus any row deleted since; so if Oracle holds **fewer** rows than ROOTKey holds live, something was deleted, and only then the agent reads the table's key columns (an index, not the table), stamps every key that exists and marks the rest deleted. When the counts agree, nothing is read beyond the count. **A delete is therefore found within one poll interval**, whatever `FULL_SCAN_INTERVAL_MINUTES` says; the periodic full scan is only an integrity net (a restored database, a re-created table). A pass that fails half-way never produces a delete, and the [mass-delete safety valve](#deletes) applies to it too. If the count cannot be read, the poll's rows are still delivered and the agent logs `rootkey.oracle.delete_check_failed`.

**Run against a real database** (Oracle AI Database 26ai Free 23.26.4, one 4-vCPU machine, agent and database on one host, a stand-in for the API): two deletes were found in the poll that followed them, with `SET TRANSACTION READ ONLY`, the key-only pass and `COUNT(*)` all running as designed; a delete and an insert in the same poll were both reported (the counts then differ because the delivered upsert is already counted); a re-inserted key was sent again; and with the flag off no operation carried the field. Cost on a table of rows of about 170 bytes: a poll with nothing changed took **0.2 s at 1 million rows and about 2.1 s at 5 million**; a poll that found a delete took about **4.3 s at 1 million and 27 s at 5 million rows** (the key pass reads every key once). The first poll, which sends every row, took 11–13 s at 1 million and 75 s at 5 million with the API stubbed. Times depend on the buffer cache and the disks: measure one poll on your own table.

**Mass-delete safety valve.** A table that suddenly lost a large share of its rows is far more often an accident — a `TRUNCATE`, a failed load, `ORACLE_TABLES` pointing at the wrong schema — than an intent to delete them, and ROOTKey is the recovery copy for exactly that case. If a full scan finds more than `MAX_DELETE_PERCENT` (default 20) of a table's known rows missing, it sends **no** delete, logs `rootkey.oracle.mass_delete_suspected` and carries on. To confirm the deletions, set `MAX_DELETE_PERCENT=100`; they are sent by the next full scan (in `logminer` mode, set `FULL_SCAN_INTERVAL_MINUTES` to a small value until it has run). Tables with fewer than 100 known rows are exempt. The valve applies to deletions *inferred* by a full scan; individual `DELETE`s read from the redo log in `logminer` mode are facts and are always sent.

## What the time means

ROOTKey records a version's `createdAt` as the moment **it received** the operation. The delay between the commit in your database and that moment is not visible from ROOTKey's side. With `SEND_SOURCE_COMMITTED_AT=true` the agent adds one more field, `sourceCommittedAt`, to every operation:

- It is **your database's clock** where known (the server's `SYSDATE`, converted to UTC), not ROOTKey's.
- **Every operation carries it; it is never absent or null.** Where the agent knows the commit time it sends that. Where it cannot — see the last column of the table below — it sends **the time the agent saw the change**, on the **agent host's clock**. That is an upper bound: the commit happened at or before it, by at most the delay described below. The payload does not say which of the two an operation carries; the table says when each applies. Keep the agent host's clock synchronised (NTP): with a clock that runs behind the database's, a "seen" time can come out earlier than the commit.
- It is **informational**. ROOTKey keeps its own `createdAt`; this field lets you read the gap between the two. It is not part of the row's data, is not hashed, and changes nothing about deduplication or versioning.
- It is **off by default**, so an agent never sends the field to a ROOTKey deployment that does not know it. Turn it on only after your deployment accepts it (an API that does not know the field may refuse the batch with `400`, and the agent would dead-letter every record).
- It never blocks a delivery: a commit time that is missing, unreadable or implausible is replaced by the time the agent saw the change, and the operation is sent.

| Capture mode | Where the commit time comes from | When it is the time the agent saw the change instead |
|---|---|---|
| `logminer` | `COMMIT_TIMESTAMP` of the mined change: the commit time of the transaction that made the last change to that row (or, for a delete, that deleted it) in the window read. | A row the full scan reads (first run, after a gap or DDL) — the scan has no commit time. A delete found by elimination. A change for which the redo log gives no commit time. |
| `rowscn` | — | Always: every operation carries the time the agent saw it (the agent says so at start). In this mode that is up to one poll interval (60 s by default) after the commit, plus the time the poll takes, for an upsert and for a delete alike. |

**Why `rowscn` sends no commit time.** `SCN_TO_TIMESTAMP(ORA_ROWSCN)` is the only candidate, and it is not reliable enough to send. `ORA_ROWSCN` is tracked per block unless the table has `ROWDEPENDENCIES`, so it is an upper bound that can be later than the row's own commit — the same reason the hash filter exists (checked on 26ai Free: updating one row moved the `ORA_ROWSCN` of the 19 untouched rows in its block). From Oracle's documentation (not measured here): `SCN_TO_TIMESTAMP` only maps SCNs still held in `SYS.SMON_SCN_TIME` (about the last five days) and raises `ORA-08181` for older ones, which fails the whole `SELECT` unless every call is wrapped in a PL/SQL function — and the daily full scan reads rows of every age; and its resolution is about three seconds. A time that is sometimes late, sometimes missing and can stop a scan is worse than the time the agent saw the row, which is what `rowscn` sends instead. Deletes found by `rowscn`'s full scan are found by elimination and have no commit time either. **Use `logminer` if the commit time matters.**

**How the time is read in `logminer`.** `COMMIT_TIMESTAMP` is a `DATE` with no time zone, in the clock of the database server. The agent reads the server's offset from UTC in the same statement (`SYSDATE` against `SYS_EXTRACT_UTC(SYSTIMESTAMP)`, rounded to a quarter of an hour) and subtracts it, so the field is UTC to the second. Two consequences: the resolution is one second, and a change committed shortly before a daylight-saving switch of the server's operating system can be an hour off in the one cycle that straddles it (run the database server on UTC to rule that out). The conversion was checked against a live Oracle (26ai Free, `logminer`) with the database server's time zone set to UTC, to Asia/Kolkata (UTC+5:30, which exercises the quarter-hour rounding) and to America/New_York (UTC−5): in every case an insert, an update and a delete each carried a time within one second of the writer's own commit, and a rolled-back insert was never sent. A commit across a daylight-saving switch was **not** tested; compare one test commit with the server's clock on first use.

**How the capture mode changes the expected delay** between the commit and `createdAt` at ROOTKey (the delivery itself, a request of up to 100 records, comes on top):

| Mode and setting | Upserts | Deletes |
|---|---|---|
| `rowscn`, default poll 60 s | up to one poll interval plus the time the poll takes (a full table scan) | the same: found by the count check |
| `logminer`, default poll 60 s | up to about two poll intervals (120 s) | the same: read from the log |

`logminer` is never "now": a window ends at the SCN the previous cycle saw, which is why the bound is two intervals, not one (see [Capture modes](#capture-modes)). With `rowscn`, the commit time is unknown and the delay cannot be read from the data at all.

Like the rest of the agent, the time describes the **row as it was read**. Several changes to one row between two cycles arrive as one version, stamped with the time of the last one the log showed for it; a change committed after the window ended and before the row was read makes the version newer than its stamp until the next cycle, which finds the same row and sends nothing.

## Reliability model

- **At-least-once, no gaps.** If anything fails — database unreachable, API down, agent killed mid-scan — the position stays put and the next poll starts from it again. Rows already delivered are skipped by their hash.
- **Idempotency.** Every upsert carries its content `hash`; the API treats one whose key and hash equal the latest live version as a no-op, and a delete of a key that is unknown or already deleted as a no-op. Replaying a batch — after a crash between the API's answer and the local commit — changes nothing. A delete read from the redo log is additionally never applied over a row the agent read *after* that delete.
- **Transient failures** (network, 408/425/429/5xx — 429 is the organisation's quota) are retried with exponential backoff, then left for the next poll.
- **A rejected record does not block the table.** On a 400 for a batch, the agent splits the batch until it isolates the record the API will not take, delivers the rest, and writes the rejected one to the dead-letter file. (The API applies a batch in order and stops at the offending record; re-sending the ones before it is harmless.) It is offered again the next time the row is read, so it recovers by itself once the cause is fixed.
- **A rejected connector stops the cycle.** 401/403/404/410 mean the key is wrong, belongs to a connector of another type, or its ROOTKey table was deleted or paused — every record would fail. Nothing is dead-lettered; the agent logs `rootkey.connector.fatal` and tries again next poll.
- **Periodic full scan** (`rowscn`: daily by default; `logminer`: off by default). Re-reads every row and sends only those whose hash differs. It is the integrity net for what an SCN watermark cannot know: a database restored to an earlier point in time, a table re-created by an import.
- **A gap in the redo log is repaired, not ignored** (`logminer`). If the log files for the next window are gone — the agent was down longer than archived logs are kept, or the database was opened with `RESETLOGS` — the agent logs `rootkey.oracle.logminer_gap`, reads every table again (sending what changed and reconciling what was deleted, subject to the safety valve) and resumes mining from there.
- **In `logminer` mode one failing table stops the cycle for all of them.** The redo log is a single stream with a single position; skipping a table would mean moving that position past its changes.

## Limitations — read before deploying

- **Intermediate versions can be skipped.** If a row changes three times between two polls, ROOTKey receives the last state only — in both modes, since `logminer` mode re-reads the current row. A row inserted and deleted between two polls is never sent. Lower `POLL_INTERVAL_SECONDS` if you need finer granularity.
- **`rowscn` mode scans the table on every poll.** On a large table the scan is the delay: use `logminer` (see [Capture modes](#capture-modes)). The agent logs `rootkey.oracle.lag_budget_exceeded` when a poll and its pause together pass five minutes.
- **Tables only.** Views, external tables and tables without a usable key are not supported. A table needs a `PRIMARY KEY`, or `keyColumns` configured.
- **Some columns are not sent** — see [Columns that are skipped](#columns-that-are-skipped).
- **Limits of a record** (enforced by the API; the agent applies them itself so that such a row costs no request). A row beyond them is dead-lettered, never truncated:
  - at most **100 columns** — a table with more is refused when the agent plans its query; list the ones to leave out in `excludeColumns`;
  - at most **65,536 bytes in any single value** — a `CLOB` above 64 KB, or a `BLOB` above about 48 KB (it is sent as Base64);
  - at most **1 MB** for the whole record.
- **At most 100 records per request** (`BATCH_SIZE`).
- **A schema change re-versions the table.** Adding or dropping a column changes every row's hash, so every row is sent once more as a new version.
- **Native Network Encryption needs Thick mode.** The driver's default Thin mode supports TLS (`tcps://`) but not `SQLNET.ENCRYPTION_SERVER=REQUIRED`. For such databases, add Oracle Instant Client to the image and set `ORACLE_CLIENT_LIB_DIR`.
- **One agent per state directory.** Two agents sharing a state volume would both send every change.
- **Do not change the key of a table once it is protected.** ROOTKey identifies a record by the key string the agent sends; changing `keyColumns` would make every row a new record.

### Columns that are skipped

The agent sends a column only if it can render its value as text in a form that is the same on every machine — the record's hash is computed over that text. Four kinds of column are left out; in every case **the rest of the row is still protected**.

| Column | Why it is not sent | What you see |
|---|---|---|
| `LONG`, `LONG RAW` | Oracle does not allow these types in SQL expressions, so they cannot be converted inside the query. | `rootkey.oracle.column_skipped`, on full scans |
| `BFILE` | The value is a pointer to a file on the database server's disk; the content is not in the database. | same |
| `XMLTYPE`, object types, collections (`VARRAY`, nested tables), `SDO_GEOMETRY`, `JSON` | No single canonical text form: the same value can be serialised in several ways, and a hash over it would report changes that did not happen. | same |
| Any column listed in `excludeColumns` | You asked for it. It is left out of the query itself. | nothing |
| A column whose name the ROOTKey API reserves: it starts with `__`, contains `constructor`, or is exactly `prototype`, `eval`, `Function`, `setTimeout` or `setInterval` | The API refuses a record that carries such a name (`400`), so the column is left out of the query. The match is case-sensitive: an ordinary upper-case Oracle name such as `CONSTRUCTOR_ID` or `PROTOTYPE` is sent; a quoted lower-case `"constructor_id"` is not. | `rootkey.oracle.column_skipped … reason=reserved_name`, on full scans |

A reserved name cannot be a key column: the agent refuses the table and asks for other `keyColumns`. To protect the content of such a column, expose it under another name (a view with the same key, or a virtual column) and exclude the original.

The connector has no workaround for the first three: if the content of such a column must be protected, it has to exist in a supported type (for XML or JSON documents, a `CLOB`). To silence a warning you have reviewed, add the column to `excludeColumns`.

## Prerequisites

- Oracle Database **19c** (single instance, RAC, or a PDB of a multitenant database). `rowscn` mode only uses features available since 12.1.0.2.
- For `logminer` mode: `ARCHIVELOG` mode and minimal supplemental logging — both checked at startup, with a precise error if missing — and archived logs kept on disk for longer than the agent may be stopped.
- Network access from the agent to the database listener and, outbound over HTTPS, to the ROOTKey API.
- Docker, or Node.js 22.13+ to run the agent directly.
- One connector per table, created in the ROOTKey dashboard, and its **Connector API Key**.

## Setup

1. **Create the database user.** Edit the password and table list in [`sql/create-connector-user.sql`](sql/create-connector-user.sql) and run it as a DBA, connected to the PDB that holds the tables. For `logminer` mode, also work through [`sql/create-logminer-user.sql`](sql/create-logminer-user.sql) with your DBA.
2. **Create one connector per table** in the ROOTKey dashboard and copy each Connector API Key.
3. **Configure and start the agent:**

```bash
cp .env.example .env
```

```bash
mkdir -p secrets && chmod 700 secrets
```

One key file per table, named as in `ORACLE_TABLES` and `docker-compose.example.yml`:

```bash
printf '%s' 'rk_conn_xxxxxxxxxxxxxxxxxxxx' > secrets/key_hr_employees
```

```bash
printf '%s' 'the-database-password' > secrets/oracle_password
```

```bash
chmod 644 secrets/*
```

The agent runs as an unprivileged user inside the container (uid 1000) and has to read these files; the `secrets` directory itself stays `700`, which is what keeps other users of the host away from them. With `chmod 600` the agent can read them only if your own uid happens to be 1000 — as `root`, or any other user, it stops with `EACCES: permission denied, open '/run/secrets/…'`.

```bash
docker compose -f docker-compose.example.yml up -d --build
```

`.env` and `secrets/` are git-ignored. Pin the checkout to a release tag before building, so that two deployments a week apart run the same code.

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `ORACLE_CONNECT_STRING` | yes | — | Easy Connect string, e.g. `db.example.com:1521/ORCLPDB1` or `tcps://db.example.com:2484/ORCLPDB1`. |
| `ORACLE_USER` | yes | — | The connector's database user. |
| `ORACLE_PASSWORD` / `ORACLE_PASSWORD_FILE` | yes | — | Its password, or the path of a file containing it. |
| `ORACLE_TABLES` | yes | — | Tables to protect, each with its Connector API Key — see below. |
| `ROOTKEY_API_KEY` / `ROOTKEY_API_KEY_FILE` | no | — | Key for a table that names none of its own. Only usable when that leaves no two tables with the same key — in practice, with a single table. |
| `CAPTURE_MODE` | no | `rowscn` | `rowscn` or `logminer` — see [Capture modes](#capture-modes). |
| `ORACLE_LOGMINER_CONNECT_STRING`, `ORACLE_LOGMINER_USER`, `ORACLE_LOGMINER_PASSWORD` / `_FILE` | no | the main connection | Connection used to run LogMiner. In a multitenant database: a service of `CDB$ROOT` and a common user. |
| `ROOTKEY_API_URL` | no | `https://api.rootkey.ai` | ROOTKey API base URL. Must use `https://`. |
| `ROOTKEY_RECORDS_PATH` | no | `/api-v1/connectors/records` | Path of the records endpoint. |
| `ORACLE_DATABASE_LABEL` | no | PDB / database name | Name of this database as ROOTKey sees it. Set it if two databases share a name. Do not change it afterwards: the local state is filed under it. |
| `POLL_INTERVAL_SECONDS` | no | `60` | Pause between the end of one cycle and the start of the next (5–300: every change waits for it, so it cannot be longer than five minutes). |
| `FULL_SCAN_INTERVAL_MINUTES` | no | `1440` (`rowscn`), `0` (`logminer`) | How often to read every row again, as an integrity net: deletes do not wait for it. `0` disables it. |
| `MAX_DELETE_PERCENT` | no | `20` | A full scan that finds more than this share of a table missing sends no delete (see [Deletes](#deletes)). `100` disables the check. |
| `BATCH_SIZE` | no | `100` | Maximum records per request (1–100). Requests are also capped at 4 MiB. |
| `MAX_RECORD_BYTES` | no | `1048576` | Rows larger than this are dead-lettered. Cannot exceed 1 MB. |
| `SEND_SOURCE_COMMITTED_AT` | no | `false` | Send `sourceCommittedAt` on every operation: the commit time on the database's clock (`logminer`), else the time the agent saw the change (see [What the time means](#what-the-time-means)). Turn it on only once your ROOTKey deployment accepts the field. `true` or `false`. |
| `STATE_DIR` | no | `/var/lib/rootkey-oracle` | Where positions, hashes and the dead-letter file are kept. Must be persistent. About 150 bytes per protected row. |
| `ORACLE_CONFIG_DIR` | no | — | Directory with `tnsnames.ora` / `sqlnet.ora`. |
| `ORACLE_WALLET_DIR`, `ORACLE_WALLET_PASSWORD` / `_FILE` | no | — | Directory with `ewallet.pem`, for TLS with a wallet. |
| `ORACLE_CLIENT_LIB_DIR` | no | — | Oracle Instant Client directory. Setting it switches the driver to Thick mode. |
| `LOGMINER_SKIP_PREREQUISITE_CHECK` | no | `false` | **Test databases only.** Starts `logminer` mode although `ARCHIVELOG` or supplemental logging is missing. Without supplemental logging LogMiner can silently omit transactions; never set this in production. |

`ORACLE_TABLES` is JSON: one entry per table, names used exactly as written.

```json
[
  { "schema": "HR",  "table": "EMPLOYEES", "apiKeyFile": "/run/secrets/key_hr_employees", "excludeColumns": ["PASSWORD_HASH"] },
  { "schema": "FIN", "table": "LEDGER",    "apiKeyFile": "/run/secrets/key_fin_ledger",   "keyColumns": ["BOOK", "ENTRY_NO"] }
]
```

- `apiKeyFile` — path of a file holding the Connector API Key of this table's connector. `apiKey` takes the key inline instead; prefer the file. The agent refuses to start when a table has no key or two tables have the same one, and never logs a key.
- `excludeColumns` — columns that must never leave the database. They are left out of the query itself, not filtered afterwards.
- `keyColumns` — the columns that uniquely identify a row, for tables with no `PRIMARY KEY` constraint.

For a single table there is a short form, whose names are upper-cased as Oracle does for unquoted identifiers, with the key in `ROOTKEY_API_KEY` or `ROOTKEY_API_KEY_FILE`:

```
ORACLE_TABLES=HR.EMPLOYEES
```

**Upgrading from the first preview:** the state file is upgraded in place on first start. `ROOTKEY_API_KEY` with several tables is no longer accepted — give each table its key. Deletes that happened before the upgrade are reported by the first full scan after it.

## API contract (v2)

One request per batch; a batch always belongs to a single source table.

```
POST {ROOTKEY_API_URL}/api-v1/connectors/records
x-api-key: {Connector API Key of the table}
Content-Type: application/json
```

```json
{
  "source": {
    "type": "oracle",
    "database": "ORCLPDB1",
    "schema": "HR",
    "table": "EMPLOYEES",
    "keyColumns": ["EMPLOYEE_ID"]
  },
  "records": [
    {
      "operation": "upsert",
      "key": "1042",
      "hash": "sha256:6f4653966816e49b446a32138f9264481eb537f210b445943c6a58ca14d92dc5",
      "scn": "1763786",
      "data": { "EMPLOYEE_ID": 1042, "NAME": "Ana Silva", "SALARY": 1234.5, "HIRED": "2020-02-29T00:00:00" }
    },
    { "operation": "delete", "key": "977", "scn": "1763801" }
  ]
}
```

With `SEND_SOURCE_COMMITTED_AT=true` in `logminer` mode, an operation whose commit time is known also carries `"sourceCommittedAt": "2026-03-05T10:20:30.000Z"`.

| Field | Meaning |
|---|---|
| `source` | Where the records come from. The ROOTKey table is determined by the API key, not by this. |
| `operation` | `upsert` — store this row as a new record, or as a new version of the record with this key. `delete` — mark the record with this key deleted (`deletedAt`); its history stays and it can be restored. |
| `key` | The primary-key value. A single-column key is its plain value (`"1042"`); a composite key is a JSON array in key-column order (`"[\"A-1\",2]"`). ROOTKey versions a record by this string. |
| `hash` | Upserts only. SHA-256 over the row's `[column, value]` pairs sorted by column name, serialised as JSON. Doubles as the idempotency key. |
| `scn` | Upsert: `ORA_ROWSCN` of the row when it was read — an upper bound on the SCN of the commit that produced this version. Delete: the commit SCN of the delete (`logminer`), or the watermark of the full scan that found the row gone (`rowscn`). A string: SCNs can exceed 2^53. |
| `data` | Upserts only. The row. |
| `sourceCommittedAt` | Optional, informational. When the change was committed, on the database's own clock — or, where the agent cannot know that, when it saw the change — as an ISO 8601 UTC string. Sent on every operation if `SEND_SOURCE_COMMITTED_AT=true`, never otherwise — see [What the time means](#what-the-time-means). Never part of `data` or of the `hash`. |

A batch holds at most 100 records and is applied in array order. What the agent expects back:

| Response | Agent behaviour |
|---|---|
| `200` (any `2xx`) | The whole batch was applied. The body lists one result per record, in order — `{"results":[{"key":"1042","status":"created"}]}`, with status `created`, `versioned`, `unchanged`, `deleted` or `not_found` — which the agent does not need: an upsert whose key and hash equal the latest live version is a no-op (`unchanged`), and so is a delete of an unknown or already deleted key (`not_found`). |
| `401`, `403`, `404`, `410` | The connector is refused: wrong key, a key of a connector that is not an Oracle connector (403), wrong endpoint, or its ROOTKey table deleted or paused (410). Stop the cycle, retry next poll. Never dead-lettered. |
| `408`, `425`, `429`, `5xx` | Retry with backoff. `429` means the organisation's quota is exceeded. |
| `400` (`errorCode: invalid_connector_request`), any other `4xx` | A record is unacceptable. The records before it in the batch have already been applied. The batch is split and re-posted until the record is isolated, which is then dead-lettered. |
| `413` | The request body is above the API's 5 MB limit; nothing was applied. The batch is split in half and each half re-posted, until it fits. The agent keeps a request below 4 MB of records (and a record below 1 MB), so this is not expected; a single record that still gets `413` is dead-lettered. |

### How column values are encoded

Values are converted to text **inside the database** with fixed formats, so the output — and therefore the hash — does not depend on the session's NLS settings or on the time zone of the machine the agent runs on.

| Oracle type | JSON value |
|---|---|
| `NUMBER`, `FLOAT`, `BINARY_FLOAT`, `BINARY_DOUBLE` | A number when it survives the round trip exactly (`1234.5`); otherwise a string (`"12345678901234567890123456789012345678"`). `NUMBER` holds 38 digits, a JSON number about 15 — the connector never rounds. |
| `VARCHAR2`, `NVARCHAR2`, `CHAR`, `NCHAR`, `CLOB`, `NCLOB` | String. `CHAR` keeps its padding. |
| `DATE` | `"2020-02-29T00:00:00"` |
| `TIMESTAMP` | `"2021-03-04T05:06:07.891000000"` |
| `TIMESTAMP WITH TIME ZONE` | `"2021-03-04T05:06:07.891000000+01:00"` |
| `TIMESTAMP WITH LOCAL TIME ZONE` | UTC: `"2021-03-04T05:06:07.000000000Z"` |
| `INTERVAL …` | Oracle's text form, e.g. `"+01 02:03:04.000000"` |
| `RAW` | Hex string. |
| `BLOB` | Base64 string. |
| `ROWID`, `UROWID` | String. |
| `NULL` | `null` |

## Secrets and local state

- **Secrets** are read from files (`*_FILE`, `apiKeyFile`) or environment variables, held in memory, and never logged or written to disk by the agent. Error messages include the API's response body (truncated), never an API key.
- There is one Connector API Key per table. A key only ever travels in the `x-api-key` header of requests for its own table.
- **`state.db`** (SQLite, in `STATE_DIR`) holds, per protected row, its **primary-key value**, the SHA-256 of its content, the SCN it was read at and whether it was reported deleted — not the row's other column values. Treat it as you would a list of your primary keys. Size: about 150 bytes per row.
- **`dead-letter.jsonl`** holds, per rejected record, the table, key, operation, hash, SCN and the reason. No column values.
- Both are created with owner-only permissions. Losing them is safe but not free: the next start re-reads every table and re-sends every row, which the API's idempotency turns into no-ops. One thing is lost with them: rows deleted in Oracle whose delete had not been sent yet stay live in ROOTKey, because the agent no longer knows it ever sent them.

## Observability

The agent logs to stdout/stderr. **Stable log markers** (use these for alerting):

| Marker | Meaning | Suggested alert |
|---|---|---|
| `rootkey.connector.fatal` | The API refused the connector (401/403/404/410), or the agent could not start. Nothing is being delivered for that table. | Any occurrence → page. |
| `rootkey.oracle.cycle_failed` | The agent could not connect to the database, or — in `logminer` mode — the cycle failed for any reason (the reason is in the line). | More than a few in a row. |
| `rootkey.oracle.table_failed` | `rowscn` mode: one table could not be synced (dropped, grant revoked, no key, more than 100 columns, API unavailable). Other tables continue. | Any occurrence. |
| `rootkey.record.dead_letter` | A record was rejected for good or is beyond the size limits. Details are in `dead-letter.jsonl`. | Any occurrence. |
| `rootkey.oracle.delete_check_failed` | `rowscn`: the row count could not be read, so deletes of this poll were not looked for. The poll's rows were delivered. | Any repeated occurrence. |
| `rootkey.oracle.lag_budget_exceeded` | A poll and its pause together took more than five minutes: a change can wait longer than that. The line names the slowest tables. | Any occurrence → see [Choosing a capture mode](#choosing-a-capture-mode). |
| `rootkey.oracle.mass_delete_suspected` | A full scan or the delete check found more than `MAX_DELETE_PERCENT` of a table missing. **No delete was sent.** | Any occurrence → a person decides. |
| `rootkey.oracle.logminer_gap` | The redo log no longer covers the position to resume from. The tables are being read again in full. | Any occurrence — check archived-log retention. |
| `rootkey.oracle.logminer_resync` | DDL, or a change the log could not describe, on one table. That table is being read again in full. | Review if frequent. If the reason mentions a LOB, add primary-key supplemental logging to the table. |
| `rootkey.oracle.logminer_prerequisites_unchecked` | `LOGMINER_SKIP_PREREQUISITE_CHECK` is set and the database does not meet the prerequisites. | Must never appear in production. |
| `rootkey.oracle.column_skipped` | A column is not sent and not protected: `reason=unsupported_type`, or `reason=reserved_name` (the API refuses the name). Logged on full scans. | Review once. |

A successful sync that delivered something logs one line:

```
Synced HR.EMPLOYEES (incremental): scanned=2 sent=1 unchanged=1 deleted=0 dead_lettered=0 watermark=1763883
```

In the database, the agent's sessions are identifiable by `MODULE = 'rootkey-oracle-connector'` in `V$SESSION`.

## Verification

Change a row in a protected table and commit:

```sql
UPDATE hr.employees SET salary = salary + 1 WHERE employee_id = 1042;
COMMIT;
```

Within one poll interval (`logminer` mode: two) the agent logs a `Synced HR.EMPLOYEES … sent=1` line and a new version of record `1042` appears in ROOTKey. Delete a row and commit: in `logminer` mode the record is marked deleted within two poll intervals, in `rowscn` mode after the next full scan.

If nothing arrives:

1. **Read the agent's log** — `docker compose -f docker-compose.example.yml logs -f`. Every failure mode has a marker from the table above, with the Oracle or API error in the `reason`.
2. **`EACCES: permission denied, open '/run/secrets/…'`** — the container's user (uid 1000) cannot read the secret files: `chmod 644 secrets/*` (the directory stays `700`).
3. **`table not found or not readable`** — the `READ` grant is missing, or the name's case does not match (use the JSON form of `ORACLE_TABLES` for case-sensitive names).
4. **`NJS-116` / "password verifier type … is not supported"** — the user has only a 10G password verifier. Reset the password with a current `SQLNET.ALLOWED_LOGON_VERSION_SERVER`.
5. **`ORA-01555` during a scan** — the scan runs longer than the undo retention allows. Poll a standby, or raise `UNDO_RETENTION`.
6. **`CAPTURE_MODE=logminer cannot be used: …`** — the database is not in `ARCHIVELOG` mode or minimal supplemental logging is off. See [`sql/create-logminer-user.sql`](sql/create-logminer-user.sql).
7. **`ORA-01031` / `ORA-00942` in `logminer` mode** — a grant of `create-logminer-user.sql` is missing, or (multitenant) `ORACLE_LOGMINER_CONNECT_STRING` points at the PDB instead of the root.
8. **`HR.T has no Connector API Key` / `… use the same Connector API Key`** — every table needs its own connector; see [Configuration](#configuration).

## Development

```bash
cd agent && npm ci && npm run typecheck && npm test
```

The unit tests replace the database and the redo log with in-memory stand-ins. `agent/src/oracle.ts` and `agent/src/logminer.ts`, the thin wrappers around the `node-oracledb` driver, are excluded from coverage on purpose: they were verified against a real Oracle database rather than against mocks of the driver — see [What was verified, and what was not](#what-was-verified-and-what-was-not).

## License

Copyright 2026 ROOTKey. Licensed under the [Apache License, Version 2.0](../LICENSE).
