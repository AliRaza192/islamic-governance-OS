# Milestone 2 — Tenancy & Identity: Revised Proposal (v2)

- **Status:** Proposed — awaiting human review
- **Date:** 28 November 2026
- **Supersedes:** `docs/design/milestone-2-tenancy-identity.md` (v1)
- **Scope:** Design and documentation only. No migration files created or modified. No SQL executed. No database objects changed.
- **Approved architecture retained:** global `app_users`, `tenants`, `tenant_memberships`, shared schema with `tenant_id`, composite tenant keys for future tenant-owned tables, `FORCE ROW LEVEL SECURITY`, separate `app_migrator` / `app_runtime`, plain SQL migrations, no authentication and no business workflows.

---

## 0. Response to the review

| # | Review item | Where addressed | Change from v1 |
|---|---|---|---|
| 1 | GUC context is not authorization | §2, §5.3 | Explicit trust-boundary section; authorization chain documented; GUC described as scoping only |
| 2 | Remove broad `UPDATE` on `tenants` | §7.2, §7.4 | `app_runtime` is now **read-only on all three tables**; no `UPDATE` grant at all |
| 3 | RLS threat model | §9 | New full threat model with residual-risk statement |
| 4 | Membership visibility | §6.3, §13 | `tenant_memberships` is now **self-only**, not tenant-wide |
| 5 | Audit trigger spoofing | §8 | Caller-supplied audit values are now ignored; creation metadata immutable; column privileges exclude audit columns |
| 6 | Runtime pool hardening | §10, §7.3 | Role assertions, DB-level privilege hardening, import boundary, transaction-only data access |
| 7 | Additional tests | §13 | 38 test cases across 8 groups, including unauthorized context, enumeration, deactivation, audit immutability, cross-tenant |

Two substantive additions beyond the literal review:

- **Membership-aware RLS** (§6.1) so that an unauthorized tenant context returns zero rows instead of relying on the application to check membership.
- **No parameterized membership oracle** (§5.3) — the authorization helper takes no arguments by design.

---

## 1. Baseline verified (carried forward)

These facts were established by read-only inspection before this revision. No SQL was executed while preparing v2.

| Check | Observed |
|---|---|
| PostgreSQL | 17.12; `gen_random_uuid()` in `pg_catalog` |
| `app_runtime` | `rolsuper=false`, `rolbypassrls=false`, `rolcreatedb=false`, `rolcreaterole=false`, `rolinherit=false` |
| `app_migrator` | `rolsuper=false`, `rolbypassrls=false`, owns `public.schema_migrations` and schema `app` |
| Role memberships | None; `SET ROLE app_migrator` from `app_runtime` → `permission denied` |
| `app_runtime` DDL | No `CREATE` on database, `app`, or `public` |
| Ledger access | `has_table_privilege(app_runtime, 'public.schema_migrations', 'SELECT') = false` |
| `row_security` | `on`; `SET row_security = off` is permitted but errors on an RLS table rather than bypassing |
| `search_path` | `"$user", public` — no `app` |
| Database ACL | PUBLIC holds `TEMP` + `CONNECT`; `app_runtime` inherits `TEMP` |
| Schema ACL | `app_runtime` has `USAGE` on `app` **and** `public` |
| Default ACL | `app_migrator` in schema `app`: `app_runtime=arwd` on tables, `rU` on sequences |
| `withTransaction()` | `BEGIN` → `set_config('app.tenant_id', $1, true)`, `set_config('app.user_id', $2, true)` → work → `COMMIT`/`ROLLBACK` |
| `userId` default | `""` — any cast must use `nullif(..., '')` |
| Context reset | Verified NULL after `COMMIT` |
| Migration runner | SHA-256 checksums, advisory lock `720261127`, one transaction per file, drift abort, destructive marker |

Two consequences carried into v2:

1. `app.user_id` may be `''`; all context access uses `nullif(current_setting(..., true), '')`.
2. `FORCE ROW LEVEL SECURITY` binds `app_migrator` too, so each table needs an explicit permissive policy for the owner.

---

## 2. Trust model

### 2.1 The GUC is not authorization

`app.tenant_id` and `app.user_id` are **query-scoping hints**, not credentials.

- Any principal that can execute SQL on the connection can call `set_config('app.tenant_id', '<any-uuid>', true)`.
- RLS therefore answers *“which rows does this transaction claim to be about?”*, not *“is this caller entitled to them?”*.
- **No tenant identifier may ever be read from a request header, cookie, query string, or request body.** It must come from a server-verified session record and an active membership row.
- Until authentication exists (a later milestone), no HTTP route may read tenant tables at all. This milestone ships schema and policies, not endpoints.

### 2.2 Authorization chain (target state)

```
verified session cookie / token
        │  (server-side lookup, signature + expiry + revocation checked)
        ▼
server-side session record  ──►  user_id
        │
        │  active membership lookup (server-side, never client-supplied)
        ▼
tenant_id  ──►  withTransaction({ tenantId, userId })
        │
        ▼
set_config('app.tenant_id'/'app.user_id', ..., true)   ← scoping only
        │
        ▼
RLS: row.tenant_id = current_tenant_id()
     AND current_tenant_is_authorized()                 ← membership gate
```

In this milestone only the last two links exist. Links 1–3 are the authentication milestone. The schema is deliberately built so that adding them requires no policy rewrite.

### 2.3 Non-goals

Authentication, sessions, credentials, MFA, RBAC/permissions, invitations, audit-event storage, banking or Shariah domain entities, seed data, and any HTTP surface over these tables.

---

## 3. ERD

```mermaid
erDiagram
    APP_USERS ||--o{ TENANT_MEMBERSHIPS : "member via"
    TENANTS   ||--o{ TENANT_MEMBERSHIPS : "has members"
    APP_USERS ||--o{ TENANTS : "created_by / updated_by"
    APP_USERS ||--o{ APP_USERS : "created_by / updated_by"

    APP_USERS {
        uuid id PK
        text email UK "lowercased"
        text display_name
        boolean is_active
        timestamptz created_at "server-set"
        timestamptz updated_at "server-set"
        uuid created_by FK "immutable, nullable"
        uuid updated_by FK "server-set, nullable"
    }

    TENANTS {
        uuid id PK
        text slug UK "immutable by runtime"
        text name
        text name_ur "nullable"
        boolean is_active "runtime cannot change"
        timestamptz created_at "server-set"
        timestamptz updated_at "server-set"
        uuid created_by FK "immutable, nullable"
        uuid updated_by FK "server-set, nullable"
    }

    TENANT_MEMBERSHIPS {
        uuid tenant_id PK,FK
        uuid user_id PK,FK
        boolean is_active
        timestamptz created_at "server-set"
        timestamptz updated_at "server-set"
        uuid created_by FK "immutable, nullable"
        uuid updated_by FK "server-set, nullable"
    }
```

No new tables versus v1. The only structural change is that `is_active`, `slug`, and the audit columns are now explicitly out of reach for the runtime role.

---

## 4. Table design (v2 deltas)

| Table | v2 change |
|---|---|
| `app.tenants` | Runtime `UPDATE` removed entirely. `slug` and `is_active` are documented as institution-lifecycle fields, never runtime-writable. Added `CHECK (updated_at >= created_at)`. |
| `app.app_users` | Unchanged shape. Self-only read policy retained. |
| `app.tenant_memberships` | Read policy narrowed from tenant-wide to **self-only**. |
| All tables | Audit columns are server-controlled; caller-supplied values are ignored (§8). |

Column definitions, constraints, and index choices are otherwise as in v1 and are restated in §11.

---

## 5. Context contract

### 5.1 Helpers

```sql
app.current_tenant_id()            -- uuid or NULL; never raises
app.current_user_id()              -- uuid or NULL; never raises
app.require_tenant_id()            -- uuid or raises P0001; reserved for write paths
app.current_tenant_is_authorized() -- boolean; no arguments (see §5.3)
```

```sql
CREATE FUNCTION app.current_tenant_id()
RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid;
$$;
```

Rationale:

- `current_setting(..., true)` returns NULL when unset rather than raising `42704`.
- `nullif(..., '')` absorbs the existing `userId ?? ""` contract.
- An invalid UUID raises `22P02`. That is correct: malformed context is a bug, not “no access”.
- `search_path` is pinned so the function cannot resolve a hijacked `current_setting`.

### 5.2 Behaviour when context is missing or wrong

| Situation | Read | Write |
|---|---|---|
| No `app.tenant_id` | 0 rows (`NULL = anything` is never true) | `42501` (no write grant) |
| No `app.user_id` | 0 rows on `tenants` (membership gate false); 0 rows on `app_users`; self-only memberships return 0 rows | `42501` |
| Tenant set, user not an active member | 0 rows on `tenants` and future tenant tables | `42501` |
| Tenant set, user is a member | Own tenant’s rows | `42501` in this milestone |
| Invalid UUID text | `22P02` | `22P02` |
| Empty string | Treated as NULL | n/a |

“Fail closed on reads, fail loudly on writes” is implemented by two different mechanisms: the membership gate returns zero rows for reads, and the absence of write privileges raises `42501` for writes. `app.require_tenant_id()` is kept for the future write path so that a missing context raises `P0001` rather than silently updating zero rows.

### 5.3 Why the authorization helper takes no arguments

A helper such as `app.is_active_member(tenant_id, user_id)` would be a **membership oracle**: any caller with `EXECUTE` could probe arbitrary tenant/user pairs. Therefore the exposed function reads the current transaction context and takes no parameters:

```sql
CREATE FUNCTION app.current_tenant_is_authorized()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM app.tenant_memberships AS m
    WHERE m.tenant_id = app.current_tenant_id()
      AND m.user_id   = app.current_user_id()
      AND m.is_active
  );
$$;
```

Properties:

- Returns `false` when either GUC is unset, so it fails closed.
- `SECURITY DEFINER` is required: the policy on `tenant_memberships` must not recurse, and the function must read membership rows the runtime role cannot see.
- The owner is `app_migrator` (the migration role). Because `FORCE RLS` applies to the owner, the permissive `app_migrator` policy on `tenant_memberships` is **load-bearing** — removing it breaks this function. A test asserts the function still returns the correct value after migrations.
- Fixed `search_path`, no dynamic SQL, no arguments, single purpose, `REVOKE ALL ... FROM PUBLIC`.
- This is still only a *second gate*. It proves the claimed user is an active member of the claimed tenant; it does not prove the claim came from a verified session (§2.2).

An arbitrary-SQL attacker can still set both GUCs and call the function, which is exactly why §9 states that RLS is not a boundary against arbitrary SQL.

---

## 6. RLS policies (revised)

Every table: `ENABLE` **and** `FORCE` row level security.

### 6.1 `app.tenants`

```sql
ALTER TABLE app.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenants FORCE ROW LEVEL SECURITY;

CREATE POLICY tenants_migrator_all
  ON app.tenants
  FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY tenants_runtime_select_authorized
  ON app.tenants
  FOR SELECT TO app_runtime
  USING (
    id = (SELECT app.current_tenant_id())
    AND (SELECT app.current_tenant_is_authorized())
  );
```

- No `INSERT`, `UPDATE`, or `DELETE` policy for `app_runtime`. Even if a future migration accidentally grants `UPDATE`, the absence of an update policy denies it (and the privilege layer already denies it today).
- The membership gate means a valid-looking but unauthorized tenant context yields zero rows.
- `(SELECT ...)` wraps both calls so PostgreSQL evaluates each once per query (initplan) instead of once per row.

### 6.2 `app.app_users`

```sql
ALTER TABLE app.app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.app_users FORCE ROW LEVEL SECURITY;

CREATE POLICY app_users_migrator_all
  ON app.app_users
  FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY app_users_runtime_select_self
  ON app.app_users
  FOR SELECT TO app_runtime
  USING (id = (SELECT app.current_user_id()));
```

Self-only. A tenant-wide staff directory requires an approved authorization requirement (who may list colleagues, under what purpose, with what audit trail) and should ship as a reviewed view or function, not a loosened base-table policy.

### 6.3 `app.tenant_memberships` — self-only (changed)

```sql
ALTER TABLE app.tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenant_memberships FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_memberships_migrator_all
  ON app.tenant_memberships
  FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY tenant_memberships_runtime_select_self
  ON app.tenant_memberships
  FOR SELECT TO app_runtime
  USING (user_id = (SELECT app.current_user_id()));
```

Deliberate properties:

- A user sees **only their own membership rows**, never colleagues, never other tenants’ rosters.
- No tenant-context requirement. A future tenant picker needs “which tenants do I belong to?” before a tenant is chosen. This exposes only rows the user already owns.
- The policy cannot be used to enumerate memberships: a caller learns at most their own row count.
- No runtime `INSERT`/`UPDATE`/`DELETE` policy. Membership administration needs RBAC and an approval path, both out of scope.

### 6.4 Policies staged for future writes (not granted)

Kept as documentation of intent, inert in this milestone because no write privilege exists:

```sql
-- NOT part of 0002. Shown so the future migration does not have to redesign RLS.
CREATE POLICY tenants_runtime_update_profile
  ON app.tenants
  FOR UPDATE TO app_runtime
  USING (
    id = (SELECT app.current_tenant_id())
    AND (SELECT app.current_tenant_is_authorized())
  )
  WITH CHECK (
    id = (SELECT app.current_tenant_id())
    AND (SELECT app.current_tenant_is_authorized())
  );
```

When writes are eventually approved, the accompanying grant must be column-level and must exclude `id`, `slug`, `is_active`, `created_at`, `created_by`, `updated_at`, `updated_by`.

### 6.5 Evaluation notes

- `FORCE` is mandatory because `app_migrator` owns the tables.
- `app_runtime` may issue `SET row_security = off`, but on a table with an applicable policy PostgreSQL raises an error. Only `BYPASSRLS` or a superuser actually bypasses; both roles are `NOBYPASSRLS`.
- Policy expressions are not `SECURITY DEFINER`; they execute as the querying role, which is why `app_runtime` needs `EXECUTE` on the two context helpers and on `current_tenant_is_authorized()`.

---

## 7. Privilege model

### 7.1 Grants

```sql
GRANT USAGE ON SCHEMA app TO app_runtime;

REVOKE ALL ON app.app_users, app.tenants, app.tenant_memberships FROM app_runtime;

-- Read-only runtime. No INSERT, UPDATE, or DELETE anywhere in this milestone.
GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_runtime;

REVOKE ALL ON FUNCTION app.current_tenant_id()            FROM PUBLIC;
REVOKE ALL ON FUNCTION app.current_user_id()              FROM PUBLIC;
REVOKE ALL ON FUNCTION app.require_tenant_id()            FROM PUBLIC;
REVOKE ALL ON FUNCTION app.current_tenant_is_authorized() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.stamp_row_audit()              FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  app.current_tenant_id(),
  app.current_user_id(),
  app.require_tenant_id(),
  app.current_tenant_is_authorized()
TO app_runtime;

-- All app objects live in schema app; runtime does not need public.
REVOKE USAGE ON SCHEMA public FROM app_runtime;

-- 0001 auto-granted arwd on future tables. Remove that entirely.
ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE ALL ON TABLES FROM app_runtime;

-- Future functions must not be executable by PUBLIC by default.
ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
```

Notes:

- `app.stamp_row_audit()` is a trigger function and is **not** granted to `app_runtime`. `EXECUTE` is checked when `CREATE TRIGGER` runs, not when the trigger fires, and a direct call to a trigger function is rejected by the server (`0A000`). If a future write grant is added, the trigger path is covered by a test (§13, D-3).
- Revoking `ALL` on default table privileges (rather than only `INSERT/UPDATE/DELETE`) means every future table must be granted explicitly. This is intentional: a table that forgets RLS is then unreadable instead of silently readable.
- `app_migrator` keeps ownership privileges and its permissive policies; it is the migration and synthetic-seed role only.

### 7.2 Permission matrix

| Object | `app_migrator` | `app_runtime` | `PUBLIC` |
|---|---|---|---|
| Database `CONNECT` | yes (explicit) | yes (explicit) | yes today — **revoke** (§7.3) |
| Database `CREATE` | yes | no | no |
| Database `TEMP` | no | yes today via PUBLIC — **revoke** | yes today — **revoke** |
| Schema `app` | owner: `USAGE`, `CREATE` | `USAGE` | none |
| Schema `public` | owner: `USAGE`, `CREATE` | none (revoked) | none |
| `app.tenants` | all (owner) | `SELECT` (RLS + membership) | none |
| `app.app_users` | all (owner) | `SELECT` self only | none |
| `app.tenant_memberships` | all (owner) | `SELECT` self only | none |
| `app.tenants` INSERT/UPDATE/DELETE | yes | **no** | no |
| `app.app_users` INSERT/UPDATE/DELETE | yes | **no** | no |
| `app.tenant_memberships` INSERT/UPDATE/DELETE | yes | **no** | no |
| `app.current_tenant_id()` | owner | `EXECUTE` | none |
| `app.current_user_id()` | owner | `EXECUTE` | none |
| `app.require_tenant_id()` | owner | `EXECUTE` | none |
| `app.current_tenant_is_authorized()` | owner | `EXECUTE` | none |
| `app.stamp_row_audit()` | owner | none | none |
| `public.schema_migrations` | all (owner) | none | none |
| `SET ROLE app_migrator` | n/a | denied | denied |

### 7.3 Database-level hardening (admin, not a migration)

`app_migrator` is not the database owner, so these must run as `postgres` — either in the Docker init script for new volumes or as a documented one-off for existing clusters. They are **not** executed by this proposal.

```sql
-- Run as postgres, once per environment.
REVOKE TEMP   ON DATABASE islamic_governance_os FROM PUBLIC;
REVOKE CONNECT ON DATABASE islamic_governance_os FROM PUBLIC;
-- app_runtime and app_migrator already hold explicit CONNECT.

ALTER ROLE app_runtime CONNECTION LIMIT 20;
ALTER ROLE app_runtime SET search_path = pg_catalog;
ALTER ROLE app_runtime SET statement_timeout = '15s';
ALTER ROLE app_runtime SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE app_runtime SET lock_timeout = '5s';
ALTER ROLE app_runtime SET row_security = on;
```

Caveat: init scripts only run on a fresh volume. An existing dev database needs the statements applied manually, which is a **separate approval item** (§15, decision 8).

Optional belt-and-braces for this milestone, since the runtime role has no write grants:

```sql
ALTER ROLE app_runtime SET default_transaction_read_only = on;
```

This would have to be lifted when the first legitimate runtime write ships. Recommend it now, and treat lifting it as a reviewed change.

### 7.4 Why no runtime writes, and why not column-level now

`UPDATE` on `app.tenants` is removed rather than narrowed.

- There is no approved requirement for a tenant administrator editing institution profile data in this milestone.
- `slug` is an external identifier; changing it can break links, integrations, and audit correlation.
- `is_active = false` is an institution-lifecycle action (suspension/offboarding) that must be privileged, authorized, and audited. It must never be reachable by an ordinary runtime user.
- Column-level grants (`GRANT UPDATE (name, name_ur)`) were considered and rejected for now: even those change an institution’s legal display name, and there is no authorization model yet to decide who may do it.

Future allow-list, when a reviewed requirement exists: `name`, `name_ur` only. Never `id`, `slug`, `is_active`, `created_at`, `created_by`, `updated_at`, `updated_by`. The audit trigger (§8) remains the second line of defence.

---

## 8. Audit metadata

### 8.1 The spoofing problem in v1

v1’s trigger used `COALESCE(NEW.created_at, now())` and `COALESCE(NEW.created_by, app.current_user_id())`. A caller could therefore:

- backdate `created_at`,
- attribute `created_by` to another user,
- set `updated_by` to an arbitrary value when no user context existed,
- and the `UPDATE` path preferred `NEW.updated_by` over the context.

### 8.2 Revised trigger semantics

```sql
CREATE FUNCTION app.stamp_row_audit()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
    NEW.created_by := app.current_user_id();
    NEW.updated_at := now();
    NEW.updated_by := app.current_user_id();
    RETURN NEW;
  END IF;

  -- UPDATE: creation metadata is immutable, update metadata is server-set.
  NEW.created_at := OLD.created_at;
  NEW.created_by := OLD.created_by;
  NEW.updated_at := now();
  NEW.updated_by := COALESCE(app.current_user_id(), OLD.updated_by);

  RETURN NEW;
END;
$$;
```

Guarantees:

| Column | INSERT | UPDATE |
|---|---|---|
| `created_at` | always `now()`, caller value discarded | always `OLD.created_at` |
| `created_by` | always context (NULL for system/seed) | always `OLD.created_by` |
| `updated_at` | always `now()` | always `now()` |
| `updated_by` | always context | context, else previous value |

- Caller-supplied audit values are **silently normalised**, not rejected. Rationale: a rejected statement is easy to misdiagnose and encourages callers to bypass the trigger; silent normalisation plus column privileges is harder to get wrong. The test suite asserts the stored values.
- `now()` is the transaction timestamp, so all rows written in one transaction share a timestamp. `CHECK (updated_at >= created_at)` therefore holds even for insert-then-update in the same transaction.
- Seed scripts running as `app_migrator` with no user context produce `created_by = NULL`, which is the honest representation of “system”.

### 8.3 Column-level privilege as the primary control

The trigger is a safety net. The primary control is that audit columns are never granted:

```sql
-- Pattern for any future write grant:
GRANT UPDATE (name, name_ur) ON app.tenants TO app_runtime;
-- Never include: id, slug, is_active, created_at, created_by, updated_at, updated_by.
```

Today the runtime role has no `UPDATE` at all, so `has_column_privilege('app_runtime', 'app.tenants', 'created_at', 'UPDATE')` is `false`, as is every other write column privilege. This is asserted in the tests.

### 8.4 What is still deferred

No append-only audit-event table. That is a later milestone and needs its own design (actor, action, entity, before/after, request id, retention, optional hash chain). Row-level `created_*`/`updated_*` are **not** a substitute for it.

---

## 9. Threat model

### 9.1 Assets and trust boundaries

| Asset | Why it matters |
|---|---|
| Tenant governance records (future) | Cross-tenant disclosure is a regulatory and contractual failure |
| Institution identity (`slug`, `is_active`) | Wrong changes misroute users or silently suspend an institution |
| Membership graph | Reveals staff and tenant relationships |
| Audit metadata | Needed for attribution and dispute resolution |
| Migrator credential | Full schema and data control |

Boundaries:

1. Browser ↔ Next.js server (untrusted input; no tenant identifiers accepted)
2. Next.js server ↔ PostgreSQL as `app_runtime` (semi-trusted; can execute arbitrary SQL on its connection)
3. Migration tooling ↔ PostgreSQL as `app_migrator` (highly trusted, never in the app runtime)
4. PostgreSQL process ↔ storage/backups (out of scope here)

### 9.2 Threats and controls

| # | Threat | RLS helps? | Controls | Residual risk |
|---|---|---|---|---|
| T1 | Application query forgets `WHERE tenant_id = ...` | **Yes** — policy filters rows | RLS + mandatory transaction helper + review | Low |
| T2 | SQL injection / arbitrary SQL on the runtime connection | **No** — attacker can set the GUC | Parameterised queries only, no string-concatenated SQL, no dynamic SQL, code review, least privilege | Medium — accepted, see §9.3 |
| T3 | Compromised `app_runtime` credential | **No** | Read-only grants, `NOBYPASSRLS`, connection limit, network allow-list, TLS, rotation, anomaly monitoring | Medium |
| T4 | Compromised `app_migrator` credential | **No** | Separate secret, never in app runtime, rotation, restricted network, break-glass procedure | High impact, low likelihood |
| T5 | Tenant context leaks across pooled connections | Yes, if context is transaction-local | `set_config(..., true)` + `COMMIT`/`ROLLBACK`; test F-1 | Low |
| T6 | Missing context silently returns another tenant’s data | Yes | Missing context → 0 rows (reads) / `42501` (writes) | Low |
| T7 | Invalid context value | Yes | `nullif(..., '')` + `22P02`; app-side UUID validation | Low |
| T8 | Cross-tenant foreign key | No | Composite `(tenant_id, id)` keys and composite FKs (§11 note) | Low |
| T9 | Membership enumeration | Partly | Self-only membership policy; no tenant-wide directory | Low |
| T10 | Runtime deactivates an institution or changes its slug | No | No `UPDATE` grant at all; documented future allow-list | Low |
| T11 | Caller spoofs audit metadata | No | Trigger overwrites caller values; audit columns never granted | Low |
| T12 | `SECURITY DEFINER` helper abused | n/a | Fixed `search_path`, no arguments, single purpose, `REVOKE ... FROM PUBLIC`, owner is `NOBYPASSRLS` | Low–Medium |
| T13 | `SET row_security = off` | n/a | Errors on RLS tables; no `BYPASSRLS`; no superuser | Low |
| T14 | `search_path` hijack | n/a | `search_path = pg_catalog` at role and pool level; all SQL schema-qualified | Low |
| T15 | Runtime reads the migration ledger | n/a | No grant; `USAGE` on `public` revoked | Low |
| T16 | TLS downgrade / MITM | n/a | `DB_SSL=true` with `rejectUnauthorized` in deployed environments | Medium if misconfigured |
| T17 | Long transaction or lock pile-up | n/a | `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`, connection limit | Low |
| T18 | Sensitive identifiers in logs | n/a | Log errors, not row data; no email or tenant names in logs | Low |

### 9.3 Residual-risk statement (explicit)

> GUC-based RLS is a **containment control for accidental cross-tenant leakage**. It protects against missing predicates, wrong joins, refactors that drop a filter, and copy-pasted queries. It does **not** independently protect against a principal that can execute arbitrary SQL on the runtime connection, because such a principal can set the GUCs to any value. It is also not a defence against a compromised migrator credential.

Accepted because:

- The runtime role is read-only in this milestone.
- The application uses parameterised queries exclusively and builds no SQL from user input.
- The runtime credential is separate from the migrator credential and has no `BYPASSRLS`.

Compensating controls required before any tenant data is exposed over HTTP:

1. Verified server-side session supplies both identifiers; never the client.
2. Input validation at the boundary; no raw SQL construction.
3. Query logging and alerting on cross-tenant access patterns.
4. Credential rotation and network restriction.

Future hardening options, not now: per-tenant database roles; tenant identity carried in a signed token validated inside a definer function; separate databases for the highest-assurance tenants.

---

## 10. Runtime pool and data-access rules

### 10.1 Runtime role assertions (new)

The pool must refuse to serve queries if the connection is not the expected, unprivileged role.

Proposed `src/db/pool.ts` addition (sketch only — not applied):

```ts
const EXPECTED_ROLE = "app_runtime";

type RuntimeIdentity = {
  current_user: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  row_security: string;
  can_create_in_db: boolean;
  can_read_ledger: boolean;
};

async function verifyRuntimeIdentity(pool: Pool): Promise<void> {
  const { rows } = await pool.query<RuntimeIdentity>(`
    SELECT current_user,
           r.rolsuper,
           r.rolbypassrls,
           current_setting('row_security') AS row_security,
           has_database_privilege(current_database(), 'CREATE') AS can_create_in_db,
           CASE WHEN to_regclass('public.schema_migrations') IS NULL THEN false
                ELSE has_table_privilege('public.schema_migrations', 'SELECT')
           END AS can_read_ledger
      FROM pg_roles r
     WHERE r.rolname = current_user
  `);

  const identity = rows[0];
  if (!identity) throw new Error("[db] unable to determine connection role");

  const problems: string[] = [];
  if (identity.current_user !== EXPECTED_ROLE) {
    problems.push(`connected as "${identity.current_user}", expected "${EXPECTED_ROLE}"`);
  }
  if (identity.rolsuper) problems.push("role is SUPERUSER");
  if (identity.rolbypassrls) problems.push("role has BYPASSRLS");
  if (identity.row_security !== "on") problems.push("row_security is not on");
  if (identity.can_create_in_db) problems.push("role can create objects in the database");
  if (identity.can_read_ledger) problems.push("role can read the migration ledger");

  if (problems.length > 0) {
    throw new Error(`[db] unsafe runtime connection: ${problems.join("; ")}`);
  }
}

let runtimeVerified: Promise<void> | undefined;

export function assertRuntimeRole(): Promise<void> {
  runtimeVerified ??= verifyRuntimeIdentity(getPool()).catch((error: unknown) => {
    runtimeVerified = undefined;
    throw error;
  });
  return runtimeVerified;
}
```

Call sites:

- `withTransaction()` awaits `assertRuntimeRole()` before checking out a client.
- The health route awaits it before `SELECT 1`, and reports `database: "misconfigured"` rather than `ok` when it fails.
- Assertion is memoised per process; a failure is not cached, so a fixed configuration recovers on the next call.

### 10.2 Pool configuration

Add to the existing `PoolConfig`:

```ts
options: "-c search_path=pg_catalog",
```

so unqualified identifiers cannot resolve into `public` or a user schema. All application SQL is schema-qualified.

Keep the existing `statement_timeout`, `query_timeout`, and `connectionTimeoutMillis`. Add:

- `idle_in_transaction_session_timeout` at role level (§7.3), which is stronger than per-query because it also covers abandoned transactions.

### 10.3 Import boundary (new rule)

- `src/db/pool.ts` is internal. `getPool()` is not exported from the public DB module.
- `src/db/index.ts` exports only: `withTransaction`, `assertRuntimeRole`, `pingDatabase`, `closePool`.
- ESLint `no-restricted-imports` blocks direct imports of `@/db/pool` and `**/db/pool`, with overrides for `src/db/**` and the health route.
- **Rule:** tenant data access must go through `withTransaction()`. There is no supported way to run a tenant query on a bare pool client.

### 10.4 Transaction helper changes

Proposed `src/db/tx.ts` changes (sketch only — not applied):

```ts
const tenantContext = new AsyncLocalStorage<{ tenantId: string }>();

export async function withTransaction<T>(
  context: TenantContext,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  // Reject malformed identifiers before they reach PostgreSQL.
  const tenantId = tenantIdSchema.parse(context.tenantId); // z.string().uuid()
  const userId = context.userId ? userIdSchema.parse(context.userId) : undefined;

  // Prevent accidental nesting on a second connection.
  if (tenantContext.getStore()) {
    throw new Error("withTransaction() must not be nested");
  }

  await assertRuntimeRole();
  const client = await getPool().connect();

  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)",
      [tenantId, userId ?? ""],
    );

    return await tenantContext.run({ tenantId }, async () => {
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
```

Notes:

- `SET LOCAL` semantics are already correct; no change needed to the SQL.
- `AsyncLocalStorage` is a guard against a second connection being opened inside a unit of work, not a transaction propagation mechanism.
- The `COMMIT` is inside the `run()` callback so the context is still available to any query the callback issues; it is discarded on return.
- If nested transactions are needed later, use savepoints explicitly rather than allowing implicit nesting.

---

## 11. Revised SQL DDL (proposal only)

> Intended to become `migrations/0002_tenancy_identity.up.sql`. **Not created. Not executed.**

```sql
-- 0002_tenancy_identity
-- Global identities, tenant roots, tenant-scoped membership.
-- No authentication credentials, no business-domain tables.

-- ---------------------------------------------------------------------------
-- 1. Context helpers
-- ---------------------------------------------------------------------------

CREATE FUNCTION app.current_tenant_id()
RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid;
$$;

CREATE FUNCTION app.current_user_id()
RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid;
$$;

CREATE FUNCTION app.require_tenant_id()
RETURNS uuid
LANGUAGE plpgsql STABLE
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

-- No-argument by design: a parameterised version would be a membership oracle.
CREATE FUNCTION app.current_tenant_is_authorized()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM app.tenant_memberships AS m
    WHERE m.tenant_id = app.current_tenant_id()
      AND m.user_id   = app.current_user_id()
      AND m.is_active
  );
$$;

CREATE FUNCTION app.stamp_row_audit()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
    NEW.created_by := app.current_user_id();
    NEW.updated_at := now();
    NEW.updated_by := app.current_user_id();
    RETURN NEW;
  END IF;

  NEW.created_at := OLD.created_at;
  NEW.created_by := OLD.created_by;
  NEW.updated_at := now();
  NEW.updated_by := COALESCE(app.current_user_id(), OLD.updated_by);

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
  CONSTRAINT app_users_updated_after_created
    CHECK (updated_at >= created_at),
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
  CONSTRAINT tenants_updated_after_created
    CHECK (updated_at >= created_at),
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
  CONSTRAINT tenant_memberships_updated_after_created
    CHECK (updated_at >= created_at),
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

CREATE POLICY tenants_runtime_select_authorized
  ON app.tenants FOR SELECT TO app_runtime
  USING (
    id = (SELECT app.current_tenant_id())
    AND (SELECT app.current_tenant_is_authorized())
  );

ALTER TABLE app.tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenant_memberships FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_memberships_migrator_all
  ON app.tenant_memberships FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY tenant_memberships_runtime_select_self
  ON app.tenant_memberships FOR SELECT TO app_runtime
  USING (user_id = (SELECT app.current_user_id()));

-- ---------------------------------------------------------------------------
-- 5. Privileges
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO app_runtime;

REVOKE ALL ON app.app_users, app.tenants, app.tenant_memberships FROM app_runtime;

GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_runtime;

REVOKE ALL ON FUNCTION app.current_tenant_id()            FROM PUBLIC;
REVOKE ALL ON FUNCTION app.current_user_id()              FROM PUBLIC;
REVOKE ALL ON FUNCTION app.require_tenant_id()            FROM PUBLIC;
REVOKE ALL ON FUNCTION app.current_tenant_is_authorized() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.stamp_row_audit()              FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  app.current_tenant_id(),
  app.current_user_id(),
  app.require_tenant_id(),
  app.current_tenant_is_authorized()
TO app_runtime;

REVOKE USAGE ON SCHEMA public FROM app_runtime;

ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE ALL ON TABLES FROM app_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 6. Documentation
-- ---------------------------------------------------------------------------

COMMENT ON TABLE app.tenants IS
  'Tenant root. One row per participating institution. Runtime is read-only.';
COMMENT ON TABLE app.app_users IS
  'Global identity. Authorization comes from tenant_memberships plus a verified session.';
COMMENT ON TABLE app.tenant_memberships IS
  'Tenant-scoped membership. Membership is not authorization on its own.';

COMMENT ON COLUMN app.tenants.slug IS
  'External identifier. Immutable by runtime; change requires a privileged admin path.';
COMMENT ON COLUMN app.tenants.is_active IS
  'Institution lifecycle flag. Never writable by the runtime role.';
COMMENT ON COLUMN app.tenants.created_at IS 'Server-set, immutable after insert.';
COMMENT ON COLUMN app.tenants.created_by IS 'Server-set, immutable after insert. NULL = system.';
COMMENT ON COLUMN app.tenants.updated_at IS 'Server-set on every update.';
COMMENT ON COLUMN app.tenants.updated_by IS 'Server-set from app.user_id, else previous value.';

COMMENT ON FUNCTION app.current_tenant_is_authorized() IS
  'True only when the transaction context names an active membership. No arguments, to avoid a membership oracle.';
```

### Down migration (proposal)

```sql
-- 0002_tenancy_identity (down)
-- migrate:destructive

DROP TABLE IF EXISTS app.tenant_memberships;
DROP TABLE IF EXISTS app.tenants;
DROP TABLE IF EXISTS app.app_users;

DROP FUNCTION IF EXISTS app.stamp_row_audit();
DROP FUNCTION IF EXISTS app.current_tenant_is_authorized();
DROP FUNCTION IF EXISTS app.require_tenant_id();
DROP FUNCTION IF EXISTS app.current_user_id();
DROP FUNCTION IF EXISTS app.current_tenant_id();

-- Restore 0001 defaults.
GRANT USAGE ON SCHEMA public TO app_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT INSERT, UPDATE, DELETE ON TABLES TO app_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
```

### Composite-key pattern for future tenant-owned tables (unchanged, restated)

```sql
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

Every future tenant table also gets:

```sql
CREATE POLICY <table>_runtime_select_authorized
  ON app.<table> FOR SELECT TO app_runtime
  USING (
    tenant_id = (SELECT app.current_tenant_id())
    AND (SELECT app.current_tenant_is_authorized())
  );
```

---

## 12. Migration sequence and rollout

One migration: `0002_tenancy_identity`. Splitting tables from RLS would create a window in which tables exist unprotected if a deploy stops midway.

Order inside the up file:

1. Context and audit helpers.
2. `app_users`, `tenants`, `tenant_memberships`.
3. Unique and reverse indexes.
4. Audit triggers.
5. `ENABLE` + `FORCE` RLS.
6. Migrator and runtime policies.
7. Revoke broad grants; grant the read-only minimum.
8. Default-privilege hardening; revoke `public` usage.
9. Comments.

Order inside the down file:

1. Drop tables (reverse dependency).
2. Drop functions.
3. Restore 0001 defaults.

Operational notes:

- Apply as `app_migrator` via `npm run db:migrate`; advisory lock and checksum verification apply unchanged. No runner change is required.
- Down is destructive; production requires backup and a maintenance window.
- Admin hardening (§7.3) is a separate, explicitly approved step, not part of the migration.
- Synthetic seed data remains a separate script, migrator-only, blocked in production.
- No HTTP route may query these tables until authentication exists.

---

## 13. Tests and acceptance criteria

### Harness

- Dedicated test database; migrations applied as `app_migrator`.
- Fixtures inserted as `app_migrator`: tenants A and B; users A (member of A), B (member of A), C (member of B only).
- Isolation assertions run as `app_runtime` through `withTransaction()`.
- Privilege assertions use `has_table_privilege` / `has_column_privilege` / `has_function_privilege`.
- Never run isolation assertions as `app_migrator` or `postgres`.

### A. Schema and RLS invariants

| # | Test | Expected |
|---|---|---|
| A-1 | `pg_class` for all three tables | `relrowsecurity = true` and `relforcerowsecurity = true` |
| A-2 | Policies per table | `app_users` 2, `tenants` 2, `tenant_memberships` 2 |
| A-3 | Runtime has no `INSERT`/`UPDATE`/`DELETE` on any of the three tables | all `false` |
| A-4 | Runtime has no column-level write privilege on audit columns | all `false` |
| A-5 | Runtime has `EXECUTE` on the four context helpers and **not** on `stamp_row_audit` | as stated |
| A-6 | `PUBLIC` has no `EXECUTE` on any app function | all `false` |
| A-7 | `current_tenant_is_authorized()` works after migration (owner policy present) | returns `true` for A/A |

### B. Read isolation and authorization

| # | Test | Expected |
|---|---|---|
| B-1 | No context: `SELECT app.tenants` | 0 rows |
| B-2 | No context: `SELECT app.tenant_memberships` | 0 rows |
| B-3 | No context: `SELECT app.app_users` | 0 rows |
| B-4 | Context A + user A: `SELECT app.tenants` | exactly tenant A |
| B-5 | Context A + user A: tenant B id is not returned | 0 rows for B’s id |
| B-6 | Context B + user C: `SELECT app.tenants` | exactly tenant B |
| B-7 | **Unauthorized context**: tenant A + user C (C is not a member of A) | 0 rows |
| B-8 | **Unauthorized context**: tenant B + user A (A is not a member of B) | 0 rows |
| B-9 | Context A + user A: `SELECT app.app_users` | only user A |
| B-10 | Context A + user A: `SELECT app.app_users` cannot see user B | user B absent |
| B-11 | Context A + user A: `SELECT app.tenant_memberships` | only A’s own row |
| B-12 | **Enumeration**: context A + user A cannot see user B’s membership in tenant A | user B absent |
| B-13 | Context A + user A: membership rows for tenant B | 0 rows |
| B-14 | Invalid UUID in context | `22P02`, no rows |
| B-15 | Empty-string context | treated as NULL, 0 rows |

### C. Write denial (privilege layer)

| # | Test | Expected |
|---|---|---|
| C-1 | Runtime `INSERT` into `tenants` | `42501` |
| C-2 | Runtime `UPDATE app.tenants SET name = ...` | `42501` |
| C-3 | **Deactivation**: runtime `UPDATE app.tenants SET is_active = false` | `42501` |
| C-4 | **Slug change**: runtime `UPDATE app.tenants SET slug = ...` | `42501` |
| C-5 | Runtime `DELETE` from `tenants` | `42501` |
| C-6 | Runtime `INSERT`/`UPDATE`/`DELETE` on `app_users` | `42501` |
| C-7 | Runtime `INSERT`/`UPDATE`/`DELETE` on `tenant_memberships` | `42501` |
| C-8 | Runtime creates a table or schema | `42501` |
| C-9 | Runtime reads `public.schema_migrations` | `42501` |
| C-10 | Runtime runs `SET ROLE app_migrator` | `42501` |
| C-11 | Runtime calls `SET row_security = off` then reads `tenants` | error, not a bypass |
| C-12 | `SET search_path` is `pg_catalog` on the runtime connection | `pg_catalog` |

### D. Audit metadata

| # | Test | Expected |
|---|---|---|
| D-1 | As migrator: `INSERT` with spoofed `created_at = '2000-01-01'`, `created_by = <other user>` | stored `created_at` is `now()`, `created_by` is the context user or NULL |
| D-2 | As migrator: `UPDATE` setting `created_at`/`created_by` to spoofed values | unchanged from the original row |
| D-3 | As migrator: `UPDATE` with no user context | `updated_at` advances, `updated_by` keeps its previous value |
| D-4 | As migrator: `UPDATE` with user context | `updated_at` advances, `updated_by` = context user |
| D-5 | Insert then update in one transaction | `updated_at >= created_at` holds |
| D-6 | Runtime attempts `UPDATE app.tenants SET created_at = ...` | `42501` (privilege, not trigger) |
| D-7 | Trigger function is not directly callable | `0A000` |

### E. Cross-tenant integrity

| # | Test | Expected |
|---|---|---|
| E-1 | As migrator: membership referencing a nonexistent tenant | FK violation |
| E-2 | As migrator: duplicate `(tenant_id, user_id)` | PK violation |
| E-3 | As migrator: delete a tenant that has memberships | `ON DELETE RESTRICT` violation |
| E-4 | Test-only temp tables using the composite pattern: child row in tenant A referencing parent in tenant B | FK violation |
| E-5 | Test-only temp table: `SELECT` under context A returns only A rows | as stated |

### F. Context lifecycle

| # | Test | Expected |
|---|---|---|
| F-1 | Transaction A, then B, then A on the same pool | each sees only its own tenant; no residual setting |
| F-2 | After `COMMIT`, `current_setting('app.tenant_id', true)` | NULL |
| F-3 | After `ROLLBACK`, context | NULL |
| F-4 | Nested `withTransaction()` | throws before opening a second connection |
| F-5 | Invalid UUID passed to `withTransaction()` | rejected by validation, no SQL sent |

### G. Runtime pool assertions

| # | Test | Expected |
|---|---|---|
| G-1 | Pool created with `DATABASE_URL` for `app_migrator` | startup assertion throws, naming the role mismatch |
| G-2 | Pool created with a superuser URL | throws (“SUPERUSER”) |
| G-3 | Correct runtime URL | assertion passes once; memoised |
| G-4 | Health route under a misconfigured URL | non-`ok` status, no `SELECT 1` data leak |

### H. Regression

| # | Test | Expected |
|---|---|---|
| H-1 | `npm run lint` | clean |
| H-2 | `npm run typecheck` | clean |
| H-3 | `npm test` | all pass, including existing 8 |
| H-4 | `npm run build` | success |
| H-5 | Migration up → down → up | clean, ledger consistent |

### Acceptance criteria

1. All three tables have RLS enabled **and** forced.
2. No runtime query can read another tenant’s rows, even with a forged tenant context, because the membership gate returns zero rows.
3. A user can see only their own `app_users` row and only their own membership rows.
4. The runtime role cannot insert, update, or delete anything, and therefore cannot deactivate an institution or change its slug.
5. Missing or invalid context fails closed for reads and is impossible for writes.
6. Caller-supplied audit values never reach storage; creation metadata is immutable.
7. The application refuses to start serving database traffic unless connected as the expected, unprivileged, non-`BYPASSRLS` role.
8. The runtime role cannot perform DDL, read the ledger, assume the migrator role, or create temp objects.
9. Tenant context does not leak across pooled connections or nested calls.
10. `app_migrator` can still migrate and seed despite `FORCE RLS`.
11. Lint, typecheck, tests, and build remain clean.

---

## 14. Security gaps register (updated)

| # | Gap | Status in v2 |
|---|---|---|
| 1 | No runtime role assertion | **Addressed** — `assertRuntimeRole()` (§10.1) |
| 2 | Context trusted, not validated | **Partly addressed** — membership gate + UUID validation; session derivation deferred to auth |
| 3 | Pool exported, raw queries bypass context | **Addressed by rule** — internal pool, barrel exports, ESLint boundary (§10.3) |
| 4 | No nested-transaction guard | **Addressed** — `AsyncLocalStorage` guard (§10.4) |
| 5 | `app.user_id = ''` cast hazard | **Addressed** — `nullif(..., '')` in every helper |
| 6 | PUBLIC holds `CONNECT`/`TEMP` | **Documented, needs admin step** (§7.3, decision 8) |
| 7 | Runtime has `USAGE` on `public` | **Addressed** — revoked in 0002 |
| 8 | `search_path` excludes `app`, includes `public` | **Addressed** — `pg_catalog` at role and pool level; all SQL qualified |
| 9 | Default privileges grant DML | **Addressed** — `REVOKE ALL` on future tables and functions |
| 10 | No immutable audit log | **Deferred** — row audit hardened; event log is a later milestone |
| 11 | Global email uniqueness leaks existence | **Deferred** — generic responses required in auth milestone |
| 12 | Migrator credentials are powerful | **Documented** — separate secret, rotation, no app use |
| 13 | Advisory lock waits indefinitely | **Open** — add `SET lock_timeout` to the runner |
| 14 | TLS optional in dev | **Open** — enforce `DB_SSL=true` + `verify-full` when deployed |
| 15 | No authentication | **By design** — no route may touch tenant tables yet |
| 16 | `SECURITY DEFINER` surface (new) | **Mitigated** — no args, fixed `search_path`, revoke `PUBLIC`, single purpose, test A-7 |
| 17 | Runtime write path untested under RLS (new) | **Accepted** — no writes exist; deferred test D-3/C-series covers the privilege layer |
| 18 | `ALTER DEFAULT PRIVILEGES` affects only future objects (new) | **Documented** — existing objects are revoked explicitly in the same migration |

Gap 13 (runner `lock_timeout`) and gap 14 (TLS enforcement) are small, independent changes. Recommend handling them in a separate reviewed change rather than expanding 0002.

---

## 15. Decisions needing confirmation

1. **Global identity** — `app_users` global, membership link table. Unchanged from v1.
2. **Read-only runtime** — no `INSERT`/`UPDATE`/`DELETE` on any table in this milestone. This is the mechanism that removes tenant deactivation and slug changes from reach.
3. **Membership-aware RLS** — add `app.current_tenant_is_authorized()` as a `SECURITY DEFINER` helper so an unauthorized tenant context returns zero rows. This is the only new security-relevant construct; confirm the `SECURITY DEFINER` trade-off is acceptable.
4. **Self-only memberships** — no tenant-wide roster until a user-directory authorization requirement exists.
5. **Audit semantics** — silently normalise caller-supplied audit values rather than raising an error.
6. **Default privileges** — revoke `ALL` (not just DML) on future tables so every table must be granted explicitly.
7. **Single migration** — tables + policies + grants in one `0002`, to avoid an unprotected intermediate state.
8. **Admin hardening step** — approve running the §7.3 statements as `postgres` on the dev database, since init scripts do not re-run on an existing volume.

---

## 16. Explicitly out of scope

Authentication, sessions, credentials, MFA, RBAC and permissions, invitations, membership administration UI, audit-event storage, tenant settings/branches, any banking or Shariah domain table, seed data, and any HTTP route over tenant data.

---

*No files were modified other than this document. No migration was created. No SQL was executed. The running database was not touched. Implementation waits for human review.*
