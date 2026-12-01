# Milestone 2 — Pre-Migration Logical Backup (before 0002)

- **Date:** 28 November 2026
- **Purpose:** validated PostgreSQL logical backup taken before applying migration `0002_tenancy_identity`
- **Status:** backup created and verified — **migration still not applied**
- **Constraints observed:** no migration applied, no admin hardening, no schema/data/privilege changes, no push

---

## 1. Target

| Item | Value |
|---|---|
| Database | `islamic_governance_os` |
| Container | `igos-postgres` (running, healthy) |
| PostgreSQL version | 17.12 |
| Host / port | `127.0.0.1:5432` (loopback only) |
| Data volume | `islamic-governance-os_postgres_data` (backup stored **outside** it) |

---

## 2. Backup file

| Property | Value |
|---|---|
| Directory | `~/Desktop/islamic-governance-os-backups/` |
| Directory mode | `700` (owner `aliraza`) |
| Filename | `islamic_governance_os_20261128T172308Z.dump` |
| Format | PostgreSQL custom (`-Fc`), gzip compressed |
| Size | 3,994 bytes |
| File mode | `600` |
| Created (UTC) | 2026-11-28 17:23:08 UTC |
| Created (local) | 2026-11-28 22:23:08 PKT |
| SHA-256 | `5add5afda5a53a8db56a4f6373a825be3b0c7d2d3dadfdbe2861d405fd5c5cc8` |
| Checksum sidecar | `islamic_governance_os_20261128T172308Z.dump.sha256` (mode `600`) |

The timestamped filename is unique and the backup directory did not exist beforehand, so **no existing backup was overwritten**. `noclobber` was enabled during creation as an additional guard.

---

## 3. Verification

### 3.1 Archive header

Magic bytes confirmed: `PGDMP` (custom-format archive).

### 3.2 `pg_restore --list`

Command: `docker exec -i igos-postgres pg_restore --list < <dump>`

- **Exit code: 0**
- Archive metadata: `dbname: islamic_governance_os`, `TOC Entries: 15`, `Compression: gzip`, `Format: CUSTOM`, `Dumped from database version: 17.12`, `Dumped by pg_dump version: 17.12`.
- Selected TOC entries (10): `app` schema (+ comment, ACL), `public` schema (+ ACL), `public.schema_migrations` table, its `TABLE DATA`, `schema_migrations_pkey` constraint, and default ACLs for tables and sequences.

### 3.3 Full archive parse

Command: `docker exec -i igos-postgres pg_restore -f /dev/null < <dump>`

- **Exit code: 0**
- This decompresses and parses every data block without connecting to any database, so it detects truncation or corruption beyond the TOC check. No database was modified.

### 3.4 Database unchanged after backup

| Check | Result |
|---|---|
| Ledger | `0001_baseline` only |
| `app` tables | 0 |
| `app` functions | 0 |

The backup is a snapshot of the current pre-`0002` state (baseline only). A 3,994-byte archive is expected because the `app` schema is still empty.

---

## 4. Scope and limitations

- Logical backup of database objects and data, **not** a physical/PITR backup. WAL archiving is off (`archive_mode = off`).
- `pg_dump` does **not** include cluster-level roles (`app_migrator`, `app_runtime`). Those are created by `docker/postgres/init/01-roles.sh` and must exist before restoring into a fresh cluster.
- Restoring this archive returns the database to the `0001_baseline` state; it does not contain `0002` objects.

---

## 5. Result

**PASS** — a recent, identifiable, custom-format backup exists and was validated with both `pg_restore --list` and a full archive parse.

The backup precondition for applying `0002` is now satisfied. Migration `0002` remains **pending and unapplied**; admin hardening has not been run; no schema, data, or privileges were changed; nothing was pushed.
