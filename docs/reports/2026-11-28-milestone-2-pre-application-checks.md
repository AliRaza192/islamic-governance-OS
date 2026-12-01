# Milestone 2 — Pre-Application Checks (Migration 0002)

- **Date:** 28 November 2026
- **Migration:** `0002_tenancy_identity`
- **Source specification:** `docs/design/milestone-2-tenancy-identity-v4.md`
- **Status:** Checks complete — **backup precondition not satisfied**; awaiting execution approval
- **Database rule:** no migration applied, no admin hardening, no data or privilege changes, no push

---

## 1. Target database and environment

| Item | Value |
|---|---|
| Database | `islamic_governance_os` |
| Host / port | `127.0.0.1:5432` |
| Environment | Local development Docker Compose — project `islamic-governance-os`, service `postgres`, container `igos-postgres` |
| Network exposure | Loopback only (`127.0.0.1:5432->5432/tcp`) |
| Runtime role | `app_runtime` (from `DATABASE_URL`) |
| Migration role | `app_migrator` (from `MIGRATION_DATABASE_URL`) |
| Data volume | `islamic-governance-os_postgres_data` (created 2026-11-27) |

This is **not** a production or shared environment. No production target is configured.

---

## 2. Backup verification — **NOT SATISFIED**

No recent backup could be identified:

- No `.dump`, `.backup`, `.sql.gz`, `.tar.gz`, or `.bak` files in the repository.
- No `backups/` directory in the project or home directory.
- Only one Docker volume exists: `islamic-governance-os_postgres_data` — the **live** data volume, not a backup.
- The container has no `/backups` directory.
- WAL archiving is **off** (`archive_mode = off`, `archive_command = (disabled)`), so there is no PITR copy.
- The only `*.backup` files found belong to VS Code (`state.vscdb.backup`), unrelated to PostgreSQL.

`pg_dump` and `pg_restore` are available **inside** the container, so a logical backup can be created. I did not create one, per the instruction to report and stop.

**Conclusion:** the backup precondition is not met. Migration `0002` should not be applied until a backup is created and validated — for example a custom-format dump plus `pg_restore --list`, or a restore into a scratch database. A file merely existing would not be accepted as proof of validity.

---

## 3. Migration status

| Check | Result |
|---|---|
| Ledger | `0001_baseline` applied 2026-11-27 07:44:12 UTC by `aliraza` |
| `0002_tenancy_identity` | **Pending — not in ledger** |
| `app` tables | 0 |
| `app` functions | 0 |
| `to_regclass('app.app_users')` | `NULL` |
| `to_regclass('app.tenants')` | `NULL` |
| `to_regclass('app.tenant_memberships')` | `NULL` |
| `npm run db:status` | `0001_baseline applied`, `0002_tenancy_identity pending` |
| Dry-run | `[dry-run] apply 0002_tenancy_identity` only |
| Post-dry-run ledger | Still only `0001_baseline`; `app` tables still 0 |

No migration was applied.

---

## 4. Migration files unchanged since review

| File | Size | SHA-256 |
|---|---|---|
| `migrations/0002_tenancy_identity.up.sql` | 10,596 bytes | `eb5f67228f7123498f8444e7979afe2486962ae7256d53b62d5d208e0a72e25f` |
| `migrations/0002_tenancy_identity.down.sql` | 1,465 bytes | `353a898f7dfaf51a94fc9d672b093a1e5950d7e5baab340ca3758e91ea4b0953` |

- Both files re-extracted from V4 §9.1/§9.2 and diffed: **byte-identical**.
- `0001_baseline` hashes unchanged: up `f15ed97f…077fde`, down `ef097cb9…3bee96`.
- `0002` files are currently untracked in Git (`??`); `0001` remains staged as before. No content changed.

---

## 5. Notes

- Docker Desktop was inactive and the container was down. I started the existing dev container so the read-only checks could run. No database data or privileges were modified.
- The earlier dry-run failure (`ECONNREFUSED`) was caused by the container being down; it now completes and prints the expected single dry-run line.

---

## 6. Decision

**STOP.** Migration `0002` has not been applied, no admin hardening was executed, no database data or privileges were changed, and nothing was pushed. Awaiting separate execution approval — and a valid backup must exist before applying.
