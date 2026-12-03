-- ROOTKey Oracle connector — least-privilege database user.
--
-- Needed in both capture modes: this is the user that reads the rows.
--
-- Run as a DBA, connected to the database (in a multitenant database: to the
-- PDB) that holds the tables you want to protect. Replace the password and the
-- table list before running.
--
-- What the connector user can do after this script:
--   * open a session;
--   * read the tables you grant below — nothing else.
-- It owns no objects, has no quota, cannot write, and cannot lock rows: READ
-- (unlike SELECT) does not allow SELECT ... FOR UPDATE.
--
-- With CAPTURE_MODE=rowscn (the default) this script is all the connector
-- needs, and nothing is changed in your database: no triggers, no change
-- tables, no supplemental logging. Removing it is DROP USER.
--
-- With CAPTURE_MODE=logminer, also run create-logminer-user.sql.

CREATE USER rootkey_connector IDENTIFIED BY "change-me-to-a-long-random-password";

GRANT CREATE SESSION TO rootkey_connector;

-- One line per table listed in ORACLE_TABLES.
GRANT READ ON hr.employees TO rootkey_connector;
-- GRANT READ ON fin.invoices TO rootkey_connector;
