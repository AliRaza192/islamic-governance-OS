# PR 3 — `0003_auth_sessions` SQL, C1 rollback fix, and tests

- **Status:** Complete — awaiting review
- **Date:** 30 November 2026
- **Scope:** Fix rollback defect C1, add its structural test, correct documentation status, verify with tests/lint/typecheck/dry-run.
- **Database rule:** No migration applied; no role created or altered; no database state changed.

---

## 1. Files changed

| File | Change |
|---|---|
| `migrations/0003_auth_sessions.down.sql` | **C1 fix:** added `REVOKE EXECUTE ON FUNCTION app.current_tenant_is_authorized() FROM app_auth;` in section 1, before the function and tables are removed. |
| `tests/unit/migrations-0003.test.ts` | Added a structural test asserting the down file revokes that grant **and** that the revoke appears before `DROP TABLE app.auth_tokens`. |
| `docs/design/milestone-2-auth-session-architecture-v4.md` | Status corrected: `0003` files exist (PR 3) but are **not applied**; §3.2 retained; §3.3 remains **PROPOSED — NOT APPROVED**; test count updated. |
| `docs/implementation/milestone-2-checklist.md` | Header/status updated; §9.2 corrected; §9.3 count corrected; removed a duplicate separator; added **§10 PR 3 record** with files, decisions, verification, and residuals. |
| `docs/reports/2026-11-30-milestone-2-balanced-implementation-plan.md` | One status line corrected from "Proposed only; not created" to "Written (PR 3); not applied". |

`migrations/0003_auth_sessions.up.sql` was already present in the working tree and was **not modified** in this task. It is still untracked and **not applied**.

---

## 2. Documentation decisions recorded

- §3.2 is **retained** for the initial release.
- §3.3 is **not adopted** and remains explicitly unapproved.
- The 12-function design is not introduced.
- `sessions.csrf_hash` is not added.
- C2–C6 are deferred to PR 6/7/9.

---

## 3. Commands and results

| Command | Result |
|---|---|
| `npm test` | **Pass — 3 files / 49 tests** |
| `npm run lint` | **Pass** (no output) |
| `npm run typecheck` | **Pass** (no output) |
| `npm run db:migrate -- --dry-run --to 0003` | **Not completed** — `Migration failed: connect ECONNREFUSED 127.0.0.1:5432` |

The test count is **49**, not 48, because the required C1 test was added. The pre-task count was 48.

The dry-run could not run because the Docker daemon is not running (`/home/aliraza/.docker/desktop/docker.sock` is absent) and therefore Postgres is not listening. Starting Docker/Postgres is outside this task's safety boundary, so it was not started. The dry-run should be repeated in PR 4 or any environment where Postgres is up.

---

## 4. Database and role state

**Unchanged.**

- The dry-run failed before establishing a connection (`ECONNREFUSED`), so no SQL was sent.
- No migration was applied; `schema_migrations` was not modified.
- No PostgreSQL role was created or altered.
- No container was started, stopped, or recreated.
- `.env.local` was not modified or printed.

---

## 5. Residual / next action

The only incomplete verification is the dry-run, blocked by the stopped database. Once Postgres is running, run:

```bash
npm run db:migrate -- --dry-run --to 0003
```

Expected output: `[dry-run] apply 0003_auth_sessions` with no database change.

No commit or push was made.
