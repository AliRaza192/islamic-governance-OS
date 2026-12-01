# Milestone 2 — Readiness Review Report

- **Date:** 28 November 2026
- **Source specification:** `docs/design/milestone-2-tenancy-identity-v4.md`
- **Companion checklist:** `docs/implementation/milestone-2-checklist.md`
- **Scope:** Tenancy and identity only. No authentication, business, or Shariah modules.

---

## Readiness review complete

Created and staged `docs/implementation/milestone-2-checklist.md` (339 lines). No migration was applied, no admin hardening was executed, and no database data was modified.

---

## 1. Baseline verified

### Git and scaffold

| Check | Result |
|---|---|
| Branch | `main` |
| Commits | **0** — `user.name` / `user.email` still unset |
| Working tree | 45 files staged, nothing unstaged or untracked |
| Lint | Clean |
| `tsc --noEmit` | Clean |
| Unit tests | 2 files / 8 tests passed |
| `.env.local` | Present, git-ignored, not staged |

### Database (read-only)

`igos-postgres` is healthy; `0001_baseline` is applied.

| Item | Observed |
|---|---|
| `app` tables | **0** |
| `public` tables | `schema_migrations` only, owned by `app_migrator` |
| `app` / `public` owners | `app_migrator` |
| Both roles | `NOSUPERUSER`, `NOINHERIT`, `NOCREATEROLE`, `NOCREATEDB`, `NOREPLICATION`, `NOBYPASSRLS`, `LOGIN` |
| Table default ACL | `app_runtime=arwd/app_migrator` |
| Sequence default ACL | `app_runtime=rU/app_migrator` |
| Function default ACL | No row — built-in `PUBLIC EXECUTE` |
| Database ACL | `PUBLIC` has `TEMP` + `CONNECT`; `app_runtime` has `CONNECT`; `app_migrator` has `CREATE` + `CONNECT` |
| `app_runtime` schema rights | `USAGE` on `app`, `USAGE` on `public`, no `CREATE` |
| Role settings | None |
| Runtime on ledger | No `SELECT`, no `INSERT` |

This is the unhardened baseline V4 §1 describes, and the state the `0002` down migration must restore.

### Runner assumptions

`npm run db:status` reports `0001_baseline applied` and checksum verification passes. The runner uses one transaction per migration, supports multi-statement SQL, `--dry-run`, `--to`, and requires `--allow-destructive` for the marked `0002` down file. `0002` is fully transactional and needs no `no-transaction` directive.

---

## 2. Conflicts found

| ID | Conflict | Resolution |
|---|---|---|
| **C6** | V4 §7.1 expects no `TEMP`, no `public` `USAGE`, and role settings. Current DB still has `TEMP` via `PUBLIC`, `USAGE` on `public`, and no role settings. | `0002` removes `public` `USAGE`; `TEMP` and role settings need deferred admin hardening. **This is the main sequencing blocker.** |
| **C4/C6** | `src/instrumentation.ts` startup gate would fail today on `canCreateTemp = true`. | Add the gate only after Phase 5 hardening. Do not enable it early. |
| **C15** | V4 §7.7 says the assertion is memoised after success **and** that health detects later role drift. Both cannot be true with one memoised function. | Memoise the startup assertion; give health an uncached `checkRuntimeIdentity()`. |
| **C1** | V4 §7.6 requires `src/db/index.ts` and forbids direct pool imports. No barrel exists; health imports `@/db/pool`. | Create barrel, update health, add ESLint rule. |
| **C2** | Pool does not set `search_path=pg_catalog` or `default_transaction_read_only=on`. | Add `options` to `PoolConfig`. |
| **C3** | `withTransaction()` has no nested guard and no UUID validation. | Add `AsyncLocalStorage` guard and UUID check. |
| **C5** | `assertRuntimeRole`, `evaluateRuntimeIdentity`, `isExpectedSearchPath` do not exist. | Create pure module + assertion module. |
| **C9** | `instrumentation.ts` may load during `next build`. | Guard `NEXT_PHASE === "phase-production-build"` and `NEXT_RUNTIME === "nodejs"`. |
| **C14** | `server-only` throws outside the React server runtime, so it cannot be imported by the pure validator. | Keep `runtime-identity.ts` free of `server-only`. |
| **C8** | Down restores function default `EXECUTE` to `PUBLIC`, creating a normalised `pg_default_acl` row that did not exist before. | Assert effective equality (V4 K-4/K-5), not row absence. |

The full 17-item register is in the checklist.

---

## 3. Exact file inventory

### Create

- `migrations/0002_tenancy_identity.up.sql` — V4 §9.1 verbatim
- `migrations/0002_tenancy_identity.down.sql` — V4 §9.2 verbatim
- `src/db/runtime-identity.ts` — pure types + validators
- `src/db/runtime-assertion.ts` — `assertRuntimeRole()` / `checkRuntimeIdentity()`
- `src/db/health.ts` — `pingDatabase()`
- `src/db/index.ts` — public DB barrel
- `src/instrumentation.ts` — startup gate (Phase 5)
- `tests/unit/runtime-identity.test.ts` — 32 cases
- `tests/integration/tenancy-identity.test.ts` — groups A–K (Phase 6)

### Modify

- `src/db/pool.ts` — add `options`
- `src/db/tx.ts` — nested guard + UUID validation
- `src/app/api/health/route.ts` — use `pingDatabase()`
- `eslint.config.mjs` — block direct pool imports
- `docker/postgres/init/01-roles.sh` — §5.4 statements for fresh volumes (Phase 5)
- `README.md` / `IMPLEMENTATION_PLAN.md` — status (Phase 7)

### Do not touch

`migrations/0001_baseline.*`, `docker-compose.yml`, `scripts/db/migrate.mts`, `.env.local`, and any auth/business/Shariah code.

---

## 4. `0002` migration plan

**Up (transactional, exact order):**

1. Revoke default table DML and function `EXECUTE` from `PUBLIC`.
2. Create context helpers and audit trigger.
3. Create `app_users`, `tenants`, `tenant_memberships` + indexes.
4. Create `current_tenant_is_authorized()` after the tables (SQL bodies validate at `CREATE` time).
5. Revoke `PUBLIC`; grant runtime `EXECUTE` on the three helpers.
6. Create audit triggers.
7. `ENABLE` + `FORCE` RLS; three owner policies + three runtime `SELECT` policies.
8. Grant `USAGE` on `app`; grant only `SELECT` on the tables; revoke `USAGE` on `public`.
9. Comments.

**Down (destructive):**

1. Drop `tenant_memberships` → `tenants` → `app_users` (no `CASCADE`).
2. Drop the five functions in dependency order.
3. Restore `USAGE` on `app` and `public`.
4. Restore table defaults `SELECT, INSERT, UPDATE, DELETE`, sequence defaults `USAGE, SELECT`, function default `EXECUTE` to `PUBLIC`.
5. Keep `-- migrate:destructive`.

Verification and rollback queries are listed in the checklist (§4.3–4.4).

---

## 5. Proposed first coding change

**PR 1 — migration files only, not applied:**

1. Create the two `0002` files verbatim from V4 §9.1/§9.2.
2. Run `npm test` and `npm run db:migrate -- --dry-run --to 0002`.
3. Report the diff and dry-run output.
4. Stop before applying.

This is the smallest reviewable step and leaves the database untouched.

---

## 6. Approvals and blockers

1. **Git identity + initial commit** — the repo has 0 commits. Provide `user.name` / `user.email` so the scaffold can be committed as a baseline before implementation.
2. **Apply `0002`** — Phase 2 changes schema, not data, but needs approval.
3. **Admin hardening** — Phase 5 changes role privileges/settings; deferred and needs explicit approval.
4. **Startup gate timing** — recommended after Phase 5; enabling it earlier will correctly stop the dev server.
5. **Test database strategy** — dedicated test DB vs `app_test` schema in the dev DB.
6. **Memoisation contradiction** — confirm the startup-memoised / health-uncached split.

No authentication or business module was implemented. Nothing was pushed.
