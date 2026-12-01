# PR 4 — Fresh Backup Created and Validated

- **Date:** 1 December 2026
- **Milestone:** 2 — Authentication (PR 4)
- **Scope:** create and validate a fresh logical backup of the current (post-`0002`) database
- **Result:** **PASS** — new custom-format backup created, checksummed, and fully parsed. The old backup was not touched. No role creation or migration was performed.

---

## 1. Docker and PostgreSQL status

| Check | Result |
|---|---|
| Docker daemon | ✅ `server=29.9.3` |
| `igos-postgres` | ✅ `postgres:17-alpine`, **Up (healthy)**, `127.0.0.1:5432->5432/tcp` |
| TCP `127.0.0.1:5432` | ✅ open |
| `pg_isready` | ✅ `/run/postgresql:5432 - accepting connections` |

## 2. Migration ledger status

```text
version|name
1|baseline
2|tenancy_identity
```

Only `0001` and `0002` are applied. `0003` is **not** applied.

## 3. New backup path

The existing project backup directory is hyphenated (`islamic-governance-os-backups`), so it was used as instructed:

```text
/home/aliraza/Desktop/islamic-governance-os-backups/islamic_governance_os_20261201T174133Z.dump
/home/aliraza/Desktop/islamic-governance-os-backups/islamic_governance_os_20261201T174133Z.dump.sha256
```

Timestamp is UTC (`2026-12-01 17:41:33Z`). A `noclobber` guard and unique timestamp ensured nothing was overwritten.

## 4. Size and permissions

| Item | Value |
|---|---|
| Dump size | `24,033` bytes |
| Dump mode | `600` |
| Sidecar mode | `600` |
| Directory mode | `700` |
| Owner | `aliraza:aliraza` |
| Format | `PGDMP` custom archive (`-Fc`), gzip |

The size is consistent with a populated `0002` schema (the old pre-`0002` dump was 3,994 bytes).

## 5. SHA-256 verification

```text
b6ae51ac42e117bdd7f3d1b3a2a932630e4b5b83019b74c61c56bda1632bb5a4  islamic_governance_os_20261201T174133Z.dump
```

`sha256sum -c` → **OK**.

## 6. `pg_restore --list` result

- Exit code: **0**
- Archive: `dbname: islamic_governance_os`, `Compression: gzip`, `Format: CUSTOM`, `Dumped from database version: 17.12`, `Dumped by pg_dump version: 17.12`
- Header: `TOC Entries: 69` (64 object entries listed; the same 5-entry header offset seen in the baseline archive)
- Sidecar content verified; no stderr output.

## 7. Full archive parsing

`docker exec -i igos-postgres pg_restore -f /dev/null < <dump>` → **exit code 0**.

The archive decompressed and parsed completely with no errors (no truncation or corruption).

## 8. `0002` identity tables confirmed

All three tables and their data are present in the TOC:

```text
219; 1259 16410 TABLE app app_users app_migrator
220; 1259 16436 TABLE app tenants app_migrator
221; 1259 16462 TABLE app tenant_memberships app_migrator

3524; 0 16410 TABLE DATA app app_users app_migrator
3525; 0 16436 TABLE DATA app tenants app_migrator
3526; 0 16462 TABLE DATA app tenant_memberships app_migrator
```

Also included: PKs, indexes, FKs, audit triggers, `ROW SECURITY`, and all RLS policies, plus `public.schema_migrations` data.

## 9. State unchanged

| Item | State |
|---|---|
| Database schema/data | **Unchanged** — `pg_dump`/`pg_restore` reads only; ledger still 2 |
| PostgreSQL roles | **Unchanged** — `app_auth` still absent (`app_migrator`, `app_runtime` only) |
| Auth tables | **Still absent** (`app.sessions`, `app.user_credentials` = null) |
| Migration `0003` | **Not applied**; no UP/DOWN SQL executed |
| Containers / volumes | **Unchanged** — no restart/stop/recreate |
| Old backup | **Untouched** — `20261128T172308Z` still 3,994 bytes, checksum `OK` |
| Project files | **Unchanged** — no source edits; backup artifacts live outside the repo |
| Git | **Unchanged** — no commits, no staging, no pushes |
| `.env.local` | **Not read, modified, or printed** |

---

**Stopped after backup validation.** No role was created and no migration was applied. The fresh backup is a valid restore point for the current `0002` state and is ready for the next approved PR 4 step (creating `app_auth`, then applying `0003`).
