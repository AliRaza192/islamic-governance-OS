# PR 4 Step C — `app_auth` Verification: FAIL (role absent)

- **Date:** 1 December 2026
- **Milestone:** 2 — Authentication (PR 4, Step C)
- **Result:** **FAIL** — `app_auth` does not exist. The creation step did not complete.
- **Exact discrepancy:** `SELECT count(*) FROM pg_roles WHERE rolname = 'app_auth'` returned **0**. `pg_roles` is cluster-wide, so `app_auth` does not exist anywhere in the `igos-postgres` cluster.

---

## PASS/FAIL table

### `app_auth` attributes

| Check | Expected | Actual | Result |
|---|---|---|---|
| Role exists | exists | **absent** | ❌ **FAIL** |
| `rolcanlogin` | `true` | — | ❌ FAIL (role absent) |
| `rolsuper` | `false` | — | ❌ FAIL (role absent) |
| `rolcreatedb` | `false` | — | ❌ FAIL (role absent) |
| `rolcreaterole` | `false` | — | ❌ FAIL (role absent) |
| `rolreplication` | `false` | — | ❌ FAIL (role absent) |
| `rolbypassrls` | `false` | — | ❌ FAIL (role absent) |
| `rolconnlimit` | `10` | — | ❌ FAIL (role absent) |

### `app_auth` settings

| Check | Expected | Result |
|---|---|---|
| `search_path` | `pg_catalog` | ❌ FAIL (role absent) |
| `statement_timeout` | `10s` | ❌ FAIL (role absent) |
| `idle_in_transaction_session_timeout` | `15s` | ❌ FAIL (role absent) |
| `lock_timeout` | `5s` | ❌ FAIL (role absent) |
| `row_security` | `on` | ❌ FAIL (role absent) |

### `app_auth` permissions

| Check | Expected | Result |
|---|---|---|
| `CONNECT` on `islamic_governance_os` | granted | ❌ FAIL (role absent) |
| No `USAGE`/`CREATE` on `app` | none | ❌ FAIL (role absent) |
| No `USAGE`/`CREATE` on `public` | none | ❌ FAIL (role absent) |
| Zero table grants | 0 | ❌ FAIL (role absent) |
| No role memberships | 0 | ❌ FAIL (role absent) |

Role-specific `has_*_privilege('app_auth', …)` queries were not run because they would error on a missing role; there is no `app_auth` row to evaluate.

### Existing roles — unchanged

| Check | Actual | Baseline | Result |
|---|---|---|---|
| `app_migrator` attributes | `LOGIN`, all `false`, connlimit `-1` | same | ✅ **PASS** |
| `app_migrator` settings | none | none | ✅ **PASS** |
| `app_migrator` schema | `app` usage+create, `public` usage | same | ✅ **PASS** |
| `app_migrator` table grants | 28 rows (owner on `app` + `schema_migrations`) | same | ✅ **PASS** |
| `app_migrator` memberships | none | none | ✅ **PASS** |
| `app_runtime` attributes | `LOGIN`, all `false`, connlimit `-1` | same | ✅ **PASS** |
| `app_runtime` settings | none | none | ✅ **PASS** |
| `app_runtime` schema | `app` usage only; no `public` | same | ✅ **PASS** |
| `app_runtime` table grants | `SELECT` on `app_users`, `tenant_memberships`, `tenants` only | same | ✅ **PASS** |
| `app_runtime` memberships | none | none | ✅ **PASS** |

### Migration state

| Check | Actual | Result |
|---|---|---|
| `0001_baseline` | applied | ✅ **PASS** |
| `0002_tenancy_identity` | applied | ✅ **PASS** |
| `0003_auth_sessions` | **pending** (not in ledger) | ✅ **PASS** |
| Auth tables present | none (`sessions`, `user_credentials`, `auth_events`, `auth_tokens` all null) | ✅ **PASS** |

---

## Actual migration ledger

```text
version|name
1|baseline
2|tenancy_identity
```

Exactly two rows. `0003` is not applied.

---

## Confirmation of no changes

| Item | State |
|---|---|
| Roles | **Unchanged** — `app_auth` still absent; `app_migrator`/`app_runtime` identical to baseline |
| Schema/data | **Unchanged** — only `SELECT` queries executed |
| Migrations | **Unchanged** — no apply/rollback; ledger still `0001`, `0002` |
| Grants/revokes | **None executed** |
| Files / `.env.local` | **Unmodified** |
| Containers / volumes | **Untouched** — no restart/recreate/remove |
| Git | **Unchanged** — no staging, commit, or push |
| Secrets | **Not read or displayed** — catalog queries only |

---

## Next action (requires the user)

The role was not created, so Step C cannot pass until it is. Re-run the corrected **single-line** creation block in the user's own terminal (hidden `read -s` prompt), confirm it prints `CREATE ROLE`, six `ALTER ROLE` lines, and `GRANT`, then request this verification again.

No role was created, no role was altered, `0003` was not applied, and no file or Git state was modified.
