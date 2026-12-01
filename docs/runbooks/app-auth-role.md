# Runbook — `app_auth` database role

- **Status:** PR 2 — prepared only. **The role has not been created.**
- **Applies to:** authentication/session service (Milestone 2, auth architecture v4)
- **Design reference:** `docs/design/milestone-2-auth-session-architecture-v4.md` §3.1
- **Related files:** `docker/postgres/init/01-roles.sh`, `.env.example`

`app_auth` is the third least-privilege login role:

| Role | Purpose | Writes |
|---|---|---|
| `app_migrator` | owns the schema, runs DDL | DDL only, via the migration runner |
| `app_runtime` | reads tenant data for the app | none (SELECT only) |
| `app_auth` | sessions, credentials, auth events | auth tables only, after `0003` |

`app_auth` exists so that a compromise of the runtime role cannot create sessions, and a compromise of the auth role cannot write business data.

> **The role is not created by PR 2.** This runbook documents the procedure for a later, explicitly approved step (PR 4).

---

## 1. The most important rule: init scripts are first-boot only

`docker/postgres/init/01-roles.sh` is mounted at `/docker-entrypoint-initdb.d`. The official Postgres image runs those scripts **exactly once**, when it initialises an empty data directory.

Therefore:

- Editing `01-roles.sh` does **not** modify an existing PostgreSQL volume.
- An existing container will **not** re-run the script on restart or on `docker compose up`.
- Changes in the script take effect only when a **new** data volume is created.

Never run `docker compose down -v` against a database that holds data: `-v` deletes the volume, including all data. Use the existing-volume procedure in §3 instead.

---

## 2. Fresh-volume setup (new machine or brand-new volume)

1. Copy the example file and set real values:

   ```bash
   cp .env.example .env.local
   chmod 600 .env.local
   ```

2. Set `POSTGRES_AUTH_PASSWORD` (and `AUTH_DATABASE_URL` with the same password, URL-encoded) in `.env.local`:

   ```dotenv
   POSTGRES_AUTH_PASSWORD=<generated-secret>
   AUTH_DATABASE_URL=postgresql://app_auth:<url-encoded-secret>@127.0.0.1:5432/islamic_governance_os
   ```

3. Generate secrets, never reuse them across roles:

   ```bash
   openssl rand -hex 32
   ```

4. Start Postgres. Because the volume is empty, the init script creates `app_migrator`, `app_runtime`, and `app_auth`, and applies the role guardrails:

   ```bash
   docker compose --env-file .env.local up -d postgres
   ```

5. Run the verification in §4.

The init script fails closed: if `POSTGRES_AUTH_PASSWORD` is missing, initialisation aborts with an error instead of creating a passwordless or weaker role. This means `.env.local` must contain the variable **before** a fresh volume is initialised.

### What the script creates

```sql
CREATE ROLE app_auth LOGIN PASSWORD :'auth_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;

ALTER ROLE app_auth CONNECTION LIMIT 10;
ALTER ROLE app_auth SET search_path = pg_catalog;
ALTER ROLE app_auth SET statement_timeout = '10s';
ALTER ROLE app_auth SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE app_auth SET lock_timeout = '5s';
ALTER ROLE app_auth SET row_security = on;

GRANT CONNECT ON DATABASE islamic_governance_os TO app_auth;
```

Intentionally **not** granted: `CREATE` on the database, `TEMP` (see §6), `USAGE`/`CREATE` on any schema, any table/sequence/function privilege, and any role membership. Migration `0003` later grants `USAGE ON SCHEMA app` plus the specific auth-table privileges.

The password is set only when the role is created. Re-running the script never resets an existing role's password, so a rotated secret is not silently reverted.

---

## 3. Existing-volume setup (the role is not there yet)

An existing volume will never re-run the init script. Create the role with a superuser (`POSTGRES_USER`) instead.

**Do not run the commands below until that step is explicitly approved.** Creation is a database change and should follow the same backup discipline as `0003`.

### 3.1 Run without exposing the secret in shell history

The container platform is PostgreSQL 17, so `psql` supports `\getenv`. Read the secret without echo, pass it into the `psql` process only, and let `format(..., %L)` quote it:

```bash
read -r -s -p 'app_auth password: ' APP_AUTH_PW; echo

# POSTGRES_USER / POSTGRES_DB come from the host shell; the defaults below match
# .env.example. Export them first if .env.local uses different values.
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

The `WHERE NOT EXISTS` guard keeps the creation idempotent; the `ALTER ROLE` and `GRANT` statements are safe to repeat.

### 3.2 Then record the secret

Add the same password to `.env.local` as `POSTGRES_AUTH_PASSWORD` and to `AUTH_DATABASE_URL` (URL-encoded), then restart the application so the auth pool is created. Restarting the Postgres container is **not** required, and recreating it does not re-run the init script.

---

## 4. Verification (read-only)

Run as the superuser. Read-only queries only.

```sql
-- Attributes: expect rolsuper=f, rolcreatedb=f, rolcreaterole=f,
-- rolreplication=f, rolbypassrls=f, rolcanlogin=t, rolconnlimit=10
SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication,
       rolbypassrls, rolcanlogin, rolconnlimit
FROM pg_roles
WHERE rolname IN ('app_migrator', 'app_runtime', 'app_auth')
ORDER BY rolname;

-- Role settings: expect search_path, statement_timeout,
-- idle_in_transaction_session_timeout, lock_timeout, row_security
SELECT r.rolname, s.setconfig
FROM pg_db_role_setting s
JOIN pg_roles r ON r.oid = s.setrole
WHERE r.rolname = 'app_auth';

-- Database privileges: expect connect=t, create_db=f, temp=t until hardening
SELECT has_database_privilege('app_auth', current_database(), 'CONNECT') AS connect,
       has_database_privilege('app_auth', current_database(), 'CREATE')  AS create_db,
       has_database_privilege('app_auth', current_database(), 'TEMP')    AS temp;

-- Schema privileges: expect app_usage=f and public_usage=f before 0003
SELECT has_schema_privilege('app_auth', 'app', 'USAGE')     AS app_usage,
       has_schema_privilege('app_auth', 'app', 'CREATE')    AS app_create,
       has_schema_privilege('app_auth', 'public', 'USAGE')  AS public_usage,
       has_schema_privilege('app_auth', 'public', 'CREATE') AS public_create;

-- Table privileges: expect 0 rows / count 0 before 0003
SELECT count(*) AS table_grants
FROM information_schema.role_table_grants
WHERE grantee = 'app_auth';

-- Memberships: expect 0 rows
SELECT pg_get_userbyid(roleid) AS member_of, admin_option
FROM pg_auth_members
WHERE member = 'app_auth'::regrole;
```

Expected state after creation, **before** `0003`:

| Check | Expected |
|---|---|
| `rolsuper`, `rolcreatedb`, `rolcreaterole`, `rolreplication`, `rolbypassrls` | `false` |
| `rolcanlogin` | `true` |
| `rolconnlimit` | `10` |
| Database `CONNECT` | `true` |
| Database `CREATE` | `false` |
| Database `TEMP` | `true` until admin hardening — see §6 |
| Schema `app` `USAGE` | `false` until `0003` |
| Schema `public` `USAGE` | `false` |
| Table/sequence/function grants | none |
| Role memberships | none |

Functional negative checks, once `0003` is applied, are covered by RB-15/RB-16 in the auth design: `app_auth` cannot `SET ROLE`, cannot DDL, and cannot read a tenant business table.

---

## 5. Secret handling and rotation

### Handling

- `POSTGRES_AUTH_PASSWORD` lives only in `.env.local` (git-ignored, mode `600`) and in the deployment secret store. Never in `.env.example`, source, logs, or the image.
- `AUTH_CSRF_KEYS` is a **separate** secret from the database password. Never derive one from the other.
- Use a different password for `app_migrator`, `app_runtime`, and `app_auth`. A shared password defeats the role separation.
- Database URLs embed the password. Build them at deploy time; do not log `AUTH_DATABASE_URL`.
- Rotate after any suspected exposure. Removing the variable from `.env.local` is not enough — the role still holds the old password.

### Rotation (database change — requires approval)

1. Generate a new secret.
2. Change the password in Postgres:

   ```sql
   ALTER ROLE app_auth PASSWORD :'new_password';
   ```

3. Update `POSTGRES_AUTH_PASSWORD` and `AUTH_DATABASE_URL` in the secret store and `.env.local`.
4. Roll the application so new pool connections use the new password.
5. Verify with §4.

Notes:

- Existing pooled connections stay authenticated until they close. Restart or drain the app to force reconnection promptly.
- Rotating the **database** password does not invalidate application sessions. Sessions are opaque tokens hashed in `app.sessions`; revoke them separately if the database credential itself was compromised.
- Rotating `AUTH_CSRF_KEYS` is a key-ring change: add the new key under a new `kid`, make it active, keep the previous key available until its tokens expire (at most `CSRF_MAX_AGE` = 2 hours), then remove the old key.

---

## 6. Known residual: `TEMP` via `PUBLIC`

`app_auth` is a member of `PUBLIC`, and the development database still grants `TEMP` (and `CONNECT`) to `PUBLIC`. Until admin hardening is applied, `has_database_privilege('app_auth', current_database(), 'TEMP')` will return `true`.

This is the same residual already documented for `app_runtime`. Fixing it by revoking `TEMP` from `PUBLIC` is part of the deferred admin hardening, because it changes privileges for every role and is outside PR 2. Do not "fix" it inside PR 2 or inside `0003`.

---

## 7. Scope reminders

- PR 2 creates no role and changes no database object.
- `app_runtime` and `app_migrator` behaviour is unchanged.
- No schema, table, sequence, or function privilege is granted to `app_auth` by the init script.
- `0003_auth_sessions` is not created by PR 2. When it is applied, it grants the auth-table privileges and the `app_users` access described in design v4 §3.2.
- Do not use `docker compose down -v` on any volume that contains data.
