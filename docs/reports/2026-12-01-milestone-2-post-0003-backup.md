# Fresh Post-`0003` Backup — Created and Verified

- **Date:** 1 December 2026
- **Milestone:** 2 — Authentication (PR 4)
- **Scope:** create and validate a fresh logical backup after migration `0003_auth_sessions`
- **Result:** **PASS** — new custom-format backup created, checksummed, and fully parsed. Existing backups are intact.

---

## Migration status (before backup)

```text
Applied: 3
  0001_baseline          applied
  0002_tenancy_identity  applied
  0003_auth_sessions     applied
```

Exactly 3 applied, **0 pending**.

## Backup path

```text
/home/aliraza/Desktop/islamic-governance-os-backups/islamic_governance_os_20261201T182645Z.dump
/home/aliraza/Desktop/islamic-governance-os-backups/islamic_governance_os_20261201T182645Z.dump.sha256
```

UTC timestamp: `2026-12-01 18:26:45Z`. `noclobber` + unique name ensured no overwrite.

## Size and permissions

| Item | Value |
|---|---|
| Dump size | `46,697` bytes |
| Dump mode | `600` |
| Sidecar mode | `600` |
| Directory mode | `700` |
| Owner | `aliraza:aliraza` |
| Format | `PGDMP` custom (`-Fc`), gzip |

## SHA-256

```text
08cea578ed09e283d9feaede6269b9b32a384e70038dae83478409da14594224  islamic_governance_os_20261201T182645Z.dump
```

`sha256sum -c` → **OK**.

## Archive validation

| Check | Result |
|---|---|
| `pg_restore --list` | ✅ exit `0`; `TOC Entries: 128`; `Format: CUSTOM`; `Compression: gzip`; dumped from `17.12` |
| `pg_restore -f /dev/null` (full parse) | ✅ exit `0` |
| `pg_restore --schema-only -f -` | ✅ exit `0` |

## Contents confirmed

**Four authentication tables** (TOC):

```text
TABLE app sessions
TABLE app user_credentials
TABLE app auth_events
TABLE app auth_tokens
```

**Identity schema** (TOC + decompressed SQL):

```text
TABLE app app_users
TABLE app tenants
TABLE app tenant_memberships
```

The schema-only SQL contains the updated `app_users` definition with:

```sql
email_verified_at timestamp with time zone,
```

and the redemption function:

```sql
CREATE FUNCTION app.redeem_auth_token(p_purpose text, p_token text) ...
ALTER FUNCTION app.redeem_auth_token(...) OWNER TO app_migrator;
```

**RLS and policies in the archive:** `ENABLE ROW LEVEL SECURITY` ×7, `FORCE ROW LEVEL SECURITY` ×7, `CREATE POLICY` ×17 — covering the four auth tables and the three identity tables.

## Existing backups — untouched

```text
20261128T172308Z  OK   (3,994 bytes)
20261201T174133Z  OK   (24,033 bytes)
20261201T182645Z  OK   (46,697 bytes — new)
```

No backup was overwritten or deleted.

---

## State confirmation

- **Database:** unchanged — `pg_dump` only; `db:status` still reports 3 applied, 0 pending.
- **Roles/grants/policies/tables/functions/data:** unchanged.
- **Files / `.env.local`:** unmodified.
- **Git:** no staging, commit, or push.
- **Secrets:** no passwords, connection strings, or tokens printed.
