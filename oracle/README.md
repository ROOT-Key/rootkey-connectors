# Oracle Database Connector

Protects the rows of selected Oracle Database 19c tables in ROOTKey. A small agent (TypeScript, Node.js 22) runs in your network, reads the tables you list with a read-only database user, and sends every new or changed row to the ROOTKey API as a versioned record, using your Connector API Key.

> **Status: preview.** The agent is complete and tested, but the ROOTKey endpoint it posts to — `POST /api-v1/connectors/records/` — is a **proposed contract that is not live yet** (see [API contract](#api-contract-proposed)). Until it is, the agent logs `rootkey.connector.fatal` on every poll and delivers nothing. It loses nothing either: no watermark advances until ROOTKey has accepted the rows.

**Why the full row is sent:** ROOTKey's cyber resilience guarantee covers recovery — not just detection. A hash alone can tell you a row was tampered with; it cannot give you the row back. Each record therefore carries the row's column values, and every change becomes a new version of that record.

## What you deploy

Unlike the cloud-storage connectors in this repository, there is no Terraform module: an Oracle database can be on-premises, on OCI, or on any cloud, so the connector is a single container that runs wherever it can reach both the database listener and `api.rootkey.ai`.

| Path | Purpose |
|---|---|
| [`agent/`](agent/) | The connector (source, tests, `Dockerfile`). |
| [`sql/create-connector-user.sql`](sql/create-connector-user.sql) | Creates the read-only database user. |
| [`docker-compose.example.yml`](docker-compose.example.yml) | Hardened example deployment (non-root, read-only filesystem, secrets as files). |
| [`.env.example`](.env.example) | Configuration template. |

**Nothing is installed in your database.** No triggers, no change tables, no supplemental logging, no LogMiner, no Flashback. The connector user holds `CREATE SESSION` and `READ` on the tables you choose, and nothing else. Uninstalling is `DROP USER`.

## How it works

1. **Find candidates.** Every poll, per table, the agent runs one query: all rows whose `ORA_ROWSCN` is above the table's watermark. `ORA_ROWSCN` is the SCN of the last commit that touched the row.
2. **Drop false positives.** Each row is rendered to canonical text inside the database and hashed (SHA-256). If the hash equals the one stored for that primary key, the row is skipped.
3. **Send.** Changed rows are posted in batches. Only after ROOTKey accepts a batch are its hashes stored.
4. **Advance.** When the whole scan has succeeded, the watermark moves to the highest `ORA_ROWSCN` seen.

Why `ORA_ROWSCN` and not an `UPDATED_AT` column: a timestamp watermark silently loses rows written by a transaction that was still open when the poll ran — the row carries the time of the statement, and becomes visible only after the watermark has moved past it. `ORA_ROWSCN` is assigned at **commit**, so a row that becomes visible later always has an SCN above the watermark. It also needs no column, no index, and no change to your schema.

Why the hash is needed: unless a table was created with `ROWDEPENDENCIES`, Oracle tracks `ORA_ROWSCN` per **block**, so updating one row marks its block neighbours as changed too. The hash makes that harmless — the neighbours are read, compared and skipped.

## Reliability model

- **At-least-once, no gaps.** If anything fails — database unreachable, API down, agent killed mid-scan — the watermark stays put and the next poll rescans from it. Rows already delivered are skipped by their hash.
- **Idempotency.** Every record carries its content `hash`. The API is expected to treat a record whose key and hash equal the latest stored version as a no-op, so the rare replay (a crash between the API's 2xx and the local commit) does not create a phantom version.
- **Transient failures** (network, 408/425/429/5xx) are retried with exponential backoff, then left for the next poll.
- **A rejected record does not block the table.** On a 4xx for a batch, the agent splits the batch until it isolates the record the API will not take, delivers the rest, and writes the rejected one to the dead-letter file. It is offered again on the next full scan, so it recovers by itself once the cause is fixed.
- **A rejected connector stops the cycle.** 401/403/404 mean the key or the endpoint is wrong — every record would fail. Nothing is dead-lettered; the agent logs `rootkey.connector.fatal` and tries again next poll.
- **Periodic full scan** (default: daily). Re-reads every row and sends only those whose hash differs. This is the safety net for what an SCN watermark cannot know: a database restored to an earlier point in time, a table re-created by an import.

## Limitations — read before deploying

- **Deletes are not propagated.** A row deleted in Oracle keeps its record, and its full version history, in ROOTKey. That is the point of a recovery copy, but it also means ROOTKey is not a mirror of the table.
- **Intermediate versions can be skipped.** If a row changes three times between two polls, ROOTKey receives the last state only. Lower `POLL_INTERVAL_SECONDS` if you need finer granularity.
- **Every poll is a full table scan.** `ORA_ROWSCN` cannot be indexed. This is fine for the tables this connector is meant for — reference data, configuration, ledgers, contracts, up to a few million rows — and wrong for a billion-row fact table. Size `POLL_INTERVAL_SECONDS` to the scan time, and prefer a standby/read replica (Active Data Guard) as the source if you have one.
- **Tables only.** Views, external tables and tables without a usable key are not supported. A table needs a `PRIMARY KEY`, or `keyColumns` configured.
- **Unsupported column types are skipped**, with a `rootkey.oracle.column_skipped` warning: `LONG`, `LONG RAW`, `BFILE`, `XMLTYPE`, object types, collections, `SDO_GEOMETRY`. The rest of the row is still protected.
- **Records are limited to 1 MB.** A row whose serialised form is larger (typically a big LOB) is dead-lettered, not truncated.
- **A schema change re-versions the table.** Adding or dropping a column changes every row's hash, so every row is sent once more as a new version.
- **Native Network Encryption needs Thick mode.** The driver's default Thin mode supports TLS (`tcps://`) but not `SQLNET.ENCRYPTION_SERVER=REQUIRED`. For such databases, add Oracle Instant Client to the image and set `ORACLE_CLIENT_LIB_DIR`.
- **One agent per state directory.** Two agents sharing a state volume would both send every change.

## Prerequisites

- Oracle Database **19c** (single instance, RAC, or a PDB of a multitenant database). The connector only uses features available since 12.1.0.2.
- Network access from the agent to the database listener and, outbound over HTTPS, to the ROOTKey API.
- Docker, or Node.js 22.13+ to run the agent directly.
- A connector created in the ROOTKey dashboard, and its **Connector API Key**.

## Setup

1. **Create the database user.** Edit the password and table list in [`sql/create-connector-user.sql`](sql/create-connector-user.sql) and run it as a DBA, connected to the PDB that holds the tables.
2. **Create the connector** in the ROOTKey dashboard and copy its Connector API Key.
3. **Configure and start the agent:**

```bash
cp .env.example .env
```

```bash
mkdir -p secrets && chmod 700 secrets
```

```bash
printf '%s' 'rk_conn_xxxxxxxxxxxxxxxxxxxx' > secrets/rootkey_api_key
```

```bash
printf '%s' 'the-database-password' > secrets/oracle_password
```

```bash
chmod 600 secrets/*
```

```bash
docker compose -f docker-compose.example.yml up -d --build
```

`.env` and `secrets/` are git-ignored. Pin the checkout to a release tag before building, so that two deployments a week apart run the same code.

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `ROOTKEY_API_KEY` / `ROOTKEY_API_KEY_FILE` | yes | — | Connector API Key, or the path of a file containing it. |
| `ORACLE_CONNECT_STRING` | yes | — | Easy Connect string, e.g. `db.example.com:1521/ORCLPDB1` or `tcps://db.example.com:2484/ORCLPDB1`. |
| `ORACLE_USER` | yes | — | The connector's database user. |
| `ORACLE_PASSWORD` / `ORACLE_PASSWORD_FILE` | yes | — | Its password, or the path of a file containing it. |
| `ORACLE_TABLES` | yes | — | Tables to protect — see below. |
| `ROOTKEY_API_URL` | no | `https://api.rootkey.ai` | ROOTKey API base URL. Must use `https://`. |
| `ROOTKEY_RECORDS_PATH` | no | `/api-v1/connectors/records/` | Path of the records endpoint. |
| `ORACLE_DATABASE_LABEL` | no | PDB / database name | Name of this database as ROOTKey sees it. Set it if two databases share a name. Do not change it afterwards: it is part of every record's identity. |
| `POLL_INTERVAL_SECONDS` | no | `60` | Pause between the end of one cycle and the start of the next (5–86400). |
| `FULL_SCAN_INTERVAL_MINUTES` | no | `1440` | How often to run the full-scan safety net. `0` disables it. |
| `BATCH_SIZE` | no | `100` | Maximum records per request (1–1000). Requests are also capped at 4 MiB. |
| `MAX_RECORD_BYTES` | no | `1048576` | Rows larger than this are dead-lettered. Cannot exceed 1 MB. |
| `STATE_DIR` | no | `/var/lib/rootkey-oracle` | Where watermarks, hashes and the dead-letter file are kept. Must be persistent. |
| `ORACLE_CONFIG_DIR` | no | — | Directory with `tnsnames.ora` / `sqlnet.ora`. |
| `ORACLE_WALLET_DIR`, `ORACLE_WALLET_PASSWORD` / `_FILE` | no | — | Directory with `ewallet.pem`, for TLS with a wallet. |
| `ORACLE_CLIENT_LIB_DIR` | no | — | Oracle Instant Client directory. Setting it switches the driver to Thick mode. |

`ORACLE_TABLES` takes either a comma-separated list, whose names are upper-cased as Oracle does for unquoted identifiers:

```
ORACLE_TABLES=HR.EMPLOYEES,FIN.INVOICES
```

or JSON, whose names are used exactly as written, with two optional settings per table:

```json
[
  { "schema": "HR",  "table": "EMPLOYEES", "excludeColumns": ["PASSWORD_HASH"] },
  { "schema": "FIN", "table": "LEDGER",    "keyColumns": ["BOOK", "ENTRY_NO"] }
]
```

- `excludeColumns` — columns that must never leave the database. They are left out of the query itself, not filtered afterwards.
- `keyColumns` — the columns that uniquely identify a row, for tables with no `PRIMARY KEY` constraint.

## API contract (proposed)

One request per batch; a batch always belongs to a single source table.

```
POST {ROOTKEY_API_URL}/api-v1/connectors/records/
x-api-key: {ROOTKEY_API_KEY}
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
      "key": "1042",
      "hash": "sha256:6f4653966816e49b446a32138f9264481eb537f210b445943c6a58ca14d92dc5",
      "scn": "1763786",
      "data": { "EMPLOYEE_ID": 1042, "NAME": "Ana Silva", "SALARY": 1234.5, "HIRED": "2020-02-29T00:00:00" }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `source` | Where the records come from. (`database`, `schema`, `table`, `key`) identifies a record; a later post with the same identity is a new version of it. |
| `key` | The primary-key value. A single-column key is its plain value (`"1042"`); a composite key is a JSON array in key-column order (`"[\"A-1\",2]"`). |
| `hash` | SHA-256 over the row's `[column, value]` pairs sorted by column name, serialised as JSON. Doubles as the idempotency key. |
| `scn` | `ORA_ROWSCN` of the row when it was read — an upper bound on the SCN of the commit that produced this version. A string: SCNs can exceed 2^53. |
| `data` | The row. |

What the agent expects back:

| Response | Agent behaviour |
|---|---|
| any `2xx` | The whole batch is stored. A record whose key and hash equal the latest version must be accepted as a no-op. |
| `401`, `403`, `404` | The connector is misconfigured. Stop the cycle, retry next poll. |
| `408`, `425`, `429`, `5xx` | Retry with backoff. |
| any other `4xx` | At least one record is unacceptable. The batch is split and re-posted until the record is isolated. |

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

- **Secrets** are read from files (`*_FILE`) or environment variables, held in memory, and never logged or written to disk by the agent. Error messages include the API's response body (truncated), never the API key.
- **`state.db`** (SQLite, in `STATE_DIR`) holds, per protected row, its **primary-key value** and the SHA-256 of its content — not the row's other column values. Treat it as you would a list of your primary keys.
- **`dead-letter.jsonl`** holds, per rejected row, the table, key, hash, SCN and the reason. No column values.
- Both are created with owner-only permissions. Losing them is safe but not free: the next start re-reads every table and re-sends every row, which the API's idempotency turns into no-ops.

## Observability

The agent logs to stdout/stderr. **Stable log markers** (use these for alerting):

| Marker | Meaning | Suggested alert |
|---|---|---|
| `rootkey.connector.fatal` | The API rejected the connector (401/403/404), or the agent could not start. Nothing is being delivered. | Any occurrence → page. |
| `rootkey.oracle.cycle_failed` | The agent could not connect to the database. | More than a few in a row. |
| `rootkey.oracle.table_failed` | One table could not be synced (dropped, grant revoked, no key, API unavailable). Other tables continue. | Any occurrence. |
| `rootkey.record.dead_letter` | A row was rejected for good or is larger than 1 MB. Details are in `dead-letter.jsonl`. | Any occurrence. |
| `rootkey.oracle.column_skipped` | A column has an unsupported type and is not protected. Logged on full scans. | Review once. |

A successful sync that delivered something logs one line:

```
Synced HR.EMPLOYEES (incremental): scanned=2 sent=1 unchanged=1 dead_lettered=0 watermark=1763883
```

In the database, the agent's sessions are identifiable by `MODULE = 'rootkey-oracle-connector'` in `V$SESSION`.

## Verification

Change a row in a protected table and commit:

```sql
UPDATE hr.employees SET salary = salary + 1 WHERE employee_id = 1042;
COMMIT;
```

Within one poll interval the agent logs a `Synced HR.EMPLOYEES … sent=1` line and a new version of record `1042` appears in ROOTKey.

If nothing arrives:

1. **Read the agent's log** — `docker compose -f docker-compose.example.yml logs -f`. Every failure mode has a marker from the table above, with the Oracle or API error in the `reason`.
2. **`table not found or not readable`** — the `READ` grant is missing, or the name's case does not match (use the JSON form of `ORACLE_TABLES` for case-sensitive names).
3. **`NJS-116` / "password verifier type … is not supported"** — the user has only a 10G password verifier. Reset the password with a current `SQLNET.ALLOWED_LOGON_VERSION_SERVER`.
4. **`ORA-01555` during a scan** — the scan runs longer than the undo retention allows. Poll a standby, or raise `UNDO_RETENTION`.

## Development

```bash
cd agent && npm ci && npm run typecheck && npm test
```

The unit tests replace the database with an in-memory stand-in. `agent/src/oracle.ts`, the thin wrapper around the `node-oracledb` driver, is excluded from coverage on purpose: it was verified against a real Oracle database rather than against mocks of the driver.

## License

Copyright 2026 ROOTKey. Licensed under the [Apache License, Version 2.0](../LICENSE).
