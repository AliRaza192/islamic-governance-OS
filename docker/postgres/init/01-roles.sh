#!/usr/bin/env bash
#
# Runs once, on first initialisation of the Postgres volume.
#
# Creates three least-privilege roles:
#   app_migrator - owns the schema and runs DDL (used only by the migration runner)
#   app_runtime  - DML only, no DDL, no superuser, no BYPASSRLS (used by the app)
#   app_auth     - authentication/session service; CONNECT only until the auth
#                  migration grants its table privileges (see 0003)
#
# Passwords arrive from the container environment (.env.local); they are never
# written into this file or into the image.
#
# IMPORTANT: this script only runs when the data volume is first created.
# Editing it does NOT change an existing volume. See
# docs/runbooks/app-auth-role.md for the existing-volume procedure.

set -euo pipefail

: "${POSTGRES_DB:?POSTGRES_DB is required}"
: "${POSTGRES_USER:?POSTGRES_USER is required}"
: "${POSTGRES_MIGRATOR_PASSWORD:?POSTGRES_MIGRATOR_PASSWORD is required}"
: "${POSTGRES_RUNTIME_PASSWORD:?POSTGRES_RUNTIME_PASSWORD is required}"
: "${POSTGRES_AUTH_PASSWORD:?POSTGRES_AUTH_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  -v migrator_password="$POSTGRES_MIGRATOR_PASSWORD" \
  -v runtime_password="$POSTGRES_RUNTIME_PASSWORD" \
  -v auth_password="$POSTGRES_AUTH_PASSWORD" \
  -v dbname="$POSTGRES_DB" <<'EOSQL'
SELECT format(
  'CREATE ROLE app_migrator LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS',
  :'migrator_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_migrator')
\gexec

SELECT format(
  'CREATE ROLE app_runtime LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS',
  :'runtime_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime')
\gexec

-- app_auth: separate credential so an app_runtime compromise cannot create
-- sessions, and an app_auth compromise cannot write business data.
-- Password is only set on creation; re-running this script never resets a
-- rotated secret.
SELECT format(
  'CREATE ROLE app_auth LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS',
  :'auth_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_auth')
\gexec

-- Role-level guardrails. ALTER ROLE is idempotent and safe on every run.
-- search_path is pg_catalog; the auth code must schema-qualify every object.
-- default_transaction_read_only stays off: authentication must write sessions.
ALTER ROLE app_auth CONNECTION LIMIT 10;
ALTER ROLE app_auth SET search_path = pg_catalog;
ALTER ROLE app_auth SET statement_timeout = '10s';
ALTER ROLE app_auth SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE app_auth SET lock_timeout = '5s';
ALTER ROLE app_auth SET row_security = on;

-- Nobody gets implicit object creation in public.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO app_migrator;

GRANT CONNECT ON DATABASE :"dbname" TO app_migrator;
GRANT CONNECT ON DATABASE :"dbname" TO app_runtime;
GRANT CONNECT ON DATABASE :"dbname" TO app_auth;
GRANT CREATE ON DATABASE :"dbname" TO app_migrator;

GRANT USAGE ON SCHEMA public TO app_runtime;

-- app_auth deliberately receives no schema, table, sequence, or function
-- privileges here. Migration 0003 grants exactly what authentication needs
-- (`USAGE ON SCHEMA app` plus auth-table DML and identity-table SELECT).
EOSQL
