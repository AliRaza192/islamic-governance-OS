# Milestone 2 — Implementation Checklist (V4)

- **Status:** Readiness review complete; PR 2 (`app_auth` role preparation) and PR 3 (`0003` SQL + tests) complete — `0003` is **not applied**; awaiting approval before database changes
- **Date:** 28 November 2026 (PR 2 and PR 3 records added 30 November 2026)
- **Source specification:** `docs/design/milestone-2-tenancy-identity-v4.md`
- **Scope:** Tenancy and identity only. No authentication, sessions, RBAC, business, or Shariah modules.
- **Database rule for this task:** no migration applied, no admin hardening executed, no data changed.

---

## 1. Baseline verification

### 1.1 Git and scaffold

| Check | Result |
|---|---|
| Branch | `main` |
| Commits | **0** — Git identity (`user.name` / `user.email`) is still not configured |
| Working tree | 45 files staged (including this checklist), no unstaged or untracked work at risk |
| `.env.local` | Present, git-ignored, mode `600`, not staged |
| Lint | Clean |
| TypeScript (`tsc --noEmit`) | Clean |
| Unit tests | 2 files / 8 tests passed at baseline (now 3 files / 49 tests after PR 3) |
| Production build | Previously verified; no source changed in this task |

No existing file was overwritten or discarded.

### 1.2 Database baseline (read-only inspection)

Container `igos-postgres` is healthy. Migration `0001_baseline` is applied.

| Item | Observed value |
|---|---|
| `app` schema tables | **0** |
| `public` tables | `schema_migrations` only, owned by `app_migrator` |
| `app` schema owner | `app_migrator` |
| `public` schema owner | `app_migrator` |
| `app_migrator` attributes | `NOSUPERUSER`, `NOINHERIT`, `NOCREATEROLE`, `NOCREATEDB`, `NOREPLICATION`, `NOBYPASSRLS`, `LOGIN` |
| `app_runtime` attributes | Same as above |
| `app_runtime` connection limit | `-1` (unlimited) |
| Default ACL, tables in `app` | `app_runtime=arwd/app_migrator` (`SELECT, INSERT, UPDATE, DELETE`) |
| Default ACL, sequences in `app` | `app_runtime=rU/app_migrator` (`SELECT, USAGE`) |
| Default ACL, functions in `app` | No row — built-in `EXECUTE` to `PUBLIC` applies |
| Database ACL | `PUBLIC` has `TEMP` and `CONNECT`; `app_migrator` has `CREATE` and `CONNECT`; `app_runtime` has `CONNECT` |
| `app_runtime` schema privileges | `USAGE` on `app`; `USAGE` on `public`; no `CREATE` on `app` |
| `app_runtime` on `public.schema_migrations` | No `SELECT`, no `INSERT` |
| Role settings (`rolconfig`) | None on either role |

This is the **unhardened** baseline. It matches V4 §1 exactly and is the state the `0002` down migration must restore.

### 1.3 Migration runner assumptions

Verified by reading `scripts/db/migrate.mts` and running `npm run db:status` (no migration applied).

| Assumption | Status |
|---|---|
| `MIGRATION_DATABASE_URL` uses `app_migrator` | Present and working; `db:status` reports `0001_baseline applied` |
| One transaction per migration | Yes — `BEGIN` → SQL → ledger row → `COMMIT` |
| Multi-statement SQL file | Yes — `client.query(upSql)` with no parameters uses the simple protocol |
| Ledger | `public.schema_migrations`, created and owned by `app_migrator` |
| Checksum verification | Up-file SHA-256 verified on every run; drift aborts |
| Advisory lock | `pg_advisory_lock(720261127)` |
| `--dry-run`, `--to`, `status` | Supported |
| `down` | One step; destructive down requires `--allow-destructive` |
| `-- migrate:destructive` marker | Required in the `0002` down file |
| `0001` unchanged | Yes — checksum verification passes |

`0002` is fully transactional, so it needs no `-- migrate:no-transaction` directive.

---

## 2. Conflict register — V4 vs current codebase

| ID | V4 requirement | Current state | Resolution | Phase |
|---|---|---|---|---|
| C1 | `src/db/index.ts` is the only public DB entry point; direct pool imports blocked (§7.6) | No barrel; `src/app/api/health/route.ts` imports `@/db/pool` | Create barrel; update health route; add ESLint rule | 4 |
| C2 | Pool sets `search_path=pg_catalog` and `default_transaction_read_only=on` (§7.4) | Neither is set | Add `options` to `PoolConfig` | 4 |
| C3 | Nested `withTransaction()` is rejected; invalid UUIDs rejected before SQL (§7.6, F-4/F-5) | No guard, no validation | Add `AsyncLocalStorage` guard and UUID check | 4 |
| C4 | Startup gate in `src/instrumentation.ts` fails closed (§7.7) | File absent | Add **after** admin hardening, not before | 5 |
| C5 | `assertRuntimeRole`, `evaluateRuntimeIdentity`, `isExpectedSearchPath` exist (§7.1–7.3) | None exist | Create pure module, assertion module, health helper | 3–4 |
| C6 | Hardened runtime: no `TEMP`, no `public` `USAGE`, role settings applied (§5.4, §7.1) | `TEMP` via `PUBLIC`; `USAGE` on `public`; no role settings | `0002` removes `public` `USAGE`; `TEMP` and role settings require deferred admin hardening | 2, 5 |
| C7 | `default_transaction_read_only = on` at role level (§5.4) | Not set | Pool option covers the app now; role setting in Phase 5 | 4, 5 |
| C8 | Down restores 0001 default ACLs, including sequence defaults (§9.2) | Baseline table `arwd`, sequence `rU`, no function row | Down adds a normalized function default row; assert effective equality (K-4/K-5) | 1–2 |
| C9 | `instrumentation.ts` runs at server start, not during build | Next.js may load instrumentation during build | Guard `NEXT_PHASE === "phase-production-build"` and `NEXT_RUNTIME === "nodejs"` | 5 |
| C10 | Health response leaks no details (§7.7) | Current route returns generic status only | Keep generic `503`; never return assertion text | 4 |
| C11 | `current_tenant_is_authorized()` pins `row_security = on` (§3.6) | Not yet created | Apply as written; `row_security` is a user-settable GUC (verified) | 1 |
| C12 | Destructive down requires `--allow-destructive` (§9.2) | Runner supports it | Keep marker; document the rollback command | 2 |
| C13 | `app_migrator` is `NOINHERIT`, so `FORCE RLS` needs owner policies (§3.6) | Role is `NOINHERIT` | Apply the three `*_migrator_all` policies as written | 1–2 |
| C14 | Pure validator must be unit-testable without roles | `server-only` throws outside the React server runtime | Keep `runtime-identity.ts` free of `server-only` | 3 |
| C15 | Assertion result is memoised after success (§7.7) **and** health detects later drift (§7.7) | Contradictory as written | Memoise the startup assertion; give health an uncached `checkRuntimeIdentity()` | 4 |
| C16 | Tests that expect `42501` must run in a read-write transaction (§5.4) | Read-only guardrail not yet enabled | Follow V4 group C split (`25006` default, `42501` explicit read-write) | 6 |
| C17 | Integration harness must not use temp tables (§12) | Hardened roles will have no `TEMP` | Use the disposable `app_test` schema | 6 |

### 2.1 The one blocking sequencing issue

The startup gate cannot be enabled until **both** of these are true:

1. `0002` has been applied (removes `public` `USAGE`).
2. Admin hardening (§5.4) has been applied (removes `TEMP`, sets role settings).

Until then, `evaluateRuntimeIdentity()` will correctly report `canCreateTemp = true` (and possibly `searchPath` / `default_transaction_read_only` before the pool change). This is expected fail-closed behaviour, not a bug. The gate is therefore scheduled **after** hardening.

---

## 3. Exact file inventory

### 3.1 Create

| File | Purpose | Phase |
|---|---|---|
| `migrations/0002_tenancy_identity.up.sql` | Tables, functions, triggers, RLS, grants — verbatim from V4 §9.1 | 1 |
| `migrations/0002_tenancy_identity.down.sql` | Drop objects and restore 0001 privileges — verbatim from V4 §9.2 | 1 |
| `src/db/runtime-identity.ts` | `RuntimeIdentity` type, `evaluateRuntimeIdentity()`, `isExpectedSearchPath()`; no `server-only` | 3 |
| `src/db/runtime-assertion.ts` | `assertRuntimeRole()` and `checkRuntimeIdentity()`; SQL fetch and mapping | 4 |
| `src/db/health.ts` | `pingDatabase()` using the uncached identity check | 4 |
| `src/db/index.ts` | Barrel: `withTransaction`, `assertRuntimeRole`, `pingDatabase`, `closePool` | 4 |
| `src/instrumentation.ts` | Startup gate: assert, log, exit non-zero | 5 |
| `tests/unit/runtime-identity.test.ts` | Group L: 32 validator cases, including 15 search-path cases | 3 |
| `tests/integration/tenancy-identity.test.ts` | Groups A–K against a real database | 6 |
| `docs/implementation/milestone-2-checklist.md` | This file | 0 |

### 3.2 Modify

| File | Change | Phase |
|---|---|---|
| `src/db/pool.ts` | Add `options: "-c search_path=pg_catalog -c default_transaction_read_only=on"` | 4 |
| `src/db/tx.ts` | Nested-transaction guard, UUID validation, typed errors | 4 |
| `src/app/api/health/route.ts` | Import `pingDatabase` from `@/db`; remove direct pool import | 4 |
| `eslint.config.mjs` | Block `@/db/pool` and `**/db/pool` outside `src/db/**` | 4 |
| `docker/postgres/init/01-roles.sh` | Add §5.4 admin statements for fresh volumes | 5 |
| `README.md` / `IMPLEMENTATION_PLAN.md` | Record Milestone 2 implementation status | 7 |

### 3.3 Explicitly do not touch

- `migrations/0001_baseline.{up,down}.sql` — checksum-protected.
- `docker-compose.yml` — no change needed.
- `scripts/db/migrate.mts` — compatible with `0002`; `lock_timeout` is a separate change.
- `.env.local` — never read, print, or commit.
- Any authentication, session, RBAC, business, or Shariah code.

---

## 4. `0002_tenancy_identity` implementation plan

The exact SQL is V4 §9.1 and §9.2. The migration files will be copied verbatim; no redesign.

### 4.1 Up — object order (transactional)

1. **Default privileges first**
   - `ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE ALL ON TABLES FROM app_runtime;`
   - `ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;`
   - Rationale: new tables/functions must not inherit write or public-execute grants.
2. **Context helpers and audit trigger** (no table references)
   - `app.current_tenant_id()`, `app.current_user_id()`, `app.require_tenant_id()`, `app.stamp_row_audit()`.
   - All pin `search_path = pg_catalog, pg_temp`.
3. **Tables and indexes**
   - `app.app_users` (global identity), `app.tenants` (tenant root), `app.tenant_memberships` (composite PK).
   - Self-referential audit FKs; tenant/membership FKs; unique email and slug indexes.
4. **Authorization helper** — after tables, because `LANGUAGE sql` bodies are validated at `CREATE` time.
   - `app.current_tenant_is_authorized()`: `SECURITY DEFINER`, `STABLE`, `search_path` pinned, `row_security = on`.
   - Three-way gate: active membership **and** active user **and** active tenant.
5. **Function privileges**
   - Revoke `ALL` from `PUBLIC` on all five functions.
   - Grant `EXECUTE` to `app_runtime` only for `current_tenant_id`, `current_user_id`, `current_tenant_is_authorized`.
   - `require_tenant_id` reserved; `stamp_row_audit` needs no runtime grant.
6. **Audit triggers** on all three tables.
7. **RLS**
   - `ENABLE` and `FORCE` on all three tables.
   - Permissive `*_migrator_all` policy per table (owner is subject to `FORCE RLS`).
   - Runtime `SELECT` policies: tenant-authorized, self-only identity, self-only membership.
8. **Table and schema privileges**
   - `GRANT USAGE ON SCHEMA app TO app_runtime;`
   - `REVOKE ALL` on the three tables from `app_runtime`; `GRANT SELECT` only.
   - `REVOKE USAGE ON SCHEMA public FROM app_runtime;`
9. **Comments** on tables, selected columns, and the authorization helper.

### 4.2 Down — object order (destructive)

1. `DROP TABLE IF EXISTS app.tenant_memberships;`
2. `DROP TABLE IF EXISTS app.tenants;`
3. `DROP TABLE IF EXISTS app.app_users;`
4. Drop functions in dependency order: `stamp_row_audit`, `current_tenant_is_authorized`, `require_tenant_id`, `current_user_id`, `current_tenant_id`.
5. `GRANT USAGE ON SCHEMA app TO app_runtime;`
6. `GRANT USAGE ON SCHEMA public TO app_runtime;`
7. `ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;`
8. `ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;`
9. `ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT EXECUTE ON FUNCTIONS TO PUBLIC;`
10. Keep `-- migrate:destructive`.

No `CASCADE`: a future dependent table must make the rollback fail rather than silently delete data.

### 4.3 Verification after apply (read-only)

```sql
-- Tables and RLS
SELECT relname, relrowsecurity, relforcerowsecurity
FROM pg_class
WHERE oid IN ('app.app_users'::regclass, 'app.tenants'::regclass, 'app.tenant_memberships'::regclass);

-- Policies
SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'app'
ORDER BY tablename, policyname;

-- Table privileges
SELECT has_table_privilege('app_runtime', 'app.tenants', 'SELECT') AS sel,
       has_table_privilege('app_runtime', 'app.tenants', 'INSERT') AS ins,
       has_table_privilege('app_runtime', 'app.tenants', 'UPDATE') AS upd,
       has_table_privilege('app_runtime', 'app.tenants', 'DELETE') AS del;

-- Function properties
SELECT p.proname, p.prosecdef, p.proretset, p.provolatile, p.proconfig,
       pg_get_userbyid(p.proowner) AS owner
FROM pg_proc p
WHERE p.pronamespace = 'app'::regnamespace
ORDER BY p.proname;

-- Default ACLs
SELECT defaclobjtype, defaclacl
FROM pg_default_acl d
JOIN pg_namespace n ON n.oid = d.defaclnamespace
WHERE n.nspname = 'app';

-- Public schema revoked
SELECT has_schema_privilege('app_runtime', 'public', 'USAGE') AS public_usage;
```

### 4.4 Rollback verification

- Run `npm run db:rollback -- --allow-destructive`.
- Confirm the three tables and five functions are gone.
- Confirm `pg_default_acl` matches the baseline: table `arwd`, sequence `rU`, function row absent or normalized `{=X/<owner>}`.
- Confirm `app_runtime` has `USAGE` on `public` again.
- Confirm the `app` schema still exists (owned by `0001`).
- Re-apply `0002` to prove the round-trip.

---

## 5. Phased implementation steps

### Phase 0 — Readiness (this task) — complete
- [x] Inspect Git, scaffold, migrations, Docker, runner, database.
- [x] Record baseline and conflicts.
- [x] Write this checklist.
- [ ] Human review.

### Phase 1 — Migration files only (no apply)
- [ ] Create `0002_tenancy_identity.up.sql` from V4 §9.1.
- [ ] Create `0002_tenancy_identity.down.sql` from V4 §9.2.
- [ ] Run `npm test` (file conventions).
- [ ] Run `npm run db:migrate -- --dry-run --to 0002` (no apply).
- [ ] Review the SQL diff against V4.

### Phase 2 — Apply `0002` to the dev database (requires approval)
- [ ] `npm run db:migrate`.
- [ ] Run §4.3 verification queries.
- [ ] Confirm `0001` checksum still passes.
- [ ] Do **not** run admin hardening yet.

### Phase 3 — Pure runtime identity module + unit tests
- [ ] Create `src/db/runtime-identity.ts`.
- [ ] Create `tests/unit/runtime-identity.test.ts` (group L, 32 cases).
- [ ] Run `npm test`, `npm run lint`, `npm run typecheck`.

### Phase 4 — DB boundary and context hardening (code only)
- [ ] Create `src/db/runtime-assertion.ts`, `src/db/health.ts`, `src/db/index.ts`.
- [ ] Add pool `options`.
- [ ] Add nested-transaction guard and UUID validation to `tx.ts`.
- [ ] Update health route to `pingDatabase()`.
- [ ] Add ESLint `no-restricted-imports` rule.
- [ ] Run lint, typecheck, tests, build.
- [ ] Do **not** add `src/instrumentation.ts` yet.

### Phase 5 — Admin hardening + startup gate (requires approval)
- [ ] Run V4 §5.4 as `postgres` on the dev database.
- [ ] Update `docker/postgres/init/01-roles.sh` for fresh volumes.
- [ ] Verify `TEMP`, `public` `USAGE`, `search_path`, read-only, and connection limit.
- [ ] Create `src/instrumentation.ts` with the startup gate.
- [ ] Start the server; confirm the gate passes and a deliberately wrong role fails.

### Phase 6 — Integration tests
- [ ] Create a dedicated test database and `app_test` schema.
- [ ] Implement V4 §12 groups A–K.
- [ ] Run as `app_runtime`; never as `app_migrator` or `postgres`.

### Phase 7 — Documentation and status
- [ ] Update README and `IMPLEMENTATION_PLAN.md`.
- [ ] Record the applied migration and hardening steps.

---

## 6. Test plan summary

| Group | Scope | Phase |
|---|---|---|
| L | Pure validator: 32 cases, including 15 search-path cases | 3 |
| A | Schema/RLS invariants: RLS forced, policy counts, grants, helper properties | 6 |
| B | Read isolation and three-way authorization | 6 |
| C | Write denial (`25006` default, `42501` explicit read-write) | 6 |
| D | Audit metadata immutability | 6 |
| E | Cross-tenant integrity and composite keys | 6 |
| F | Context lifecycle, nested guard, invalid UUID | 6 |
| G | Runtime pool assertions (wrong role, superuser, correct role) | 6 |
| H | Lint, typecheck, tests, build, up/down/up | 1–7 |
| I | Activation-state gating (inactive user/tenant/membership) | 6 |
| J | Helper exposure and documented boolean oracle | 6 |
| K | Down-migration restoration | 2, 6 |

No new test has been executed yet. The 8 existing scaffold tests pass.

---

## 7. Open decisions requiring approval

1. **Git identity and initial commit.** The repository still has 0 commits. Safe incremental work needs a baseline commit. Provide `user.name` / `user.email`, then commit the staged scaffold before Phase 1.
2. **Apply `0002` to the existing dev database.** Phase 2 changes schema only, not data, but it is a database change and needs approval.
3. **Admin hardening on the existing dev database.** Phase 5 changes role privileges and settings. It is deferred and needs explicit approval.
4. **Startup gate timing.** Recommended: after Phase 5. Do not enable it earlier, or the dev server will correctly refuse to start.
5. **Test database strategy.** V4 says a dedicated test database; confirm whether to create a separate database or reuse the dev database with the `app_test` schema.
6. **`assertRuntimeRole` memoisation.** V4 §7.7 is internally contradictory. Recommended resolution: memoise the startup assertion, but let health use an uncached `checkRuntimeIdentity()`.
7. **`docker/postgres/init/01-roles.sh`.** Update only in Phase 5; existing volumes do not re-run init scripts.

---

## 8. Proposed first coding change (smallest safe PR)

**PR 1 — migration files only, not applied:**

1. Create `migrations/0002_tenancy_identity.up.sql` and `.down.sql` verbatim from V4 §9.1/§9.2.
2. Run `npm test` and `npm run db:migrate -- --dry-run --to 0002`.
3. Report the diff and the dry-run output.
4. Stop for review before applying anything.

This keeps the first change reviewable in isolation and leaves the database untouched.

---

## 9. PR 2 — `app_auth` role preparation (30 November 2026)

**Scope:** prepare a separate least-privilege authentication role without creating it and without touching the database or container. No migration, no privilege grant, no application auth code.

**Design reference:** `docs/design/milestone-2-auth-session-architecture-v4.md` §2.2, §3.1; `docs/reports/2026-11-30-milestone-2-balanced-implementation-plan.md` §4.

### 9.1 Files changed

| File | Change |
|---|---|
| `docker/postgres/init/01-roles.sh` | Requires `POSTGRES_AUTH_PASSWORD`; idempotently creates `app_auth` (`LOGIN`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOINHERIT`, `NOBYPASSRLS`); sets `CONNECTION LIMIT 10`, `search_path = pg_catalog`, `statement_timeout = 10s`, `lock_timeout = 5s`, `idle_in_transaction_session_timeout = 15s`, `row_security = on`; grants database `CONNECT` only. Existing `app_migrator` / `app_runtime` statements are unchanged. |
| `.env.example` | Adds placeholder-only entries for `POSTGRES_AUTH_PASSWORD`, `AUTH_DATABASE_URL`, `AUTH_CSRF_KEYS`, `AUTH_CSRF_ACTIVE_KID`, `CSRF_MAX_AGE`, `CSRF_RENEW_AFTER`, `CSRF_RENEW_LEAD`. No real secret. |
| `docs/runbooks/app-auth-role.md` | New runbook: fresh-volume vs. existing-volume setup, the first-boot-only caveat for init scripts, read-only verification SQL, secret handling and rotation. |
| `docs/implementation/milestone-2-checklist.md` | This PR 2 record. |

### 9.2 Privilege boundary

- `app_auth` receives **no** `CREATE` on the database, no `TEMP` grant of its own, no schema `USAGE`/`CREATE`, and no table, sequence, function, or role-membership privilege from the init script.
- `app_runtime` and `app_migrator` creation, settings, and grants are unchanged.
- `0003_auth_sessions` SQL files were created later in PR 3 (not applied); they grant the auth-table privileges and identity `SELECT` at that point.

### 9.3 Verification (no database or container change)

| Check | Result |
|---|---|
| `bash -n docker/postgres/init/01-roles.sh` | Pass |
| `shellcheck docker/postgres/init/01-roles.sh` | Not run — shellcheck is not installed |
| `docker compose --env-file .env.local config` | Pass (configuration parsed; no container started) |
| `npm run lint` | Pass |
| `npm run typecheck` | Pass |
| `npm test` | Pass — 2 files / 8 tests at PR 2; 3 files / 49 tests after PR 3 |
| Role creation idempotent | Yes — `WHERE NOT EXISTS (SELECT 1 FROM pg_roles ...)` + `\gexec` |
| `.env.example` contains real secrets | No — placeholders only |
| Database/Docker state changed | No — no `docker` lifecycle command and no SQL executed |

### 9.4 Residual and open items

- `app_auth` still inherits `TEMP` via `PUBLIC` until the deferred admin hardening; documented as a known residual in the runbook §6.
- Existing volumes do not re-run the init script; role creation there is a separate, approval-gated administrator step (PR 4) documented in the runbook §3.

---

## 10. PR 3 — `0003_auth_sessions` SQL and tests (30 November 2026)

**Scope:** review the authentication schema SQL and structural tests, and fix rollback defect C1. No migration was applied; no role was created; no database state was changed.

**Decisions recorded:** Authentication Architecture v4 **§3.2 is retained** for the initial release; proposed **§3.3 is not adopted**; the previously discussed 12-function design is not introduced; `sessions.csrf_hash` is not added; C2–C6 are deferred to PR 6/7/9.

### 10.1 Files

| File | Change |
|---|---|
| `migrations/0003_auth_sessions.up.sql` | Authentication schema (four tables, `email_verified_at`, indexes, RLS, policies, grants, `app.redeem_auth_token`). Present in the working tree for PR 3; **not applied**. |
| `migrations/0003_auth_sessions.down.sql` | Rollback; **C1 fix** adds `REVOKE EXECUTE ON FUNCTION app.current_tenant_is_authorized() FROM app_auth;` before migration objects are removed. |
| `tests/unit/migrations-0003.test.ts` | Structural tests, including the new C1 down-revoke test and its ordering. |
| `docs/design/milestone-2-auth-session-architecture-v4.md` | Status corrections: `0003` exists but is not applied; §3.2 retained; §3.3 unapproved; current test count. |
| `docs/implementation/milestone-2-checklist.md` | This PR 3 record. |
| `docs/reports/2026-11-30-milestone-2-balanced-implementation-plan.md` | Status correction for `0003`. |

### 10.2 Verification

| Check | Result |
|---|---|
| `npm test` | Pass — 3 files / 49 tests |
| `npm run lint` | Pass |
| `npm run typecheck` | Pass |
| `npm run db:migrate -- --dry-run --to 0003` | **Not completed** — `connect ECONNREFUSED 127.0.0.1:5432`; the Docker daemon/Postgres container is not running, and starting it is outside this task's safety boundary |
| Migration applied | **No** |
| Role created or altered | **No** |
| Database/container state changed | **No** (connection refused; no SQL executed) |

### 10.3 Residual

- The dry-run must be repeated when Postgres is running (PR 4 or any environment with the container up). It connects, verifies checksums, and prints the pending migration; with `--dry-run` it does not execute the up SQL.
- C2–C6 (CSRF renewal serialisation, database-time comparison, tenant-switch SQL, rate-limit lock order, dummy Argon2) remain for PR 6/7/9.

---

*No migration was applied. No admin hardening SQL was executed. No existing database data was modified. No authentication or business module runtime code was implemented.*
