# Final Read-Only Review — Milestone 2 Authentication

- **Status:** Review complete — awaiting approval
- **Date:** 30 November 2026
- **Scope:** `docs/design/milestone-2-auth-session-architecture-v4.md` §2.11/§3.2/§3.3, `0003_auth_sessions.up.sql`/`.down.sql`, migration tests, Git status.
- **Safety:** No files edited; no SQL executed; no database, role, container, or migration state changed.
- **Tests run:** `npm test` — 3 files / 48 tests pass (read-only).

---

## Critical scope finding: the artifacts do not match the review checklist

I inspected the working tree. `migrations/0003_auth_sessions.up.sql` exists, but it contains **one new function**, not twelve:

| Claimed in the review request | Actually present |
|---|---|
| `set_session_tenant` | **Does not exist** anywhere in the repo |
| `rotate_csrf` | **Does not exist** anywhere in the repo |
| Rate-limit counter functions | **Do not exist**; `auth_events` only has indexes for counting |
| Unknown-email "nonce" handling | **Not part of v4**; v4 uses app-side dummy Argon2id |
| "All 12 functions" | **6 functions total** in the schema: 5 from `0002`, **1** from `0003` (`app.redeem_auth_token`) |
| `sessions.csrf_hash` | **Not present, and not required** by the approved design |

So items 1–5 of the checklist cannot be certified as written. Below I review what actually exists, and I flag the missing decisions rather than inventing them. If a different `0003` draft with twelve functions exists outside this working tree, it was **not** reviewed.

### Evidence

- `docs/design/milestone-2-auth-session-architecture-v4.md` §2.11, §3.2, §3.3 read in full.
- `migrations/0003_auth_sessions.up.sql` (309 lines) and `.down.sql` (37 lines).
- `tests/unit/migrations.test.ts` and `tests/unit/migrations-0003.test.ts`.
- `0002_tenancy_identity.up.sql` for the five pre-existing functions and policies.
- `git status`, `git log`, `scripts/db/migrate.mts`.
- `npm test` — **3 files / 48 tests pass** (read-only).

---

## A. Confirmed-safe design decisions

| # | Confirmed |
|---|---|
| A1 | `0003` matches the **approved** §3.2: four tables, `email_verified_at`, indexes, RLS, policies, grants, and one redemption function. No role is created or altered. |
| A2 | `app.redeem_auth_token` is `SECURITY DEFINER`, owned by `app_migrator`, with `SET search_path = pg_catalog, app` and `SET row_security = on`; `PUBLIC` is revoked and `EXECUTE` is granted to `app_auth` only. |
| A3 | Redemption takes **no `user_id`** from the caller. It hashes the raw token internally, derives the user from `RETURNING t.user_id`, and consumes the token in one `UPDATE ... WHERE used_at IS NULL AND expires_at > clock_timestamp()`. Concurrent redemption is correctly serialised by the row lock; exactly one caller can win. |
| A4 | `app_auth` has **no access to `app.auth_tokens`** (no grant, no policy). A compromised `app_auth` cannot mint, extend, or delete invite/reset tokens. |
| A5 | `auth_events` is append-only for `app_auth`: `SELECT` + `INSERT` policies only, no `UPDATE`/`DELETE` grant. `csrf_failure` is in the event CHECK (C3 applied). |
| A6 | `sessions` stores only `token_hash`, `csrf_epoch`, `csrf_prev_hash`, `csrf_prev_expires_at`; schema checks enforce the pair invariant and `csrf_prev_expires_at <= absolute_expires_at`. This is compatible with the v2 token format and the bounded previous-token overlap. |
| A7 | **`sessions.csrf_hash` is not needed.** The current token is verified statelessly by HMAC + double-submit. Adding a current-token hash would add a DB read to every state-changing request and deviate from the approved design. The only server state the overlap needs is the previous hash. |
| A8 | `app_runtime` receives nothing new and has no auth-table policy; `PUBLIC` receives nothing. The 0002 read-only boundary stands. |
| A9 | RLS is `ENABLE` + `FORCE` on all four auth tables, with `*_migrator_all` policies and role-scoped bootstrap policies. The trusted-service residual (`USING (true)` for `app_auth`) is documented in §2.6/§5. |
| A10 | Tenant bootstrap reuses `app.current_tenant_is_authorized()`, which enforces **active membership + active user + active tenant**; GUCs are set only from the validated session row. Business-data isolation remains `app_runtime` + FORCE RLS. |
| A11 | The migration is transactional; the runner verifies checksums, takes an advisory lock, supports `--dry-run --to`, and requires `--allow-destructive` for the down file. The down file has no `CASCADE`. |
| A12 | Structural tests pass (48). No SQL or database access was performed. |

---

## B. Defects, contradictions, and missing decisions

| ID | Severity | Finding |
|---|---|---|
| **B1** | **High (rollback)** | `0003` up grants `EXECUTE ON app.current_tenant_is_authorized()` to `app_auth` (up line 196), but `0003` down never revokes it. After rollback, `app_auth` retains a grant on a `0002` object, so the DB is not restored to its pre-`0003` state. |
| **B2** | **High (CSRF reliability)** | The CSRF renewal in §2.11 is not serialised. Two tabs can both run the renewal `UPDATE`, both write `csrf_prev_hash`, and one issued token becomes neither current nor previous. This is **not a security bypass**, but it causes a 403/retry loop under concurrent tabs. The doc's CS-23/CS-24 do not cover two simultaneous renewals. |
| **B3** | Medium (correctness) | Previous-token expiry is compared with **application time** (`now < csrf_prev_expires_at`, §2.11 step 5). With clock skew, this can extend the overlap by up to `CSRF_CLOCK_SKEW` (60 s); it is capped only by the schema's `absolute_expires_at` check. The renewal `UPDATE` also uses `now()` (transaction start), not `clock_timestamp()`. |
| **B4** | Medium (missing artifact) | **No `set_session_tenant` function and no specified SQL.** §2.8 only states that tenant switch "validates an active membership". The schema has no constraint tying `sessions.active_tenant_id` to an active membership. RLS's three-way gate prevents data leakage, but a bad value can wedge the session, and a naive `UPDATE sessions SET active_tenant_id=$1` is under-specified. §2.8 also does not require recording a `tenant_switch` event. |
| **B5** | Medium (missing artifact / contradiction) | **No rate-limit counters or functions exist.** v4 §2.12 specifies **sliding-window event counts** over `auth_events` plus `pg_advisory_xact_lock`; the review request says "atomic counters" and "fixed 15-minute windows" — a different design. No lock-ordering rule is given, so two advisory locks (email + IP) can deadlock. `blocked` outcome exists, but counting rules and `Retry-After` computation are unspecified. |
| **B6** | Medium (false premise) | **No nonce exists in v4.** Unknown-email handling is app-side dummy Argon2id (§2.4 step 5, §2.13). Introducing a nonce for existing users would itself be an enumeration channel. The real risk is an app that short-circuits before the dummy verify. |
| **B7** | Medium (scope) | §3.3 is explicitly **PROPOSED — NOT APPROVED** and conflicts with §3.2's identity `SELECT` grants/policies. `0003` correctly implements §3.2. Decide §3.2 vs §3.3 **before** applying; adopting §3.3 requires revising `0003` (remove grants/policies, add two functions) and its tests. |
| **B8** | Low (doc drift) | v4 §3.2 heading and §1 still say `0003` is "proposed; not created", but the files exist (untracked). The checklist §9.3 records `npm test` as 2 files / 8 tests and says `0003` is not created; it is now 3 files / 48 tests. |
| **B9** | Low (residual) | `app_auth` has table-level `SELECT` on all identity columns and `UPDATE` on all `sessions` columns. A compromised `app_auth` can enumerate identities and reassign a session's `user_id`/`active_tenant_id`. This is the approved §3.2 trusted-service boundary, but it is the largest residual and the reason §3.3 exists. |
| **B10** | Low (audit) | `app_auth` can `INSERT` `auth_events` with arbitrary `occurred_at`, `user_id`, and `outcome`. It cannot `UPDATE`/`DELETE`, but it can forge or backdate audit/rate-limit rows. Optional: a `BEFORE INSERT` trigger forcing `occurred_at = clock_timestamp()` and validating event/outcome combinations. |
| **B11** | Low (invariants) | No `CHECK (absolute_expires_at > created_at)`; no length checks on token hashes; `user_credentials.updated_at` is not trigger-maintained (unlike the 0002 tables). |
| **B12** | Low (wording) | "`EXECUTE` granted only to `app_auth`" is true for `redeem_auth_token`, but `current_tenant_is_authorized()` is intentionally also granted to `app_runtime` from 0002. Clarify in the checklist. |
| **B13** | Low (no-op) | Down `REVOKE ALL ON app.auth_tokens FROM app_auth` is a no-op (no grant was ever made). Harmless, but remove or keep only for symmetry. |
| **B14** | Info (process) | Repository has **0 commits**; PR 2 changes are unstaged on top of the index; `0003` and its test are untracked. There is no clean baseline for PR review. |

---

## C. Exact corrections needed

**C1 — Fix rollback (required before applying).**
Add to `0003_auth_sessions.down.sql`, before dropping the function/tables:

```sql
REVOKE EXECUTE ON FUNCTION app.current_tenant_is_authorized() FROM app_auth;
```

Add a structural test asserting the down file revokes it.

**C2 — Serialise CSRF renewal (required before PR 7).**
In the renewal transaction:

```sql
SELECT id FROM app.sessions
WHERE id = $session_id
FOR UPDATE;
```

Then re-read `csrf_epoch`, `csrf_prev_hash`, `csrf_prev_expires_at`. If `csrf_prev_hash = sha256(current cookie token)`, a renewal already happened: do **not** issue a second token; return a retryable `409`/`403` and let the client re-bootstrap. Otherwise write the previous hash and issue the new token. Add **CS-26: two simultaneous renewals**.

**C3 — Use database time (required before PR 7).**
Include `clock_timestamp() AS db_now` in the session read and compare `db_now < csrf_prev_expires_at`; use `clock_timestamp()` in the renewal guard, or keep the transaction strictly short. This closes C5 from the plan.

**C4 — Specify tenant switch (required before PR 9).**
Define one transaction that: locks the session row, verifies active user/tenant/membership, updates `active_tenant_id`, increments `csrf_epoch`, clears the previous-token record, rotates the session token hash, and records a `tenant_switch` event. Add tests for invalid tenant, inactive membership, and CS-22. No DB constraint exists, so this must be explicit.

**C5 — Specify rate limiting (required before PR 6).**
Keep v4's sliding window (or explicitly change to fixed windows). Define a deterministic advisory-lock order (sort the email and IP keys, or always take email then IP), blocked-attempt counting, `Retry-After` calculation, and retention `> 15 min`. No counter table is needed for the approved design.

**C6 — Unknown email (required before PR 6).**
Do **not** add a nonce. Require a precomputed dummy Argon2id hash with the same parameters as real credentials, always run a verify on the unknown/inactive path, and test the path. State clearly that exact timing equality cannot be guaranteed.

**C7 — Decide §3.2 vs §3.3 (required before PR 4).**
If §3.2 is retained, `0003` is correct after C1. If §3.3 is adopted, revise `0003` before applying; do not implement it silently.

**C8 — Status corrections.**
Update v4 §1/§3.2 and checklist §9.3 to say "files created, not applied" and record the current test count. Cap the CSRF cookie `Max-Age` at `min(sessionRemaining, CSRF_MAX_AGE)` for consistency, if desired.

---

## D. Is the design ready for implementation?

| Layer | Verdict |
|---|---|
| **`0003` SQL structure** | **Ready to apply after C1** and the §3.2/§3.3 decision. The tables, RLS, grants, single-use redemption, and append-only event boundary are sound. |
| **Full authentication implementation** | **Not yet.** C2–C6 must be settled before PR 6/7. The "12 functions" in the review request do not exist and cannot be certified. |
| **Production** | Not ready; deferred hardening, MFA decision, key rotation, backup drills, and monitoring remain. |

The single blocking correction is **C1**. C2–C6 are implementation blockers for later PRs, not for applying `0003`.

---

## E. Recommended order

1. **Finish PR 2 review/commit** and create the baseline commit (PR 0) so diffs are clean.
2. **PR 3:** apply C1, add the down-revoke test, decide §3.2 vs §3.3, run `npm test`, `npm run lint`, `npm run typecheck`, and `npm run db:migrate -- --dry-run --to 0003`.
3. **PR 4 (DB change, approval + backup):** create `app_auth`, apply `0003`, then verify role attributes, RLS, policies, grants, function properties, and a rollback on a scratch database.
4. **PR 5:** auth pool, `withAuthTransaction`, password hasher, repositories, pure session/CSRF policy modules.
5. **PR 6:** sign-in service, rate limiting (lock order, sliding window), CSRF issuance, `GET /api/auth/csrf`; dummy Argon2 path.
6. **PR 7:** session resolution, RLS bootstrap, refresh, **renewal with row lock (C2)**, DB-time checks (C3), `requireSession()`, logout.
7. **PR 8–10:** UI, tenant switch (C4), password change, invitations/reset.
8. **F1 / business module:** after auth + tenant switching + role model + business audit.
9. **PR 11 / production:** hardening, monitoring, backup drills, MFA decision.

---

## Git status snapshot

- Branch `main`, **0 commits**.
- Staged scaffold includes `0001`, `0002`, v1–v4 docs, checklist, reports.
- Unstaged modifications: `.env.example`, `docker/postgres/init/01-roles.sh`, v4 doc, checklist.
- Untracked: `migrations/0003_auth_sessions.up.sql`, `0003_auth_sessions.down.sql`, `tests/unit/migrations-0003.test.ts`, `docs/runbooks/`, two project reports.
- No database object, role, or migration was created or applied by this review.

**Operational caution:** `docker compose --env-file .env.local config` resolves `.env.local` into plaintext secrets. Do not paste its output into reports, tickets, or chat.

**Stopping here for approval. No files were edited and PR 3 was not begun.**
