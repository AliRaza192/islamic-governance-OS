# Milestone 2 — Tenancy & Identity: Database Schema Proposal

- **Status:** Proposed — awaiting review
- **Date:** 28 November 2026
- **Scope:** Design only. No migrations written or executed, no database objects changed.
- **Related:** `IMPLEMENTATION_PLAN.md`, `docs/adr/0001-multi-tenancy.md`, `docs/adr/0002-database-roles.md`

---

## 0. What was verified first

Read-only inspection of the running database, the migration runner, and the existing transaction helper.

| Check | Observed |
|---|---|
| PostgreSQL | 17.12; `gen_random_uuid()` available without extensions |
| `app_runtime` | `rolsuper=false`, `rolbypassrls=false`, `rolcreatedb=false`, `rolcreaterole=false`, `NOINHERIT` |
| Role memberships | None; `SET ROLE app_migrator` → `permission denied` |
| `app_runtime` DDL | No `CREATE` on database, `app`, or `public` |
| Ledger access | `has_table_privilege(...,'public.schema_migrations','SELECT') = false` |
| Ledger table | Owned by `app_migrator`, RLS disabled, no ACL (owner-only) |
| `row_security` | `on`; `app_runtime` can set it `off`, but on an RLS table that produces an error rather than a bypass |
| `search_path` | `"$user", public` (no `app`) |
| Database ACL | PUBLIC still has `TEMP` + `CONNECT` (`=Tc/postgres`); `app_runtime` inherits TEMP |
| Schema ACL | `app_runtime` has `USAGE` on both `app` and `public` |
| Default ACL | Future `app_migrator` tables automatically grant `INSERT/UPDATE/DELETE/SELECT` to `app_runtime` |
| `withTransaction()` | Sets `app.tenant_id` and `app.user_id` with `set_config(..., true)`; `userId` defaults to `''` |
| Transaction-local reset | Verified: after `COMMIT`, `current_setting('app.tenant_id', true)` is NULL again |
| Migration runner | SHA-256 checksums, advisory lock `720261127`, per-file transaction, drift abort |

Two facts directly shape the design:

1. **`app.user_id` can be `''`**, so any cast must use `nullif(..., '')` or it will raise `22P02`.
2. **`FORCE ROW LEVEL SECURITY` applies to the table owner too.** Because `app_migrator` owns the tables and is not `BYPASSRLS`, it needs an explicit permissive policy or the migration runner/seed will be locked out.

---

## 1. Scope

**In scope:** `tenants`, `app_users`, `tenant_memberships`, context helpers, RLS, grants, indexes, audit timestamps, isolation tests.

**Out of scope:** authentication, sessions, passwords, roles/permissions, invitations, audit log tables, business entities, banking workflows, seed data.

**Key modelling decision:** `app_users` is a **global identity**. A person may belong to more than one institution. Tenant-scoped membership is the link table. This avoids duplicating credentials per tenant and avoids "same email, different identity" ambiguity. If the business requires separate identities per tenant, this decision must be revisited before implementation.

---

## 2. ERD

```mermaid
erDiagram
    APP_USERS ||--o{ TENANT_MEMBERSHIPS : "member via"
    TENANTS   ||--o{ TENANT_MEMBERSHIPS : "has members"

    APP_USERS {
        uuid id PK
        text email UK
        text display_name
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
        uuid created_by
        uuid updated_by
    }

    TENANTS {
        uuid id PK
        text slug UK
        text name
        text name_ur
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
        uuid created_by
        uuid updated_by
    }

    TENANT_MEMBERSHIPS {
        uuid tenant_id PK
        uuid user_id PK
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
        uuid created_by
        uuid updated_by
    }
```

`tenant_memberships` has a composite primary key `(tenant_id, user_id)`. `created_by` / `updated_by` reference `app_users(id)` and are nullable for system-created rows.

---

## 3. Table design

### 3.1 `app.tenants`

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` | PK, `gen_random_uuid()` |
| `slug` | `text` | Stable URL identifier; lowercase; unique |
| `name` | `text` | English display/legal name |
| `name_ur` | `text` | Urdu display name; nullable initially |
| `is_active` | `boolean` | Deactivation instead of deletion |
| `created_at` / `updated_at` | `timestamptz` | UTC |
| `created_by` / `updated_by` | `uuid` | Nullable actor references |

Constraints: slug regex `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`, non-blank names, unique slug.

### 3.2 `app.app_users`

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` | PK |
| `email` | `text` | Globally unique, normalized lowercase |
| `display_name` | `text` | Not translated |
| `is_active` | `boolean` | Deactivate rather than delete |
| `created_at` / `updated_at` | `timestamptz` | UTC |
| `created_by` / `updated_by` | `uuid` | Self-referencing actor |

No password hash, MFA secret, or session table. Those belong to the authentication milestone and should live in a separate credential table, not in the identity row.

### 3.3 `app.tenant_memberships`

| Column | Type | Notes |
|---|---|---|
| `tenant_id` | `uuid` | PK part 1, FK → `tenants(id)` `ON DELETE RESTRICT` |
| `user_id` | `uuid` | PK part 2, FK → `app_users(id)` `ON DELETE RESTRICT` |
| `is_active` | `boolean` | Membership state, not an approval workflow |
| `created_at` / `updated_at` | `timestamptz` | UTC |
| `created_by` / `updated_by` | `uuid` | Nullable actor references |

Membership is **not authorization**. It records that a user belongs to a tenant. Roles and permissions are Milestone 3 and must not be inferred from membership.

### 3.4 Deliberately deferred

- `roles`, `permissions`, `role_assignments`
- `user_credentials`, `sessions`, `mfa`
- `audit_events`
- invitations, tenant settings, branches
- any banking/Shariah domain table

---

## 4. Composite keys and cross-tenant FK pattern

The membership table itself cannot cross tenants because `app_users` is global and `tenants` is the root. The important pattern is for **future tenant-owned tables**:

```sql
-- ILLUSTRATIVE ONLY — not part of 0002
CREATE TABLE app.<entity> (
  tenant_id uuid NOT NULL,
  id        uuid NOT NULL DEFAULT gen_random_uuid(),
  ...
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT <entity>_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES app.tenants(id)
);

CREATE TABLE app.<child> (
  tenant_id   uuid NOT NULL,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  <entity>_id uuid NOT NULL,
  ...
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT <child>_entity_fk
    FOREIGN KEY (tenant_id, <entity>_id)
    REFERENCES app.<entity> (tenant_id, id)
);
```

Rules for every future tenant-owned table:

1. `tenant_id` is part of the primary key: `PRIMARY KEY (tenant_id, id)`.
2. Every FK to another tenant-owned table is **composite** and includes `tenant_id`.
3. Every unique constraint is tenant-scoped: `UNIQUE (tenant_id, ...)`.
4. Never reference a tenant-owned row by `id` alone.
5. Every index used for tenant queries starts with `tenant_id`.

A single-column FK such as `REFERENCES app.<entity>(id)` is forbidden because it permits a row in tenant A to point at tenant B.

---

## 5. Context contract (`app.tenant_id`, `app.user_id`)

The existing helper is the basis:

```ts
await client.query("BEGIN");
await client.query(
  "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)",
  [context.tenantId, context.userId ?? ""],
);
```

Proposed database-side contract:

```sql
CREATE FUNCTION app.current_tenant_id()
RETURNS uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid;
$$;

CREATE FUNCTION app.current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid;
$$;

CREATE FUNCTION app.require_tenant_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant_id uuid := app.current_tenant_id();
BEGIN
  IF v_tenant_id IS NULL THEN
    RAISE EXCEPTION 'Tenant context is not set for this transaction'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN v_tenant_id;
END;
$$;
```

Why this shape:

- `current_setting(..., true)` returns NULL when unset instead of raising `42704`.
- `nullif(..., '')` handles the existing helper's `userId ?? ""`.
- `current_tenant_id()` is used for **reads**: missing context yields zero rows (fail closed, quiet).
- `require_tenant_id()` is used for **writes**: missing context raises immediately, so a misconfigured request cannot silently update zero rows.
- An invalid UUID raises `22P02`, which is correct: invalid context is a bug, not "no access".

### Safe behaviour when context is missing

| Operation | Result |
|---|---|
| `SELECT` tenant-owned rows | `0` rows (policy comparison with NULL is never true) |
| `UPDATE` tenant-owned rows | `P0001` from `require_tenant_id()` |
| `INSERT` / `DELETE` | Denied: no policy and no table privilege |
| `SELECT app.app_users` | `0` rows (no `app.user_id`) |
| Audit columns | `created_by` / `updated_by` remain NULL |

### Context validation gap

`withTransaction()` trusts the caller's `tenantId`. RLS enforces **which tenant the query is scoped to**, not **whether the user is entitled to that tenant**. That entitlement must come from a verified server-side session, never from a client-supplied header or body.

For the authentication milestone, the recommended replacement for direct `set_config` is a two-step helper:

```sql
-- Proposed for the auth milestone, not 0002.
-- Sets context first so RLS permits the membership check, then raises if the
-- user is not an active member. The exception aborts the transaction, and
-- SET LOCAL context is discarded on rollback.
CREATE FUNCTION app.set_request_context(p_tenant_id uuid, p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_tenant_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'Tenant and user context are required' USING ERRCODE = 'P0001';
  END IF;

  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('app.user_id', p_user_id::text, true);

  IF NOT EXISTS (
    SELECT 1
    FROM app.tenant_memberships m
    WHERE m.tenant_id = p_tenant_id
      AND m.user_id = p_user_id
      AND m.is_active
  ) THEN
    RAISE EXCEPTION 'User is not an active member of this tenant'
      USING ERRCODE = '42501';
  END IF;
END;
$$;
```

This works without `SECURITY DEFINER` because the context is set before the membership query, and the membership RLS policy then allows the current tenant's rows. Do not implement this until authentication exists.

---

## 6. RLS design

Every table gets:

```sql
ALTER TABLE app.<table> ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.<table> FORCE ROW LEVEL SECURITY;
```

`FORCE` is mandatory because `app_migrator` owns the tables. Without it, the owner silently bypasses every policy.

### 6.1 `app.tenants`

```sql
-- Owner must still be able to migrate and seed; FORCE makes the owner subject
-- to RLS, so it needs an explicit permissive policy.
CREATE POLICY tenants_migrator_all
  ON app.tenants
  FOR ALL
  TO app_migrator
  USING (true)
  WITH CHECK (true);

CREATE POLICY tenants_runtime_select_own
  ON app.tenants
  FOR SELECT
  TO app_runtime
  USING (id = (SELECT app.current_tenant_id()));

CREATE POLICY tenants_runtime_update_own
  ON app.tenants
  FOR UPDATE
  TO app_runtime
  USING (id = (SELECT app.require_tenant_id()))
  WITH CHECK (id = (SELECT app.require_tenant_id()));
```

The `WITH CHECK` also prevents changing `id` to another tenant's UUID.

### 6.2 `app.app_users`

```sql
CREATE POLICY app_users_migrator_all
  ON app.app_users
  FOR ALL
  TO app_migrator
  USING (true)
  WITH CHECK (true);

CREATE POLICY app_users_runtime_select_self
  ON app.app_users
  FOR SELECT
  TO app_runtime
  USING (id = (SELECT app.current_user_id()));
```

Self-only visibility is deliberate. A tenant-wide user directory requires an approved authorization model (who may list colleagues) and should be a dedicated, reviewed view or function, not a loosened base-table policy.

### 6.3 `app.tenant_memberships`

```sql
CREATE POLICY tenant_memberships_migrator_all
  ON app.tenant_memberships
  FOR ALL
  TO app_migrator
  USING (true)
  WITH CHECK (true);

CREATE POLICY tenant_memberships_runtime_select_tenant
  ON app.tenant_memberships
  FOR SELECT
  TO app_runtime
  USING (tenant_id = (SELECT app.current_tenant_id()));
```

No runtime `INSERT`/`UPDATE`/`DELETE` policies. Membership management needs an approved authorization model first.

### 6.4 Why `(SELECT app.current_tenant_id())`

Wrapping the stable function in a scalar subquery lets PostgreSQL evaluate it once per query (initplan) instead of once per row. It also keeps policy expressions simple and index-friendly.

### 6.5 `row_security = off`

`app_runtime` can execute `SET row_security = off`, but on a table with an applicable policy PostgreSQL raises an error rather than bypassing it. Only `BYPASSRLS` or a superuser can actually bypass. Verified both roles are `NOBYPASSRLS`.

### 6.6 Migrator policy caveat

`app_migrator` owns the tables, so it can run `ALTER TABLE ... NO FORCE ROW LEVEL SECURITY`. The policy is a guardrail, not a hard boundary against a compromised migrator credential. Keep migrator credentials out of the application and rotate them separately.

---

## 7. Permission matrix

| Object | `app_migrator` | `app_runtime` | `PUBLIC` |
|---|---|---|---|
| Database `CONNECT` | yes (explicit) | yes (explicit) | **yes today — revoke** |
| Database `CREATE` | yes | no | no |
| Database `TEMP` | no | **yes today via PUBLIC — revoke** | **yes today — revoke** |
| Schema `app` | owner: `USAGE`, `CREATE` | `USAGE` | none |
| Schema `public` | owner: `USAGE`, `CREATE` | `USAGE` today — **revoke** | none |
| `app.tenants` | all (owner) | `SELECT`, `UPDATE` (RLS) | none |
| `app.app_users` | all (owner) | `SELECT` self (RLS) | none |
| `app.tenant_memberships` | all (owner) | `SELECT` tenant (RLS) | none |
| `public.schema_migrations` | all (owner) | none | none |
| Context functions | `EXECUTE` (owner) | `EXECUTE` | none (revoke) |
| `app.stamp_row_audit()` | `EXECUTE` (owner) | `EXECUTE` | none (revoke) |

Planned grants:

```sql
REVOKE ALL ON app.app_users, app.tenants, app.tenant_memberships FROM app_runtime;
GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_runtime;
GRANT UPDATE ON app.tenants TO app_runtime;

REVOKE ALL ON FUNCTION app.current_tenant_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.current_user_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.require_tenant_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.stamp_row_audit() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  app.current_tenant_id(),
  app.current_user_id(),
  app.require_tenant_id(),
  app.stamp_row_audit()
TO app_runtime;

REVOKE USAGE ON SCHEMA public FROM app_runtime;

-- Stop auto-granting write privileges on future tables.
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  REVOKE INSERT, UPDATE, DELETE ON TABLES FROM app_runtime;
```

The last statement changes the 0001 default from "DML on every future table" to "SELECT only". Future migrations must grant writes explicitly per table. This is a deliberate least-privilege improvement.

---

## 8. Proposed SQL DDL

> Proposal only. Not executed. Intended to become `migrations/0002_tenancy_identity.up.sql`.

```sql
-- 0002_tenancy_identity
-- Global identities, tenant roots, and tenant-scoped membership.
-- No business-domain tables and no authentication credentials.

-- ---------------------------------------------------------------------------
-- 1. Context helpers
-- ---------------------------------------------------------------------------

CREATE FUNCTION app.current_tenant_id()
RETURNS uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid;
$$;

CREATE FUNCTION app.current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid;
$$;

CREATE FUNCTION app.require_tenant_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant_id uuid := app.current_tenant_id();
BEGIN
  IF v_tenant_id IS NULL THEN
    RAISE EXCEPTION 'Tenant context is not set for this transaction'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN v_tenant_id;
END;
$$;

CREATE FUNCTION app.stamp_row_audit()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := COALESCE(NEW.created_at, now());
    NEW.created_by := COALESCE(NEW.created_by, app.current_user_id());
  END IF;

  NEW.updated_at := now();
  NEW.updated_by := COALESCE(app.current_user_id(), NEW.updated_by);
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Tables
-- ---------------------------------------------------------------------------

CREATE TABLE app.app_users (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email        text        NOT NULL,
  display_name text        NOT NULL,
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,

  CONSTRAINT app_users_email_normalized
    CHECK (email = lower(btrim(email))),
  CONSTRAINT app_users_email_shape
    CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  CONSTRAINT app_users_display_name_not_blank
    CHECK (btrim(display_name) <> ''),
  CONSTRAINT app_users_created_by_fk
    FOREIGN KEY (created_by) REFERENCES app.app_users(id) ON DELETE RESTRICT,
  CONSTRAINT app_users_updated_by_fk
    FOREIGN KEY (updated_by) REFERENCES app.app_users(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX app_users_email_key ON app.app_users (email);

CREATE TABLE app.tenants (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  slug       text        NOT NULL,
  name       text        NOT NULL,
  name_ur    text,
  is_active  boolean     NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  updated_by uuid,

  CONSTRAINT tenants_slug_format
    CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'),
  CONSTRAINT tenants_name_not_blank
    CHECK (btrim(name) <> ''),
  CONSTRAINT tenants_name_ur_not_blank
    CHECK (name_ur IS NULL OR btrim(name_ur) <> ''),
  CONSTRAINT tenants_created_by_fk
    FOREIGN KEY (created_by) REFERENCES app.app_users(id) ON DELETE RESTRICT,
  CONSTRAINT tenants_updated_by_fk
    FOREIGN KEY (updated_by) REFERENCES app.app_users(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX tenants_slug_key ON app.tenants (slug);

CREATE TABLE app.tenant_memberships (
  tenant_id  uuid        NOT NULL,
  user_id    uuid        NOT NULL,
  is_active  boolean     NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  updated_by uuid,

  CONSTRAINT tenant_memberships_pkey
    PRIMARY KEY (tenant_id, user_id),
  CONSTRAINT tenant_memberships_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES app.tenants(id) ON DELETE RESTRICT,
  CONSTRAINT tenant_memberships_user_fk
    FOREIGN KEY (user_id) REFERENCES app.app_users(id) ON DELETE RESTRICT,
  CONSTRAINT tenant_memberships_created_by_fk
    FOREIGN KEY (created_by) REFERENCES app.app_users(id) ON DELETE RESTRICT,
  CONSTRAINT tenant_memberships_updated_by_fk
    FOREIGN KEY (updated_by) REFERENCES app.app_users(id) ON DELETE RESTRICT
);

CREATE INDEX tenant_memberships_user_id_idx
  ON app.tenant_memberships (user_id);

-- ---------------------------------------------------------------------------
-- 3. Audit triggers
-- ---------------------------------------------------------------------------

CREATE TRIGGER app_users_stamp_row_audit
  BEFORE INSERT OR UPDATE ON app.app_users
  FOR EACH ROW EXECUTE FUNCTION app.stamp_row_audit();

CREATE TRIGGER tenants_stamp_row_audit
  BEFORE INSERT OR UPDATE ON app.tenants
  FOR EACH ROW EXECUTE FUNCTION app.stamp_row_audit();

CREATE TRIGGER tenant_memberships_stamp_row_audit
  BEFORE INSERT OR UPDATE ON app.tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION app.stamp_row_audit();

-- ---------------------------------------------------------------------------
-- 4. Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE app.app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.app_users FORCE ROW LEVEL SECURITY;

CREATE POLICY app_users_migrator_all
  ON app.app_users FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY app_users_runtime_select_self
  ON app.app_users FOR SELECT TO app_runtime
  USING (id = (SELECT app.current_user_id()));

ALTER TABLE app.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenants FORCE ROW LEVEL SECURITY;

CREATE POLICY tenants_migrator_all
  ON app.tenants FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY tenants_runtime_select_own
  ON app.tenants FOR SELECT TO app_runtime
  USING (id = (SELECT app.current_tenant_id()));

CREATE POLICY tenants_runtime_update_own
  ON app.tenants FOR UPDATE TO app_runtime
  USING (id = (SELECT app.require_tenant_id()))
  WITH CHECK (id = (SELECT app.require_tenant_id()));

ALTER TABLE app.tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenant_memberships FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_memberships_migrator_all
  ON app.tenant_memberships FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY tenant_memberships_runtime_select_tenant
  ON app.tenant_memberships FOR SELECT TO app_runtime
  USING (tenant_id = (SELECT app.current_tenant_id()));

-- ---------------------------------------------------------------------------
-- 5. Privileges
-- ---------------------------------------------------------------------------

REVOKE ALL ON app.app_users, app.tenants, app.tenant_memberships FROM app_runtime;

GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_runtime;
GRANT UPDATE ON app.tenants TO app_runtime;

REVOKE ALL ON FUNCTION app.current_tenant_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.current_user_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.require_tenant_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.stamp_row_audit() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  app.current_tenant_id(),
  app.current_user_id(),
  app.require_tenant_id(),
  app.stamp_row_audit()
TO app_runtime;

REVOKE USAGE ON SCHEMA public FROM app_runtime;

ALTER DEFAULT PRIVILEGES IN SCHEMA app
  REVOKE INSERT, UPDATE, DELETE ON TABLES FROM app_runtime;

-- ---------------------------------------------------------------------------
-- 6. Documentation
-- ---------------------------------------------------------------------------

COMMENT ON TABLE app.tenants IS
  'Tenant root. One row per participating institution.';
COMMENT ON TABLE app.app_users IS
  'Global identity. Authorization is granted through tenant_memberships.';
COMMENT ON TABLE app.tenant_memberships IS
  'Tenant-scoped membership. Membership is not authorization.';
```

### Down migration (proposal)

```sql
-- 0002_tenancy_identity (down)
-- migrate:destructive

DROP TABLE IF EXISTS app.tenant_memberships;
DROP TABLE IF EXISTS app.tenants;
DROP TABLE IF EXISTS app.app_users;

DROP FUNCTION IF EXISTS app.stamp_row_audit();
DROP FUNCTION IF EXISTS app.require_tenant_id();
DROP FUNCTION IF EXISTS app.current_user_id();
DROP FUNCTION IF EXISTS app.current_tenant_id();

-- Restore the baseline defaults from 0001.
GRANT USAGE ON SCHEMA public TO app_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT INSERT, UPDATE, DELETE ON TABLES TO app_runtime;
```

---

## 9. Indexes and uniqueness

| Table | Index | Reason |
|---|---|---|
| `tenants` | `UNIQUE (slug)` | URL lookup and uniqueness |
| `app_users` | `UNIQUE (email)` | Login lookup and duplicate prevention |
| `tenant_memberships` | `PK (tenant_id, user_id)` | Tenant scan + duplicate prevention |
| `tenant_memberships` | `(user_id)` | "Which tenants does this user belong to?" and FK maintenance |
| Future tenant tables | `PK (tenant_id, id)` | RLS + composite FK target |
| Future tenant tables | `(tenant_id, <query columns>)` | Policy-filtered scans |

Deliberately avoided:

- No `citext` extension (requires superuser); lowercase + CHECK instead.
- No enums (migration friction); `boolean` + CHECK constraints.
- No partial index on `is_active` yet; add when a query proves it is needed.
- No index on `tenants(is_active)`; table is small.

---

## 10. Audit considerations

Included now:

- `created_at`, `updated_at` (`timestamptz`, UTC).
- `created_by`, `updated_by` (nullable actor references).
- Trigger stamps timestamps and actor from `app.current_user_id()`.
- `ON DELETE RESTRICT` on actor references and memberships, so audit metadata is not silently erased.

Not included, and why:

- No append-only audit table yet. That is Milestone 4 and needs its own design: `tenant_id`, actor, action, entity type/id, before/after JSONB, request id, `occurred_at`, no `UPDATE`/`DELETE` grants, optional hash chain.
- No soft-delete column. `is_active` handles deactivation; retention/erasure policy is a separate decision.
- No database-level guarantee that `created_by` is a member of the tenant. A composite FK to `tenant_memberships(tenant_id, user_id)` is possible but creates circular insert ordering and delete complexity. Recommend application-layer validation in the auth milestone, or a deferred constraint if regulators require it.

---

## 11. Migration sequence

Recommended: **one migration** for tables, RLS, and grants. Splitting tables and RLS into separate files creates a window where tables exist unprotected if a deploy stops midway.

`0002_tenancy_identity.up.sql`:

1. Create context and audit helper functions.
2. Create `app_users`, `tenants`, `tenant_memberships` (dependency order).
3. Create unique indexes and membership reverse index.
4. Create audit triggers.
5. Enable and force RLS.
6. Create migrator and runtime policies.
7. Revoke broad grants; grant the runtime minimum.
8. Harden defaults and revoke `public` schema usage.
9. Add table comments.

`0002_tenancy_identity.down.sql`:

1. Drop memberships, tenants, users (reverse dependency order).
2. Drop functions.
3. Restore baseline defaults and `public` usage.

Operational notes:

- Run as `app_migrator` through `npm run db:migrate`; the existing advisory lock and checksum verification apply unchanged.
- No runner change is required for this migration.
- Production requires a backup and a maintenance window; the down migration is destructive.
- Dev seed data is separate (`scripts/db/seed-dev.ts`), synthetic only, blocked in production.
- After applying, run the verification queries in section 12 before exposing any route.

Future sequence (not now): `0003` RBAC, `0004` audit events, `0005` documents.

---

## 12. Tests and acceptance criteria

### Test setup

- Dedicated test database, migrations applied by `app_migrator`.
- Fixtures created by `app_migrator`: tenant A, tenant B, user A (member of A), user B (member of B).
- Isolation assertions connect as `app_runtime` through `withTransaction()`.
- Never run isolation tests as `app_migrator` or `postgres`.

### Test cases

| # | Test | Expected |
|---|---|---|
| 1 | `pg_class` for all three tables | `relrowsecurity = true`, `relforcerowsecurity = true` |
| 2 | No tenant context: `SELECT app.tenants` | 0 rows |
| 3 | No tenant context: `UPDATE app.tenants` | Error `P0001` |
| 4 | No tenant context: `SELECT app.tenant_memberships` | 0 rows |
| 5 | No user context: `SELECT app.app_users` | 0 rows |
| 6 | Tenant A context: `SELECT app.tenants` | Only tenant A |
| 7 | Tenant A context: `SELECT app.tenant_memberships` | Only A's memberships |
| 8 | Tenant A context: `SELECT app.app_users` with user A | Only user A |
| 9 | Tenant A updates own tenant name | 1 row; `updated_at` changes; `updated_by = user A` |
| 10 | Tenant A updates tenant B's name | 0 rows; B unchanged |
| 11 | Tenant A changes its tenant `id` to B's id | 0 rows / policy violation; row unchanged |
| 12 | `app_runtime` inserts a tenant | `permission denied` |
| 13 | `app_runtime` deletes a tenant | `permission denied` |
| 14 | `app_runtime` inserts/updates/deletes a membership | `permission denied` |
| 15 | `app_runtime` reads `public.schema_migrations` | `permission denied` |
| 16 | `app_runtime` creates a table/schema | `permission denied` |
| 17 | `app_runtime` runs `SET ROLE app_migrator` | `permission denied` |
| 18 | Invalid tenant UUID in context | `22P02`; no rows returned |
| 19 | Duplicate membership insert (as migrator) | Unique/PK violation |
| 20 | Membership with nonexistent tenant/user (as migrator) | FK violation |
| 21 | Context leakage: A transaction, then B, then A on the same pool | Each sees only its own tenant; no residual setting after commit |
| 22 | `app_migrator` can read/write across tenants | Allowed (needed for migrations/seed) |
| 23 | Future composite-FK pattern (test-only temp tables) | Cross-tenant child insert raises FK violation |
| 24 | `row_security = off` as `app_runtime` on an RLS table | Error, not a bypass |

### Acceptance criteria

- All three tables have RLS enabled and forced.
- No `app_runtime` query can read or write another tenant's rows.
- Missing context fails closed for reads and loudly for writes.
- `app_runtime` cannot perform DDL, read the ledger, or assume the migrator role.
- `app_migrator` remains able to migrate and seed despite `FORCE`.
- Context does not leak across pooled connections.
- `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` remain clean.

---

## 13. Security gaps in the existing foundation

| # | Gap | Evidence | Mitigation |
|---|---|---|---|
| 1 | **No runtime role assertion** | `DATABASE_URL` could be misconfigured to `app_migrator` or `postgres`; nothing fails | On first connection, assert `current_user = 'app_runtime'`, `rolsuper = false`, `rolbypassrls = false`, `row_security = on`; fail startup |
| 2 | **Context is trusted, not validated** | `withTransaction` accepts any `tenantId` | Derive from verified session; validate active membership; never accept tenant id from the client; add `set_request_context()` in auth milestone |
| 3 | **Pool is exported** | `getPool()` is public; raw queries bypass tenant context | Narrow exports; make `withTransaction` the only tenant-data path; lint/review rule |
| 4 | **No nested-transaction guard** | Calling `withTransaction` inside another opens a second connection or errors | Assert not already in a transaction (AsyncLocalStorage); use savepoints if nesting is required |
| 5 | **`app.user_id = ''`** | Existing helper uses `userId ?? ""` | `nullif(..., '')` in all context functions; never cast directly |
| 6 | **PUBLIC has CONNECT/TEMP** | Database ACL `=Tc/postgres`; `has_database_privilege(...,'TEMP') = true` | Revoke from PUBLIC in init/admin; set `CONNECTION LIMIT` on `app_runtime` |
| 7 | **`app_runtime` has USAGE on `public`** | Schema ACL `app_runtime=U` | Revoke in 0002; all app objects live in `app` |
| 8 | **`search_path` excludes `app`** | `"$user", public` | Set `search_path = app, pg_catalog` via pool `options` or init; qualify all SQL |
| 9 | **Default privileges grant DML** | `pg_default_acl` shows `arwd` for `app_runtime` | Revoke I/U/D defaults; grant writes explicitly per table |
| 10 | **No immutable audit** | Only timestamps exist | Milestone 4: append-only audit table, no UPDATE/DELETE grants |
| 11 | **Global email uniqueness leaks existence** | Inviting an existing email reveals it | Generic responses; do not disclose account existence |
| 12 | **Migrator credentials are powerful** | Owner can `NO FORCE` RLS | Separate secret, rotation, no app use, restricted network |
| 13 | **Advisory lock waits indefinitely** | Runner has no `lock_timeout` | Add `SET lock_timeout` before the advisory lock |
| 14 | **TLS optional in dev** | `DB_SSL=false` | Enforce `DB_SSL=true` and `verify-full` in deployed environments |
| 15 | **No authentication** | By design | Do not expose routes publicly; auth is the next milestone |

Gaps 2, 5, 6, 7, 8, and 9 are directly relevant to this milestone. Gaps 1, 3, and 4 are small code changes to `src/db/*` that should be done **before** the first tenant table is used by any route.

---

## 14. Decisions needing confirmation

1. **Global identity vs tenant-scoped identity** — recommended: global `app_users` + membership. Confirm.
2. **Runtime write scope** — recommended: `SELECT` on all three tables and `UPDATE` only on `tenants`, so write isolation is testable without granting membership management before RBAC.
3. **User visibility** — recommended: self-only `app_users` visibility. A tenant-wide directory needs an approved authorization model.
4. **Delete semantics** — recommended: `ON DELETE RESTRICT` everywhere; deactivate instead of delete.
5. **Audit columns now** — recommended: nullable `created_by`/`updated_by` + trigger now; immutable audit log later.
6. **Membership validation** — recommended: defer the DB-level membership check to the authentication milestone, because it requires a real `user_id`.
7. **Single migration** — recommended: one `0002` migration containing tables + RLS + grants, to avoid an unprotected intermediate state.

No files or database objects were changed by the proposal itself. Implementation waits for review.
