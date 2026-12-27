# IBM Db2 Connector

Protects the rows of selected Db2 tables in ROOTKey. A small agent (TypeScript, Node.js 22) runs in your network, reads the tables you list with a read-only database user, and sends every new or changed row to the ROOTKey API as a versioned record. When a row is deleted in Db2, its record is **marked deleted** in ROOTKey — it is not removed: the record and its whole version history stay, and it can be restored. Deleted records are kept for the organisation's retention period after the delete, then purged. The default is 3 years (1,095 days); it can be configured per organisation.

> **Status: preview. Verified on Db2 for Linux, UNIX and Windows 12.1.6 (IBM's community container, Linux x86_64) only.** Nothing else — other Db2 versions, other platforms — has been verified. TLS is on by default and was verified against that server (see [TLS](#tls)). Read [What was verified, and what was not](#what-was-verified-and-what-was-not) before pointing it at anything else. The agent needs a ROOTKey API that serves `POST /api-v1/connectors/records` for connectors of type `db2`, as described under [API contract](#api-contract). Against an API without it, the agent logs `rootkey.connector.fatal` on every cycle and delivers nothing. It loses nothing either: no position advances until ROOTKey has accepted the rows.

**Why the full row is sent:** ROOTKey's cyber resilience guarantee covers recovery — not just detection. A hash alone can tell you a row was tampered with; it cannot give you the row back. Each record therefore carries the row's column values, and every change becomes a new version of that record.

## What you deploy

There is no Terraform module: a Db2 database can be on-premises or on any cloud, so the connector is a single container that runs wherever it can reach both the database and `api.rootkey.ai`.

| Path | Purpose |
|---|---|
| [`agent/`](agent/) | The connector (source, tests, `Dockerfile`). |
| [`sql/create-connector-user.sql`](sql/create-connector-user.sql) | The two grants the database user needs (`CONNECT` and `SELECT`). Needed in both capture modes. |
| [`docker-compose.example.yml`](docker-compose.example.yml) | Hardened example deployment (non-root, read-only filesystem, secrets as files). |
| [`.env.example`](.env.example) | Configuration template. |

**One connector = one Db2 table = one ROOTKey table.** A connector created in the ROOTKey dashboard delivers into exactly one ROOTKey table, so every table you protect has a connector, and a Connector API Key, of its own. One agent can serve many tables of one database; it refuses to start if two of them would share a key.

## Read this first: the honest limits

These are the things most likely to matter in a real deployment. Each is explained further down.

1. **Verified on Db2 LUW 12.1.6 only**, in IBM's community container (Linux x86_64). **Db2 for z/OS is not verified** (an adapter exists, written from IBM's documentation and tested against fixtures only, and it has to be selected explicitly). **Db2 for i is not supported.** Older Db2 LUW versions were not tested.
2. **The driver is `ibm_db`.** Its `package.json` declares the MIT licence while its installer prints the Apache 2.0 notice; either way the *IBM CLI driver* that it downloads at `npm install` time is IBM's software under IBM's own licence terms, which you should read. The download comes from IBM's host, so **building the image needs outbound access to IBM**; an offline build has to supply the driver (`IBM_DB_HOME`, see the `ibm_db` README). **Alpine Linux is not supported** by `ibm_db`; the image is Debian. **The image is x86_64 only**: the `ibm_db` README's table of CLI drivers lists no Linux arm64 download, and nothing here was run on arm64.
3. **A DB2 Connect licence** is required to connect to Db2 for z/OS or Db2 for i from Linux (the driver fails with `SQL1598N` without one). Db2 LUW needs none. For an old server you can pin an older CLI driver when you build (`npm install ibm_db -clidriver=v11.5.9`, or `v11.1.4`; or set `CLIDRIVER_DOWNLOAD_VERSION`); `ibm_db` 4.x downloads the 12.1 driver by default. Which client versions IBM supports against which server versions is IBM's compatibility matrix, and checking it is your job. An old server may also offer only an old TLS version, or none.
4. **`scan` mode reads the whole table every cycle.** On a large table that is hours, and on a mainframe it consumes your paid CPU (MIPS). Cap it with `SCAN_MAX_ROWS_PER_SECOND`, run it off-peak. Reading from a replica or a standby was not tried: if you want that, test it first. There is **no log-based capture yet**: a table of 100 million rows is a poor fit for `scan` mode.
5. **A table without a primary key and without `keyColumns` is refused**, and so is a key column of a type that has no stable text form (see [Keys](#keys)).
6. **No end-to-end throughput has been measured through this agent.** The only API-level figure is the backend's own: roughly 1,100–1,800 new rows per second per agent, measured locally with 100 rows per request — never end to end through this agent and never on a customer's infrastructure. The numbers measured here ([below](#what-was-verified-and-what-was-not)) are the *read side* only.
7. **`rowchange` mode cannot see deletes** on its own, and its change stamp is the time of the *write*, not of the commit: it relies on an overlap and on a periodic full read. See [`rowchange`](#rowchange-mode).
8. **The Db2 client code page is forced to UTF-8** by the agent. Without that, non-ASCII text is silently corrupted (see [Things found by running it](#things-found-by-running-it)).
9. **TLS is on by default, and `DB2_PORT` must then be the server's TLS port.** The agent verifies the server certificate and that it names `DB2_HOST`, and never falls back to plain text. A plain-text port (usually 50000) is refused at start, in seconds, with a message naming the likely cause. `DB2_SSL=false` is an explicit opt-out: the rows and the database password then cross the network unencrypted and the server is not authenticated; the agent logs `rootkey.db2.tls_disabled` at every start. See [TLS](#tls). Only one server, one driver and one certificate layout were tried (see below).

## Capture modes

The agent finds changes in one of two ways. Choose per agent with `CAPTURE_MODE`. A third, log-based, is planned and not built; the code has the seam for it (`agent/src/capture.ts`).

| | `scan` (default) | `rowchange` |
|---|---|---|
| How changes are found | Every cycle reads each table in key order and compares every row's hash with the one stored locally. | Every cycle reads only the rows whose `ROW CHANGE TIMESTAMP` is at or after the last read (less a 5-minute overlap). |
| Cost of a cycle | One ordered pass over the whole table, whatever changed. | Proportional to what changed, if there is an index on the timestamp column. Plus one full pass every `FULL_SCAN_INTERVAL_MINUTES` (default daily). |
| Deletes | Found by the same pass, so within one cycle. | **Only by the periodic full pass** (a deleted row leaves no timestamp). With `FULL_SCAN_INTERVAL_MINUTES=0` no delete is ever seen, and the agent warns about it at startup. |
| Changes to your database | None. A user with `CONNECT` and `SELECT`. | None by the agent. The *table* must have a `ROW CHANGE TIMESTAMP` column. |
| Where it was tested | The one database server of the test. A standby was not tried. | Same. |
| Use it for | Tables up to a few million rows: reference data, configuration, contracts. Databases where nothing may be changed. | Larger tables that already have a `ROW CHANGE TIMESTAMP` column, when a daily delete lag is acceptable. |

## How it works

### `scan` mode

1. **Read.** Per table, the agent reads the rows in key order, 1,000 at a time (`SCAN_MAX_ROWS_PER_SECOND` lowers that if the cap is smaller). Each page is a separate statement that starts after the last key of the previous one (keyset pagination), so the table is never held in memory and no cursor or transaction stays open between pages. Pages are read `FOR READ ONLY WITH CS` (cursor stability, never uncommitted read).
2. **Compare.** Each row is rendered to canonical text inside the database and hashed (SHA-256). If the hash equals the one stored for that key, the row is skipped.
3. **Send.** New and changed rows are posted in batches of at most 100. Only after ROOTKey accepts a batch are its hashes stored.
4. **Deletes.** Every row read is stamped with the number of the scan. When the scan has completed, the rows ROOTKey holds that carry an older stamp are, by elimination, gone, and a delete is sent for each. A scan that fails half-way never produces a delete.

The pages of one scan are not a single snapshot, deliberately: a long transaction would hold locks for the whole scan. It is sound because a row that exists under the same key for the whole scan is always read; a row inserted, deleted or re-keyed *while* the scan runs is seen in its old or its new state, and the next cycle settles it.

### `rowchange` mode

Db2 LUW can maintain a `ROW CHANGE TIMESTAMP` column: `TIMESTAMP NOT NULL GENERATED ALWAYS FOR EACH ROW ON UPDATE AS ROW CHANGE TIMESTAMP`. The agent uses it as a change stamp.

```sql
ALTER TABLE APP.ORDERS
  ADD COLUMN RK_CHANGED TIMESTAMP NOT NULL
  GENERATED ALWAYS FOR EACH ROW ON UPDATE AS ROW CHANGE TIMESTAMP;
CREATE INDEX APP.ORDERS_RK_CHANGED ON APP.ORDERS (RK_CHANGED);
```

What was tested on Db2 LUW 12.1.6, and what follows from it:

- The column must be `TIMESTAMP(6)`; a `TIMESTAMP(12)` is refused by Db2 itself (`SQL0683N`). It may be `IMPLICITLY HIDDEN` (a `SELECT *` does not return it, the agent names it).
- **Rows that existed when the column was added read `0001-01-01 00:00:00.000000`** until they are next updated. The agent's first cycle is a full read, so none is missed.
- **The value is the time of the write statement, not of the commit.** Tested with two connections: one `UPDATE` held in an open transaction for 2.5 seconds before the `COMMIT`; the stored timestamp was inside the statement's own time window, 2.5 seconds before the commit, and from the same clock as `CURRENT TIMESTAMP`. A reader meanwhile did not wait for the writer and did not see the row (this database uses currently-committed semantics, the default for a new database).
- So a row can **commit after a read started although its timestamp is before that read's watermark**. The agent therefore reads from five minutes *before* the watermark (`ROWCHANGE_OVERLAP_SECONDS`, fixed); the stored hashes make the re-read free. Tested: a row whose write came before the watermark and whose commit came after it was missed by a read that starts exactly at the watermark and found by the agent's overlap.
- **A transaction that stays open longer than five minutes** can still be missed by incremental reads; the next full read finds it (at the latest after `FULL_SCAN_INTERVAL_MINUTES`).
- **The watermark is the server's `CURRENT TIMESTAMP` at the start of the last completed read**, not the highest timestamp seen, so a long, paced full read cannot lose a row changed after the read had passed it. It is local time of the server with no time zone: **a clock change on the server** (daylight-saving time going back, a manual correction) makes new changes carry timestamps older than the watermark for as long as the shift lasts, and incremental reads miss them until the next full read. Run the database server in UTC if you rely on `rowchange`, or keep `FULL_SCAN_INTERVAL_MINUTES` short.
- **Deletes are found only by the full read.** Set `FULL_SCAN_INTERVAL_MINUTES` to the delay you accept (default 1440 = daily).
- The timestamp column is **not sent** as part of the record, in either mode: it changes on every `UPDATE`, even one that changes nothing, and it belongs to the write, not to the data. This keeps a record identical whichever mode captured it, and switching mode re-versions nothing.
- Not verified: how the timestamp behaves across `LOAD`, `IMPORT`, restore, `ALTER TABLE … ADD COLUMN` on a very large table, or on a partitioned or `HADR` standby. If it matters, the periodic full read is your safety net.
- **`rowchange` is not offered on the z/OS adapter** (where the column is described in different catalog tables that I could not verify); the agent refuses to start with it there.

### Cost of a scan

`scan` mode reads every row of every protected table in every cycle, in key order, `FOR READ ONLY WITH CS`, through an index range scan on the primary key. What that costs:

- **On the database:** one pass over the table (and its key index) per cycle, whatever changed. For a table of a few million rows that is minutes of light read load; for hundreds of millions of rows it is hours, and the next cycle only starts `POLL_INTERVAL_SECONDS` after the last one ended.
- **On a mainframe:** CPU you pay for (MIPS). Test with `SCAN_MAX_ROWS_PER_SECOND` first. z/OS was not tested at all.
- **What lowers it:** `SCAN_MAX_ROWS_PER_SECOND` (an average cap on rows read per second; a page is at most one second of rows, and the agent waits after each page); a longer `POLL_INTERVAL_SECONDS`; running off-peak; `rowchange` mode where the table has a `ROW CHANGE TIMESTAMP` column (then only the periodic full read is a full pass). Reading from a replica or standby was not tried.
- **Statistics matter.** A table with no statistics (`RUNSTATS` never run) was read about four times slower in the test (5,400 against 22,000 rows/s). Keep statistics current.
- **Measured here, read side only:** see "What was verified, and what was not". Not an end-to-end figure.
- There is no log-based capture yet, so a table that is too big to read every cycle has no good option in this version.

### Deletes

A delete is sent as its own operation and ROOTKey marks the record deleted (`deletedAt`). The record and its history remain and can be restored; if the same key is inserted again later, it becomes a new live record. The agent remembers which keys it has reported deleted, so a delete is sent once and a re-inserted row is sent again even if its values are identical to the deleted one.

**Mass-delete safety valve.** A table that suddenly lost a large share of its rows is far more often an accident — a `DELETE` without a `WHERE`, a failed load, `DB2_TABLES` pointing at the wrong schema — than an intent to delete them, and ROOTKey is the recovery copy for exactly that case. If a full read finds more than `MAX_DELETE_PERCENT` (default 20) of a table's known rows missing, it sends **no** delete, logs `rootkey.db2.mass_delete_suspected` and carries on (new and changed rows are still delivered). To confirm the deletions, set `MAX_DELETE_PERCENT=100` and restart the agent; they are sent by the next cycle. Tables with fewer than 100 known rows are exempt.

## Reliability model

- **At-least-once, no gaps.** If anything fails — database unreachable, API down, agent killed mid-cycle — nothing is confirmed and the next cycle starts from the same place. Rows already delivered are skipped by their hash.
- **Idempotency.** Two things work together. The agent keeps the SHA-256 of what ROOTKey last accepted for each row (its `hash`, in the local state) and does not send a row whose hash has not changed. The API decides for itself what a replay means: it versions a record per key, compares the sanitised data with the latest version with its **own** hash (the `hash` the agent sends is part of the request but the API does not read it; checked in the backend's `IngestConnectorRecords`), and answers `created`, `versioned` or `unchanged`; a delete of a key that is unknown or already deleted answers `not_found`. So replaying a batch changes nothing, and what makes it safe is the API's own comparison, not the agent's hash.
- **Transient failures** (network, 408/425/429/5xx — 429 is the organisation's quota) are retried with exponential backoff, then left for the next cycle.
- **A request is all-or-nothing, and a rejected record does not block the table.** The API applies every record of a request or none of it. On a 400, nothing in that batch was applied: the agent splits the batch in halves and re-posts them until it has isolated the record the API will not take, delivers the rest, and writes the rejected one to the dead-letter file. It is offered again the next time the row is read.
- **A rejected connector stops the cycle.** 401/403/404/410 mean the key is wrong, belongs to a connector of another type, or its ROOTKey table was deleted or paused — every record would fail. Nothing is dead-lettered; the agent logs `rootkey.connector.fatal` and tries again next cycle.
- **Tables are independent.** One failing table (dropped, privilege revoked) does not stop the others.
- **A fresh connection per cycle.** The agent holds no connection between cycles, so database restarts and firewall idle timeouts need no handling.
- **A logon that never answers ends the process.** A server that accepts the connection and then says nothing blocks IBM's driver without end — tested, and no driver keyword ends it. The commonest way to meet it, TLS against a plain port, never gets that far: a preflight catches it first (see [TLS](#tls)). The agent gives the logon 90 seconds, then logs `rootkey.connector.fatal` and ends itself, so that the container's restart policy brings it back; carrying on would use up Node's thread pool a cycle at a time. Nothing is lost by it: the local state is crash-safe.
- **The cursor never reads uncommitted data**, and a reader does not wait for writers when the database uses currently-committed semantics (the default of a new database). On a database where that is switched off (`CUR_COMMIT = DISABLED`) a page can wait for a lock held by a writer; that case was not tested.

## Limitations — read before deploying

- **Intermediate versions can be skipped.** If a row changes three times between two cycles, ROOTKey receives the last state only. A row inserted and deleted between two cycles is never sent. Lower `POLL_INTERVAL_SECONDS` if you need finer granularity.
- **Tables only.** Views, aliases, nicknames, materialized query tables and temporary tables are refused with a clear message: protect the tables underneath them. Only a view was tried against the real server; the other kinds are refused by the same check and are covered by unit tests with fixtures.
- **At most 100 columns** per table (the API's limit): a table with more is refused when the agent plans its query; list the ones to leave out in `excludeColumns`.
- **Limits of a record** (enforced by the API; the agent applies them itself so that such a row costs no request). A row beyond them is dead-lettered, never truncated: at most **65,536 bytes in any single value** — a `CLOB`/`XML` of more than 65,536 characters, or a `BLOB`/`FOR BIT DATA` value above 32,768 bytes (it is sent as hex) — and at most **1 MB** for the whole record.
- **Row and column access control.** `GRANT SELECT` on a table gives the user every column; Db2 LUW has no column-level `SELECT` privilege. `excludeColumns` decides what the agent sends. If the table has row permissions (RCAC) or labels (LBAC), the user sees only the rows it is allowed to see and the agent takes the others for absent (not tested). See [`sql/create-connector-user.sql`](sql/create-connector-user.sql).
- **A schema change re-versions the table.** Adding, dropping, renaming or retyping a column changes every row's hash, so every row is sent once more as a new version.
- **One database per agent, one agent per state directory.** Two agents sharing a state volume would both send every change.
- **Do not change the key of a table once it is protected.** ROOTKey identifies a record by the key string the agent sends; changing `keyColumns` would make every row a new record.
- **The password must not contain `;`.** The Db2 CLI connection string has no quoting for it (tested: braces are sent literally); the agent refuses to start and says so, instead of failing authentication with a password that looks right. The host, database and user names are checked with a stricter rule: they may not contain `;`, `=`, `{`, `}`, a NUL or a line break (the password: only `;`, NUL and line breaks).
- **A refused update leaves the old version in ROOTKey.** If the API refuses the new version of a row (a 400), ROOTKey keeps its previous version, the row is dead-lettered and offered again on every scan. It is never turned into a delete: the row is stamped as still existing. Until the cause is fixed, ROOTKey is out of date for that row, and the log says so every cycle.
- **Row and column masks and permissions are applied by Db2 before the agent sees the data.** If the table has RCAC row permissions, the agent sees only the rows its user may see (the rest look absent, and a row that becomes invisible is deleted in ROOTKey after the next scan). If it has RCAC column masks, the agent sends the **masked** values. Neither was tested.
- **Stopping is only between cycles.** On `SIGTERM` (`docker stop`) the agent finishes the cycle in progress and then exits. A long scan can outlive the grace period of `docker stop` (10 seconds by default), and Docker then kills the process. Nothing is lost by that — the state is crash-safe and delivery is at-least-once — but set `stop_grace_period` if you want a clean stop, or expect the kill.
- **`DB2_PLATFORM`.** `auto` (the default) uses the Db2 LUW adapter when the server says it is Db2 LUW and **refuses to start for anything else**, so that nobody gets an unverified adapter by accident. `ZOS` selects the z/OS adapter explicitly (unverified, no `rowchange`). `IBMI` is refused: not implemented.

### Keys

A table needs a key: its `PRIMARY KEY`, or `keyColumns` in `DB2_TABLES` naming `NOT NULL` columns that uniquely identify a row. Without either the agent refuses to start and names the table. A single-column key is sent as its plain text; a composite key as a JSON array of texts in key-column order.

Every refusal that exists, in one place. The first group stops the agent from starting on that table (it names the table and the reason); the second group concerns single rows and is decided when the row is read.

| Key column type or key | Result |
|---|---|
| `SMALLINT`, `INTEGER`, `BIGINT` | Allowed. `-7`, `9223372036854775807`. |
| `DECIMAL(p,s)` | Allowed, in one canonical spelling: `1234.50`, `-0.05`, `0.00` (Db2 itself prints `.50`, `-.05`; the agent always writes the leading zero and never drops a digit). |
| `CHAR(n)`, `VARCHAR(n)` | Allowed, **without trailing blanks**. See below. The column may be at most 16,336 bytes long (the agent pages by the key's hex); no index allows more. |
| `DATE`, `TIME`, `TIMESTAMP(p)` | Allowed. `2026-07-01`, `08:05:09`, `2026-07-01 08:05:09.123456` (with as many fraction digits as the column has). |
| `REAL`, `DOUBLE`, `DECFLOAT` | **Table refused.** Approximate numbers have no single text form. |
| `CLOB`, `BLOB`, `DBCLOB`, `XML` | **Table refused** (and Db2 does not allow them in a primary key either). |
| `GRAPHIC`, `VARGRAPHIC`, `BOOLEAN`, `FOR BIT DATA` strings, `LONG VARCHAR`, user-defined types | **Table refused.** |
| A key column that is nullable, excluded, a `ROW CHANGE TIMESTAMP`, or has a name the ROOTKey API reserves | **Table refused.** |
| More than 32 key columns | **Refused at startup** (`keyColumns`), or when the table is planned (a primary key): the API accepts at most 32. |
| A key that is empty, or only blanks (`''`, `'   '`) | **Row refused.** The API needs a key of at least one character. The row is written to the dead-letter file **once** and remembered, then skipped silently on every later cycle. It is never sent, never stored, and never deleted. |
| A key longer than 4,096 characters (the composite key counted as its JSON text, with its quotes and brackets, in JavaScript string length) | **Row refused**, the same way. |
| A key that contains a NUL character, or bytes that are not valid UTF-8 | **Row refused**, the same way. See "NUL and invalid bytes" below. |

**What a refused row costs you:** that row is not in ROOTKey, and nothing in ROOTKey says so except the one dead-letter entry and the one `rootkey.record.dead_letter` log line (its reason ends in "reported once"). Fix the row (or the key design) and the next cycle delivers it. To find a refused row, remember that the log and the file give the key as a hash and a length, not as the key (see "Secrets and local state"); `printf %s 'THE KEY' | sha256sum | cut -c1-16` gives what to look for.

**NUL and invalid bytes.** IBM's driver ends a text value at its first NUL character, and turns bytes that are not valid UTF-8 into U+FFFD. Neither can be seen from the text the driver returns, and either would silently change a value, or make two different keys look the same (`'a'`, `'a<NUL>b'` and `'a<NUL>c'` all arrive as `a`). Found with a reviewer's test, and fixed in two ways, both tested against Db2 12.1.6:

- **Keys.** The agent reads a `CHAR`/`VARCHAR` key as the hex of its stored bytes (`HEX()`), decides from those bytes, and pages by them (the cursor goes back to the database as the same bytes). A key with a NUL or invalid UTF-8 is a refused row (above): it is not delivered under a shortened key, no other row's state is touched, and the scan carries on past it with the right cursor. Before this, the cursor was the driver's text: a key `'a<NUL>b'` made the next page start after `'a'`, and the rows `'a<U+0001>'` and `'a<TAB>'` were skipped, then **deleted** in ROOTKey while they still existed in Db2; and keys that were invalid UTF-8 made a page repeat forever.
- **Values.** For every `CHAR`, `VARCHAR`, `GRAPHIC` and `VARGRAPHIC` column the database also reports the value's length in characters, its size in bytes and whether it truly contains U+FFFD (a genuine U+FFFD is delivered). A value that does not match what the driver returned is **not delivered**: the row is dead-lettered (reason names the column), kept alive in ROOTKey with its previous version, and offered again on the next scan. The API refuses a NUL in a value anyway. `LONG VARCHAR` and `LONG VARGRAPHIC` are checked as large objects (by length). It is not proven that no combination of invalid bytes can slip past: the check compares sizes and counts, not the bytes themselves.
- **No progress.** A scan whose page ends at the same key as the page before it stops with "reading made no progress" and fails that table (other tables go on), instead of repeating the page for ever.

**Trailing blanks, tested on Db2 12.1.6:** for `CHAR` *and* `VARCHAR`, Db2 ignores trailing blanks in comparisons and uniqueness. `'abc'` and `'abc '` cannot both be stored in a `VARCHAR` primary key (`SQL0803N`), and `WHERE k = 'abc '` finds `'abc'`. Leading blanks and case are significant. The agent therefore spells a `CHAR`/`VARCHAR` key **with its trailing blanks removed** (a value stored as `'xyz   '` has the key `xyz`); the same spelling is used to page, to store and to compare, and a re-scan of the same table sends nothing. A non-key `VARCHAR` column is sent exactly as stored (trailing blanks included); a `CHAR` column is sent without its padding.

Phase 2 (log-based capture) may tighten these rules, because a log reader would spell keys through a different path.

### Columns that are skipped

The agent sends a column only if it can render its value as text in a form that is the same in every session. In every case below **the rest of the row is still protected**.

| Column | Why it is not sent | What you see |
|---|---|---|
| Types the agent does not know — distinct and structured types, `ROWID`, `ARRAY`, `ROW`, spatial types, … | The text form is not under the agent's control. | `rootkey.db2.column_skipped … reason=unsupported_type`, once per table and again when its columns change |
| A `ROW CHANGE TIMESTAMP` column | See [`rowchange` mode](#rowchange-mode). | `reason=row_change_timestamp` |
| A column whose name the ROOTKey API reserves: it starts with `__`, contains `constructor`, or is exactly `prototype`, `eval`, `Function`, `setTimeout` or `setInterval` (case-sensitive) | The API refuses a record that carries such a name (`400`). | `reason=reserved_name` |
| Any column listed in `excludeColumns` | You asked for it. It is left out of the query itself, not filtered afterwards. | nothing |

A key column of a skipped type is refused. A key column with a reserved name is refused too: name other columns in `keyColumns`, or expose the key under another name with a generated column.

## Prerequisites

- Db2 for Linux, UNIX and Windows **12.1** (verified on 12.1.6). Other versions: see the limits above.
- A user that can connect and `SELECT` the tables — [`sql/create-connector-user.sql`](sql/create-connector-user.sql). Nothing else. Db2 LUW users are operating-system (or LDAP/Kerberos) accounts, so the script grants; creating the account is a step you do first.
- For `rowchange`: a `ROW CHANGE TIMESTAMP` column on each table (see above).
- Network access from the agent to Db2 (`DB2_PORT`, 50000 by default, which is Db2's usual plain-text port; with TLS on, the port of the TLS listener) and, outbound over HTTPS, to the ROOTKey API.
- Docker, or Node.js 22.13+ and IBM's CLI driver (via `npm install`) to run the agent directly.
- **Statistics on the tables.** A table that has never had `RUNSTATS` gets a poor plan for the paged read: measured at about a quarter of the speed (5,400 versus 22,000 rows/s on the test table). Db2's automatic statistics normally take care of it; a freshly loaded table may wait.
- One connector per table, created in the ROOTKey dashboard, and its **Connector API Key**.

## TLS

TLS is on unless you turn it off. What that means, exactly:

- The agent connects with `SECURITY=SSL`. The Db2 client verifies the server certificate against `DB2_SSL_CERT_FILE` (the CA that signed it, or the server certificate itself) and, because the agent sets `SSLClientHostnameValidation=BASIC`, that the certificate's subject alternative names include `DB2_HOST` as written (a name or an IP address).
- **It fails closed.** There is no mode that connects over TLS without verifying (the PostgreSQL agent's `require` has no Db2 counterpart here, on purpose) and no retry without TLS. A certificate that cannot be verified, or does not name the host, ends the logon with an error naming the likely cause; the agent never sends the password in clear text because TLS failed.
- Without `DB2_SSL_CERT_FILE` the driver's own default trust applies. Tested: a server whose certificate was signed by a private CA is refused. Not tested: a certificate signed by a public CA.
- **The port.** TLS needs a TLS listener, normally on a port other than the plain 50000 (`SSL_SVCENAME` on the server; set `DB2_PORT` to it). Pointing TLS at a plain port makes IBM's driver block for ever (tested). So before it logs on, the agent opens its own TLS handshake to `DB2_HOST:DB2_PORT` (no credentials are sent; the certificate is not judged there) and waits at most 10 seconds. If none completes it refuses with `did not complete a TLS handshake … most likely a plain-text Db2 port`; at start that ends the agent with `rootkey.connector.fatal`, in a later cycle it is logged and retried. The preflight needs TLS 1.2 or newer from the server.
- **Opting out.** `DB2_SSL=false` connects in plain text. The agent says so in the log at every start: `rootkey.db2.tls_disabled: host=… port=… reason="…"`. Rows and password then cross the network unencrypted and the server is not authenticated. Only `false` switches TLS off; `0`, `no`, `off` and the like are refused. `DB2_SSL_CERT_FILE` together with `DB2_SSL=false` is refused too.
- A failed verification takes about 5 seconds to be reported by the driver.

Minimal setup, with the CA file mounted as in [`docker-compose.example.yml`](docker-compose.example.yml):

```bash
DB2_HOST=db.example.com
DB2_PORT=50001
DB2_SSL_CERT_FILE=/run/secrets/db2_server_cert
```

And the opt-out, only when the link is already protected some other way:

```bash
DB2_PORT=50000
DB2_SSL=false
```

Server side, in Db2 terms: a key database with the server certificate, `SSL_SVR_KEYDB`, `SSL_SVR_STASH`, `SSL_SVR_LABEL`, `SSL_SVCENAME`, and `DB2COMM=SSL` (or `SSL,TCPIP`). That is IBM's procedure; follow IBM's documentation for your version.

**What was verified** (Db2 12.1.6 LUW, Linux x86_64, community container; CLI driver from `ibm_db` 4.1.1; test certificates made with `openssl`): a verified handshake (TLS 1.2, ECDHE-RSA-AES256-GCM-SHA384), by host name and by IP address; a refusal when the CA is not the one that signed the certificate (driver code 414), when no certificate file is given and the CA is private, when the server certificate names another host or the client dialled an address the certificate does not carry (`SQL20576N`, reason 1), and when the server presents a self-signed certificate and the client has only the CA; success when `DB2_SSL_CERT_FILE` is that self-signed certificate; `SSLClientHostnameValidation=OFF` accepts a wrong name (so the agent never sets it); a recording proxy shows a row value in clear text with `DB2_SSL=false` and not with TLS, and the user name does not appear either; a plain-text logon to the TLS port fails in seconds; the preflight refuses a plain port in 10 seconds, and the built agent (`node dist/main.js`) did exactly that with the defaults against port 50000, reached the catalog over TLS on 50001, and printed `rootkey.db2.tls_disabled` with `DB2_SSL=false`. These are in the integration tests (`DB2_TEST_TLS_PORT`, `DB2_TEST_TLS_CA`) except the self-signed and wrong-name-on-the-server cases, which were run by hand.

## Setup

1. **Create the database user.** Create the operating-system account, then edit the user name and table list in [`sql/create-connector-user.sql`](sql/create-connector-user.sql) and run it as a user with `SECADM` or `DBADM`.
2. **Create one connector per table** in the ROOTKey dashboard and copy each Connector API Key.
3. **Configure and start the agent** (TLS is on by default: put the CA of the Db2 server certificate in `secrets/db2_server_cert.pem` and set `DB2_PORT` to the TLS port; to run without TLS see [TLS](#tls)):

```bash
cp .env.example .env
```

```bash
mkdir -p secrets && chmod 700 secrets
```

One key file per table, named as in `DB2_TABLES` and `docker-compose.example.yml`:

```bash
printf '%s' 'rk_conn_xxxxxxxxxxxxxxxxxxxx' > secrets/key_app_orders
```

```bash
printf '%s' 'the-database-password' > secrets/db2_password
```

```bash
cp ca.pem secrets/db2_server_cert.pem
```

```bash
chmod 644 secrets/*
```

The agent runs as an unprivileged user inside the container (uid 1000) and has to read these files; the `secrets` directory itself stays `700`, which is what keeps other users of the host away from them.

```bash
docker compose -f docker-compose.example.yml up -d --build
```

The build downloads IBM's CLI driver, so the build host needs outbound access to IBM; the running container does not. `.env` and `secrets/` are git-ignored. Pin the checkout to a release tag before building.

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `DB2_HOST` | yes | — | Host name of the server. |
| `DB2_PORT` | no | `50000` | The port the agent connects to. With TLS on (the default) it must be the server's **TLS** listener (`SSL_SVCENAME`); Db2's plain-text port is usually 50000 and is refused at start. |
| `DB2_DATABASE` | yes | — | The database that holds the tables (on z/OS, the location name). One agent serves one database. |
| `DB2_USER` | yes | — | The connector's database user. |
| `DB2_PASSWORD` / `DB2_PASSWORD_FILE` | yes | — | Its password, or the path of a file containing it. No `;` in it. |
| `DB2_SSL` | no | `true` | **TLS is on by default.** The agent connects with `SECURITY=SSL`, the driver verifies the server certificate and that it names `DB2_HOST`, and there is no fall back to plain text. `false` is the only way to switch it off (`0`, `no`, `off` are refused as typos): the rows and the password then travel unencrypted, and `rootkey.db2.tls_disabled` is logged at every start. See [TLS](#tls). |
| `DB2_SSL_CERT_FILE` | no | — | PEM file the server certificate is verified with: the certificate authority that signed it, or the server certificate itself if it is self-signed. Without it only the driver's own default trust applies (a private CA is then refused, tested). The agent refuses to start if the file is missing, unreadable, not a PEM certificate or has `;` in its path, and if `DB2_SSL=false` is set with it. |
| `DB2_PLATFORM` | no | `auto` | `auto`, `LUW`, `ZOS` or `IBMI`. See [Limitations](#limitations--read-before-deploying). |
| `DB2_TABLES` | yes | — | Tables to protect, each with its Connector API Key — see below. |
| `ROOTKEY_API_KEY` / `ROOTKEY_API_KEY_FILE` | no | — | Key for a table that names none of its own. Only usable when that leaves no two tables with the same key — in practice, with a single table. |
| `CAPTURE_MODE` | no | `scan` | `scan` or `rowchange` — see [Capture modes](#capture-modes). |
| `SCAN_MAX_ROWS_PER_SECOND` | no | `0` (no cap) | Upper bound on the rows read per second during a read of a table (0–10,000,000). It is an *average* rate: a page is never more than one second's worth of rows, and the agent waits after each page. It limits what the agent asks of the database; it does not limit the API calls, which cannot be faster than the rows. |
| `ROOTKEY_API_URL` | no | `https://api.rootkey.ai` | ROOTKey API base URL. Must use `https://`. |
| `ROOTKEY_RECORDS_PATH` | no | `/api-v1/connectors/records` | Path of the records endpoint. |
| `DB2_DATABASE_LABEL` | no | database name | Name of this database as ROOTKey sees it. Set it if two databases share a name. Do not change it afterwards: the local state is filed under it. |
| `POLL_INTERVAL_SECONDS` | no | `300` (`scan`), `60` (`rowchange`) | Pause between the end of one cycle and the start of the next (5–86400). |
| `FULL_SCAN_INTERVAL_MINUTES` | no | `0` (`scan`), `1440` (`rowchange`) | `rowchange` only: how often to compare every row (the only way a delete is found). `0` = never. Not used in `scan` mode, where every cycle is a full comparison. |
| `MAX_DELETE_PERCENT` | no | `20` | A full read that finds more than this share of a table missing sends no delete (see [Deletes](#deletes)). `100` disables the check. |
| `BATCH_SIZE` | no | `100` | Maximum records per request (1–100). Requests are also capped at 4 MiB. |
| `MAX_RECORD_BYTES` | no | `1048576` | Rows larger than this are dead-lettered. Cannot exceed 1 MB. |
| `STATE_DIR` | no | `/var/lib/rootkey-db2` | Where hashes, the watermark and the dead-letter file are kept. Must be persistent. About 140 bytes per protected row. |

`DB2_TABLES` is JSON: one entry per table, names used exactly as written (so quoted, mixed-case identifiers work). In a `.env` file read by Docker Compose, an unquoted value ends at ` #` and `$NAME` is substituted: if a name contains either, put the whole JSON in single quotes.

```json
[
  { "schema": "APP", "table": "ORDERS", "apiKeyFile": "/run/secrets/key_app_orders", "excludeColumns": ["CARD_TOKEN"] },
  { "schema": "APP", "table": "LEDGER", "apiKeyFile": "/run/secrets/key_app_ledger", "keyColumns": ["BOOK", "ENTRY_NO"] }
]
```

- `apiKeyFile` — path of a file holding the Connector API Key of this table's connector. `apiKey` takes the key inline instead; prefer the file. The agent refuses to start when a table has no key or two tables have the same one, and never logs a key.
- `excludeColumns` — columns that must never leave the database. They are left out of the query itself.
- `keyColumns` — the `NOT NULL` columns that uniquely identify a row, for tables with no `PRIMARY KEY`.

For a single table there is a short form, `SCHEMA.TABLE`, whose names are upper-cased as Db2 does for unquoted identifiers, with the key in `ROOTKEY_API_KEY` or `ROOTKEY_API_KEY_FILE`. It takes ordinary names only — letters, digits, `_`, `$`, `#`. This is stricter than the Oracle agent's code, which accepts any name without a double quote in the short form; a name with anything else (a space, a hyphen, `@`, a lower-case name that must stay lower-case) goes through the JSON form.

```
DB2_TABLES=APP.ORDERS
```

## API contract

One request per batch; a batch always belongs to a single source table.

```
POST {ROOTKEY_API_URL}/api-v1/connectors/records
x-api-key: {Connector API Key of the table}
Content-Type: application/json
```

```json
{
  "source": {
    "type": "db2",
    "database": "APPDB",
    "schema": "APP",
    "table": "ORDERS",
    "keyColumns": ["ID"]
  },
  "records": [
    {
      "operation": "upsert",
      "key": "1042",
      "hash": "sha256:6f4653966816e49b446a32138f9264481eb537f210b445943c6a58ca14d92dc5",
      "scn": "2026-07-01 11:30:00.123456",
      "data": { "ID": 1042, "CUSTOMER": "Ana Silva", "AMOUNT": "1234.50", "PAID": true }
    },
    { "operation": "delete", "key": "977", "scn": "2026-07-01 11:30:00.123456" }
  ]
}
```

| Field | Meaning |
|---|---|
| `source` | Where the records come from. The ROOTKey table is determined by the API key, not by this. |
| `operation` | `upsert` — store this row as a new record, or as a new version of the record with this key. `delete` — mark the record with this key deleted (`deletedAt`); its history stays and it can be restored. |
| `key` | The key value, see [Keys](#keys). ROOTKey versions a record by this string. |
| `hash` | Upserts only. SHA-256 over the row's `[column, value]` pairs sorted by column name, serialised as JSON. The agent's own change detector: it decides what the agent sends. The API accepts the field and does not read it; the API compares the sanitised data with its own hash and answers `created`, `versioned` or `unchanged`. |
| `scn` | **Always sent, in both capture modes, on upserts and deletes: the server's `CURRENT TIMESTAMP` at the start of the read that found the row (or found it gone), as text, `YYYY-MM-DD HH:MM:SS.ffffff` — 26 characters; the API takes at most 40.** In `rowchange` mode this is the watermark that read stores. It is informational (the API takes it as text, or a number), and it is *not* the commit time of the version, nor the row's change timestamp. |
| `data` | Upserts only. The row: a flat object whose values are strings, numbers, booleans or `null`. |

A batch holds at most 100 records. What the agent expects back:

| Response | Agent behaviour |
|---|---|
| `200` (any `2xx`) | The whole batch was applied. The body lists one result per record: `created`, `versioned`, `unchanged`, `deleted` or `not_found`. The agent does not need it: the API decides by its own hash of the stored data (an upsert of the same data is `unchanged`) and a delete of an unknown or already deleted key is `not_found`; neither changes anything. |
| `401`, `403`, `404`, `410` | The connector is refused: wrong key, a key of a connector that is not a Db2 connector, wrong endpoint, or its ROOTKey table deleted or paused. Stop the cycle, retry next cycle. Never dead-lettered. |
| `408`, `425`, `429`, `5xx` | Retry with backoff. `429` means the organisation's quota is exceeded. |
| `400`, any other `4xx` | A record is unacceptable and **none of the batch was applied** (a request is all-or-nothing). The batch is split in halves and re-posted until the record is isolated, which is then dead-lettered. |
| `413` | The request body is above the API's 5 MB limit; nothing was applied. The batch is split in half and each half re-posted until it fits. The agent keeps a request below 4 MB of records, so this is not expected. |

### How column values are encoded

Values are converted to text **inside the database**, so the output — and therefore the hash — does not depend on the client's settings, locale or machine.

| Db2 type | JSON value |
|---|---|
| `SMALLINT`, `INTEGER`, `BIGINT`, `DECIMAL`, `DECFLOAT` | A number when it survives the round trip exactly (`1042`, `-0.05`); otherwise a string, preserving every digit: `"9223372036854775807"`, `"12345678901234567890.1234567890"`, and a decimal with trailing zeros such as `"1234.50"`. The agent never rounds. (The driver's own conversion to a JavaScript number is not used: it loses digits.) |
| `REAL`, `DOUBLE` | A number — the shortest text that reads back as the same value (`0.1`, `0.30000000000000004`; a `REAL` as its 4-byte shortest form, `1.1`). |
| `BOOLEAN` | `true` / `false` |
| `CHAR(n)` | String without its padding. |
| `VARCHAR`, `LONG VARCHAR`, `CLOB` | String, as stored. |
| `GRAPHIC`, `VARGRAPHIC`, `DBCLOB` | String (`GRAPHIC` without its padding). |
| `DATE` | `"2026-07-01"` |
| `TIME` | `"08:05:09"` |
| `TIMESTAMP(p)` | `"2026-07-01 08:05:09.123456"`, with the column's own number of fraction digits (up to 12), none for `TIMESTAMP(0)`. |
| `XML` | The document serialised without its XML declaration. |
| `BLOB`, `CHAR`/`VARCHAR … FOR BIT DATA` | Hex, upper case: `"DEADBEEF"`. |
| `NULL` | `null` |

## Things found by running it

These were found by running the agent against a real server, and each has a test or a guard:

- **The Db2 client code page comes from the process locale.** A container has none (`LANG` unset), and then the CLI driver treats the application as single-byte: every non-ASCII character is written double-encoded and read back as U+FFFD — silently. The agent sets `DB2CODEPAGE=1208` (UTF-8) itself before it loads the driver, the `Dockerfile` sets it too, and at every logon the agent sends one test character and **refuses to run** if the database does not count it as one character. Tested with a deliberately wrong `DB2CODEPAGE` in the environment (the agent overrides it) and with text that mixes Latin, `€`, CJK and an emoji.
- **The driver's numbers are lossy** (a `DECIMAL(31,10)` and a `DECFLOAT` arrive as JavaScript doubles), so no value is read as a number: everything is rendered to text in Db2.
- **`DECIMAL` casts print `.50`, not `0.50`** (seen on 12.1.6 with `dec_to_char_fmt` at its default, `NEW`; I did not try other values of that setting, and the form has changed between Db2 releases); the agent accepts both spellings and always writes `0.50`. `DOUBLE` cast to text keeps 15 digits, which would hide a change in the last bits; the agent goes through `DECFLOAT(34)` to get 17.
- **Large objects are guarded in the SQL**, because Db2's `HEX()` is documented as limited to 16 KB (not tried beyond that), and a long `CLOB` must not be read whole before it is known to be within the API's limit.
- **A `ROW CHANGE TIMESTAMP` column added to an existing table reads `0001-01-01`** for the rows already there.
- **IBM's driver library is not in the base image's search path, and `libxml2` is missing from `node:22-bookworm-slim`**: `require("ibm_db")` fails with `libdb2.so.1: cannot open shared object file`, which names the wrong file. The `Dockerfile` installs `libxml2` and sets `LD_LIBRARY_PATH`.
- **A TLS logon to a plain port never returns** (IBM's driver). The agent's preflight catches it in 10 seconds first. See [TLS](#tls).
- **An untyped `HEXTORAW(?)` is described by the driver as a short string**, and a key of 500 bytes fails with `CLI0109E`; the agent casts the parameter to its exact length.
- **`LOCATE(…, OCTETS)` is refused on a column declared in `CODEUNITS32`** (`SQL20289N`), and `LONG VARCHAR` / `LONG VARGRAPHIC` cannot be cast to the largest `VARCHAR` / `VARGRAPHIC` (`SQL0604N`): the agent probes for U+FFFD without a string unit and guards the long types as large objects.
- **The driver's text is not the stored value** for a NUL or for bytes that are not UTF-8 — see "NUL and invalid bytes" under [Keys](#keys).

## Secrets and local state

- **Secrets** are read from files (`*_FILE`, `apiKeyFile`) or environment variables, held in memory, and never logged or written to disk by the agent. Error messages include the API's response body (truncated), never an API key.
- There is one Connector API Key per table. A key only ever travels in the `x-api-key` header of requests for its own table.
- **`state.db`** (SQLite, in `STATE_DIR`) holds, per protected row, its **key value**, the SHA-256 of its content and whether it was reported deleted — not the row's other column values — per table the scan generation and the `rowchange` watermark, and the SHA-256 of rows that have no usable key (so each is reported once). Treat it as you would a list of your primary keys. Size: about 140 bytes per row.
- **`dead-letter.jsonl`** holds, per rejected record, the table, the operation, the content hash, the reason, and the key **as a hash and a length** (`keyHash`: `sha256:` and the first 16 hex digits of the SHA-256 of the key; `keyLength`), never the key itself, because a key is often personal data (an e-mail address, a tax number). No column values. The `rootkey.record.dead_letter` log line carries the same `key_hash` and `key_length`. To find the row for a suspected key: `printf %s 'THE KEY' | sha256sum | cut -c1-16`.
- **The state is filed under the database, schema and table, not under the Connector API Key.** If you delete a connector in ROOTKey and create a new one for the same Db2 table, the agent believes ROOTKey already holds every row and sends nothing (until a row changes). To start the table afresh, stop the agent and delete its state (the files `state.db`, `state.db-wal` and `state.db-shm` in `STATE_DIR`, or the whole state volume, e.g. `docker compose down && docker volume rm <the state volume>`), then start it: the next scan sends every row. Reset the dead-letter file the same way if you want it empty.
- Both are created with owner-only permissions. Losing them is safe but not free: the next start re-reads every table and re-sends every row, which the API's idempotency turns into no-ops. One thing is lost with them: rows deleted in Db2 whose delete had not been sent yet stay live in ROOTKey, because the agent no longer knows it ever sent them.

## Observability

The agent logs to stdout/stderr. **Stable log markers** (use these for alerting):

| Marker | Meaning | Suggested alert |
|---|---|---|
| `rootkey.connector.fatal` | The API refused the connector (401/403/404/410), the agent could not start (`refused=true` when it refused the setup: a platform, a table, a key), or a logon never answered and the agent ended. | Any occurrence → page. |
| `rootkey.db2.cycle_failed` | The agent could not connect to the database. | More than a few in a row. |
| `rootkey.db2.table_failed` | One table could not be synced (dropped, privilege revoked, API unavailable). Other tables continue. | Any occurrence. |
| `rootkey.record.dead_letter` | A record was rejected for good or is beyond the size limits. Details are in `dead-letter.jsonl`. | Any occurrence. |
| `rootkey.db2.mass_delete_suspected` | A full read found more than `MAX_DELETE_PERCENT` of a table missing. **No delete was sent.** Repeated every full read until resolved. | Any occurrence → a person decides. |
| `rootkey.db2.column_skipped` | A column is not sent and not protected: `unsupported_type`, `reserved_name`, or `row_change_timestamp`. Once per table and again when its columns change. | Review once. |
| `rootkey.db2.delete_detection_off` | `rowchange` with `FULL_SCAN_INTERVAL_MINUTES=0`: no delete will ever be found. | Fix the setting. |
| `rootkey.db2.platform_mismatch` | `DB2_PLATFORM` contradicts what the server reports. The choice is honoured. | Review. |

A cycle that delivered something logs one line per table; a cycle with nothing to deliver logs nothing:

```
Synced APP.ORDERS (changes): scanned=2 sent=1 unchanged=1 deleted=0 dead_lettered=0
```

`(full)` means the table was read in full, `(changes)` that only rows changed since the watermark were read. In the database, the agent's sessions are identifiable by `CLIENT_APPLNAME = 'rootkey-db2-connector'` (tested).

## Verification

Change a row in a protected table:

```sql
UPDATE APP.ORDERS SET AMOUNT = AMOUNT + 1 WHERE ID = 1042;
```

Within one poll interval the agent logs a `Synced APP.ORDERS … sent=1` line and a new version of record `1042` appears in ROOTKey. Delete a row: its record is marked deleted within one poll interval in `scan` mode, and at the next full read in `rowchange` mode.

If nothing arrives:

1. **Read the agent's log** — `docker compose -f docker-compose.example.yml logs -f`.
2. **`EACCES: permission denied, open '/run/secrets/…'`** — the container's user (uid 1000) cannot read the secret files: `chmod 644 secrets/*` (the directory stays `700`).
3. **`table not found`** — the name's case does not match (use the JSON form of `DB2_TABLES` for mixed-case names), or `DB2_DATABASE` is not the database that holds it.
4. **`no SELECT privilege`** — a grant of `create-connector-user.sql` is missing. `SQL1060N` at logon — the user lacks `CONNECT` (and PUBLIC holds none: Db2 grants `CONNECT` to PUBLIC by default, so on a default database the grant changes nothing).
5. **`SQL30082N`** — wrong user or password. **`SQL1598N`** — a DB2 Connect licence is missing (z/OS, i).
6. **`The Db2 client is not converting text as UTF-8`** — something overrides the client code page.
7. **`did not complete a TLS handshake` at start** — TLS is on (the default) and `DB2_PORT` is a plain-text port. Use the server's TLS port (`SSL_SVCENAME`), or set `DB2_SSL=false` if the link really is unencrypted and you accept that. **`the TLS connection was refused: … not signed by a certificate authority`** — set `DB2_SSL_CERT_FILE` to the CA that signed the server certificate (or to the certificate itself). **`… does not name "<host>"`** — the certificate's subject alternative names must include `DB2_HOST` exactly as written (name or IP). **The agent ends right after `the Db2 logon did not finish`** — the server accepts the connection and does not answer.
8. **`… has no Connector API Key` / `… use the same Connector API Key`** — every table needs its own connector; see [Configuration](#configuration).

## What was verified, and what was not

### Verified

Run against a real **Db2 v12.1.6.0** server — IBM's community container (`icr.io/db2_community/db2:latest`, Linux x86_64, database in UTF-8) — and a stand-in for the ROOTKey endpoint that enforces the wire contract (1–100 records per request, `x-api-key`, upserts with key/hash/scn/data, deletes with key/scn, `scn` at most 40 characters, one status per record: `created`, `versioned`, `unchanged`, `deleted`, `not_found`, refusing a request with a bad record with 400 and applying none of it).

**Tests:** `npm test` in [`agent/`](agent/) without a Db2 server (what CI runs): **347 passed, 73 skipped, 0 failed** (the 73 are the 72 integration tests, 8 of them the TLS tests, and the read-side benchmark, skipped with their reason in the suite name). Coverage of the code that is not the I/O wrapper: 99.2 % of statements, 96.9 % of branches. With the container (`npx jest --forceExit --testTimeout=30000`, see [Development](#development)): **419 passed, 1 skipped (the benchmark), 0 failed**, in 15 suites (with a TLS listener, see [Development](#development)): 347 unit tests (config, catalog adapters against fixtures, key and value rules, the character guards, state store, retry, pacing, scan and `rowchange` capture, the whole agent against the stand-in endpoint over real HTTP including 400 and 413 splitting) and 72 integration tests against Db2 12.1.6.

After the first version of this connector an independent reviewer reproduced defects with their own tests against the same container (wrong deletes after a key containing a NUL, an endless scan over keys that are not UTF-8, values cut at a NUL, keys that collide, a refused update that turned into a delete, rows re-reported every cycle). Each is now a test of its own, written to fail first: run against the code before the fix, 7 of the 8 new integration tests failed (the eighth, a regression guard for multi-byte keys, passed before and after); and the reviewer's reproductions now end as they should (no row deleted that exists, no endless scan, no collision). Fixing them found three more defects that the new tests caught: an untyped `HEXTORAW(?)` is described by the driver as a short string and refuses a key of 500 bytes (`CLI0109E`), `LOCATE(…, OCTETS)` is refused for a column declared in `CODEUNITS32` (`SQL20289N`), and `LONG VARCHAR` / `LONG VARGRAPHIC` cannot be cast to the largest `VARCHAR` / `VARGRAPHIC` (`SQL0604N`).

What the integration tests covered:

- **Catalog:** columns, types, nullability, primary key in key order, a `ROW CHANGE TIMESTAMP` column (also implicitly hidden), a view, a missing table, a table with no key, a nullable key, a distinct type that is skipped, quoted identifiers (mixed case, space, a double quote).
- **Keys:** every allowed type as a key (11 cases, including `BIGINT` at its maximum, negative and padded `DECIMAL`, `CHAR` padding, `TIMESTAMP(0)` and `(6)`); every refused type (`REAL`, `DOUBLE`, `DECFLOAT`, `GRAPHIC`, `BOOLEAN`, both `FOR BIT DATA` forms, `CLOB`, `BLOB`, `XML`); **trailing blanks** — uniqueness, comparison, leading blanks and case, and a stored `'xyz   '` delivered as key `xyz`; a five-column composite key paged with page sizes 7 and 1 against Db2's own order; keys with a NUL, with bytes that are not UTF-8, empty, blank, 500 bytes long, multi-byte and astral, and a composite key over 4,096 characters, each paged one row at a time and each checked to produce no delete and no repeated report.
- **Values:** `SMALLINT`, `BIGINT` at 2^63−1, `DECIMAL(31,10)`, `DECIMAL(5,2)`, `REAL`, `DOUBLE`, `DECFLOAT(34)`, `CHAR`, `VARCHAR` with non-ASCII, `GRAPHIC`, `VARGRAPHIC`, `DATE`, `TIME`, `TIMESTAMP(0/6/12)`, `BOOLEAN`, both `FOR BIT DATA` forms, `BLOB`, `CLOB`, `XML`, and `NULL` of each; a `CLOB` of 40,000 euro signs (120,000 bytes, above the 32 KB the driver handles in one piece), a `BLOB` of 30,000 bytes, a 65,537-character `CLOB` dead-lettered instead of truncated; a non-ASCII round trip checked against the bytes Db2 holds; `x<NUL>y`, a `CHAR` of NULs and bytes that are not UTF-8 refused instead of delivered cut or as U+FFFD, a genuine U+FFFD delivered, and every kind of text column (`CHAR`, `VARCHAR` in bytes and in code units, `LONG VARCHAR`, `GRAPHIC`, `VARGRAPHIC`, `LONG VARGRAPHIC`, empty and `NULL`) delivered unchanged.
- **Scan:** inserts, updates, deletes, an update that changes nothing, a composite-key table, `excludeColumns` (the column is not in the SQL, not in the record), the mass-delete valve (held, then released) and an emptied table, `SCAN_MAX_ROWS_PER_SECOND` slowing a real scan (60 rows at 40 rows/s: over a second, against under a second uncapped), restart with the same state directory, a 400 split down to the one bad row, an update the API refuses (the record stays alive and is not deleted).
- **`rowchange`:** with a timestamp column — first full read, then only changed rows, delete only at the periodic full read, a read with a `since` that selects by the column on the server; without one — refused, naming the way out; a column added later; the write-time-not-commit-time test with two connections.
- **Platform:** `auto` selects LUW from the server's own product string (`DB2/LINUXX8664`); `LUW`; `ZOS` honoured when asked for (and then failing at the catalog, with the warning); `IBMI` refused at startup; `auto` refusing a non-LUW product string and the z/OS adapter are covered against fixtures.
- **The least-privilege user:** as an operating-system user with exactly the two grants of the script — it cannot connect without `CONNECT` (`SQL1060N`; this step is only checked where PUBLIC has no `CONNECT`, which is not Db2's default), reads the granted table in both modes, and a table it was not granted is reported as "no SELECT privilege". The script itself was run through `db2 -tvf`.
- **Connection:** a wrong password is refused; the session name is visible to the server; a TLS logon to a plain port is refused by the preflight in seconds, and without the preflight the driver never returns and the agent's deadline turns it into an error. TLS against a real TLS listener is listed under [TLS](#tls).
- **The Docker image** (`agent/Dockerfile`) was built and run: as uid 1000, with a read-only filesystem, no capabilities, `no-new-privileges`, secrets read from files, a state volume that survived a restart (second run sent nothing, a changed row sent once), TLS to a (self-signed) API with a custom CA, and non-ASCII text intact even with a wrong `DB2CODEPAGE` in the environment; `DB2_PLATFORM=IBMI` refused, `ZOS` warned. **Not proven:** the `apt-get install libxml2` line in the Dockerfile — the machine that built the image could not reach Debian's package servers, so a stand-in `libxml2.so.2` was used to prove that this library is the only thing the base image lacked (without it `ibm_db` does not load; with it, the agent connected, scanned and delivered). Build it in your environment and check.

**Read-side measurement — not end-to-end throughput.** A scan of a table of **1,000,000 rows** (6 columns: `INTEGER` key, two `VARCHAR`, `CHAR(8)`, `DECIMAL(12,2)`, `TIMESTAMP(6)`), page size 1,000, with `RUNSTATS` collected, one connection, the Db2 container on the *same host* as the agent, a 4-vCPU x86_64 virtual machine with 15 GB of memory, Node 22:

| What | Rows per second |
|---|---|
| Raw paged read, values rendered to text inside Db2 | about 19,200 (52.0 s for 1,000,000) |
| Read, decode and hash | about 16,800 |
| The whole first scan with the API stubbed out (read, decode, hash, batch, local state in SQLite) | about 13,700 (72.9 s) |
| A second scan of the unchanged table (hash comparison only, nothing sent) | about 14,700 (67.9 s) |

These are the **read side only**, with an API that accepts everything instantly; they say nothing about end-to-end throughput through ROOTKey, which is bounded by the API (see the limits above). They are a ceiling for one table on one connection with a local database, not a prediction for yours: a network, a busier database, wider rows and a mainframe will all give less. A table without statistics was measured at about 5,400 rows/s. These figures were re-measured after the character guards were added (each text column now also asks the database for its length, size and U+FFFD, and each key its hex); the same test before them gave 23,000 / 20,200 / 16,000 / 16,600, so the guards cost about 15 %. An independent re-run on another machine, on 300,000 rows, measured about 11,600 rows/s for the raw read and about 9,300 with state (on the first version of the agent, before these guards; same order of magnitude, different hardware). The benchmark is in [`agent/src/readbench.test.ts`](agent/src/readbench.test.ts).

### Not verified — test these in your own environment before relying on them

- **Anything but Db2 LUW 12.1.6 on Linux x86_64.** Older and newer LUW versions, LUW on Windows or AIX, pureScale, HADR standbys, and the older CLI drivers you would pin for an old server.
- **Db2 for z/OS.** The adapter reads `SYSIBM.SYSTABLES` and `SYSIBM.SYSCOLUMNS` only (the primary key comes from the `KEYSEQ` column of `SYSCOLUMNS`; `SYSINDEXES` and `SYSKEYS` are not read) and was written from IBM's documentation and unit-tested against fixtures. It has never talked to a mainframe: the product string the driver reports, the catalog column names, EBCDIC code pages, and the DB2 Connect licence path are all untested. It never starts without `DB2_PLATFORM=ZOS`, and has no `rowchange`.
- **Db2 for i.** Not supported.
- **The older server images.** I tried to pull an older community image to check the current driver against an older server; the machine could not reach the registry in that session, so this was **not done**.
- **TLS beyond the one setup tried.** Verified (details under [TLS](#tls)): a handshake with a CA-signed certificate, TLS 1.2, Db2 12.1.6 with the CLI driver the agent installs; refusals for an unknown CA, a certificate for another host name and a self-signed certificate; the encrypted wire. Not verified: TLS 1.3, a certificate signed by a public CA without `DB2_SSL_CERT_FILE`, certificate chains with intermediates, a server that requires a client certificate, older drivers (whether `SSLClientHostnameValidation` exists in an old pinned CLI driver was not checked), Db2 for z/OS (AT-TLS), mutual TLS, the Docker image's `ca-certificates`.
- **A database that is not UTF-8** (the conversion to the client's UTF-8 is done by Db2, and was not exercised).
- **The `rowchange` caveats** listed above: a clock change, `LOAD`/`IMPORT`/restore, a standby, a transaction held open for more than five minutes.
- **A database with `CUR_COMMIT` disabled, with RCAC or LBAC, or with the catalog restricted** (`RESTRICTIVE`).
- **A password or name with characters outside printable ASCII**, tested only with ASCII.
- **The real ROOTKey API and a real network.** Every run used a stand-in endpoint on the same host that enforces the documented contract.
- **Docker hosts other than Linux with the default bridge network**, and the arm64 architecture.
- **The IBM CLI driver in the image is not pinned or checksummed.** `npm ci` downloads it from IBM at build time; unless you pass `--build-arg CLIDRIVER_VERSION=v12.1.x` (not tested here) the build takes whatever IBM serves that day, so two builds can differ. Build once, tag the image, and keep it.
- **What PUBLIC holds on your database.** On a default Db2 LUW database PUBLIC may let the connector user create tables in its own schema (see the header of `sql/create-connector-user.sql`); not checked here.

## Development

```bash
cd agent && npm ci && npm run typecheck && npm test
```

The unit tests replace the database and the API with in-memory stand-ins (`agent/src/testkit.ts`) or a local HTTP server that checks the wire contract. `agent/src/db2.ts`, the thin wrapper around the `ibm_db` driver, is excluded from coverage on purpose: it is exercised against a real server by `agent/src/integration.test.ts` rather than against mocks of the driver.

To run the integration tests, point them at a Db2 server (the tests create a schema of their own and drop it; the user needs `DBADM`):

```bash
docker run -d --name db2test --privileged -p 50000:50000 -p 50001:50001 \
  -e LICENSE=accept -e DB2INSTANCE=db2inst1 -e DB2INST1_PASSWORD=… -e DBNAME=testdb \
  icr.io/db2_community/db2:latest
```

```bash
cd agent
DB2_TEST_PASSWORD_FILE=/path/to/file-with-the-password \
  npx jest src/integration.test.ts --forceExit --testTimeout=30000
```

For the TLS tests the server needs a TLS listener. How the test server was set up: a CA and a server certificate with `openssl` (subject alternative names `localhost` and `127.0.0.1`), packed as PKCS#12; then, as the instance owner, `db2 update dbm cfg using SSL_SVR_KEYDB <file>.p12 SSL_SVR_LABEL <label> SSL_SVCENAME 50001 SSL_VERSIONS TLSV12 SSL_SVR_STASH <file>.sth`, `db2set DB2COMM=SSL,TCPIP`, `db2stop force`, `db2start`. The community image's `gsk9certutil` cannot start (its ICU libraries have other names), so the stash file was written by hand: the PKCS#12 password XOR 0xF5 per byte, then a 0xF5 byte, padded with zeros to 129 bytes. That layout is an observation that worked on 12.1.6, not something IBM documents; a real deployment should create its key database and stash with IBM's tools. (Changing `SSL_SVR_KEYDB` to a second file failed to set up SSL; replacing the content of the configured file and restarting worked.) Then `DB2_TEST_TLS_PORT=50001`, `DB2_TEST_TLS_CA=<ca.pem>`, and optionally `DB2_TEST_TLS_WRONG_HOST=127.0.0.2` (an address of the same server that the certificate does not name). Without them the TLS tests skip with their reason.

(`--forceExit` because the logon-deadline test leaves a blocked driver thread behind.) Other variables: `DB2_TEST_HOST`, `DB2_TEST_PORT`, `DB2_TEST_DATABASE`, `DB2_TEST_USER`; `DB2_TEST_RESTRICTED_USER` and `DB2_TEST_RESTRICTED_PASSWORD` for the least-privilege test (an operating-system account with no grants). The read-side benchmark: `DB2_TEST_BENCH_ROWS=1000000 npx jest src/readbench.test.ts --forceExit --testTimeout=3600000`.

## License

Copyright 2026 ROOTKey. Licensed under the [Apache License, Version 2.0](../LICENSE).
