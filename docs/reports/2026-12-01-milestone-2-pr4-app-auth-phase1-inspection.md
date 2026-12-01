# PR 4 — `app_auth` Role: Phase 1 Inspection and Phase 2 Handoff

- **Date:** 1 December 2026
- **Milestone:** 2 — Authentication (PR 4, Step B/C)
- **Status:** Phase 1 complete (**PASS**). Phase 2 blocked on interactive password entry, which must be performed by the user. No role has been created yet.

---

## Phase 1 — Inspection: PASS

| Check | Result |
|---|---|
| Runbook path applies | ✅ Existing-volume procedure (`§3`) is the correct path: volume exists, `app_auth` absent |
| Compose service | ✅ `service=postgres`, `container=igos-postgres`, `state=running`, `health=healthy` |
| Database name | ✅ `islamic_governance_os` |
| Admin connection | ✅ `postgres` (superuser) via `docker exec` inside the container |
| `app_auth` exists? | ✅ **No** (`pg_roles` count = 0) |
| Migration ledger | ✅ `0001_baseline`, `0002_tenancy_identity` only |
| Baseline `app_runtime` | ✅ `USAGE` on `app`; `SELECT` only on the three identity tables; no memberships |
| Baseline `app_migrator` | ✅ schema owner; full DDL/DML on `app`; no memberships |

**One state note (not a blocker):** `.env.local` key names do **not** include `POSTGRES_AUTH_PASSWORD` or `AUTH_DATABASE_URL`. The runbook's existing-volume procedure prompts for the password interactively, so role creation does not need them. Recording the secret afterwards is runbook §3.2 and is out of scope here (and `.env.local` must not be modified). The app will not be able to connect as `app_auth` until that recording step is done later.

---

## Phase 2 — Password entry must be done by the user

This step cannot be completed by the agent without violating the safety rules:

- The chat is not a secure channel — a password typed here would be exposed in the transcript.
- The agent shell is non-interactive (`read -s` has no user TTY attached), so a hidden prompt cannot be presented.
- The agent must not generate-and-hide a password, because the user would then have no way to record it for `AUTH_DATABASE_URL`.

The user must run the following in their own terminal. It uses the approved runbook §3.1 procedure: `read -s` (hidden), and the secret is passed as an environment variable, never as a psql argument or in shell history.

```bash
cd ~/Desktop/islamic-governance-os

read -r -s -p 'app_auth password: ' APP_AUTH_PW; echo

docker compose --env-file .env.local exec -T \
  -e APP_AUTH_PW="$APP_AUTH_PW" postgres \
  psql -v ON_ERROR_STOP=1 \
    -U "${POSTGRES_USER:-postgres}" \
    -d "${POSTGRES_DB:-islamic_governance_os}" <<'EOSQL'
\getenv auth_password APP_AUTH_PW
\getenv dbname POSTGRES_DB

SELECT format(
  'CREATE ROLE app_auth LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS',
  :'auth_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_auth')
\gexec

ALTER ROLE app_auth CONNECTION LIMIT 10;
ALTER ROLE app_auth SET search_path = pg_catalog;
ALTER ROLE app_auth SET statement_timeout = '10s';
ALTER ROLE app_auth SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE app_auth SET lock_timeout = '5s';
ALTER ROLE app_auth SET row_security = on;

GRANT CONNECT ON DATABASE :"dbname" TO app_auth;
EOSQL

unset APP_AUTH_PW
```

Notes:

- The `WHERE NOT EXISTS` guard makes creation idempotent; since the role is confirmed absent, it will create exactly one role.
- No schema, table, or function grants are issued — only `CONNECT` on `islamic_governance_os`.
- The password must not be pasted into the chat.

---

## What happens next

After the user runs the block and replies "done" (or supplies any error output with the password removed), Phase 3 is to run read-only verification of:

- `app_auth` existence and login capability;
- `rolsuper`, `rolcreatedb`, `rolcreaterole`, `rolreplication`, `rolbypassrls` all `false`;
- `rolconnlimit = 10`;
- all five role settings;
- `CONNECT` on the correct database;
- no `USAGE`/`CREATE` on `app` or `public`;
- zero table grants before `0003`;
- unchanged `app_runtime` and `app_migrator`.

No role has been created, `0003` has not been applied, and no database, role, container, file, or Git state has been changed by this step.
