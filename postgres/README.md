# PostgreSQL Connector

Protects the rows of selected PostgreSQL tables in ROOTKey. A small agent (TypeScript, Node.js 22) runs in your network, reads the tables you list with a read-only database role, and sends every new or changed row to the ROOTKey API as a versioned record. When a row is deleted in PostgreSQL, its record is **marked deleted** in ROOTKey — it is not removed: the record and its whole version history stay, and it can be restored.

> **Status: preview.** The agent needs a ROOTKey API that serves `POST /api-v1/connectors/records` for connectors of type `postgres`, as described under [API contract](#api-contract-v2). Against an API without it, the agent logs `rootkey.connector.fatal` on every cycle and delivers nothing. It loses nothing either: no position advances until ROOTKey has accepted the rows.

**Why the full row is sent:** ROOTKey's cyber resilience guarantee covers recovery — not just detection. A hash alone can tell you a row was tampered with; it cannot give you the row back. Each record therefore carries the row's column values, and every change becomes a new version of that record.

## What you deploy

Unlike the cloud-storage connectors in this repository, there is no Terraform module: a PostgreSQL database can be on-premises or on any cloud, so the connector is a single container that runs wherever it can reach both the database and `api.rootkey.ai`.

| Path | Purpose |
|---|---|
| [`agent/`](agent/) | The connector (source, tests, `Dockerfile`). |
| [`sql/create-connector-user.sql`](sql/create-connector-user.sql) | Creates the read-only database role. Needed in both capture modes. |
| [`sql/create-replication-user.sql`](sql/create-replication-user.sql) | Prerequisites, role attribute and publication for `CAPTURE_MODE=logical`. |
| [`docker-compose.example.yml`](docker-compose.example.yml) | Hardened example deployment (non-root, read-only filesystem, secrets as files). |
| [`.env.example`](.env.example) | Configuration template. |

**One connector = one PostgreSQL table = one ROOTKey table.** A connector created in the ROOTKey dashboard delivers into exactly one ROOTKey table, so every table you protect has a connector, and a Connector API Key, of its own. One agent can serve many tables of one database; it refuses to start if two of them would share a key.

## Capture modes

The agent finds changes in one of two ways. Choose per agent with `CAPTURE_MODE`.

| | `scan` (default) | `logical` |
|---|---|---|
| How changes are found | Every cycle reads each table in primary-key order and compares every row's hash with the one stored locally. | Reads the write-ahead log through a replication slot (built-in `pgoutput` plugin); re-reads only the rows it names. |
| Cost of a cycle | One ordered pass over the whole table, whatever changed. | Proportional to the WAL written since the last cycle — by the whole database, not only by the protected tables. Independent of table size. |
| Deletes | Found by the same pass, so within one cycle. | Read from the WAL, within one poll interval. |
| Changes to your database | None. A role with `CONNECT`, `USAGE` on the schema and `SELECT` on the tables. | `wal_level = logical` (a restart if it is not set), a publication listing the tables, the `REPLICATION` attribute on a role, and one replication slot — which **retains WAL while the agent is not consuming it**. |
| Where it can connect | Primary or a hot standby. | The primary. |
| Full table reads | Every cycle. | First run only — and again after `TRUNCATE`, a change of the table's columns, or a lost slot. |
| Use it for | Tables up to a few million rows: reference data, configuration, contracts. Databases where nothing may be changed. | Large or busy tables — tens or hundreds of millions of rows — and wherever a change must be reflected within seconds. |

### Choosing a capture mode

The deciding number is how long a change may wait. In both modes it is the pause (`POLL_INTERVAL_SECONDS`, never more than 300 s) plus the length of a cycle, and the cycle is where they differ: `scan` reads every row of every table on every cycle, `logical` only what changed.

| Your situation | Use |
|---|---|
| All the tables together hold up to a few million rows (about 10 s of cycle per million rows), and nothing on the server may be changed | `scan` (the default; 60 s pause). Worst-case delay: the pause plus ~10 s per million rows. |
| More rows than that, or writes you want reflected within seconds | `logical`. A cycle follows the changes, not the table; 10 s pause by default. |
| PostgreSQL 12 or earlier | `logical` is refused: it needs 13 or later. `scan` is not refused, but these versions are not verified (see [What was verified](#what-was-verified-and-what-was-not)); if you use it, keep the tables few and small enough for the delay you accept. |
| A hot standby, with no access to the primary | `scan` only: `logical` needs the primary. |
| You cannot set `wal_level = logical` (a restart), grant `REPLICATION`, or tolerate a replication slot retaining WAL if the agent stops | `scan`. |

The agent never changes mode by itself: `logical` needs things only you can set up (the restart, the role, the publication, and a slot that can fill the disk if the agent stops), and the agent's role is read-only. Instead it tells you: at start, in `scan` mode, it compares the planner's row estimates with the budget and logs `rootkey.postgres.tables_too_large_for_scan` (assuming 45,000 rows read per second, about half of what was measured); and after any cycle that makes a change wait more than five minutes it logs `rootkey.postgres.lag_budget_exceeded` with the slowest tables and what to do. To switch, follow [`sql/create-replication-user.sql`](sql/create-replication-user.sql), set `CAPTURE_MODE=logical` and restart the agent: the first cycle reads every table once, sending only what ROOTKey does not already hold.

Why `scan` has no cheaper incremental step: PostgreSQL keeps no per-row change stamp a reader could ask "what changed since" of. `xmin` is a 32-bit counter that wraps around, cannot be indexed, and says nothing about deleted rows; an `updated_at` column silently loses rows written by a transaction that was still open when the poll ran. Without the WAL the only complete answer is to read the table and compare, so that is what `scan` mode does — honestly, on every cycle. For a 100-million-row table it is the wrong mode: use `logical`.

### What `logical` mode costs, honestly

- **A replication slot retains WAL.** PostgreSQL keeps every WAL segment the agent has not confirmed. While the agent runs, that is seconds of WAL. If the agent is stopped, or cannot reach ROOTKey, WAL accumulates in `pg_wal` — **without limit by default**, until the disk is full and the database stops. Set `max_slot_wal_keep_size` (PostgreSQL 13+) to the amount of disk you are willing to spend: beyond it PostgreSQL invalidates the slot instead, and the agent recovers by itself with a full re-read (`rootkey.postgres.replication_gap`). Monitor `pg_replication_slots` either way, and **drop the slot when you retire the connector**. The query and the commands are in [`sql/create-replication-user.sql`](sql/create-replication-user.sql).
- **The first run reads every row and sends it.** That is bounded by the API, not by PostgreSQL: the agent sends one request of at most 100 records at a time, so at *r* requests per second it delivers 100·*r* rows per second. Measured against a real ROOTKey backend on a 4-vCPU development machine, one agent delivered **50–90 rows per second** (about 2 s per 100-record request, one request at a time per table): roughly 3–6 hours for 1 million rows, and weeks for 100 million. That is a test figure, not a production guarantee — plan the initial load of a very large table with ROOTKey before starting it. After the first run only changed rows are sent. An interrupted first run resumes without re-sending what was accepted (it still re-reads the table).
- **Local state grows with the table**: one entry per protected row. Measured: **137 bytes per row** with 10-digit keys — about **14 GB for 100 million rows** (more with long keys). On the test machine the state took 1 million inserts in 10 s and 200,000 lookups in 0.7 s; put `STATE_DIR` on a local SSD, not on network storage.
- **Decoding runs in the database** and uses its CPU while a window of WAL is read; a very large transaction is decoded in one piece (spilling to disk on the server beyond `logical_decoding_work_mem`). The agent itself fetches it in pieces and never holds more than 500 changed keys in memory.
- **The whole database's WAL is decoded**, not only the protected tables'. A database that writes heavily to other tables costs decoding time on every cycle even when nothing protected changed (the agent still moves the slot forward, so that WAL is not retained).
- **A transaction that stays open holds the slot's WAL back** (not the delivery of other transactions): the slot cannot release WAL older than the oldest transaction still running. Creating the slot on the first cycle also waits for the transactions open at that moment to end.
- **`TRUNCATE` or a column change on a protected table** triggers one full read of that table.
- **A failover costs one full read**, unless the slot survives it. The agent creates an ordinary slot, which exists on the primary only: after a promotion it reports `rootkey.postgres.replication_gap`, creates a new slot and reads every table again (nothing is lost; rows are compared, only differences are sent). On PostgreSQL 17+ you can avoid that by creating the slot yourself, before the agent's first run, as a failover slot — `SELECT pg_create_logical_replication_slot('rootkey_connector', 'pgoutput', false, false, true);` — with slot synchronisation configured on the standby (`sync_replication_slots = on`, `hot_standby_feedback = on`, a physical slot, `dbname` in `primary_conninfo`). In every case the standby must run with `wal_level = logical`.

### What was verified, and what was not

Verified end to end against real PostgreSQL servers — everything below on **16**, and the core flow of both modes (153 checks: initial load, changes, key updates, TOAST, `TRUNCATE`, restart, outage, slot loss, refusals) on **13.23, 14.25, 15.20, 17.12 and 18.7** as well — single instance, `wal_level = logical`, with the roles and publication created by the scripts in [`sql/`](sql/) and a stand-in for the ROOTKey endpoint that enforces the wire contract — in **both** modes unless noted:

- initial load of five tables (25,000-row table paged in pages of 1,000; composite key; quoted mixed-case identifiers; a partitioned table);
- INSERT, UPDATE and DELETE with single and composite keys, made from a session with another `TimeZone` and `DateStyle`; exactly the changed records were sent;
- an UPDATE of a primary-key value, single and composite (old key marked deleted, new key created);
- an UPDATE that leaves a 50 KB TOASTed column untouched (the record keeps the complete value);
- `TRUNCATE` (held back by the safety valve on a large table, released by raising `MAX_DELETE_PERCENT`; sent directly on a small table);
- agent restart, an API outage in the middle of a cycle, and — `logical` — a failure after delivery but before the slot was advanced: nothing was sent twice, nothing was lost;
- a row above the 64 KB value limit (dead-lettered, the rest of the batch delivered, the row delivered once shortened);
- the renderings listed under [How column values are encoded](#how-column-values-are-encoded), including `NaN`, `Infinity`, `-infinity`, a BC date and values beyond 2^53;
- `logical` only: 3,000 concurrent transactions during the initial load; 12,000 single-row transactions in one cycle (several read windows); one transaction of 150,000 changes; a table with `REPLICA IDENTITY FULL` and `keyColumns`; adding a column; the slot dropped while the agent was stopped, dropped and re-created by someone else, and invalidated by `max_slot_wal_keep_size` — each detected, followed by a resync that sent only the differences; WAL written only to unpublished tables (the slot still advances); a separate replication role; and the refusals — `wal_level` not `logical`, publication missing or not publishing deletes, table not in it, partitioned table without `publish_via_partition_root`, view, no key, nullable key, key outside the replica identity, `REPLICA IDENTITY NOTHING`, missing `SELECT`, missing `REPLICATION` — each with nothing delivered and no slot created;
- TLS with `POSTGRES_SSL_MODE=require`, and `verify-full` with a CA file (accepted with a matching host name, refused without).
- **the Docker image and [`docker-compose.example.yml`](docker-compose.example.yml)** as they are in this folder: the image builds, the container runs as uid 1000 with a read-only filesystem, no capabilities and `no-new-privileges`, reads its secrets from files, and delivered the initial load and later changes in both modes (in `logical`, after `sql/create-replication-user.sql`). The host user was `root` (uid 0), which is how the file-permission rule in [Quick start](#quick-start) was found: with `chmod 600` on the secret files the container stopped with `EACCES`;
- **`scan` against a hot standby** (streaming replication, 16): initial load, exact changes after replay, an untouched TOASTed column, the safety valve, restart — and no write attempted on the standby;
- **failover** (`logical`, standby promoted while the agent was running). On 16, with the slot the agent creates: the agent logged `rootkey.postgres.replication_gap` (`the slot no longer exists`), created a new slot on the new primary and read the tables again; what ROOTKey held afterwards equalled the tables, including the changes made around the promotion. On 17 with a slot created by the DBA with `failover => true` and already synchronised to the standby (`sync_replication_slots = on`): no gap and no full read — the agent continued from the synchronised slot and delivered exactly the pending changes. When the promotion came before the slot was synchronised (still marked temporary on the standby), the result was the gap and the full read again. The standby needs `wal_level = logical` too, or the agent refuses to start against it once promoted;
- **synchronous replication with a stalled standby** (`synchronous_standby_names` set, standby paused, three commits waiting): the cycle failed after 10 s with `transactions found in the WAL are still not visible to readers`, nothing was sent and the slot did not move; once the standby resumed, the three rows were delivered once;
- **PgBouncer 1.26 in session mode**, both capture modes, with other sessions of the same role on the pooler and role-level defaults that differ from the agent's settings: every record identical to those of an agent connected directly. Transaction mode is **not** supported — see [Limitations](#limitations--read-before-deploying);
- **`citext`, `ltree`, `hstore`** columns (and `citext[]`, `ltree[]`, a `citext` primary key), with the extensions installed in a schema outside the `search_path`: same hashes in both modes and from a second agent in another session; rewriting an `hstore` with its keys in another order sends nothing;
- **reserved column names**: a table with columns `constructor_name` and `__v` — both left out, `rootkey.postgres.column_skipped … reason=reserved_name` logged, the rest of each row delivered and no request refused.

Measured on the test machine, with the database and the stand-in endpoint on the same host (so these are the agent's own ceiling, not what a network and the real API will give): initial load of 25,000 rows in 0.9 s; a `scan` cycle over 25,000 unchanged rows in 0.34 s; an idle `logical` cycle in 0.05 s; one transaction of 150,000 changes turned into 30,000 records in 3 s.

**Not verified — test these in your own environment before relying on them:**

- **Managed services** (Amazon RDS / Aurora, Cloud SQL, Azure, …). The notes for them in the SQL scripts come from their documentation, not from a test. Their failover, parameter groups and replication roles differ from a self-managed server.
- **Minor versions other than the ones named above**, and PostgreSQL 12 or earlier (not supported).
- **Failover managed by a cluster manager** (Patroni, repmgr, pg_auto_failover) and **cascading or logical-replication standbys**: failover was staged by hand with `pg_promote()` on one streaming standby.
- **Synchronous replication across more than one standby, or `synchronous_commit = remote_apply` under real network delay**: one paused standby was staged.
- **Poolers other than PgBouncer** (Pgpool-II, Odyssey, RDS Proxy, Supavisor): use a direct connection unless you have tested yours.
- **Extensions other than `citext`, `ltree` and `hstore`**, and other versions of these three than the ones shipped with PostgreSQL 16.
- **The real ROOTKey API and a real network.** Every run used a stand-in endpoint on the same host that enforces the documented contract; throughput figures are the agent's own ceiling.
- **Docker hosts other than Linux with the default bridge network** (Docker Desktop, rootless Docker, Podman, SELinux-enforcing hosts): file ownership of bind-mounted secrets behaves differently there.

If any of this matters for a table, run a periodic full comparison as a safety net in `logical` mode too (`FULL_SCAN_INTERVAL_MINUTES`, e.g. `10080` for weekly).

## How it works

### `scan` mode

1. **Read.** Per table, the agent reads the rows in primary-key order, 1,000 at a time. Each page is a separate statement that starts after the last key of the previous one (keyset pagination), so the table is never held in memory, no cursor or transaction stays open on the server between pages, and each page is an index range scan.
2. **Compare.** Each row is rendered to canonical text inside the database and hashed (SHA-256). If the hash equals the one stored for that key, the row is skipped.
3. **Send.** New and changed rows are posted in batches. Only after ROOTKey accepts a batch are its hashes stored.
4. **Deletes.** Every row read is stamped with the number of the scan. When the scan has completed, the rows ROOTKey holds that carry an older stamp are, by elimination, gone, and a delete is sent for each. A scan that fails half-way never produces a delete.

The pages of one scan are not a single snapshot, deliberately: a long transaction would hold back vacuum for the whole scan. It is sound because a row that exists under the same key for the whole scan is always read; a row inserted, deleted or re-keyed *while* the scan runs is seen in its old or its new state, and the next cycle settles it.

### `logical` mode

1. **Slot first.** On the first cycle the agent creates the replication slot, and only then reads every table once (as in `scan` mode). Every change committed during or after that read is in the slot.
2. **Read the WAL.** Each cycle reads the changes of the published tables that committed since the slot's confirmed position, up to the WAL position the cycle started at, in windows of whole transactions. It uses the SQL interface to logical decoding (`pg_logical_slot_peek_binary_changes` with `pgoutput`), which does not consume what it returns.
3. **Re-read, don't decode.** The WAL is only used to learn *which* rows changed — their key, old and new. Each key is then read from the table with the same query a scan uses and goes through the same hash comparison: a row that exists is sent as it is now, a key that no longer exists is sent as a delete. That one rule makes a record identical whichever mode captured it, makes an UPDATE that leaves a TOASTed column untouched (which the WAL does not carry) a non-issue, turns a changed primary key into "old key deleted, new key created", and makes replaying a stretch of WAL harmless — it can never roll ROOTKey back to an older version.
4. **Confirm.** Only when the window has been delivered does the agent advance the slot (`pg_replication_slot_advance`). If anything fails before that, the same WAL is read again on the next cycle.

Why the SQL interface and not a streaming replication connection: the agent polls. Peek-then-advance gives at-least-once delivery with no connection to keep alive, no feedback messages to schedule and no `wal_sender_timeout` to outrun while ROOTKey is slow — and it needs only an ordinary SQL connection, with no `replication` entry in `pg_hba.conf`. The cost is latency: a change reaches ROOTKey within one poll interval (default 10 s) instead of immediately.

### Deletes

A delete is sent as its own operation and ROOTKey marks the record deleted (`deletedAt`). The record and its history remain and can be restored; if the same key is inserted again later, it becomes a new live record. The agent remembers which keys it has reported deleted, so a delete is sent once and a re-inserted row is sent again even if its values are identical to the deleted one.

**Mass-delete safety valve.** A table that suddenly lost a large share of its rows is far more often an accident — a `TRUNCATE`, a failed load, `POSTGRES_TABLES` pointing at the wrong schema — than an intent to delete them, and ROOTKey is the recovery copy for exactly that case. If a full scan finds more than `MAX_DELETE_PERCENT` (default 20) of a table's known rows missing, it sends **no** delete, logs `rootkey.postgres.mass_delete_suspected` and carries on (new and changed rows are still delivered). To confirm the deletions, set `MAX_DELETE_PERCENT=100` and restart the agent; they are sent by the next cycle. Tables with fewer than 100 known rows are exempt.

The valve applies to deletions *inferred* by a full scan — every cycle in `scan` mode; in `logical` mode the re-read after a `TRUNCATE`, a lost slot or a column change. Individual `DELETE`s read from the WAL are facts and are always sent, however many.

## What the time means

ROOTKey records a version's `createdAt` as the moment **it received** the operation. The delay between the commit in your database and that moment is not visible from ROOTKey's side. With `SEND_SOURCE_COMMITTED_AT=true` the agent adds one more field, `sourceCommittedAt`, to every operation:

- It is **your database server's clock** where known (PostgreSQL's commit timestamp, in UTC, to the millisecond), not ROOTKey's.
- **Every operation carries it; it is never absent or null.** Where the agent knows the commit time it sends that. Where it cannot — see the last column of the table below — it sends **the time the agent saw the change**, on the **agent host's clock**. That is an upper bound: the commit happened at or before it, by at most the delay described below. The payload does not say which of the two an operation carries; the table says when each applies. Keep the agent host's clock synchronised (NTP): with a clock that runs behind the database's, a "seen" time can come out earlier than the commit.
- It is **informational**. ROOTKey keeps its own `createdAt`; this field lets you read the gap between the two. It is not part of the row's data, is not hashed, and changes nothing about deduplication or versioning.
- It is **off by default**, so an agent never sends the field to a ROOTKey deployment that does not know it. Turn it on only after your deployment accepts it (an API that does not know the field may refuse the batch with `400`, and the agent would dead-letter every record).
- It never blocks a delivery: a commit time that is missing, unreadable or unavailable is replaced by the time the agent saw the change, and the operation is sent.

| Capture mode | Where the commit time comes from | When it is the time the agent saw the change instead |
|---|---|---|
| `logical` | The commit timestamp in the transaction's Begin message in the WAL (the SQL decoding interface the agent uses returns it, and it needs no server setting), or — better — the server's own commit time of the row version read when `track_commit_timestamp = on`. See "The commit time is exact, or it is the time the agent saw the change" below. For a delete, the time of the transaction that deleted it. | The row read was written by a later transaction or a savepoint and the server keeps no commit times (`track_commit_timestamp = off`). A transaction whose message carries no timestamp (not seen in practice). Rows read by a full scan (the first run, after `TRUNCATE`, a column change or a lost slot) take the `scan` rule below. |
| `scan` | `pg_xact_commit_timestamp(xmin)` of the row version read: the commit time of the transaction that wrote it. Needs `track_commit_timestamp = on` (changing it needs a restart). | The setting is off. Rows whose last write committed before it was switched on, or whose commit timestamp the server has since discarded (it does so as vacuum freezing advances). **Every delete**, which `scan` finds by elimination and which therefore has no commit time: it carries the time the agent found the row missing. |

**How the capture mode changes the expected delay** between the commit and ROOTKey's `createdAt` (the request to the API comes on top):

| Mode and setting | Upserts | Deletes |
|---|---|---|
| `scan`, default poll 60 s | up to one poll interval plus the time to read the table: **between 0 and 60 s plus the cycle (10 s per million rows, see below)** | the same: found by the same pass |
| `logical`, default poll 10 s | up to one poll interval plus decoding: **between 0 and 10 s, 5 s on average** | the same: read from the WAL |

The poll interval is measured from the end of one cycle to the start of the next, so a cycle that takes long (a large table in `scan` mode) adds its duration to the delay.

**Measured**, on PostgreSQL 16.15 on one 4-vCPU machine, with the real agent, the agent and the database on the same host, `fsync = off`, `track_commit_timestamp = on`, and a stand-in for the API that answers at once — so the numbers are the delay up to the moment the agent hands the batch over, and exclude the network and ROOTKey's own time. A writer inserted one new row every 2–6 s into each agent's own table for 15.5 minutes; every row is its own delivered record. Delay = delivery time − `sourceCommittedAt`:

| Agent | Records | Mean | Median | 95th percentile | Longest |
|---|---|---|---|---|---|
| `scan`, 300 s (the longest allowed; the default is now 60 s) | 224 | 149.4 s | 150.9 s | 285.5 s | 299.3 s |
| `scan`, 5 s (the minimum) | 236 | 2.35 s | 2.29 s | 4.67 s | 4.96 s |
| `logical`, 10 s (default) | 237 | 4.95 s | 4.98 s | 9.66 s | 9.98 s |
| `logical`, 5 s (the minimum) | 243 | 2.50 s | 2.46 s | 4.75 s | 5.02 s |

The delays are spread evenly between zero and the interval: the mean is about half of it and the longest about all of it. Only upserts were timed; a delete is found by the same cycle and waits for it in the same way. The tables were tiny (a few hundred rows), so a `scan` cycle took milliseconds; on a large table the cycle time is added. The time itself was also checked: in every case it lay within 2 ms of the moment the writing session received the commit's acknowledgement.

**What it does not show — intermediate versions.** Both modes send a row as it is when read, so a row that changes several times between two cycles arrives once. In the same run, a row updated about every 4 s was delivered as **4 versions out of 231 commits with `scan` at 300 s, 182 of 236 with `scan` at 5 s, 94 of 237 with `logical` at 10 s and 186 of 243 with `logical` at 5 s**. The delay above is that of the versions that were delivered; the versions in between never reach ROOTKey, in either mode.

**What it costs — measured with tables of millions of rows.** PostgreSQL 16.15 on one 4-vCPU machine (agent and database on the same host, `fsync = off`, a stand-in for the API that answers at once, rows of about 340 bytes as JSON). Times are for the agent's whole cycle:

| `scan` mode | 1 million rows | 5 million rows |
|---|---|---|
| Cycle with nothing changed (read, render, hash, compare) | 10–11 s | 53–56 s |
| Cycle with ~1,200 changes | 9–10 s | 53 s |
| First cycle (every row sent) | 13 s | 56 s |
| Agent CPU during a cycle | one core, ~85–90% of the cycle | one core, ~85–90% of the cycle |
| What the database serves each cycle | the whole table (188 MB) | the whole table (939 MB) |
| Agent memory | ~120 MB, flat | ~120 MB, flat |
| Local state | 126 MB | 623 MB |

The cost is linear — about 11 µs a row — and it is paid every cycle, changed or not. The longest a change waits is the pause plus the cycle: **about 70 s at 1 million rows and about 115 s at 5 million with the default 60 s pause**; at roughly 25 million rows it passes five minutes, and the agent then logs `rootkey.postgres.lag_budget_exceeded`. Reading each row's commit time (`SEND_SOURCE_COMMITTED_AT=true` with `track_commit_timestamp = on`) added about 3% to the cycle. **Use `scan` for tables up to a few million rows; use `logical` beyond that**, where the cost follows the changes, not the table:

| `logical` mode, 5 million rows | Cycle |
|---|---|
| Nothing changed | 0.02 s |
| 1,000 rows changed | 0.07 s |
| 10,000 rows changed | 0.4 s |
| 100,000 rows changed | 3 s |
| First cycle only (every row read once) | 59 s |

And under a steady write load into a 1-million-row table, with a 5 s pause, 90 s and 60 s runs: **2,000 rows changed per second** gave cycles of 0.65 s and a commit-to-delivery delay of 3.2 s median, 5.4 s at the 95th percentile, 5.9 s at most; **10,000 rows per second** (the agent handled about 17,000 rows a second in those cycles) gave cycles of 5.3 s and 8.4 s median, 11.6 s at the 95th percentile, 12.1 s at most.

**The commit time is exact, or it is the time the agent saw the change — never an earlier time.** In `logical` mode the agent reads each changed row together with the transaction that wrote it (`xmin`). The time sent is:

1. the server's own commit time of that version (`pg_xact_commit_timestamp(xmin)`), when `track_commit_timestamp = on` and the server still has it; else
2. the commit time the WAL showed for the key, **only if the row read was written by that very transaction**; else
3. the time the agent saw the change (an upper bound, so never earlier than the row).

So a row changed again between the end of the WAL window and the read is never stamped with the older time: with `track_commit_timestamp = on` it carries its own commit time, without it the time the agent saw the change is sent (the next cycle reads the same row, finds the same hash and sends nothing, so that version keeps that time). The same applies to a row written inside a savepoint (the row carries the savepoint's transaction id, the WAL the top-level one): it has its commit time with `track_commit_timestamp = on` and the time the agent saw it without it. A delete carries the commit time of its transaction from the WAL. **Recommendation:** turn `track_commit_timestamp` on in both modes if the exact commit time matters — without it every `scan` upsert carries the time the agent saw it, and in `logical` the savepoint and "changed again" cases do; it needs a PostgreSQL restart. Verified on PostgreSQL 16.15 with the setting on and off, including a row rewritten between the window and the read.

**Clock.** The time is as good as the database server's clock. Nothing is corrected for clock drift between the database and ROOTKey; compare the two only with that in mind.

## Reliability model

- **At-least-once, no gaps.** If anything fails — database unreachable, API down, agent killed mid-cycle — nothing is confirmed and the next cycle starts from the same place. Rows already delivered are skipped by their hash.
- **Idempotency.** Every upsert carries its content `hash`; the API treats one whose key and hash equal the latest live version as a no-op, and a delete of a key that is unknown or already deleted as a no-op. Replaying a batch — after a crash between the API's answer and the local commit — changes nothing.
- **Transient failures** (network, 408/425/429/5xx — 429 is the organisation's quota) are retried with exponential backoff, then left for the next cycle.
- **A rejected record does not block the table.** On a 400 for a batch, the agent splits the batch until it isolates the record the API will not take, delivers the rest, and writes the rejected one to the dead-letter file. (The API applies a batch in order and stops at the offending record; re-sending the ones before it is harmless.) It is offered again the next time the row is read — every cycle in `scan` mode; in `logical` mode when the row changes again or a full comparison runs.
- **A rejected connector stops the cycle.** 401/403/404/410 mean the key is wrong, belongs to a connector of another type, or its ROOTKey table was deleted or paused — every record would fail. Nothing is dead-lettered; the agent logs `rootkey.connector.fatal` and tries again next cycle.
- **A lost slot is repaired, not ignored** (`logical`). If the slot is gone, was invalidated because it fell further behind than `max_slot_wal_keep_size`, or is not at the position the agent confirmed (someone dropped and re-created it), the agent logs `rootkey.postgres.replication_gap`, creates a fresh slot, reads every table again — sending what changed and reconciling what was deleted, subject to the safety valve — and resumes from the new slot.
- **In `logical` mode one failing table stops the cycle for all of them.** The slot is a single stream with a single position; skipping a table would mean moving that position past its changes. In `scan` mode tables are independent.
- **A fresh connection per cycle.** The agent holds no connection between cycles, so database restarts and firewall idle timeouts need no handling.

## Limitations — read before deploying

- **Intermediate versions can be skipped.** If a row changes three times between two cycles, ROOTKey receives the last state only — in both modes, since `logical` mode re-reads the current row. A row inserted and deleted between two cycles is never sent. Lower `POLL_INTERVAL_SECONDS` if you need finer granularity.
- **`scan` mode reads the table on every cycle.** See [Capture modes](#capture-modes).
- **Tables only.** Views, materialized views and foreign tables are refused with a clear message: protect the tables underneath them. Unlogged and temporary tables have no WAL and cannot be in a publication — `scan` mode only.
- **A table needs a key**: a `PRIMARY KEY`, or `keyColumns` naming `NOT NULL` columns that uniquely identify a row. In `logical` mode the key must also be covered by the table's replica identity — a primary key is by default; otherwise set `REPLICA IDENTITY FULL`. `REPLICA IDENTITY NOTHING` is refused.
- **Partitioned tables** are protected as one table, under the name of the partitioned table. In `logical` mode this needs a publication created `WITH (publish_via_partition_root = true)` (the provided script does). Configuring a single partition instead works in `scan` mode, and in `logical` mode only with a publication that does not publish via the root.
- **Generated columns** are sent like any other column (their value is part of the row). Leave them out with `excludeColumns` if you prefer.
- **Row-level security** applies to the connector role: it protects the rows its policies let it see.
- **Some columns are not sent** — see [Columns that are skipped](#columns-that-are-skipped).
- **Limits of a record** (enforced by the API; the agent applies them itself so that such a row costs no request). A row beyond them is dead-lettered, never truncated:
  - at most **100 columns** — a table with more is refused when the agent plans its query; list the ones to leave out in `excludeColumns`;
  - at most **65,536 bytes in any single value** — a `text`, `jsonb` or array value above 64 KB, or a `bytea` above about 32 KB (it is sent as hex);
  - at most **1 MB** for the whole record.
- **At most 100 records per request** (`BATCH_SIZE`).
- **A schema change re-versions the table.** Adding, dropping, renaming or retyping a column changes every row's hash, so every row is sent once more as a new version.
- **One database per agent, one agent per state directory.** Two agents sharing a state volume would both send every change; two agents in `logical` mode need two slots (`REPLICATION_SLOT`).
- **Direct connection, or a pooler in session mode. Not PgBouncer in transaction (or statement) mode.** The agent pins its session settings with `SET` after connecting, and a transaction-mode pooler hands each statement to whichever server connection is free. PgBouncer carries `DateStyle`, `TimeZone` and `IntervalStyle` over to that connection, but not `bytea_output`, `extra_float_digits` or `search_path`. Measured with PgBouncer 1.26, three other sessions of the same role on the pool and role defaults `bytea_output = escape`, `extra_float_digits = 0`: about half of the agent's statements ran with those defaults instead of its own, and `scan` mode sent 229 versions of rows where a direct agent sent 118 — the same rows flipping between two renderings. With nobody else on the pool, or with server defaults for those settings, the same test passed, which is why a short trial will not show the problem. `logical` mode additionally needs its slot calls on one connection.
- **Do not change the key of a table once it is protected.** ROOTKey identifies a record by the key string the agent sends; changing `keyColumns` would make every row a new record.

### Columns that are skipped

The agent sends a column only if it can render its value as text in a form that is the same in every session and on every server — the record's hash is computed over that text. In every case below **the rest of the row is still protected**.

| Column | Why it is not sent | What you see |
|---|---|---|
| Composite (row) types, and arrays of them | Their text form nests the output of other types without a fixed contract. | `rootkey.postgres.column_skipped … reason=unsupported_type`, once per table and again when its columns change |
| Types from extensions or user-defined base types (PostGIS `geometry`, `vector`, …), other than `citext`, `ltree`, `hstore` | The output format belongs to the extension and may change between its versions; a hash over it would report changes that did not happen. | same |
| `regclass` and the other `reg*` types, `xid`, `tid`, `aclitem`, `pg_node_tree`, … | Internal identifiers whose rendering depends on the session or the database. | same |
| Arrays of `money`, ranges of user-defined types | Rendered with the server's locale or by code outside PostgreSQL's core. | same |
| Any column listed in `excludeColumns` | You asked for it. It is left out of the query itself. | nothing |
| A column whose name the ROOTKey API reserves: it starts with `__`, contains `constructor`, or is exactly `prototype`, `eval`, `Function`, `setTimeout` or `setInterval` (case-sensitive) | The API refuses a record that carries such a name (`400`), so the column is left out of the query, like an excluded column. | `rootkey.postgres.column_skipped … reason=reserved_name`, likewise |

If the content of a skipped column must be protected, expose it in a supported type — for a geometry, for example, a generated column holding `ST_AsEWKT(geom)`. To silence a warning you have reviewed, add the column to `excludeColumns`. A key column of a skipped type is refused. So is a key column with a reserved name: the agent refuses the table and asks for other `keyColumns`. To protect the content of a column with a reserved name, expose it under another name — a generated column, for example (`ALTER TABLE t ADD COLUMN ctor_name text GENERATED ALWAYS AS (constructor_name) STORED`).

## Prerequisites

- PostgreSQL **13 or later** (verified on 13, 14, 15, 16, 17 and 18).
- **`scan` mode:** a role that can connect and `SELECT` the tables — [`sql/create-connector-user.sql`](sql/create-connector-user.sql). Nothing else.
- **`logical` mode**, in addition — [`sql/create-replication-user.sql`](sql/create-replication-user.sql):
  - `wal_level = logical` on the primary (changing it needs a restart), with a free replication slot (`max_replication_slots`, `max_wal_senders`);
  - the `REPLICATION` attribute on the connector role (or on a second role given as `POSTGRES_REPLICATION_USER`);
  - a publication (`PUBLICATION`, default `rootkey_connector`) that contains every table of `POSTGRES_TABLES`, publishes `insert, update, delete, truncate`, and has `publish_via_partition_root = true` if any table is partitioned;
  - a primary key or `REPLICA IDENTITY FULL` on every table;
  - `max_slot_wal_keep_size` set to a deliberate value — not checked by the agent, strongly recommended.

  The server setting, the publication and each table's identity are checked at the start of every cycle; if one is missing the agent delivers nothing, creates no slot, and logs `rootkey.postgres.cycle_failed` with the statement that fixes it. A role without `REPLICATION` fails with PostgreSQL's own `permission denied to use replication slots`.
- Network access from the agent to PostgreSQL and, outbound over HTTPS, to the ROOTKey API.
- Docker, or Node.js 22.13+ to run the agent directly.
- One connector per table, created in the ROOTKey dashboard, and its **Connector API Key**.

## Setup

1. **Create the database role.** Edit the password, database and table list in [`sql/create-connector-user.sql`](sql/create-connector-user.sql) and run it as a superuser or as the tables' owner. For `logical` mode, also work through [`sql/create-replication-user.sql`](sql/create-replication-user.sql) with your DBA.
2. **Create one connector per table** in the ROOTKey dashboard and copy each Connector API Key.
3. **Configure and start the agent:**

```bash
cp .env.example .env
```

```bash
mkdir -p secrets && chmod 700 secrets
```

One key file per table, named as in `POSTGRES_TABLES` and `docker-compose.example.yml`:

```bash
printf '%s' 'rk_conn_xxxxxxxxxxxxxxxxxxxx' > secrets/key_public_orders
```

```bash
printf '%s' 'the-database-password' > secrets/postgres_password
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
| `POSTGRES_HOST` | yes | — | Host name of the server (`logical` mode: the primary). |
| `POSTGRES_PORT` | no | `5432` | |
| `POSTGRES_DATABASE` | yes | — | The database that holds the tables. One agent serves one database. |
| `POSTGRES_USER` | yes | — | The connector's database role. |
| `POSTGRES_PASSWORD` / `POSTGRES_PASSWORD_FILE` | yes | — | Its password, or the path of a file containing it. |
| `POSTGRES_SSL_MODE` | no | `verify-full` | `verify-full` — TLS, verifying the server certificate and host name. `require` — TLS without verification. `disable` — no TLS. |
| `POSTGRES_SSL_CA_FILE` | no | system CAs | PEM file of the CA that signed the server certificate. |
| `POSTGRES_TABLES` | yes | — | Tables to protect, each with its Connector API Key — see below. |
| `ROOTKEY_API_KEY` / `ROOTKEY_API_KEY_FILE` | no | — | Key for a table that names none of its own. Only usable when that leaves no two tables with the same key — in practice, with a single table. |
| `CAPTURE_MODE` | no | `scan` | `scan` or `logical` — see [Capture modes](#capture-modes). |
| `REPLICATION_SLOT` | no | `rootkey_connector` | `logical`: name of the replication slot. The agent creates it; `a-z`, `0-9`, `_`. |
| `PUBLICATION` | no | `rootkey_connector` | `logical`: name of the publication your DBA created. |
| `POSTGRES_REPLICATION_USER`, `POSTGRES_REPLICATION_PASSWORD` / `_FILE` | no | the main role | `logical`: role used for the slot, when the reading role must not have `REPLICATION`. Same host and database. |
| `ROOTKEY_API_URL` | no | `https://api.rootkey.ai` | ROOTKey API base URL. Must use `https://`. |
| `ROOTKEY_RECORDS_PATH` | no | `/api-v1/connectors/records` | Path of the records endpoint. |
| `POSTGRES_DATABASE_LABEL` | no | database name | Name of this database as ROOTKey sees it. Set it if two databases share a name. Do not change it afterwards: the local state is filed under it. |
| `POLL_INTERVAL_SECONDS` | no | `60` (`scan`), `10` (`logical`) | Pause between the end of one cycle and the start of the next (5–300: every change waits for it, so it cannot be longer than five minutes). In `scan` mode every cycle reads every table. |
| `FULL_SCAN_INTERVAL_MINUTES` | no | `0` | `logical` only: how often to compare every row again as a safety net. `0` = never. Not used in `scan` mode, where every cycle is a full comparison. |
| `MAX_DELETE_PERCENT` | no | `20` | A full scan that finds more than this share of a table missing sends no delete (see [Deletes](#deletes)). `100` disables the check. |
| `BATCH_SIZE` | no | `100` | Maximum records per request (1–100). Requests are also capped at 4 MiB. |
| `MAX_RECORD_BYTES` | no | `1048576` | Rows larger than this are dead-lettered. Cannot exceed 1 MB. |
| `SEND_SOURCE_COMMITTED_AT` | no | `false` | Send `sourceCommittedAt` on every operation: the commit time on the database's clock where the agent knows it, else the time the agent saw the change (see [What the time means](#what-the-time-means)). Turn it on only once your ROOTKey deployment accepts the field. `true` or `false`. |
| `STATE_DIR` | no | `/var/lib/rootkey-postgres` | Where hashes, the slot position and the dead-letter file are kept. Must be persistent. About 140 bytes per protected row. |

`POSTGRES_TABLES` is JSON: one entry per table, names used exactly as written (so quoted, mixed-case identifiers work). In a `.env` file read by Docker Compose, an unquoted value ends at ` #` and `$NAME` is substituted: if a schema, table or column name contains either, put the whole JSON in single quotes (writing a single quote inside it as `\'`).

```json
[
  { "schema": "public",  "table": "orders", "apiKeyFile": "/run/secrets/key_public_orders",  "excludeColumns": ["card_token"] },
  { "schema": "billing", "table": "ledger", "apiKeyFile": "/run/secrets/key_billing_ledger", "keyColumns": ["book", "entry_no"] }
]
```

- `apiKeyFile` — path of a file holding the Connector API Key of this table's connector. `apiKey` takes the key inline instead; prefer the file. The agent refuses to start when a table has no key or two tables have the same one, and never logs a key.
- `excludeColumns` — columns that must never leave the database. They are left out of the query itself, not filtered afterwards.
- `keyColumns` — the `NOT NULL` columns that uniquely identify a row, for tables with no `PRIMARY KEY` constraint. They should be backed by a unique index: the agent pages and looks rows up by them.

For a single table there is a short form, whose names are lower-cased as PostgreSQL does for unquoted identifiers, with the key in `ROOTKEY_API_KEY` or `ROOTKEY_API_KEY_FILE`:

```
POSTGRES_TABLES=public.orders
```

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
    "type": "postgres",
    "database": "appdb",
    "schema": "public",
    "table": "orders",
    "keyColumns": ["id"]
  },
  "records": [
    {
      "operation": "upsert",
      "key": "1042",
      "hash": "sha256:6f4653966816e49b446a32138f9264481eb537f210b445943c6a58ca14d92dc5",
      "scn": "0/16B3748",
      "data": { "id": 1042, "customer": "Ana Silva", "amount": "1234.50", "paid": true, "created": "2026-07-01 11:30:00+00" }
    },
    { "operation": "delete", "key": "977", "scn": "0/16B3A10" }
  ]
}
```

With `SEND_SOURCE_COMMITTED_AT=true`, an operation whose commit time is known also carries `"sourceCommittedAt": "2026-03-05T10:20:30.123Z"`.

| Field | Meaning |
|---|---|
| `source` | Where the records come from. The ROOTKey table is determined by the API key, not by this. |
| `operation` | `upsert` — store this row as a new record, or as a new version of the record with this key. `delete` — mark the record with this key deleted (`deletedAt`); its history stays and it can be restored. |
| `key` | The primary-key value. A single-column key is its plain value (`"1042"`); a composite key is a JSON array in key-column order (`"[\"A-1\",2]"`). ROOTKey versions a record by this string. |
| `hash` | Upserts only. SHA-256 over the row's `[column, value]` pairs sorted by column name, serialised as JSON. Doubles as the idempotency key. |
| `scn` | A WAL position (LSN) in PostgreSQL's text form, e.g. `"16/B374D848"`. `logical` mode: the position of the change that made the agent read the row (or find it gone). Full scans: the server's WAL position when the scan started. It orders versions approximately; it is not the exact commit position of the version. |
| `data` | Upserts only. The row: a flat object whose values are strings, numbers, booleans or `null`. |
| `sourceCommittedAt` | Optional, informational. When the change was committed, on the database's own clock — or, where the agent cannot know that, when it saw the change — as an ISO 8601 UTC string with milliseconds. Sent on every operation if `SEND_SOURCE_COMMITTED_AT=true`, never otherwise — see [What the time means](#what-the-time-means). Never part of `data` or of the `hash`. |

A batch holds at most 100 records and is applied in array order. What the agent expects back:

| Response | Agent behaviour |
|---|---|
| `200` (any `2xx`) | The whole batch was applied. The body lists one result per record, in order, with status `created`, `versioned`, `unchanged`, `deleted` or `not_found` — which the agent does not need: an upsert whose key and hash equal the latest live version is a no-op (`unchanged`), and so is a delete of an unknown or already deleted key (`not_found`). |
| `401`, `403`, `404`, `410` | The connector is refused: wrong key, a key of a connector that is not a PostgreSQL connector (403), wrong endpoint, or its ROOTKey table deleted or paused (410). Stop the cycle, retry next cycle. Never dead-lettered. |
| `408`, `425`, `429`, `5xx` | Retry with backoff. `429` means the organisation's quota is exceeded. |
| `400`, any other `4xx` | A record is unacceptable. The records before it in the batch have already been applied. The batch is split and re-posted until the record is isolated, which is then dead-lettered. |
| `413` | The request body is above the API's 5 MB limit; nothing was applied. The batch is split in half and each half re-posted, until it fits. The agent keeps a request below 4 MB of records (and a record below 1 MB), so this is not expected; a single record that still gets `413` is dead-lettered. |

### How column values are encoded

Values are converted to text **inside the database** (`column::text`), on a connection where the agent has pinned every setting that influences the result: `DateStyle = ISO, YMD`, `TimeZone = UTC`, `IntervalStyle = iso_8601`, `extra_float_digits = 1`, `bytea_output = hex`. The output — and therefore the hash — does not depend on the server's or role's defaults, nor on the machine the agent runs on.

| PostgreSQL type | JSON value |
|---|---|
| `smallint`, `integer`, `bigint`, `oid`, `numeric`, `real`, `double precision` | A number when it survives the round trip exactly (`1042`, `0.1`); otherwise a string, preserving every digit: `"9007199254740993"`, `"12345678901234567890.123456789"`, and a `numeric` with trailing zeros such as `"1234.50"`. `"NaN"`, `"Infinity"` and `"-Infinity"` are strings. The connector never rounds. |
| `money` | As `numeric` (`12.34`) — never with the currency symbol of `lc_monetary`. |
| `boolean` | `true` / `false` |
| `text`, `varchar`, `char(n)`, `name`, `citext` | String. `char(n)` without its padding. |
| `uuid` | `"6f1c1f0e-2b1d-4c58-9a0e-0d6f3f1a2b3c"` |
| `date` | `"2026-07-01"`; `"0044-03-15 BC"`; `"infinity"` |
| `time`, `timetz` | `"08:05:09"`, `"08:05:09+01"` |
| `timestamp` | `"2026-07-01 12:30:00.123456"` |
| `timestamptz` | In UTC: `"2026-07-01 11:30:00+00"` |
| `interval` | ISO 8601: `"P1DT2H3M4S"` |
| `bytea` | Hex: `"\\xdeadbeef"` |
| `jsonb` | PostgreSQL's normalised text: `"{\"a\": [1, 2], \"b\": 1}"` — a string, not a nested object (records are flat). |
| `json`, `xml` | The text exactly as stored. |
| Arrays of the types in this table | One string in PostgreSQL's array syntax: `"{1,2,3}"`, `"{x,\"y z\",NULL}"` |
| Enum types | The label. |
| Range and multirange types over built-in types | `"[1,10)"`, `"empty"` |
| `inet`, `cidr`, `macaddr`, `bit`, `varbit`, `tsvector`, `tsquery`, geometric types (`point`, …), `pg_lsn`, `ltree`, `hstore` | Their text form, e.g. `"10.1.2.3/24"`, `"(1,2)"` |
| Domains | As their underlying type. |
| `NULL` | `null` |

## Secrets and local state

- **Secrets** are read from files (`*_FILE`, `apiKeyFile`) or environment variables, held in memory, and never logged or written to disk by the agent. Error messages include the API's response body (truncated), never an API key.
- There is one Connector API Key per table. A key only ever travels in the `x-api-key` header of requests for its own table.
- **`state.db`** (SQLite, in `STATE_DIR`) holds, per protected row, its **primary-key value**, the SHA-256 of its content and whether it was reported deleted — not the row's other column values. Treat it as you would a list of your primary keys. Size: about 140 bytes per row.
- **`dead-letter.jsonl`** holds, per rejected record, the table, key, operation, hash, WAL position and the reason. No column values.
- Both are created with owner-only permissions. Losing them is safe but not free: the next start re-reads every table and re-sends every row, which the API's idempotency turns into no-ops. One thing is lost with them: rows deleted in PostgreSQL whose delete had not been sent yet stay live in ROOTKey, because the agent no longer knows it ever sent them. In `logical` mode the existing slot is adopted and the tables are compared in full.

## Observability

The agent logs to stdout/stderr. **Stable log markers** (use these for alerting):

| Marker | Meaning | Suggested alert |
|---|---|---|
| `rootkey.connector.fatal` | The API refused the connector (401/403/404/410), or the agent could not start. Nothing is being delivered for that table. | Any occurrence → page. |
| `rootkey.postgres.cycle_failed` | The agent could not connect to the database, or — in `logical` mode — the cycle failed for any reason, including a missing prerequisite (the reason is in the line). | More than a few in a row. **In `logical` mode a failing agent means WAL is being retained.** |
| `rootkey.postgres.table_failed` | `scan` mode: one table could not be synced (dropped, privilege revoked, no key, more than 100 columns, API unavailable). Other tables continue. | Any occurrence. |
| `rootkey.record.dead_letter` | A record was rejected for good or is beyond the size limits. Details are in `dead-letter.jsonl`. | Any occurrence. |
| `rootkey.postgres.tables_too_large_for_scan` | `scan` mode, at start: the planner's row estimates say a cycle over all the tables plus the pause would pass five minutes. | Any occurrence → see [Choosing a capture mode](#choosing-a-capture-mode). |
| `rootkey.postgres.lag_budget_exceeded` | A cycle and its pause together took more than five minutes: a change can wait longer than that. The line names the slowest tables. | Any occurrence → see [Choosing a capture mode](#choosing-a-capture-mode). |
| `rootkey.postgres.mass_delete_suspected` | A full scan found more than `MAX_DELETE_PERCENT` of a table missing. **No delete was sent.** Repeated every cycle in `scan` mode and hourly in `logical` mode until resolved. | Any occurrence → a person decides. |
| `rootkey.postgres.replication_gap` | The slot is gone, invalidated, or not where the agent left it. A new slot was created and every table is being read again in full. | Any occurrence — check `max_slot_wal_keep_size` and who manages slots. |
| `rootkey.postgres.table_truncated` | A `TRUNCATE` of a protected table was read from the WAL. The table is being compared in full (the safety valve applies). | Review. |
| `rootkey.postgres.schema_changed` | `logical`: the columns or key of a table changed. The table is being read again in full. | Review if unexpected. |
| `rootkey.postgres.column_skipped` | A column is not sent and not protected: `reason=unsupported_type`, or `reason=reserved_name` (the API refuses the name). Logged once per table and again when its columns change. | Review once. |

A cycle that delivered something logs one line per table; a cycle with nothing to deliver logs nothing:

```
Synced public.orders (changes): scanned=2 sent=1 unchanged=1 deleted=0 dead_lettered=0
```

`(full)` means the table was read in full, `(changes)` that only rows named by the WAL were read.

In the database, the agent's sessions are identifiable by `application_name = 'rootkey-postgres-connector'` in `pg_stat_activity`. In `logical` mode, watch the slot:

```sql
SELECT slot_name, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained
  FROM pg_replication_slots;
```

`active` is `false` between cycles — the agent attaches to the slot only while it reads. What should stay small is `retained`.

## Verification

Change a row in a protected table:

```sql
UPDATE public.orders SET amount = amount + 1 WHERE id = 1042;
```

Within one poll interval the agent logs a `Synced public.orders … sent=1` line and a new version of record `1042` appears in ROOTKey. Delete a row: its record is marked deleted within one poll interval, in both modes.

If nothing arrives:

1. **Read the agent's log** — `docker compose -f docker-compose.example.yml logs -f`. Every failure mode has a marker from the table above, with the PostgreSQL or API error in the `reason`.
2. **`EACCES: permission denied, open '/run/secrets/…'`** — the container's user (uid 1000) cannot read the secret files: `chmod 644 secrets/*` (the directory stays `700`).
3. **`table not found`** — the name's case does not match (use the JSON form of `POSTGRES_TABLES` for mixed-case names), or `POSTGRES_DATABASE` is not the database that holds it.
4. **`no SELECT privilege`** / `permission denied for schema` — a grant of `create-connector-user.sql` is missing.
5. **`no pg_hba.conf entry` / `self-signed certificate` / `Hostname/IP does not match certificate's altnames`** — the server's `pg_hba.conf` does not allow the agent's address, or the certificate cannot be verified: give the CA in `POSTGRES_SSL_CA_FILE` and use the host name the certificate was issued for, or lower `POSTGRES_SSL_MODE`.
6. **`wal_level is "replica"`**, **`publication … does not exist`**, **`is not in publication`**, **`REPLICA IDENTITY …`** — a prerequisite of `logical` mode; the message names the statement that fixes it. See [`sql/create-replication-user.sql`](sql/create-replication-user.sql).
7. **`permission denied to use replication slots`** — the role lacks `REPLICATION` (on RDS: `rds_replication`).
8. **`replication slot … is active for PID …`** — another process is reading the same slot: a second agent, or a tool pointed at it. Each consumer needs its own slot.
9. **`public.t has no Connector API Key` / `… use the same Connector API Key`** — every table needs its own connector; see [Configuration](#configuration).

## Development

```bash
cd agent && npm ci && npm run typecheck && npm test
```

The unit tests replace the database, the replication slot and the API with in-memory stand-ins (`agent/src/testkit.ts`), including an encoder for `pgoutput` messages. `agent/src/postgres.ts`, the thin wrapper around the `pg` driver that holds the catalog queries, is excluded from coverage on purpose: it was verified against a real PostgreSQL server rather than against mocks of the driver — see [What was verified, and what was not](#what-was-verified-and-what-was-not).

## License

Copyright 2026 ROOTKey. Licensed under the [Apache License, Version 2.0](../LICENSE).
