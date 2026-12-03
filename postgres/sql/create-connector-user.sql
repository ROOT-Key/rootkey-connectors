-- ROOTKey PostgreSQL connector — least-privilege database role.
--
-- Needed in both capture modes: this is the role that reads the rows.
--
-- Run as a superuser or as the owner of the tables, connected to the database
-- that holds the tables you want to protect. Replace the password, the
-- database name and the table list before running.
--
-- What the connector role can do after this script:
--   * connect to this one database;
--   * read the tables you grant below — nothing else.
-- It owns no objects, cannot write, and cannot create anything.
--
-- With CAPTURE_MODE=scan (the default) this script is all the connector
-- needs, and nothing is changed in your database: no triggers, no extension,
-- no replication slot, no publication. It works against a hot standby too.
-- Removing it is DROP OWNED BY rootkey_connector; DROP ROLE rootkey_connector.
--
-- With CAPTURE_MODE=logical, also run create-replication-user.sql.

CREATE ROLE rootkey_connector LOGIN PASSWORD 'change-me-to-a-long-random-password';

-- The connector never writes; make that the session default as well.
ALTER ROLE rootkey_connector SET default_transaction_read_only = on;

GRANT CONNECT ON DATABASE appdb TO rootkey_connector;

-- One USAGE per schema and one SELECT per table listed in POSTGRES_TABLES.
GRANT USAGE ON SCHEMA public TO rootkey_connector;
GRANT SELECT ON public.orders TO rootkey_connector;
-- GRANT SELECT ON public.invoices TO rootkey_connector;

-- To keep a column out of ROOTKey at the database level too (in addition to
-- excludeColumns), grant SELECT on the other columns only — and list the
-- withheld column in excludeColumns, or the connector's SELECT is refused:
--
--   GRANT SELECT (id, customer, amount) ON public.orders TO rootkey_connector;
--
-- Row-level security: if the tables have policies, the role only sees (and
-- protects) the rows its policies allow. Either add a policy for it or, to
-- protect every row, ALTER ROLE rootkey_connector BYPASSRLS.
--
-- pg_hba.conf must allow the connection, over TLS, e.g.:
--
--   hostssl  appdb  rootkey_connector  10.0.0.15/32  scram-sha-256
