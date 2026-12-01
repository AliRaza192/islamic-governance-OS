# PR 4 — Post-Migration Verification: PASS

- **Date:** 1 December 2026
- **Milestone:** 2 — Authentication (PR 4)
- **Result:** **PASS** — `0003_auth_sessions` is applied and the resulting objects, RLS, policies, and grants match Architecture v4 §3.2.

---

## 1. Migration state — PASS

```text
Applied: 3
  0001_baseline          applied
  0002_tenancy_identity  applied
  0003_auth_sessions     applied
```

No pending migrations. Ledger checksum for `0003` equals the file hash:

```text
0003  auth_sessions  82f1dec679f13a5a150536f4c56a558cc8f22f90d6ea61c75d85b147c1c79de1
file                 82f1dec679f13a5a150536f4c56a558cc8f22f90d6ea61c75d85b147c1c79de1
```

## 2. Objects — PASS

| Object | Present | Evidence |
|---|---|---|
| `app.user_credentials` | ✅ | relation exists |
| `app.sessions` | ✅ | relation exists |
| `app.auth_events` | ✅ | relation exists |
| `app.auth_tokens` | ✅ | relation exists |
| `app.app_users.email_verified_at` | ✅ | `timestamp with time zone`, nullable |
| `app.redeem_auth_token(text,text)` | ✅ | `SECURITY DEFINER`, owner `app_migrator`, `search_path=pg_catalog, app`, `row_security=on` |

## 3. Row-level security — PASS

All four auth tables have both flags:

| Table | RLS | FORCE RLS |
|---|---|---|
| `app.sessions` | ✅ `t` | ✅ `t` |
| `app.user_credentials` | ✅ `t` | ✅ `t` |
| `app.auth_events` | ✅ `t` | ✅ `t` |
| `app.auth_tokens` | ✅ `t` | ✅ `t` |

The three identity tables remain `ENABLE` + `FORCE` as before.

## 4. Policies vs §3.2 — PASS

| Expected | Actual |
|---|---|
| `*_migrator_all` on all four | ✅ `sessions`, `user_credentials`, `auth_events`, `auth_tokens` |
| `sessions_auth_all` | ✅ `ALL` → `app_auth` |
| `user_credentials_auth_all` | ✅ `ALL` → `app_auth` |
| `auth_events` SELECT + INSERT only | ✅ `auth_events_auth_select`, `auth_events_auth_insert`; no UPDATE/DELETE |
| No `app_auth` policy on `auth_tokens` | ✅ only `auth_tokens_migrator_all` |
| Identity SELECT policies for `app_auth` | ✅ `app_users_auth_select`, `tenants_auth_select`, `tenant_memberships_auth_select` |

## 5. `app_auth` grants — PASS (exactly §3.2)

| Relation | SELECT | INSERT | UPDATE | DELETE | TRUNCATE/REFERENCES |
|---|---|---|---|---|---|
| `sessions` | ✅ | ✅ | ✅ | ✅ | ❌ |
| `user_credentials` | ✅ | ✅ | ✅ | ❌ | ❌ |
| `auth_events` | ✅ | ✅ | ❌ | ❌ | ❌ |
| `auth_tokens` | ❌ | ❌ | ❌ | ❌ | ❌ |
| `app_users`, `tenants`, `tenant_memberships` | ✅ | ❌ | ❌ | ❌ | ❌ |

- Schema: `app` USAGE ✅, `app` CREATE ❌, `public` USAGE ❌.
- Functions: `redeem_auth_token` ✅, `current_tenant_is_authorized` ✅, all others ❌.
- Sequences: 0 in `app`; no sequence privileges.
- Memberships: 0.

**`auth_tokens` direct access: all false** — the only path is the definer-owned `redeem_auth_token()`.

## 6. `app_runtime` unchanged — PASS

| Relation | SELECT | INSERT | UPDATE | DELETE |
|---|---|---|---|---|
| `app_users`, `tenant_memberships`, `tenants` | ✅ | ❌ | ❌ | ❌ |
| `sessions`, `user_credentials`, `auth_events`, `auth_tokens` | ❌ | ❌ | ❌ | ❌ |

Function EXECUTE: only `current_tenant_id`, `current_user_id`, `current_tenant_is_authorized` — unchanged. No `app_runtime` policies or grants were added by `0003`.

## 7. PUBLIC — PASS

- No table privileges (`aclexplode` grantee `0` → 0 rows).
- No function EXECUTE (`redeem_auth_token` ACL is `app_migrator`, `app_auth` only).

## 8. Tests / lint / typecheck — PASS

```text
Test Files  3 passed (3)
Tests       49 passed (49)
eslint      exit 0
tsc --noEmit exit 0
```

## 9. Failures / unexpected privileges

**None.** Non-blocking note: `app_auth` still inherits database `TEMP` via `PUBLIC` — the documented residual for deferred admin hardening (runbook §6), unchanged by `0003`.

---

## State confirmation

**No database or project state was changed.** All SQL was `SELECT`-only; `db:status` is read-only; no migration, grant, policy, role, table, function, or data change was made; no files, `.env.local`, backups, or Git state were touched; no secrets were printed.
