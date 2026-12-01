# PR 4 — `app_auth` Creation Handoff (Role Still Absent)

- **Date:** 1 December 2026
- **Milestone:** 2 — Authentication (PR 4, Step B)
- **Status:** `app_auth` is still **absent** (`pg_roles` count = 0). The pasted creation block was sent to the chat, not executed in a terminal.

---

## Why the agent cannot execute the block

1. `read -s` needs the user's keyboard attached to a real terminal. The agent shell is non-interactive — it would read EOF, not the password.
2. The password must never pass through the chat or through agent tooling.

The pasted block is syntactically correct. It only needs to be run in a real terminal.

---

## Command to run in the user's terminal

```bash
cd ~/Desktop/islamic-governance-os

read -r -s -p 'app_auth password: ' APP_AUTH_PW; echo

docker compose --env-file .env.local exec -T -e APP_AUTH_PW="$APP_AUTH_PW" postgres psql -v ON_ERROR_STOP=1 -U postgres -d islamic_governance_os <<'SQL'
\getenv auth_password APP_AUTH_PW
CREATE ROLE app_auth LOGIN PASSWORD :'auth_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
ALTER ROLE app_auth CONNECTION LIMIT 10;
ALTER ROLE app_auth SET search_path = pg_catalog;
ALTER ROLE app_auth SET statement_timeout = '10s';
ALTER ROLE app_auth SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE app_auth SET lock_timeout = '5s';
ALTER ROLE app_auth SET row_security = on;
GRANT CONNECT ON DATABASE islamic_governance_os TO app_auth;
SQL

unset APP_AUTH_PW
```

Expected output: `CREATE ROLE`, seven `ALTER ROLE` lines, then `GRANT`.

After running it, reply `done` (or paste only the error text, with no password). The agent will then run the read-only Step C verification.

If no terminal is available, a different approved mechanism must be chosen; the agent will not improvise one that exposes the secret.

---

## Current state

- `app_auth` does not exist.
- `app_migrator` and `app_runtime` are unchanged.
- Migration ledger still contains only `0001_baseline` and `0002_tenancy_identity`.
- `0003_auth_sessions` remains pending.
- No database, role, file, container, or Git state was changed.
