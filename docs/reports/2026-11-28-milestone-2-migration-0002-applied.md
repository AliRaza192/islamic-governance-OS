# Milestone 2 — Migration 0002 Applied and Verified

- **Date:** 28 November 2026
- **Migration:** `0002_tenancy_identity`
- **Database:** `islamic_governance_os` @ `127.0.0.1:5432` (local Docker, container `igos-postgres`)
- **Result:** **PASS** — applied and verified; no failures
- **Constraints observed:** no admin hardening, no migration-file edits, no other migration, no push

---

## 1. Preconditions

| Check | Result |
|---|---|
| Container | `igos-postgres` running, health `healthy` |
| Target DB | `islamic_governance_os` (runtime `app_runtime`, migration `app_migrator`) |
| Backup checksum | `sha256sum -c` → `OK` for `islamic_governance_os_20261128T172308Z.dump` |
| Migration status before | `0001_baseline applied`, `0002_tenancy_identity pending` |
| `0002` up file SHA-256 | `eb5f67228f7123498f8444e7979afe2486962ae7256d53b62d5d208e0a72e25f` |
| `0002` down file SHA-256 | `353a898f7dfaf51a94fc9d672b093a1e5950d7e5baab340ca3758e91ea4b0953` |

---

## 2. Apply

Command:

```bash
npm run db:migrate -- --to 0002
```

Output:

```text
apply 0002_tenancy_identity
Applied 1 migration(s).
```

Exit code `0`. Only version `0002` was applied.

---

## 3. `npm run db:status`

```text
Applied: 2
  0001_baseline  applied
  0002_tenancy_identity  applied
```

Ledger:

| Version | Name | Applied at (UTC) | Applied by | Checksum |
|---|---|---|---|---|
| 1 | `baseline` | 2026-11-27 07:44:12 | `aliraza` | `f15ed97f…077fde` |
| 2 | `tenancy_identity` | 2026-11-28 17:25:28 | `aliraza` | `eb5f6722…72e25f` |

The `0002` ledger checksum equals the up-file SHA-256, so the applied content is the reviewed content.

---

## 4. Tables

| Table | Exists | Owner |
|---|---|---|
| `app.app_users` | yes | `app_migrator` |
| `app.tenants` | yes | `app_migrator` |
| `app.tenant_memberships` | yes | `app_migrator` |

---

## 5. RLS and FORCE RLS

| Table | `relrowsecurity` | `relforcerowsecurity` |
|---|---|---|
| `app.app_users` | true | true |
| `app.tenants` | true | true |
| `app.tenant_memberships` | true | true |

Policies:

| Table | Policy | Command | Role | USING | WITH CHECK |
|---|---|---|---|---|---|
| `app_users` | `app_users_migrator_all` | ALL | `app_migrator` | yes | yes |
| `app_users` | `app_users_runtime_select_self` | SELECT | `app_runtime` | yes | no |
| `tenants` | `tenants_migrator_all` | ALL | `app_migrator` | yes | yes |
| `tenants` | `tenants_runtime_select_authorized` | SELECT | `app_runtime` | yes | no |
| `tenant_memberships` | `tenant_memberships_migrator_all` | ALL | `app_migrator` | yes | yes |
| `tenant_memberships` | `tenant_memberships_runtime_select_self` | SELECT | `app_runtime` | yes | no |

---

## 6. Runtime role

| Role | Superuser | BYPASSRLS | Can login | Create DB | Create role | Replication |
|---|---|---|---|---|---|---|
| `app_runtime` | false | false | true | false | false | false |
| `app_migrator` | false | false | true | false | false | false |

`app_runtime` remains a non-superuser without `BYPASSRLS`.

---

## 7. Privileges

| Check | Result |
|---|---|
| `app_runtime` USAGE on schema `app` | true |
| `app_runtime` USAGE on schema `public` | **false** (revoked by `0002`) |
| SELECT on all three tables | true |
| INSERT / UPDATE / DELETE on all three tables | false |
| EXECUTE `current_tenant_id`, `current_user_id`, `current_tenant_is_authorized` | true |
| EXECUTE `require_tenant_id`, `stamp_row_audit` | false |

---

## 8. Functions and triggers

| Function | Owner | SECURITY DEFINER | Settings |
|---|---|---|---|
| `current_tenant_id` | `app_migrator` | no | `search_path=pg_catalog, pg_temp` |
| `current_user_id` | `app_migrator` | no | `search_path=pg_catalog, pg_temp` |
| `require_tenant_id` | `app_migrator` | no | `search_path=pg_catalog, pg_temp` |
| `stamp_row_audit` | `app_migrator` | no | `search_path=pg_catalog, pg_temp` |
| `current_tenant_is_authorized` | `app_migrator` | **yes** | `search_path=pg_catalog, pg_temp`, `row_security=on` |

Audit triggers present: `app_users_stamp_row_audit`, `tenants_stamp_row_audit`, `tenant_memberships_stamp_row_audit`.

---

## 9. Functional RLS check (read-only, rolled back)

```sql
BEGIN;
SET LOCAL ROLE app_runtime;
SELECT count(*) FROM app.app_users;            -- 0
SELECT count(*) FROM app.tenants;              -- 0
SELECT count(*) FROM app.tenant_memberships;   -- 0
SELECT app.current_tenant_is_authorized();     -- false
ROLLBACK;
```

With no tenant/user context, `app_runtime` sees zero rows and authorization returns false. No data was changed.

---

## 10. Automated tests

```text
Test Files  2 passed (2)
Tests       8 passed (8)
```

No failures.

---

## 11. Compliance

- Admin hardening: **not executed**.
- Migration files: **not modified** (hashes unchanged and match the ledger).
- Other migrations: **none applied** (only `0002`).
- GitHub push: **not performed**.
- Migration `0002` is applied; post-migration verification is complete.
