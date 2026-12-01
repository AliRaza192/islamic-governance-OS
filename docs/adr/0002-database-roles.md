# ADR 0002 — Separate database roles for runtime and migrations

- **Status:** Accepted
- **Date:** 2026-11-27

## Context

A single database user with DDL rights makes row-level security optional in
practice: the application could disable policies, alter tables, or read across
tenants. It also means a compromised application credential can rewrite the
schema and audit trail.

## Decision

Provision two least-privilege roles:

| Role | Used by | Rights |
| --- | --- | --- |
| `app_migrator` | `scripts/db/migrate.mts` only | Owns schema `app`, runs DDL, writes `schema_migrations` |
| `app_runtime` | The Next.js server | `SELECT/INSERT/UPDATE/DELETE` on `app` objects; no DDL; `NOBYPASSRLS`; not a superuser |

Implementation details:

- `docker/postgres/init/01-roles.sh` creates both roles on first volume
  initialisation. Passwords come from the container environment, never from
  source.
- The runner reads `MIGRATION_DATABASE_URL`; the application reads
  `DATABASE_URL`. They are separate variables and must use different roles.
- `ALTER DEFAULT PRIVILEGES` in migration `0001_baseline` grants future
  `app_migrator`-created tables and sequences to `app_runtime`.
- The public schema is owned by `app_migrator`, and `CREATE` is revoked from
  `PUBLIC`.
- TLS is required in deployed environments (`DB_SSL=true`,
  `sslmode=verify-full`, CA via `NODE_EXTRA_CA_CERTS`).

Verified locally: `app_runtime` receives `permission denied for schema app` when
attempting `CREATE TABLE`, and both roles report `rolsuper = false` and
`rolbypassrls = false`.

## Consequences

- Deployments must run migrations as a separate step with separate credentials.
- Local setup requires the init script to run before the first migration. If the
  Postgres volume is recreated, roles are recreated automatically.
- A future read-only analytics role must be added deliberately and reviewed; it
  must not reuse `app_runtime` if it needs cross-tenant access.
