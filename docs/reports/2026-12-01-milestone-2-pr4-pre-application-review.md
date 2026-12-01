# PR 4 — Read-Only Pre-Application Review

- **Date:** 1 December 2026
- **Milestone:** 2 — Authentication (PR 4)
- **Scope:** read-only review of `0003_auth_sessions` before `app_auth` creation and migration application
- **Verdict:** SQL, rollback, and privilege design are consistent with Auth Architecture v4 §3.2. Applying `0003` is **not yet safe**: the `app_auth` role does not exist and the only backup is a pre-`0002` baseline snapshot. No migration or role change was made.

---

## 1. Files inspected

| File | Purpose |
|---|---|
| `migrations/0003_auth_sessions.up.sql` | Auth schema, RLS, grants, redemption function |
| `migrations/0003_auth_sessions.down.sql` | Rollback incl. C1 fix |
| `tests/unit/migrations-0003.test.ts` | Structural assertions |
| `scripts/db/migrate.mts` | Transactional runner, checksums, dry-run |
| `docker/postgres/init/01-roles.sh` | Fresh-volume role creation |
| `docs/runbooks/app-auth-role.md` | Existing-volume `app_auth` procedure |
| `docs/design/milestone-2-auth-session-architecture-v4.md` §3.1–§3.2 | Approved design |
| `docker-compose.yml`, `.env.example` | Service/env wiring |
| `docs/reports/2026-11-28-milestone-2-backup-verification.md` | What the backup contains |
| `docs/reports/2026-11-28-milestone-2-migration-0002-applied.md` | `0002` apply record |
| Live catalog via read-only `psql` | Current roles, grants, RLS, policies |
| Backup archive via `pg_restore --list` | Archive validity/contents |

`0003` checksums (for the record):

```text
82f1dec6…c79de1  0003_auth_sessions.up.sql
6f69cab1…c134f9  0003_auth_sessions.down.sql
```

---

## 2. Live state snapshot

| Item | Current value |
|---|---|
| Docker | `server=29.9.3`; `igos-postgres` **Up (healthy)** on `127.0.0.1:5432` |
| Migrations applied | `0001_baseline`, `0002_tenancy_identity` (2) |
| `0003_auth_sessions` | **pending** |
| `app_auth` role | **does not exist** (`pg_roles` count = 0) |
| Auth tables | none (`user_credentials`, `sessions`, `auth_events`, `auth_tokens` all null) |
| Identity tables | `app_users`, `tenant_memberships`, `tenants` — RLS + FORCE RLS on |
| `app_migrator` | owns `app` and `public`; `USAGE`+`CREATE` on `app`; no superuser attributes |
| `app_runtime` | `USAGE` on `app`; `SELECT` only on the three identity tables; no `public` usage |

`app_runtime` table privileges (unchanged, read-only boundary):

| Table | SELECT | INSERT | UPDATE | DELETE |
|---|---|---|---|---|
| `app_users` | ✅ | ❌ | ❌ | ❌ |
| `tenant_memberships` | ✅ | ❌ | ❌ | ❌ |
| `tenants` | ✅ | ❌ | ❌ | ❌ |

Default ACLs in `app`: only `app_runtime=rU/app_migrator` for **sequences**. `0003` creates no sequences (UUID PKs use `gen_random_uuid()`), so this cannot widen `app_runtime` access.

---

## 3. Security and privilege review

### 3.1 `0003` grant matrix (as written)

| Role | Object | Privileges |
|---|---|---|
| `app_auth` | `SCHEMA app` | `USAGE` |
| `app_auth` | `app.sessions` | `SELECT, INSERT, UPDATE, DELETE` |
| `app_auth` | `app.user_credentials` | `SELECT, INSERT, UPDATE` (no `DELETE`) |
| `app_auth` | `app.auth_events` | `SELECT, INSERT` only (append-only) |
| `app_auth` | `app.app_users`, `app.tenants`, `app.tenant_memberships` | `SELECT` only |
| `app_auth` | `app.auth_tokens` | **nothing** |
| `app_auth` | `app.redeem_auth_token(text,text)` | `EXECUTE` |
| `app_auth` | `app.current_tenant_is_authorized()` | `EXECUTE` |
| `PUBLIC` | all `0003` objects | **nothing** (`REVOKE … FROM PUBLIC` on the function; no `TO PUBLIC` grants) |
| `app_runtime` | any `0003` object | **nothing** |

### 3.2 RLS

All four auth tables get `ENABLE` **and** `FORCE ROW LEVEL SECURITY`. Policies:

- `*_migrator_all` (`FOR ALL TO app_migrator USING true WITH CHECK true`) on all four.
- `sessions_auth_all`, `user_credentials_auth_all` (`FOR ALL TO app_auth`).
- `auth_events_auth_select` + `auth_events_auth_insert` only — no UPDATE/DELETE/TRUNCATE policy.
- No `app_auth` policy on `auth_tokens`.
- Identity SELECT policies for `app_auth` on `app_users`, `tenants`, `tenant_memberships`; no write policy.

This matches §3.2 exactly: role-scoped bootstrap access, append-only events, no token reachability.

### 3.3 `SECURITY DEFINER` function

`app.redeem_auth_token(p_purpose, p_token)`:

- `SECURITY DEFINER`, owner `app_migrator`, `SET search_path = pg_catalog, app`, `SET row_security = on`.
- No caller-supplied `user_id`; user comes from `RETURNING t.user_id`.
- Single atomic `UPDATE … WHERE token_hash = v_hash AND purpose = … AND used_at IS NULL AND expires_at > clock_timestamp()`.
- Input bounded (`length BETWEEN 32 AND 256`), purposes whitelisted.
- `PUBLIC` execute revoked; `app_auth` granted.
- Cannot read/write `auth_tokens` directly (no grant, no policy).

The owner's `*_migrator_all` policy satisfies `FORCE RLS` for the `app_users` update. No escalation path found.

### 3.4 C1 rollback fix — confirmed

`0003_auth_sessions.down.sql` lines 13–15:

```sql
REVOKE EXECUTE ON FUNCTION app.redeem_auth_token(text, text) FROM app_auth;
REVOKE EXECUTE ON FUNCTION app.current_tenant_is_authorized() FROM app_auth;
DROP FUNCTION IF EXISTS app.redeem_auth_token(text, text);
```

The helper grant added on the `0002` object is revoked **before** the migration's own objects are dropped. Test `revokes the helper EXECUTE grant added by the up migration (C1)` asserts this ordering and passes.

### 3.5 `app_runtime` unchanged — confirmed

- `0003` contains no `TO app_runtime` grant; the down file never references `app_runtime`.
- Structural test asserts both.
- Live `app_runtime` privileges remain `SELECT`-only on the three identity tables.

### 3.6 Conformance to §3.2 — confirmed

Object set, columns, constraints, indexes, RLS, policies, grants, function body, and down-migration scope all correspond to §3.2. The only differences are cosmetic (named constraints instead of inline `CHECK`s). No `set_session_tenant`, no CSRF table/hash, no rate-limit functions, no `csrf_hash`, and no §3.3 identity-lookup functions were introduced.

---

## 4. Backup validation

| Property | Result |
|---|---|
| Path | `~/Desktop/islamic-governance-os-backups/islamic_governance_os_20261128T172308Z.dump` |
| Exists | ✅ |
| Size | `3,994` bytes |
| Mode / owner | `600` / `aliraza:aliraza` |
| SHA-256 sidecar | present, `600`, `sha256sum -c` → **OK** |
| Format | PostgreSQL custom v1.16-0, gzip |
| `pg_restore --list` | exit `0`; `TOC Entries: 15`; 10 selected entries |
| Dump/PG version | dumped from `17.12` by `17.12` (server `17.12`) |

**Critical finding:** this archive contains only the `app`/`public` schemas, `public.schema_migrations`, and default ACLs — **no `app_users`, `tenants`, or `tenant_memberships` tables**. The verification report itself states it is a **pre-`0002` baseline** snapshot and "does not contain `0002` objects."

Therefore it **cannot** restore the current (post-`0002`) state, and it is not a valid rollback point for applying `0003`. It remains valid and readable, but a **fresh backup of the current database is required**.

No backup was overwritten or deleted.

---

## 5. Migration readiness

| Check | Result |
|---|---|
| SQL matches approved §3.2 | ✅ |
| Rollback complete + C1 fix | ✅ |
| No role creation in migration | ✅ |
| No `0001`/`0002` edits | ✅ |
| Transaction-safe (no `CONCURRENTLY`) | ✅ |
| Runner dry-run identifies `0003` | ✅ (`[dry-run] apply 0003_auth_sessions`) |
| Checksums stable | ✅ |
| Structural tests | ✅ `3 files / 49 tests passed` |
| `app_auth` exists | ❌ **missing** |
| Fresh backup of current state | ❌ **missing** |
| `.env.local` auth secrets | ❌ `POSTGRES_AUTH_PASSWORD` and `AUTH_DATABASE_URL` absent |

---

## 6. Blockers

1. **`app_auth` does not exist.** `0003` grants `TO app_auth` and creates `TO app_auth` policies; the first such statement will fail. The role must be created **before** the migration (§3.1 ordering). This is expected, not a SQL defect.

2. **No current-state backup.** The only dump predates `0002`. A fresh logical backup of the live `0002` state must be taken and validated before applying `0003`.

3. **Auth secrets missing from `.env.local`.** `POSTGRES_AUTH_PASSWORD` and `AUTH_DATABASE_URL` are absent. Role creation can still prompt for a password, but the secret must be recorded for the app (PR 5). `.env.local` must not be modified by the agent.

Informational, not blockers:

- `TEMP` is still inherited via `PUBLIC` for both runtime and (future) auth roles — documented residual, owned by deferred admin hardening.
- `0003` up/down and its test are **untracked** in Git; the repo still has **0 commits**. DB application does not depend on Git, but there is no version-control safety net.
- `app_runtime` has `USAGE` on `app` but not on `public`; this matches the runbook's expected pre-`0003` state.

---

## 7. Exact proposed commands for the next approved step

**Do not run these until PR 4 is explicitly approved.** They are listed only for review.

### Step A — fresh, validated backup (prerequisite)

```bash
cd ~/Desktop/islamic-governance-os
TS="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$HOME/Desktop/islamic-governance-os-backups/islamic_governance_os_${TS}.dump"
mkdir -p ~/Desktop/islamic-governance-os-backups
set -o noclobber

docker exec igos-postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$OUT"

( cd ~/Desktop/islamic-governance-os-backups \
  && sha256sum "$(basename "$OUT")" > "$(basename "$OUT").sha256" \
  && sha256sum -c "$(basename "$OUT").sha256" )

docker exec -i igos-postgres pg_restore --list < "$OUT" | head -20
docker exec -i igos-postgres pg_restore -f /dev/null < "$OUT"
```

Expected: checksum `OK`, `pg_restore --list` exit `0`, full parse exit `0`, and the TOC now **includes** the `0002` identity tables.

### Step B — create `app_auth` (runbook §3.1, existing volume)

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

### Step C — verify the role before migrating (read-only)

```bash
docker exec -i igos-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -P pager=off' <<'SQL'
SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication,
       rolbypassrls, rolcanlogin, rolconnlimit
FROM pg_roles WHERE rolname IN ('app_migrator','app_runtime','app_auth') ORDER BY rolname;

SELECT r.rolname, s.setconfig
FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
WHERE r.rolname = 'app_auth';

SELECT has_schema_privilege('app_auth','app','USAGE')     AS app_usage,
       has_schema_privilege('app_auth','app','CREATE')    AS app_create,
       has_schema_privilege('app_auth','public','USAGE')  AS public_usage;

SELECT count(*) AS table_grants
FROM information_schema.role_table_grants WHERE grantee = 'app_auth';
SQL
```

Expected: `app_auth` `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOBYPASSRLS`, `LOGIN`, `connlimit 10`; settings present; `app_usage=f`, `app_create=f`, `public_usage=f`; `table_grants=0` (before `0003`).

### Step D — apply `0003` (only after A–C pass)

```bash
cd ~/Desktop/islamic-governance-os
npm run db:migrate -- --to 0003
npm run db:status
```

Expected:

```text
apply 0003_auth_sessions
Applied 1 migration(s).
```

```text
Applied: 3
  0001_baseline          applied
  0002_tenancy_identity  applied
  0003_auth_sessions     applied
```

### Step E — record the secret (user action, not for the agent)

Add the same password to `.env.local` as `POSTGRES_AUTH_PASSWORD` and `AUTH_DATABASE_URL` (URL-encoded), then restart the app. This touches a secret file and is outside this review.

---

## 8. State confirmation

| Item | State |
|---|---|
| Database schema/data | **Unchanged** — only `SELECT` queries executed; ledger still 2 (no `0003`) |
| PostgreSQL roles | **Unchanged** — `app_auth` still absent; `app_migrator`/`app_runtime` untouched |
| Migration `0003` | **Not applied**; `UP`/`DOWN` SQL not executed |
| Containers / volumes | **Unchanged** — no start/stop/recreate; no volume operation |
| Project files | **Unchanged** — no edits; `npm test` run read-only (3 files / 49 tests pass) |
| Backup | **Not overwritten or deleted**; only read via `pg_restore --list` |
| Git | **Unchanged** — still 0 commits; 59 staged; `0003` files + test untracked |
| `.env.local` | **Not modified**; only key-name presence checked; no secret values printed |

No blockers were "fixed" during this review. PR 4 was **not** proceeded with: `app_auth` was not created, no migration was applied, and no state was changed.
