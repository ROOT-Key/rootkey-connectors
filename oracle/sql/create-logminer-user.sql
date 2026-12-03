-- ROOTKey Oracle connector — what CAPTURE_MODE=logminer needs, in addition to
-- create-connector-user.sql. Run as a DBA. Read it before running: unlike the
-- default mode, this one changes database-level settings.
--
-- ────────────────────────────────────────────────────────────────────────────
-- 1. Prerequisites (both variants)
-- ────────────────────────────────────────────────────────────────────────────
--
-- a) ARCHIVELOG mode. Check with:
--
--      SELECT log_mode FROM v$database;
--
--    Without it, redo logs are overwritten as soon as they are full and the
--    connector falls back to reading whole tables again. Switching a database
--    to ARCHIVELOG needs a restart in MOUNT state and is a decision for your
--    DBA team; production databases normally run in it already.
--
--    Archived logs must stay on disk for at least as long as the connector may
--    be stopped, plus the age of the oldest open transaction. If they are
--    removed earlier, the connector notices (rootkey.oracle.logminer_gap) and
--    re-reads the tables.
--
-- b) Minimal supplemental logging, database-wide (in a multitenant database:
--    run in CDB$ROOT). It adds a small amount of redo to every change and is
--    what every LogMiner-based tool requires. NOT optional: without it Oracle
--    writes some transactions to the redo log in a form LogMiner does not
--    return at all, and their changes would be missed silently.

ALTER DATABASE ADD SUPPLEMENTAL LOG DATA;

-- c) Recommended, per protected table (in a multitenant database: run in the
--    PDB): log the primary key with every change. Two things depend on it:
--    * recognising an UPDATE that changes part of a composite key without
--      having to read the table again;
--    * for a table with CLOB, NCLOB or BLOB columns, finding the row a large
--      LOB write belongs to. Without it every such write makes the connector
--      read the whole table again (rootkey.oracle.logminer_resync).
--    Skip it only for tables without LOB columns whose primary key is a single
--    column or never updated.
-- ALTER TABLE hr.assignments ADD SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS;

-- ────────────────────────────────────────────────────────────────────────────
-- 2a. Non-multitenant database
-- ────────────────────────────────────────────────────────────────────────────
-- The connector user itself runs LogMiner; ORACLE_LOGMINER_* stay unset.

-- GRANT LOGMINING TO rootkey_connector;
-- GRANT EXECUTE ON dbms_logmnr TO rootkey_connector;
-- GRANT SELECT ON v_$database        TO rootkey_connector;
-- GRANT SELECT ON v_$log             TO rootkey_connector;
-- GRANT SELECT ON v_$logfile         TO rootkey_connector;
-- GRANT SELECT ON v_$archived_log    TO rootkey_connector;
-- GRANT SELECT ON v_$logmnr_contents TO rootkey_connector;
-- GRANT SELECT ON gv_$transaction    TO rootkey_connector;

-- ────────────────────────────────────────────────────────────────────────────
-- 2b. Multitenant database (CDB) — run connected to CDB$ROOT
-- ────────────────────────────────────────────────────────────────────────────
-- In 19c LogMiner can only be started in the root container, so mining uses a
-- separate common user; rows are still read in the PDB by rootkey_connector.
-- Point the agent at it with ORACLE_LOGMINER_CONNECT_STRING (a service of the
-- root container), ORACLE_LOGMINER_USER and ORACLE_LOGMINER_PASSWORD_FILE.
--
-- What this user can do: read the redo log of the whole CDB through LogMiner.
-- That includes the changes of every PDB, not only the protected tables —
-- treat its password accordingly. It cannot read or change any table.

CREATE USER c##rootkey_miner IDENTIFIED BY "change-me-to-a-long-random-password" CONTAINER = ALL;

GRANT CREATE SESSION, SET CONTAINER, LOGMINING TO c##rootkey_miner CONTAINER = ALL;
GRANT EXECUTE ON dbms_logmnr TO c##rootkey_miner CONTAINER = ALL;
GRANT SELECT ON v_$database        TO c##rootkey_miner CONTAINER = ALL;
GRANT SELECT ON v_$log             TO c##rootkey_miner CONTAINER = ALL;
GRANT SELECT ON v_$logfile         TO c##rootkey_miner CONTAINER = ALL;
GRANT SELECT ON v_$archived_log    TO c##rootkey_miner CONTAINER = ALL;
GRANT SELECT ON v_$logmnr_contents TO c##rootkey_miner CONTAINER = ALL;
GRANT SELECT ON gv_$transaction    TO c##rootkey_miner CONTAINER = ALL;

-- Lets the common user see, from the root, the rows of those views that
-- belong to the PDBs (open transactions, changes).
-- Narrowing this to (CDB$ROOT, <your PDB>) works with the connector but does
-- NOT limit what LogMiner returns: V$LOGMNR_CONTENTS still shows every PDB
-- (observed on 21c XE and 26ai Free).
ALTER USER c##rootkey_miner SET CONTAINER_DATA = ALL CONTAINER = CURRENT;

-- ────────────────────────────────────────────────────────────────────────────
-- Removing it
-- ────────────────────────────────────────────────────────────────────────────
--   DROP USER c##rootkey_miner CASCADE;            (or revoke the grants of 2a)
--   ALTER TABLE … DROP SUPPLEMENTAL LOG DATA (PRIMARY KEY) COLUMNS;
--   ALTER DATABASE DROP SUPPLEMENTAL LOG DATA;     (only if nothing else uses it)
