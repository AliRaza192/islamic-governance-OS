# ADR 0001 — Multi-tenancy model

- **Status:** Accepted
- **Date:** 2026-11-27

## Context

The platform serves multiple Islamic banking institutions (tenants) from a
single deployment. Tenant isolation must be correct at the database layer, not
only in application code, because a single missed `WHERE` clause would expose
another institution's governance records.

Three options were considered:

1. Database per tenant.
2. Schema per tenant.
3. Shared schema with a `tenant_id` column.

## Decision

Use a **single database, single schema (`app`), shared tables with an explicit
`tenant_id`** on every tenant-owned table.

Isolation is enforced in two layers:

1. **Explicit predicates.** Every query in `src/modules/*/infrastructure`
   filters by `tenant_id`, and the value comes from an authenticated request
   context — never from client input.
2. **Row-level security (RLS).** Tenant tables enable `ROW LEVEL SECURITY` and
   `FORCE ROW LEVEL SECURITY`. Policies compare `tenant_id` with
   `current_setting('app.tenant_id', true)`, which `withTransaction()` sets with
   `set_config(..., true)` so the value is transaction-local.

The application connects as `app_runtime`, which is `NOBYPASSRLS` and does not
own the tables. Migrations run as `app_migrator`.

Tenant-owned tables must use composite keys that include `tenant_id`
(for example `PRIMARY KEY (tenant_id, id)`) and tenant-scoped unique
constraints, so cross-tenant references are impossible even without RLS.

## Consequences

- Cross-tenant reporting requires a deliberate, separately reviewed role or
  service; it must not be achievable through the normal runtime connection.
- Every new tenant table needs an RLS policy and an isolation test. This is part
  of the definition of done for schema changes.
- Background jobs and scripts must establish tenant context explicitly.
- Schema changes remain a single migration path, which is simpler to review and
  operate than schema-per-tenant fan-out.
- No tenant tables exist yet; this ADR constrains the first business migration.
