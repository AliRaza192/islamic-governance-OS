# Milestone 2 — Tenancy & Identity: Revised Proposal (v4)

- **Status:** Proposed — awaiting human approval
- **Date:** 28 November 2026
- **Supersedes:** `docs/design/milestone-2-tenancy-identity-v3.md`
- **Scope:** Documentation and design only. No migration file created or edited. No SQL executed. No database object changed. No application source changed. No Docker configuration changed.
- **Approved architecture retained:** global `app_users`, `tenants`, `tenant_memberships`, shared schema with `tenant_id`, composite tenant keys, `FORCE ROW LEVEL SECURITY`, separate `app_migrator` / `app_runtime`, plain SQL migrations, no authentication, no business workflows.
- **Prior change logs:** v2 → v3 is in v3 §0; v3 → v4 is below.

---

## 0. Change log (v3 → v4)

| # | Correction | v3 | v4 |
|---|---|---|---|
| 1 | Search-path validation | `normaliseSearchPath()` stripped quotes and dropped `$user`, silently accepting non-canonical values | strict `isExpectedSearchPath()`; only surrounding whitespace, the quoted canonical form, and unquoted case-folding are tolerated |
| 2 | Search-path tests | one case | 15 cases: `$user`, `public` in either order, empty, malformed, quoted, case, injection-shaped, non-string |
| 3 | Helper re-verification | ownership/grants/RLS stated in prose | explicit property table, `SET row_security = on` added, tests A-11–A-13 added |
| 4 | Default-privilege round-trip | statements only | explicit 0001/init → 0002 up → 0002 down comparison table (§1.4) |
| 5 | Admin CONNECT preservation | revoke of `PUBLIC` relied on pre-existing grants | explicit `GRANT CONNECT` to both roles **before** `REVOKE ... FROM PUBLIC` |
| 6 | Startup fail-closed | implied by `assertRuntimeRole()` | boot assertion in `instrumentation.ts`, non-zero exit, health 503, no client acquired on failure |
| 7 | Boolean oracle | documented and accepted | preserved unchanged (§3.5) |
| 8 | Scope exclusions | listed | unchanged (§17) |
| 9 | Test harness vs `TEMP` | used test-only temp tables | uses a disposable `app_test` schema, because `app_migrator` loses `TEMP` after hardening |
| 10 | Remaining risks | scattered | consolidated, honest list (§16) |

---

## 1. Exact baseline being preserved

Read directly from `migrations/0001_baseline.up.sql` and `docker/postgres/init/01-roles.sh`. This is the state the down migration must restore.

### 1.1 What 0001 grants

```sql
CREATE SCHEMA IF NOT EXISTS app;

COMMENT ON SCHEMA app IS
  'Application objects for Islamic Governance OS. Tenant-owned tables live here.';

GRANT USAGE ON SCHEMA app TO app_runtime;

ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;

ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;
```

No function default privileges are changed by 0001.

### 1.2 What the init script establishes

```sql
CREATE ROLE app_migrator LOGIN ... NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOREPLICATION NOINHERIT NOBYPASSRLS;
CREATE ROLE app_runtime  LOGIN ... NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOREPLICATION NOINHERIT NOBYPASSRLS;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO app_migrator;

GRANT CONNECT ON DATABASE :dbname TO app_migrator;
GRANT CONNECT ON DATABASE :dbname TO app_runtime;
GRANT CREATE  ON DATABASE :dbname TO app_migrator;

GRANT USAGE ON SCHEMA public TO app_runtime;
```

### 1.3 Effective baseline privileges

| Object / default | `app_migrator` | `app_runtime` | `PUBLIC` |
|---|---|---|---|
| Schema `app` | owner: `USAGE`, `CREATE` | `USAGE` | none |
| Schema `public` | owner: `USAGE`, `CREATE` | `USAGE` | no `USAGE` |
| Default tables in `app` | owner | `SELECT, INSERT, UPDATE, DELETE` | none |
| Default sequences in `app` | owner | `USAGE, SELECT` | none |
| Default functions in `app` | owner | — | `EXECUTE` (built-in default) |
| Database `CONNECT` | explicit | explicit | **yes (today)** |
| Database `CREATE` | explicit | no | no |
| Database `TEMP` | no | **yes via PUBLIC (today)** | **yes (today)** |

Two details drive the corrected down migration:

1. **`SELECT` is part of the table default.** v2 restored only `INSERT, UPDATE, DELETE`, which would silently make future tables unreadable.
2. **Sequence defaults exist.** v2 omitted `GRANT USAGE, SELECT ON SEQUENCES`.

### 1.4 Default-privilege round-trip (rechecked)

| Privilege | 0001 / init baseline | 0002 up | 0002 down | Match? |
|---|---|---|---|---|
| Default tables in `app` | `SELECT, INSERT, UPDATE, DELETE` to `app_runtime` | `ALL` revoked | `SELECT, INSERT, UPDATE, DELETE` | yes |
| Default sequences in `app` | `USAGE, SELECT` to `app_runtime` | unchanged | `USAGE, SELECT` | yes |
| Default functions in `app` | built-in `EXECUTE` to `PUBLIC` | `EXECUTE` revoked from `PUBLIC` | `EXECUTE` to `PUBLIC` | yes (effective) |
| Schema `app` | `USAGE` to `app_runtime` | re-granted | re-granted | yes |
| Schema `public` | `USAGE` to `app_runtime` | revoked | re-granted | yes |
| Database `CONNECT` | explicit to both roles | unchanged | unchanged | yes |
| Database `CREATE` | `app_migrator` only | unchanged | unchanged | yes |
| Database `TEMP` | `PUBLIC` (inherited) | unchanged | unchanged | yes |

Notes:

- 0001 grants no `TRUNCATE`, `REFERENCES`, or `TRIGGER` on tables; the down migration must not add them.
- 0002 creates no sequences, so the sequence default is untouched by up; the down restores it for completeness and for future tables.
- `pg_default_acl` may retain a normalised function row; effective equality is what is asserted (§9.2).
- Database-level grants are administrator-owned and intentionally unchanged by up/down.

---

## 2. Membership authorization (three-way gate)

### 2.1 Revised helper

```sql
CREATE FUNCTION app.current_tenant_is_authorized()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM app.tenant_memberships AS m
    JOIN app.app_users AS u ON u.id = m.user_id
    JOIN app.tenants   AS t ON t.id = m.tenant_id
    WHERE m.tenant_id = app.current_tenant_id()
      AND m.user_id   = app.current_user_id()
      AND m.is_active
      AND u.is_active
      AND t.is_active
  );
$$;
```

Access requires **all** of:

1. `tenant_memberships.is_active = true` for `(current_tenant_id, current_user_id)`
2. `app_users.is_active = true` for `current_user_id`
3. `tenants.is_active = true` for `current_tenant_id`

### 2.2 Fail-closed behaviour

| Situation | Result |
|---|---|
| `app.tenant_id` unset | `false` — `m.tenant_id = NULL` matches nothing |
| `app.user_id` unset | `false` |
| Both unset | `false` |
| Tenant exists, user exists, no membership | `false` |
| Membership inactive | `false` |
| User inactive | `false` |
| Tenant inactive | `false` |
| Invalid UUID text | `22P02` (malformed context is a bug, not “no access”) |

No `RAISE`, no distinct error per failure mode: the function returns a single boolean, so it does not disclose *why* access was denied.

### 2.3 Operational semantics of deactivation

- **Tenant inactive** → every row in `app.tenants` and every future tenant-owned table returns 0 rows for that tenant, immediately, at the database layer. The tenant row itself becomes invisible to runtime.
- **User inactive** → all tenant data returns 0 rows for that user. Their own `app_users` row and their own `tenant_memberships` rows remain readable (self-only policies), so the application can explain the state without exposing tenant data.
- **Membership inactive** → access denied for that tenant only; other memberships are unaffected.

Deactivation is therefore an access-revocation control, not just a display flag. This is intentional and is covered by tests I-1 to I-7.

### 2.4 Why the helper still needs `SECURITY DEFINER`

- The `tenants` policy cannot read `app.tenants` from inside its own policy expression; PostgreSQL raises an infinite-recursion error.
- The membership and user checks need rows the runtime role cannot see under self-only policies.
- A definer function evaluates its body as the owner (`app_migrator`), whose permissive policies on all three tables return the rows needed. Because the owner's `tenant_memberships` policy is `USING (true)` and does not call the helper, there is no cycle.
- The owner's policy is load-bearing: removing `tenant_memberships_migrator_all` breaks the helper. Test A-7 guards this.

---

## 3. SECURITY DEFINER exposure — corrected analysis

### 3.1 The v2 claim was wrong

v2 stated that a no-argument function prevents a membership oracle. That is incorrect.

RLS policy expressions are evaluated as the **querying role**. Therefore `app_runtime` must hold `EXECUTE` on `app.current_tenant_is_authorized()`. Any principal that can execute SQL on the runtime connection can:

```sql
BEGIN;
SELECT set_config('app.tenant_id', '<any tenant uuid>', true),
       set_config('app.user_id',   '<any user uuid>',   true);
SELECT app.current_tenant_is_authorized();   -- boolean
COMMIT;
```

and repeat for arbitrary pairs. The helper is a **boolean oracle** over `(tenant, user)`:

- returns `true` iff an active membership exists and both the user and the tenant are active;
- returns `false` otherwise;
- never returns rows, identifiers, names, emails, or timestamps;
- cannot distinguish “tenant does not exist”, “user does not exist”, “membership missing”, and “inactive” — all are `false`.

What the no-argument design actually achieves:

- it prevents the function from being repurposed as a general lookup API by application code;
- it removes parameter-handling and injection surface;
- it guarantees the function can only ever answer about the current transaction context.

It is **not** a security boundary. §3.2 states this without qualification.

### 3.2 Can direct execution be reduced without breaking RLS?

| Option | Effect on RLS | Verdict |
|---|---|---|
| Revoke `EXECUTE` from `app_runtime` | Policy evaluation fails with `permission denied` on every tenant query | **Not viable** |
| Inline the check in the policy | `app.tenants` would reference itself for `is_active` → infinite recursion; still needs cross-table reads | **Not viable** |
| Denormalise access state into a non-RLS table maintained by triggers | Policies read it inline; no function needed | Possible, but adds a derived table, drift risk, and trigger maintenance. **Not recommended now** |
| Keep the helper, bound its output | Policies work; oracle remains | **Recommended** |
| Move the owner to a dedicated `NOLOGIN` role with `SELECT` only on the three tables | Policies work; limits blast radius if the function is later modified | **Future hardening**, requires a third role |

Conclusion: the oracle cannot be removed while RLS policies depend on the helper. It can be bounded, and it is.

### 3.3 Net security effect

Compared with a policy that only checks `tenant_id = current_tenant_id()`:

| Attacker capability | Without membership gate | With membership gate |
|---|---|---|
| Arbitrary SQL + forged GUC | Read any tenant’s rows | Read only tenants where the forged user is an active member; learn a boolean for other pairs |

The helper therefore **reduces** the impact of arbitrary SQL from full cross-tenant read to bounded boolean disclosure. It does not eliminate the GUC trust problem.

The oracle also cannot discover UUIDs. `app_users` and `tenant_memberships` are self-only, so an attacker cannot harvest member UUIDs through the read surface; they can only test pairs they already know. Guessing a 128-bit UUID is infeasible.

### 3.4 Mitigations actually applied

1. Single boolean result; no distinct error codes per failure mode.
2. No arguments; fixed `search_path`; no dynamic SQL.
3. `REVOKE ALL ... FROM PUBLIC`; `EXECUTE` only to `app_runtime`.
4. Owner is `app_migrator`, which is `NOBYPASSRLS` and `NOSUPERUSER`.
5. Self-only policies on `app_users` and `tenant_memberships` prevent UUID harvesting.
6. The primary control remains preventing arbitrary SQL: parameterised queries only, no string-built SQL, no dynamic SQL, code review.
7. Monitoring of direct calls is an operational control (log `pg_stat_statements` or statement logging in deployed environments).

### 3.5 Residual risk statement

> `app.current_tenant_is_authorized()` is directly executable by `app_runtime` and acts as a boolean membership/activation oracle for any `(tenant, user)` pair the caller can name. This is accepted because RLS policy evaluation requires the grant and because the oracle discloses no row data and no identifiers. It is not claimed that the no-argument signature prevents probing.

### 3.6 Helper properties rechecked

| Property | Required value | Why | Test |
|---|---|---|---|
| Owner | `app_migrator` | body must read rows under `FORCE RLS`; owner policy is permissive | A-10 |
| `prosecdef` | `true` | body runs as owner, not caller | A-8 |
| `proconfig` `search_path` | `pg_catalog, pg_temp` | no hijack through a caller-controlled schema | A-9 |
| `proconfig` `row_security` | `on` | deterministic if the caller sets `row_security = off` | A-11 |
| Volatility | `STABLE` | one evaluation per statement; performs no writes | A-12 |
| `EXECUTE` to `PUBLIC` | revoked | no general access | A-6 |
| `EXECUTE` to `app_runtime` | granted | policy expressions run as the caller | A-5 |
| `EXECUTE` to `app_migrator` | owner | migration and seed paths | A-5 |
| Reads `tenant_memberships` | through the owner policy `USING (true)` | avoids policy recursion | A-7 |
| Return shape | single `boolean`, not set-returning | no row data | A-8 |

Ownership caveat: the owner is the migration role, which is powerful. A future hardening step could create a `NOLOGIN` role that owns only this function and holds `SELECT` on the three tables. That is not part of this milestone and would add a third role.

RLS execution requirement: because the `tenants` policy calls the helper, `app_runtime` must hold `EXECUTE`; revoking it breaks every tenant read. Inside a `SECURITY DEFINER` function `current_user` becomes the owner, so the helper's own body is not filtered by the runtime policies. The owner is still subject to `FORCE RLS`, which is why the permissive migrator policies are mandatory.

---

## 4. RLS policies (v4)

Every table: `ENABLE` **and** `FORCE` row level security.

### 4.1 `app.tenants`

```sql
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
```

### 4.2 `app.app_users`

```sql
ALTER TABLE app.app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.app_users FORCE ROW LEVEL SECURITY;

CREATE POLICY app_users_migrator_all
  ON app.app_users FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY app_users_runtime_select_self
  ON app.app_users FOR SELECT TO app_runtime
  USING (id = (SELECT app.current_user_id()));
```

Self-only and independent of tenant context. An inactive user can still read their own identity row; this is deliberate and documented in §2.3.

### 4.3 `app.tenant_memberships`

```sql
ALTER TABLE app.tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenant_memberships FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_memberships_migrator_all
  ON app.tenant_memberships FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY tenant_memberships_runtime_select_self
  ON app.tenant_memberships FOR SELECT TO app_runtime
  USING (user_id = (SELECT app.current_user_id()));
```

Self-only. No tenant requirement, so a future tenant picker works before context is chosen. An inactive user can still read their own membership rows; they cannot read any tenant data. This is deliberate, tested, and documented.

### 4.4 Future tenant-owned tables

```sql
CREATE POLICY <table>_runtime_select_authorized
  ON app.<table> FOR SELECT TO app_runtime
  USING (
    tenant_id = (SELECT app.current_tenant_id())
    AND (SELECT app.current_tenant_is_authorized())
  );
```

### 4.5 Staged write policy (not granted)

```sql
-- Not part of 0002. Documented so a future write migration does not redesign RLS.
CREATE POLICY tenants_runtime_update_profile
  ON app.tenants FOR UPDATE TO app_runtime
  USING (
    id = (SELECT app.current_tenant_id())
    AND (SELECT app.current_tenant_is_authorized())
  )
  WITH CHECK (
    id = (SELECT app.current_tenant_id())
    AND (SELECT app.current_tenant_is_authorized())
  );
```

Inert without a grant. Any future grant must be column-level and exclude `id`, `slug`, `is_active`, `created_at`, `created_by`, `updated_at`, `updated_by`.

---

## 5. Privilege model

### 5.1 Grants

```sql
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
  app.current_tenant_is_authorized()
TO app_runtime;

-- app.require_tenant_id() is reserved for the write milestone and is NOT
-- granted to app_runtime in this milestone.
-- app.stamp_row_audit() is a trigger function and needs no runtime grant.

REVOKE USAGE ON SCHEMA public FROM app_runtime;

ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE ALL ON TABLES FROM app_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
```

### 5.2 Permission matrix (after 0002 + admin hardening)

| Object | `app_migrator` | `app_runtime` | `PUBLIC` |
|---|---|---|---|
| Schema `app` | owner: `USAGE`, `CREATE` | `USAGE` | none |
| Schema `public` | owner: `USAGE`, `CREATE` | **none** | no `USAGE` |
| `app.tenants` | all (owner) | `SELECT` (RLS + three-way gate) | none |
| `app.app_users` | all (owner) | `SELECT` self only | none |
| `app.tenant_memberships` | all (owner) | `SELECT` self only | none |
| Any runtime `INSERT`/`UPDATE`/`DELETE` | yes | **no** | no |
| `app.current_tenant_id()` | owner | `EXECUTE` | none |
| `app.current_user_id()` | owner | `EXECUTE` | none |
| `app.require_tenant_id()` | owner | **none** (reserved) | none |
| `app.current_tenant_is_authorized()` | owner | `EXECUTE` (required by policies) | none |
| `app.stamp_row_audit()` | owner | none | none |
| `public.schema_migrations` | all (owner) | none | none |
| Database `CONNECT` | explicit | explicit | **revoked by admin step** |
| Database `CREATE` | explicit | no | no |
| Database `TEMP` | no | **no after admin step** | **revoked by admin step** |

### 5.3 Why runtime stays read-only

- No approved requirement for institution profile editing exists.
- `slug` is an external identifier; changes break links, integrations, and audit correlation.
- `is_active = false` is an institution-lifecycle action that must be privileged, authorized, and audited.
- Column-level `UPDATE (name, name_ur)` was considered and rejected: it still changes an institution’s legal display name, and no authorization model exists to decide who may do it.

Future allow-list: `name`, `name_ur` only. Never `id`, `slug`, `is_active`, or any audit column.

### 5.4 Database-level administrator operations (not migration)

`app_migrator` is not the database owner, so these run as `postgres`. **Order matters:** grant the explicit `CONNECT` to both application roles *before* revoking it from `PUBLIC`, so an interruption cannot lock the roles out.

```sql
-- 1. Re-assert explicit CONNECT for the two application roles.
--    Idempotent: the init script already grants these, but repeating them
--    here makes the sequence self-contained and safe to re-run.
GRANT CONNECT ON DATABASE islamic_governance_os TO app_migrator;
GRANT CONNECT ON DATABASE islamic_governance_os TO app_runtime;

-- 2. Remove the PUBLIC defaults.
REVOKE TEMP    ON DATABASE islamic_governance_os FROM PUBLIC;
REVOKE CONNECT ON DATABASE islamic_governance_os FROM PUBLIC;

-- 3. Harden the runtime role.
ALTER ROLE app_runtime CONNECTION LIMIT 20;
ALTER ROLE app_runtime SET search_path = pg_catalog;
ALTER ROLE app_runtime SET statement_timeout = '15s';
ALTER ROLE app_runtime SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE app_runtime SET lock_timeout = '5s';
ALTER ROLE app_runtime SET row_security = on;
ALTER ROLE app_runtime SET default_transaction_read_only = on;
```

Verification after step 2:

```sql
SELECT r.rolname,
       has_database_privilege(r.rolname, current_database(), 'CONNECT') AS can_connect,
       has_database_privilege(r.rolname, current_database(), 'TEMP')    AS can_temp
FROM pg_roles r
WHERE r.rolname IN ('app_migrator', 'app_runtime')
ORDER BY r.rolname;
-- expected: both rows can_connect = true, can_temp = false
```

Notes:

- `app_runtime` and `app_migrator` hold explicit `CONNECT` both from the init script and from step 1 above, so revoking `PUBLIC` cannot lock them out. Test K-8 and group G re-check this after the up/down round-trip.
- `TEMP` is inherited from `PUBLIC` today; after the revoke, `app_runtime` has no `TEMP`. This is why the test harness uses a disposable `app_test` schema instead of temp tables (§12).
- Fresh volumes should get these statements in `docker/postgres/init/01-roles.sh` during implementation; existing volumes need the one-off above. This is an approval item (§15, decision 8).
- The pool also sets `search_path` and `default_transaction_read_only` via `options`, so a session is hardened even if the role settings were missed. The assertion checks the effective value, not where it came from.
- `default_transaction_read_only = on` is a **guardrail, not a security boundary**: any caller can issue `SET TRANSACTION READ WRITE`. The privilege layer still denies every write with `42501`, so the guardrail only changes which error appears first.
- Consequence for tests: in the default read-only mode a write fails with `25006` (read-only transaction) *before* privileges are checked. Tests that assert `42501` must open an explicit read-write transaction first; a separate test asserts `25006` in the default mode (§12, group C).

---

## 6. Audit metadata (unchanged from v2, restated)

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

  NEW.created_at := OLD.created_at;
  NEW.created_by := OLD.created_by;
  NEW.updated_at := now();
  NEW.updated_by := COALESCE(app.current_user_id(), OLD.updated_by);

  RETURN NEW;
END;
$$;
```

- Caller-supplied audit values are ignored, not rejected.
- Creation metadata is immutable on update.
- The primary control is that audit columns are never granted; the trigger is the safety net.
- `now()` is the transaction timestamp, so `CHECK (updated_at >= created_at)` holds for insert-then-update in one transaction.

---

## 7. Runtime role assertions (expanded)

### 7.1 Expected identity

| Field | Expected | Check |
|---|---|---|
| `current_user` | `app_runtime` | `pg_roles.rolname` |
| `rolsuper` | `false` | role attribute |
| `rolinherit` | `false` | role attribute |
| `rolcreaterole` | `false` | role attribute |
| `rolcreatedb` | `false` | role attribute |
| `rolreplication` | `false` | role attribute |
| `rolbypassrls` | `false` | role attribute |
| `row_security` | `on` | `current_setting` |
| `search_path` | `pg_catalog` | `current_setting`, normalised |
| `default_transaction_read_only` | `on` | `current_setting` |
| `CONNECT` on database | `true` | `has_database_privilege` |
| `CREATE` on database | `false` | `has_database_privilege` |
| `TEMP` on database | `false` | `has_database_privilege` |
| `USAGE` on schema `app` | `true` | `has_schema_privilege` |
| `CREATE` on schema `app` | `false` | `has_schema_privilege` |
| `USAGE` on schema `public` | `false` | `has_schema_privilege` |

### 7.2 Query

```sql
SELECT
  current_user::text                                  AS current_user,
  r.rolsuper,
  r.rolinherit,
  r.rolcreaterole,
  r.rolcreatedb,
  r.rolreplication,
  r.rolbypassrls,
  current_setting('row_security')                     AS row_security,
  current_setting('search_path')                      AS search_path,
  current_setting('default_transaction_read_only')    AS default_transaction_read_only,
  has_database_privilege(current_user, current_database(), 'CONNECT') AS can_connect,
  has_database_privilege(current_user, current_database(), 'CREATE')  AS can_create_in_db,
  has_database_privilege(current_user, current_database(), 'TEMP')    AS can_create_temp,
  has_schema_privilege(current_user, 'app', 'USAGE')     AS app_usage,
  has_schema_privilege(current_user, 'app', 'CREATE')    AS app_create,
  has_schema_privilege(current_user, 'public', 'USAGE')  AS public_usage
FROM pg_roles r
WHERE r.rolname = current_user;
```

No reference to `public.schema_migrations` here. v2 used `to_regclass('public.schema_migrations')`, which is unreliable once `USAGE` on `public` is revoked; ledger access is covered by the test suite using OID-based checks instead.

### 7.3 Pure validator (testable without roles)

```ts
export type RuntimeIdentity = {
  currentUser: string;
  rolsuper: boolean;
  rolinherit: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
  rowSecurity: string;
  searchPath: string;
  defaultTransactionReadOnly: string;
  canConnect: boolean;
  canCreateInDb: boolean;
  canCreateTemp: boolean;
  appUsage: boolean;
  appCreate: boolean;
  publicUsage: boolean;
};

const EXPECTED_ROLE = "app_runtime";
const EXPECTED_SEARCH_PATH = "pg_catalog";
const EXPECT_READ_ONLY = true;

export function evaluateRuntimeIdentity(identity: RuntimeIdentity): string[] {
  const problems: string[] = [];

  if (identity.currentUser !== EXPECTED_ROLE) {
    problems.push(`role is "${identity.currentUser}", expected "${EXPECTED_ROLE}"`);
  }
  if (identity.rolsuper) problems.push("role is SUPERUSER");
  if (identity.rolinherit) problems.push("role has INHERIT");
  if (identity.rolcreaterole) problems.push("role has CREATEROLE");
  if (identity.rolcreatedb) problems.push("role has CREATEDB");
  if (identity.rolreplication) problems.push("role has REPLICATION");
  if (identity.rolbypassrls) problems.push("role has BYPASSRLS");
  if (identity.rowSecurity !== "on") problems.push("row_security is not on");
  if (!isExpectedSearchPath(identity.searchPath)) {
    problems.push(`search_path is "${identity.searchPath}", expected exactly "${EXPECTED_SEARCH_PATH}"`);
  }
  if (identity.defaultTransactionReadOnly !== (EXPECT_READ_ONLY ? "on" : "off")) {
    problems.push("default_transaction_read_only is not as expected");
  }
  if (!identity.canConnect) problems.push("role cannot CONNECT");
  if (identity.canCreateInDb) problems.push("role can CREATE in the database");
  if (identity.canCreateTemp) problems.push("role can CREATE TEMP objects");
  if (!identity.appUsage) problems.push("role lacks USAGE on schema app");
  if (identity.appCreate) problems.push("role can CREATE in schema app");
  if (identity.publicUsage) problems.push("role has USAGE on schema public");

  return problems;
}

function isExpectedSearchPath(value: unknown): boolean {
  // Reject anything that is not a string. A NULL result from current_setting
  // or an unexpected driver type must never be treated as "fine".
  if (typeof value !== "string") return false;

  // Exactly one schema entry is allowed. Removing only surrounding whitespace
  // is the sole normalisation; internal separators are never stripped.
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;

  // Quoted identifier: case-sensitive, so only the canonical lower-case name
  // is equivalent to pg_catalog. '"PG_CATALOG"' is a different identifier.
  if (trimmed.startsWith('"')) {
    return trimmed === `"${EXPECTED_SEARCH_PATH}"`;
  }

  // Unquoted identifier: PostgreSQL folds unquoted names to lower case, so
  // "PG_CATALOG" is equivalent. A comma, dot, "$user", or any second token
  // makes the value longer than the expected name and is rejected.
  return trimmed.toLowerCase() === EXPECTED_SEARCH_PATH;
}
```

`isExpectedSearchPath` is deliberately strict:

- It never filters, reorders, or drops entries. `$user`, `public`, a trailing comma, or a second schema is a rejection, not a normalisation.
- Only surrounding whitespace and the case-folding of an **unquoted** identifier are treated as equivalent, because PostgreSQL itself applies exactly those two rules.
- A quoted `"pg_catalog"` is accepted; a quoted `"PG_CATALOG"` is rejected because quoted identifiers are case-sensitive.
- Non-string input (including `null` from a missing setting) is rejected.

The SQL row is mapped to this type; `evaluateRuntimeIdentity` is unit-tested with fabricated identities (group L), so unsafe role attributes and every search-path variant can be proven without creating roles.

### 7.4 Pool configuration

```ts
const config: PoolConfig = {
  connectionString: env.DATABASE_URL,
  application_name: "islamic-governance-os",
  options: "-c search_path=pg_catalog -c default_transaction_read_only=on",
  max: env.DB_POOL_MAX,
  idleTimeoutMillis: env.DB_IDLE_TIMEOUT_MS,
  connectionTimeoutMillis: env.DB_CONNECT_TIMEOUT_MS,
  statement_timeout: env.DB_STATEMENT_TIMEOUT_MS,
  query_timeout: env.DB_STATEMENT_TIMEOUT_MS,
  allowExitOnIdle: false,
  ...(env.DB_SSL ? { ssl: { rejectUnauthorized: true } } : {}),
};
```

`default_transaction_read_only` is a guardrail only. A caller can override it with `SET TRANSACTION READ WRITE`, but every write still fails with `42501` because no write privilege exists. It is asserted because it catches accidental future grants early, not because it enforces authorization.

### 7.5 Ordering dependency

The assertion is strict. It fails until the administrator step in §5.4 has been applied, because `TEMP` is still inherited from `PUBLIC` and `public` schema `USAGE` still exists on an unhardened cluster.

Sequence for any environment:

1. Roles exist (init script).
2. Apply admin hardening (§5.4) as `postgres`.
3. Apply migrations as `app_migrator`.
4. Start the application.

This is deliberate fail-closed behaviour, not a bug. The error message must name the failing check so the operator knows which step was missed.

### 7.6 Data-access rule

- `src/db/pool.ts` is internal; `getPool()` is not exported from the public DB module.
- `src/db/index.ts` exports only `withTransaction`, `assertRuntimeRole`, `pingDatabase`, `closePool`.
- ESLint `no-restricted-imports` blocks `@/db/pool` and `**/db/pool`, with overrides for `src/db/**`.
- Health route uses `pingDatabase()` instead of `getPool()`.
- Tenant data access must go through `withTransaction()`; there is no supported bare-pool path.

### 7.7 Startup must fail closed

The assertion is a **startup gate**, not a health-check decoration. If any field in §7.1 is wrong, the process must not serve requests and must not acquire a pool connection for tenant work.

Design:

1. `instrumentation.ts` registers a `register()` hook. On a Node.js runtime it calls `assertRuntimeRole()` once, before any route can run.
2. `assertRuntimeRole()` acquires exactly one connection, runs the §7.2 query, maps the row, and calls `evaluateRuntimeIdentity()`.
3. If `problems.length > 0`, it:
   - logs every problem to stderr with the failing field names (no row data, no credentials);
   - throws `RuntimeRoleAssertionError`;
   - closes the pool so no later request can use a partially configured client.
4. The `register()` hook catches the error, logs it, and calls `process.exit(1)`. The server never reaches a listening state.
5. `pingDatabase()` used by `/api/health` also calls `assertRuntimeRole()` first. If the assertion fails at runtime (for example the role was altered after boot), the route returns `503` with `{ status: "error" }` and no database detail.
6. The assertion result is memoised per process only after success. A failed assertion is never cached as success.

Failure modes and required behaviour:

| Failure | Required behaviour |
|---|---|
| Wrong `current_user` | exit non-zero before listening |
| `rolsuper` / `rolbypassrls` / any elevated attribute | exit non-zero |
| `search_path` not exactly `pg_catalog` | exit non-zero |
| `default_transaction_read_only` not `on` | exit non-zero |
| `TEMP` or `public` `USAGE` still present | exit non-zero |
| Database unreachable at boot | exit non-zero (fail closed, not "start and hope") |
| Assertion passes, then role altered | next `pingDatabase()` returns `503`; tenant queries fail closed |

This is intentionally strict. A misconfigured deployment must be obvious at start, not discovered by a data leak.

---

## 8. Threat model (updated)

| # | Threat | RLS helps? | Controls | Residual |
|---|---|---|---|---|
| T1 | Missing tenant predicate | Yes | RLS + transaction helper | Low |
| T2 | Arbitrary SQL / injection on runtime connection | **No** (GUC is settable) | Parameterised SQL, no dynamic SQL, review; three-way gate limits reads to active memberships | Medium |
| T3 | Compromised runtime credential | No | Read-only, `NOBYPASSRLS`, no DDL, no `TEMP`, connection limit, TLS, rotation, monitoring | Medium |
| T4 | Compromised migrator credential | No | Separate secret, never in app, rotation, network restriction | High impact, low likelihood |
| T5 | Context leaks across pooled connections | Yes | Transaction-local `set_config`; tests F-1 to F-3 | Low |
| T6 | Missing context returns another tenant’s data | Yes | Fail-closed to 0 rows | Low |
| T7 | Invalid context | Yes | `nullif(..., '')`, `22P02`, app-side UUID validation | Low |
| T8 | Cross-tenant FK | No | Composite keys and FKs | Low |
| T9 | Membership enumeration through the read surface | Partly | Self-only policies; no tenant-wide roster | Low |
| T10 | Runtime deactivates a tenant or changes its slug | No | No `UPDATE` grant at all | Low |
| T11 | Audit spoofing | No | Trigger overrides caller values; audit columns never granted | Low |
| T12 | **Direct helper invocation** | n/a | Boolean-only, no args, fixed `search_path`, `PUBLIC` revoked, least-privilege owner (future), monitoring | **Low–Medium, accepted** |
| T13 | `SET row_security = off` | n/a | Errors on RLS tables; `NOBYPASSRLS` | Low |
| T14 | `search_path` hijack | n/a | `pg_catalog` at role and pool level; qualified SQL | Low |
| T15 | Runtime reads the ledger | n/a | No grant; no `USAGE` on `public` | Low |
| T16 | TLS downgrade | n/a | `DB_SSL=true` + `verify-full` when deployed | Medium if misconfigured |
| T17 | Lock or transaction pile-up | n/a | Timeouts, connection limit | Low |
| T18 | Identifier leakage in logs | n/a | Log errors, not rows | Low |
| T19 | Inactive principal retains access | Yes | Three-way gate; tests I-1 to I-7 | Low |

### 8.1 Residual-risk statement

> RLS with GUC context is a containment control for accidental cross-tenant leakage. It does not protect against a principal that can execute arbitrary SQL on the runtime connection, because such a principal can set the GUCs to any value. The three-way membership gate reduces the impact from “read any tenant” to “read only active memberships, plus a boolean oracle for other pairs”. The boolean oracle is accepted and bounded, and is not claimed to be prevented by the no-argument signature.

---

## 9. Revised DDL (proposal only)

> Intended to become `migrations/0002_tenancy_identity.up.sql`. **Not created. Not executed.**

### 9.1 Up

```sql
-- 0002_tenancy_identity
-- Global identities, tenant roots, tenant-scoped membership.
-- No authentication credentials, no business-domain tables.

-- ---------------------------------------------------------------------------
-- 1. Default privileges
--    Applied BEFORE any object creation so new tables never inherit write
--    grants and new functions never inherit PUBLIC EXECUTE.
-- ---------------------------------------------------------------------------

ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE ALL ON TABLES FROM app_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 2. Context helpers and audit trigger
--    None of these reference the tables, so they are safe to create first.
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
-- 3. Tables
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
-- 4. Authorization helper
--    LANGUAGE sql bodies are validated at CREATE time, so this must come
--    after the tables it reads.
-- ---------------------------------------------------------------------------

CREATE FUNCTION app.current_tenant_is_authorized()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM app.tenant_memberships AS m
    JOIN app.app_users AS u ON u.id = m.user_id
    JOIN app.tenants   AS t ON t.id = m.tenant_id
    WHERE m.tenant_id = app.current_tenant_id()
      AND m.user_id   = app.current_user_id()
      AND m.is_active
      AND u.is_active
      AND t.is_active
  );
$$;

-- ---------------------------------------------------------------------------
-- 5. Function privileges
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION app.current_tenant_id()            FROM PUBLIC;
REVOKE ALL ON FUNCTION app.current_user_id()              FROM PUBLIC;
REVOKE ALL ON FUNCTION app.require_tenant_id()            FROM PUBLIC;
REVOKE ALL ON FUNCTION app.current_tenant_is_authorized() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.stamp_row_audit()              FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  app.current_tenant_id(),
  app.current_user_id(),
  app.current_tenant_is_authorized()
TO app_runtime;

-- ---------------------------------------------------------------------------
-- 6. Audit triggers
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
-- 7. Row-level security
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
-- 8. Table privileges
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO app_runtime;

REVOKE ALL ON app.app_users, app.tenants, app.tenant_memberships FROM app_runtime;
GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_runtime;

REVOKE USAGE ON SCHEMA public FROM app_runtime;

-- ---------------------------------------------------------------------------
-- 9. Documentation
-- ---------------------------------------------------------------------------

COMMENT ON TABLE app.tenants IS
  'Tenant root. One row per participating institution. Runtime is read-only.';
COMMENT ON TABLE app.app_users IS
  'Global identity. Authorization requires an active membership, an active user, and an active tenant.';
COMMENT ON TABLE app.tenant_memberships IS
  'Tenant-scoped membership. Membership alone is not authorization.';

COMMENT ON COLUMN app.tenants.slug IS
  'External identifier. Immutable by runtime; change requires a privileged admin path.';
COMMENT ON COLUMN app.tenants.is_active IS
  'Institution lifecycle flag. Never writable by the runtime role.';
COMMENT ON COLUMN app.tenants.created_at IS 'Server-set, immutable after insert.';
COMMENT ON COLUMN app.tenants.created_by IS 'Server-set, immutable after insert. NULL = system.';
COMMENT ON COLUMN app.tenants.updated_at IS 'Server-set on every update.';
COMMENT ON COLUMN app.tenants.updated_by IS 'Server-set from app.user_id, else previous value.';

COMMENT ON FUNCTION app.current_tenant_is_authorized() IS
  'True only for an active membership with an active user and an active tenant. Directly executable by app_runtime; see threat model.';
```

### 9.2 Down (restores 0001 exactly)

```sql
-- 0002_tenancy_identity (down)
-- migrate:destructive

-- 1. Drop tables first: this removes the policies and triggers that depend on
--    app.current_tenant_is_authorized(), so the function can be dropped next.
--    No CASCADE: if a future tenant-owned table still references these tables,
--    the down migration must fail rather than silently delete tenant data.
DROP TABLE IF EXISTS app.tenant_memberships;
DROP TABLE IF EXISTS app.tenants;
DROP TABLE IF EXISTS app.app_users;

-- 2. Drop functions.
DROP FUNCTION IF EXISTS app.stamp_row_audit();
DROP FUNCTION IF EXISTS app.current_tenant_is_authorized();
DROP FUNCTION IF EXISTS app.require_tenant_id();
DROP FUNCTION IF EXISTS app.current_user_id();
DROP FUNCTION IF EXISTS app.current_tenant_id();

-- 3. Restore schema privileges removed by 0002.
--    app:    granted by 0001 (re-granted for exactness).
--    public: granted by docker/postgres/init/01-roles.sh.
GRANT USAGE ON SCHEMA app TO app_runtime;
GRANT USAGE ON SCHEMA public TO app_runtime;

-- 4. Restore 0001 default privileges verbatim, including SELECT.
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;

ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;

-- 5. Restore the built-in function default (EXECUTE to PUBLIC).
--    0001 did not alter function defaults.
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
```

Note on function defaults: PostgreSQL has no “drop default privilege” statement. After the round-trip, `pg_default_acl` may retain a normalised row equivalent to the built-in default (`{=X/<owner>}`) rather than no row at all. Effective privileges are identical to 0001. Test K-4 asserts effective equivalence and permits exactly this row; any other difference fails.

---

## 10. Mandatory migration vs administrator operations vs application code

| Change | Where | Owner | Part of 0002? |
|---|---|---|---|
| Context, authorization, audit functions | migration | `app_migrator` | Yes |
| `app_users`, `tenants`, `tenant_memberships` | migration | `app_migrator` | Yes |
| Indexes, triggers | migration | `app_migrator` | Yes |
| `ENABLE`/`FORCE` RLS, policies | migration | `app_migrator` | Yes |
| Table/function grants and revokes | migration | `app_migrator` | Yes |
| Default privilege hardening | migration | `app_migrator` | Yes |
| Comments | migration | `app_migrator` | Yes |
| `REVOKE TEMP/CONNECT ... FROM PUBLIC` | admin | `postgres` | **No** |
| Explicit `GRANT CONNECT` to both roles (before the revoke) | admin | `postgres` | **No** |
| Role settings (`search_path`, timeouts, read-only, `row_security`, connection limit) | admin | `postgres` | **No** |
| Role attributes (`NOSUPERUSER`, `NOINHERIT`, …) | init script | `postgres` | **No** |
| Pool options, `assertRuntimeRole`, `evaluateRuntimeIdentity` | app code | app | **No** |
| Startup gate in `instrumentation.ts` | app code | app | **No** |
| Import boundary / ESLint rule | app code | app | **No** |
| Test fixtures, `app_test` schema, suites | tests | app | **No** |
| Synthetic seed script | separate script | `app_migrator` | **No** |

The down migration must not attempt to undo administrator operations; it only reverses objects and privileges created by 0002.

---

## 11. Migration sequence

1. **Prerequisite:** admin hardening (§5.4) applied as `postgres`; role attributes verified; explicit `CONNECT` confirmed for both roles.
2. Apply `0002_tenancy_identity` as `app_migrator` via `npm run db:migrate`.
3. Run verification queries and the test suite (§12).
4. Start the application; the startup gate (§7.7) must pass. Only then may application code call `withTransaction()`.

Rollback:

1. Stop application traffic.
2. Apply the down migration as `app_migrator`.
3. Confirm the baseline snapshot (test K-4).
4. Admin hardening is intentionally left in place.

The runner's advisory lock and checksum verification apply unchanged. No runner change is required for 0002; adding `lock_timeout` to the runner is a separate improvement (gap 13).

---

## 12. Tests and acceptance criteria

### Harness

- Dedicated test database; migrations as `app_migrator`.
- Fixtures as `app_migrator`:
  - tenants: `A` active, `B` active, `T` inactive
  - users: `A` active, `B` active, `C` active, `D` **inactive**, `E` active, `F` active
  - memberships: `A→A` active, `B→A` active, `C→B` active, `D→A` active, `E→A` **inactive**, `F→T` active
- Isolation assertions run as `app_runtime` through `withTransaction()`.
- Privilege assertions use OID-based `has_table_privilege` to avoid schema-name resolution issues after `public` `USAGE` is revoked.
- Never run isolation assertions as `app_migrator` or `postgres`.
- **No temporary tables.** After admin hardening neither role holds `TEMP`, and `app_runtime` must not be granted it just for tests. Cross-tenant integrity fixtures use a disposable `app_test` schema owned by `app_migrator`, created and dropped by the test harness before and after the suite. Test-only tables there mirror the future tenant-owned shape and carry the same composite key and RLS pattern.
- Unit tests (group L) run with no database and no roles; they exercise `evaluateRuntimeIdentity()` and `isExpectedSearchPath()` directly.

### A. Schema and RLS invariants

| # | Test | Expected |
|---|---|---|
| A-1 | `relrowsecurity` and `relforcerowsecurity` for all three tables | both `true` |
| A-2 | Policy count per table | `app_users` 2, `tenants` 2, `tenant_memberships` 2 |
| A-3 | Runtime has no `INSERT`/`UPDATE`/`DELETE` on any table | all `false` |
| A-4 | Runtime has no column-level write privilege on audit columns | all `false` |
| A-5 | Runtime `EXECUTE`: context helpers and authorization helper only | `true` for 3, `false` for `require_tenant_id` and `stamp_row_audit` |
| A-6 | `PUBLIC` has no `EXECUTE` on any app function | all `false` |
| A-7 | Helper works with the migrator policy present | returns `true` for `A→A` |
| A-8 | Helper is `prosecdef = true`, `proretset = false`, `prorettype = bool` | as stated |
| A-9 | Helper `proconfig` pins `search_path` | `search_path=pg_catalog, pg_temp` |
| A-10 | Helper owner | `app_migrator` |
| A-11 | Helper `proconfig` pins `row_security` | `row_security=on` |
| A-12 | Helper volatility | `provolatile = 's'` (STABLE), not `'v'` or `'i'` |
| A-13 | Helper `EXECUTE` for `app_migrator` | `true` (owner) |

### B. Read isolation and authorization

| # | Test | Expected |
|---|---|---|
| B-1 | No context: `SELECT tenants` | 0 rows |
| B-2 | No context: `SELECT tenant_memberships` | 0 rows |
| B-3 | No context: `SELECT app_users` | 0 rows |
| B-4 | `A→A`: `SELECT tenants` | only `A` |
| B-5 | `A→A`: tenant `B` absent | 0 rows |
| B-6 | `B→C`: `SELECT tenants` | only `B` |
| B-7 | `A→C` (C not member of A) | 0 rows |
| B-8 | `B→A` (A not member of B) | 0 rows |
| B-9 | `A→A`: `SELECT app_users` | only user `A` |
| B-10 | `A→A`: user `B` absent | absent |
| B-11 | `A→A`: `SELECT tenant_memberships` | only `A→A` |
| B-12 | `A→A`: `B→A` membership absent | absent |
| B-13 | `A→A`: `C→B` membership absent | absent |
| B-14 | Invalid UUID context | `22P02`, no rows |
| B-15 | Empty-string context | treated as NULL, 0 rows |

### C. Write denial

> `default_transaction_read_only = on` makes writes fail with `25006` before privileges are checked. C-1 to C-13 therefore run inside `BEGIN; SET TRANSACTION READ WRITE;` so they exercise the privilege layer (`42501`). C-14 asserts the default-mode guardrail (`25006`).

| # | Test | Expected |
|---|---|---|
| C-1 | Runtime `INSERT` into `tenants` | `42501` |
| C-2 | Runtime `UPDATE tenants SET name` | `42501` |
| C-3 | Runtime `UPDATE tenants SET is_active = false` | `42501` |
| C-4 | Runtime `UPDATE tenants SET slug` | `42501` |
| C-5 | Runtime `DELETE` from `tenants` | `42501` |
| C-6 | Runtime writes to `app_users` | `42501` |
| C-7 | Runtime writes to `tenant_memberships` | `42501` |
| C-8 | Runtime DDL | `42501` |
| C-9 | Runtime reads `public.schema_migrations` (OID-based check) | no privilege |
| C-10 | Runtime `SET ROLE app_migrator` | `42501` |
| C-11 | Runtime `SET row_security = off` then reads `tenants` | error, not a bypass |
| C-12 | Runtime `search_path` | `pg_catalog` |
| C-13 | Runtime creates a temp table (read-write transaction) | `42501` |
| C-14 | Runtime write in default mode (no `SET TRANSACTION READ WRITE`) | `25006` |

### D. Audit metadata

| # | Test | Expected |
|---|---|---|
| D-1 | Insert with spoofed `created_at`/`created_by` | server values stored |
| D-2 | Update `created_at`/`created_by` | unchanged |
| D-3 | Update without user context | `updated_at` advances; `updated_by` unchanged |
| D-4 | Update with user context | `updated_by` = context user |
| D-5 | Insert then update in one transaction | `updated_at >= created_at` |
| D-6 | Runtime writes an audit column | `42501` |
| D-7 | Direct call to `stamp_row_audit()` | `0A000` |

### E. Cross-tenant integrity

| # | Test | Expected |
|---|---|---|
| E-1 | Membership with nonexistent tenant | FK violation |
| E-2 | Duplicate `(tenant_id, user_id)` | PK violation |
| E-3 | Delete tenant with memberships | `RESTRICT` violation |
| E-4 | Test-only composite FK: child in A references parent in B | FK violation |
| E-5 | Test-only table under context A | only A rows |

### F. Context lifecycle

| # | Test | Expected |
|---|---|---|
| F-1 | A, then B, then A on the same pool | each sees only its own tenant |
| F-2 | After `COMMIT` | context NULL |
| F-3 | After `ROLLBACK` | context NULL |
| F-4 | Nested `withTransaction()` | throws before a second connection |
| F-5 | Invalid UUID to `withTransaction()` | rejected before SQL |

### G. Runtime pool assertions (integration)

| # | Test | Expected |
|---|---|---|
| G-1 | Migrator URL | assertion fails, names the role mismatch |
| G-2 | Superuser URL | assertion fails (“SUPERUSER”) |
| G-3 | Correct runtime URL | passes once, memoised |
| G-4 | Health route under misconfiguration | non-`ok`, no data leak |

### H. Regression

| # | Test | Expected |
|---|---|---|
| H-1 | `npm run lint` | clean |
| H-2 | `npm run typecheck` | clean |
| H-3 | `npm test` | all pass |
| H-4 | `npm run build` | success |
| H-5 | up → down → up | ledger consistent |

### I. Activation-state gating (new)

| # | Test | Expected |
|---|---|---|
| I-1 | **Inactive user** `D→A`: `SELECT tenants` | 0 rows |
| I-2 | Inactive user `D→A`: future tenant table | 0 rows |
| I-3 | Inactive user `D→A`: own `app_users` row | visible (documented) |
| I-4 | Inactive user `D→A`: own membership row | visible (documented) |
| I-5 | **Inactive tenant** `T→F`: `SELECT tenants` | 0 rows |
| I-6 | **Inactive membership** `A→E`: `SELECT tenants` | 0 rows |
| I-7 | Helper directly: `(A, D)`, `(T, F)`, `(A, E)` | all `false` |
| I-8 | Reactivate `D`/`T`/`E` | access restored |
| I-9 | Inactive user cannot read another user’s row | 0 rows |
| I-10 | Inactive tenant’s membership row is not readable by another user | 0 rows |

### J. Helper exposure (new)

| # | Test | Expected |
|---|---|---|
| J-1 | Runtime `EXECUTE` on helper | `true` (required by policies) |
| J-2 | `PUBLIC` `EXECUTE` on helper | `false` |
| J-3 | Direct call under valid context | boolean |
| J-4 | **Documented oracle**: `(A, A)` → `true`; `(A, C)` → `false`; `(B, A)` → `false`; `(B, C)` → `true` | as stated — proves probing is possible and accepted |
| J-5 | Inactive vs missing both return `false` | no distinct error |
| J-6 | Return type | single boolean, no rows |
| J-7 | Helper cannot return identifiers or row data | `proretset = false` |
| J-8 | Malformed UUID argument via GUC | `22P02` |
| J-9 | Helper cannot be used to read `app_users` | returns boolean only |
| J-10 | Revoking `EXECUTE` breaks policy evaluation (manual, disposable DB) | `42501` on `SELECT tenants` |

### K. Down migration restoration (new)

| # | Test | Expected |
|---|---|---|
| K-1 | Fresh DB, apply 0001 only; snapshot schema ACLs, default ACLs | baseline recorded |
| K-2 | Apply 0002; assert hardened | write grants gone, public `USAGE` gone |
| K-3 | Apply down | app tables/functions absent |
| K-4 | Compare effective privileges with K-1 | exact match: `app` `USAGE`, `public` `USAGE`, table default `SELECT, INSERT, UPDATE, DELETE`, sequence default `USAGE, SELECT`, function default `EXECUTE` to `PUBLIC` |
| K-5 | `pg_default_acl` function row | absent, or normalised `{=X/<owner>}` equivalent |
| K-6 | Re-apply 0002 | succeeds |
| K-7 | Down with a dependent future table present | fails without `CASCADE` (guard) |
| K-8 | Database-level grants | unchanged by up/down (admin-owned) |

### L. Assertion validator (new)

| # | Test | Expected |
|---|---|---|
| L-1 | Correct identity (`searchPath = "pg_catalog"`) | `[]` |
| L-2 | `currentUser = app_migrator` | problem reported |
| L-3 | `rolsuper = true` | problem reported |
| L-4 | `rolinherit = true` | problem reported |
| L-5 | `rolcreaterole = true` | problem reported |
| L-6 | `rolcreatedb = true` | problem reported |
| L-7 | `rolreplication = true` | problem reported |
| L-8 | `rolbypassrls = true` | problem reported |
| L-9 | `rowSecurity = off` | problem reported |
| L-10 | `searchPath = "pg_catalog"` | accepted |
| L-11 | `searchPath = "$user", pg_catalog` | rejected |
| L-12 | `searchPath = "pg_catalog, public"` | rejected |
| L-13 | `searchPath = "public, pg_catalog"` | rejected |
| L-14 | `searchPath = ""` | rejected |
| L-15 | `searchPath = "   "` | rejected |
| L-16 | `searchPath = "pg_catalog,"` (trailing comma) | rejected |
| L-17 | `searchPath = '"pg_catalog"'` (quoted) | accepted |
| L-18 | `searchPath = '"PG_CATALOG"'` (quoted, upper case) | rejected |
| L-19 | `searchPath = "PG_CATALOG"` (unquoted, upper case) | accepted (PostgreSQL folds unquoted identifiers) |
| L-20 | `searchPath = "  pg_catalog  "` (surrounding whitespace) | accepted |
| L-21 | `searchPath = '"$user"'` (quoted `$user`) | rejected |
| L-22 | `searchPath = "pg_catalog.pg_catalog"` | rejected |
| L-23 | `searchPath = "pg_catalog; DROP TABLE app.tenants"` | rejected |
| L-24 | `searchPath = null` or non-string | rejected |
| L-25 | `defaultTransactionReadOnly = off` | problem reported |
| L-26 | `canConnect = false` | problem reported |
| L-27 | `canCreateInDb = true` | problem reported |
| L-28 | `canCreateTemp = true` | problem reported |
| L-29 | `appUsage = false` | problem reported |
| L-30 | `appCreate = true` | problem reported |
| L-31 | `publicUsage = true` | problem reported |
| L-32 | Multiple violations | all reported |

Note: L-10 to L-24 target `isExpectedSearchPath()` directly. They are unit tests of the pure function, not integration tests, and require no database. Their design is documented here; none has been executed.

### Acceptance criteria

1. All three tables have RLS enabled and forced.
2. Access requires an active membership **and** an active user **and** an active tenant.
3. Runtime cannot read another tenant’s rows, even with a forged context, unless the forged user is an active member of that tenant.
4. Runtime can see only its own identity row and its own membership rows.
5. Runtime cannot insert, update, or delete anything, under either the read-only guardrail (`25006`) or an explicit read-write transaction (`42501`); deactivation and slug changes are impossible.
6. Missing or invalid context fails closed for reads and is impossible for writes.
7. Audit metadata is server-controlled; creation metadata is immutable.
8. The application refuses to serve database traffic unless the connection matches every field in §7.1, and exits non-zero at startup if any check fails (§7.7).
9. The helper’s direct-execution oracle is documented, bounded, and accepted; no claim is made that it is prevented.
10. The down migration restores 0001 privileges exactly (effective), including `SELECT` and sequence defaults.
11. Administrator operations are clearly separated from migration changes, and explicit `CONNECT` is preserved for both application roles.
12. The effective `search_path` is accepted only when it is exactly `pg_catalog` (quoted canonical form and unquoted case-folding included); every other value is rejected.
13. Lint, typecheck, tests, and build remain clean.

---

## 13. Security gaps register (v4)

| # | Gap | Status |
|---|---|---|
| 1 | No runtime role assertion | Addressed (§7) |
| 2 | Context trusted, not validated | Partly; three-way gate added; session derivation deferred to auth |
| 3 | Pool exported / raw queries bypass context | Addressed by rule (§7.6) |
| 4 | No nested-transaction guard | Addressed (§7.6) |
| 5 | `app.user_id = ''` cast hazard | Addressed (`nullif`) |
| 6 | PUBLIC holds `CONNECT`/`TEMP` | Admin step required (§5.4); assertion enforces; explicit `CONNECT` re-granted first |
| 7 | Runtime `USAGE` on `public` | Addressed (revoked in 0002) |
| 8 | `search_path` includes `public` | Addressed (role + pool + strict assertion) |
| 9 | Default privileges grant DML | Addressed (revoke all) |
| 10 | No immutable audit log | Deferred to later milestone |
| 11 | Global email uniqueness leaks existence | Deferred to auth milestone |
| 12 | Migrator credentials are powerful | Documented; separate secret and rotation |
| 13 | Advisory lock waits indefinitely | Open; separate change |
| 14 | TLS optional in dev | Open; enforce when deployed |
| 15 | No authentication | By design; no route may use tenant tables |
| 16 | SECURITY DEFINER surface | Bounded and accepted (§3) |
| 17 | Helper boolean oracle | **Accepted residual risk** (§3.5) |
| 18 | Runtime write path untested under RLS | Accepted; no writes exist; deferred test |
| 19 | `ALTER DEFAULT PRIVILEGES` affects only future objects | Documented; explicit revoke in 0002 |
| 20 | Admin hardening not applied on existing volumes | Approval item (§15, decision 8) |
| 21 | v3 `normaliseSearchPath()` silently dropped `$user` and accepted extra entries | Replaced with strict `isExpectedSearchPath()`; 15 unit cases (§7.3, L-10–L-24) |
| 22 | Assertion failure only surfaced lazily | Startup gate in `instrumentation.ts`; process exits non-zero (§7.7) |
| 23 | Test harness relied on temp tables that hardened roles cannot create | disposable `app_test` schema (§12) |

---

## 14. Consistency review log (v2 issues found and fixed)

| # | v2 issue | v3 fix |
|---|---|---|
| 1 | Down omitted `SELECT` from table defaults | restored `SELECT, INSERT, UPDATE, DELETE` |
| 2 | Down omitted sequence defaults | restored `USAGE, SELECT ON SEQUENCES` |
| 3 | Down omitted function default restoration | added `GRANT EXECUTE ON FUNCTIONS TO PUBLIC` |
| 4 | Down omitted `USAGE ON SCHEMA app` | added for exactness |
| 5 | Default-privilege revoke ran after table creation, relying on a later `REVOKE` | moved before table creation; explicit `REVOKE` kept as a safety net |
| 6 | Assertion used `to_regclass('public.schema_migrations')` after revoking `public` `USAGE` | removed; ledger checked via OID in tests |
| 7 | Assertion omitted `rolinherit`, `rolcreaterole`, `rolcreatedb`, `rolreplication`, `TEMP`, `search_path`, read-only | added all |
| 8 | `require_tenant_id()` was granted to runtime but unused | no runtime grant; documented as reserved |
| 9 | `stamp_row_audit()` grant rationale unclear | explicitly not granted; trigger execution semantics documented |
| 10 | `search_path` set in two places without precedence note | documented; assertion checks the effective value |
| 11 | `default_transaction_read_only` called optional but untested | adopted, configured, asserted |
| 12 | Health route imported `getPool` directly, contradicting the boundary | `pingDatabase()` via barrel |
| 13 | Membership gate ignored user/tenant active state | three-way gate |
| 14 | “No arguments prevents enumeration” was false | corrected analysis (§3) |
| 15 | `AsyncLocalStorage` guard placement ambiguous | guard before connect; `run()` covers work and `COMMIT` |
| 16 | Down `DROP TABLE` behaviour with dependants unspecified | documented as intentional no-`CASCADE` guard |
| 17 | Read-only mode changes the first error from `42501` to `25006`, contradicting write-denial expectations | tests split: explicit read-write transaction for privilege (`42501`), default mode for guardrail (`25006`) |
| 18 | v2 claimed 38 tests but listed 60 | v3 counts accurately (111) and states the grouping |
| 19 | Draft v3 created the `LANGUAGE sql` authorization helper before the tables it reads | SQL bodies are validated at `CREATE` time; helper moved after table creation, and section order renumbered |

### 14.1 v3 → v4 issues found and fixed

| # | v3 issue | v4 fix |
|---|---|---|
| 1 | `normaliseSearchPath()` stripped quotes and removed `$user`, so `"$user", pg_catalog` was accepted as `pg_catalog` | strict `isExpectedSearchPath()`; only surrounding whitespace, the quoted canonical form, and unquoted case-folding are tolerated |
| 2 | Search-path assertion had one test case | 15 unit cases covering ordering, empty, malformed, quoted, case, injection-shaped, and non-string input (L-10–L-24) |
| 3 | Helper `row_security` behaviour was not pinned | `SET row_security = on` added to the function; test A-11 |
| 4 | Helper volatility and owner `EXECUTE` were not asserted | tests A-12 and A-13 |
| 5 | Admin sequence revoked `PUBLIC` `CONNECT` without first re-asserting explicit grants in the same block | explicit `GRANT CONNECT` to both roles before the `REVOKE`, with a verification query |
| 6 | Fail-closed behaviour was implied, not specified | `instrumentation.ts` startup gate, non-zero exit, `503` on later drift (§7.7) |
| 7 | Test harness used temp tables that a hardened `app_runtime`/`app_migrator` cannot create | disposable `app_test` schema owned by `app_migrator` |
| 8 | Remaining risks were scattered across the document | consolidated honest list (§16) |
| 9 | Default-privilege round-trip was described but not tabulated | explicit baseline → up → down comparison (§1.4) |

---

## 15. Decisions needing confirmation

1. **Three-way authorization gate** — active membership + active user + active tenant.
2. **Read-only runtime**, including `default_transaction_read_only = on`.
3. **Accept the helper’s boolean oracle** as a bounded residual risk; no claim that it is prevented.
4. **Self-only membership visibility**, including for inactive users.
5. **Audit semantics** — silently normalise caller-supplied values.
6. **Default privileges** — revoke `ALL` on future tables and `EXECUTE` on future functions.
7. **Single `0002` migration** for tables + policies + grants.
8. **Admin hardening approval** — run §5.4 as `postgres` on the existing dev database, and add the same statements to the init script for fresh volumes. The block now grants explicit `CONNECT` to both roles before revoking it from `PUBLIC`.
9. **`require_tenant_id()`** — keep defined but not granted until the write milestone.
10. **Separate change** for runner `lock_timeout` and TLS enforcement.
11. **Strict search-path assertion** — accept only `pg_catalog` (plus its quoted canonical form and unquoted case-folding); reject every other effective value.
12. **Startup gate** — `instrumentation.ts` calls `assertRuntimeRole()` and exits non-zero on any failure; health returns `503` on later drift.
13. **Test isolation** — disposable `app_test` schema instead of temp tables, because hardened roles hold no `TEMP`.

---

## 16. Remaining unresolved risks (honest list)

These are not fixed by v4. Some are deferred by design; others are accepted.

| # | Risk | Why it remains | Mitigation / owner |
|---|---|---|---|
| R1 | **Boolean oracle** — `app.current_tenant_is_authorized()` can be probed for any `(tenant, user)` pair by a principal with arbitrary SQL | RLS policy evaluation requires `EXECUTE`; revoking it breaks all tenant reads; inlining recurses on `tenants.is_active` | Bounded to a boolean; no identifiers; accepted (§3.5) |
| R2 | **GUC trust** — a principal with arbitrary SQL can set `app.tenant_id` / `app.user_id` to any value | `set_config` is not authenticated; there is no signed context | Reduces impact via three-way gate; real fix is parameterised code and, later, deriving context from a verified session |
| R3 | **No authentication** — nothing proves the claimed `user_id` | Out of scope for this milestone | No route may read tenant tables until auth exists |
| R4 | **Runtime credential compromise** — read access to every tenant the compromised user is an active member of | Inherent to a shared runtime role | Read-only, `NOBYPASSRLS`, connection limit, TLS, rotation, monitoring |
| R5 | **Migrator credential compromise** — full DDL and data access | Migration role is necessarily powerful | Separate secret, never in the app, network restriction, rotation |
| R6 | **Admin hardening is manual on existing volumes** | Init scripts run only on fresh volumes | Approval item (§15, decision 8); startup assertion fails closed until applied |
| R7 | **`ALTER DEFAULT PRIVILEGES` is owner- and schema-scoped** | Applies only to objects created by the executing role in `app` | 0002 revokes defaults as `app_migrator`; explicit revoke on existing tables; future roles would need their own defaults |
| R8 | **`pg_default_acl` normalisation** | PostgreSQL has no “drop default privilege” statement | Effective-equality test K-4/K-5 permits only the canonical row |
| R9 | **Advisory lock can wait indefinitely** | Runner change not in scope | Separate change (§15, decision 10) |
| R10 | **TLS is optional in development** | Local Docker Compose uses plain TCP | Enforce `DB_SSL=true` + `verify-full` when deployed |
| R11 | **No immutable audit log** | Audit-event storage is a later milestone | Current audit columns are server-set and immutable on update, but not tamper-evident |
| R12 | **Global email uniqueness leaks account existence** | `app_users.email` is globally unique | Deferred to the auth milestone; no runtime access to other users’ rows |
| R13 | **Write path under RLS is untested** | No write grants exist, so there is nothing to test | Deferred until the write milestone; the staged policy is documented but inert |
| R14 | **Function owner is the migration role** | Simplest correct choice for `SECURITY DEFINER` | Future hardening: dedicated `NOLOGIN` owner with `SELECT` only on the three tables |
| R15 | **Tests are designed, not executed** | This milestone is documentation-only | Nothing in §12 has been run against a database; claims are design intent only |

---

## 17. Explicitly out of scope (unchanged from v3)

Authentication, sessions, credentials, MFA, RBAC, invitations, membership administration, audit-event storage, tenant settings, branches, banking or Shariah domain tables, seed data, and any HTTP route over tenant data.

---

*No migration file was created or edited. No SQL was executed. The database was not modified. No application source was changed. No Docker configuration was changed. No test was executed; every test in §12 is a documented design, not a result. Implementation waits for human approval.*
