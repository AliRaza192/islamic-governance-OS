# PR 5 — Step 1 Read-Only Review: PASS

- **Date:** 1 December 2026
- **Milestone:** 2 — Authentication (PR 5, Step 1)
- **Scope:** read-only review of architecture, application structure, security requirements, gaps, and a proposed task sequence. No implementation was started.
- **Result:** **PASS** — review complete; two blockers and five open questions remain.

---

## 1. Architecture review findings

**Source:** `docs/design/milestone-2-auth-session-architecture-v4.md` (approved), `docs/implementation/milestone-2-checklist.md`, `docs/reports/2026-11-30-milestone-2-balanced-implementation-plan.md`.

- **§3.2 is the approved baseline and is what exists in the database.** The proposed §3.3 (narrow `SECURITY DEFINER` identity lookups) is explicitly **not adopted**; `app_auth`'s direct `SELECT` on `app_users`, `tenants`, `tenant_memberships` is the approved design, with the enumeration residual documented in §5.
- **Two database identities per request, never joined in one transaction.** `app_auth` validates the session first; `app_runtime` reads tenant data second with context re-derived from the validated row (§2.2, §2.3, §2.6 step 5).
- **Bootstrap order is fixed** (§2.6): hash token → exact-match session row → set `app.user_id`/`app.tenant_id` **from the row only** → `current_tenant_is_authorized()` → then runtime data.
- **Validation and refresh are capability-separated** (§2.5): Server Component render validates only; Server Action / Route Handler may extend DB idle expiry **and** must refresh the cookie in the same response. Refresh `UPDATE` must include `idle_expires_at > now()`.
- **Cookie lifetime is computed from DB time**, never application arithmetic, with a `RESPONSE_SAFETY_MS` margin, no 1-second floor, and a hard ceiling at `min(idle_expires_at, absolute_expires_at)`.
- **CSRF is not a bare double-submit value** (§2.11): HMAC-SHA256, `v2.<kid>.<sessionId>.<epoch>.<issuedAt>.<nonce>.<mac>`, 2-hour cap, 90-minute rolling renewal, previous-token hash overlap only, epoch invalidation on security rotation.
- **No auth decisions in `src/proxy.ts`** — this is a retained decision, not an oversight.
- **`0003` verified present and consistent:** four tables, `csrf_prev_*` columns, `email_verified_at`, policies, and exactly the §3.2 grants. `app_auth` has no `auth_tokens` access; redemption is only via `app.redeem_auth_token()`.

---

## 2. Existing application structure

| Area | Current state |
|---|---|
| Framework | Next.js `16.4.6`, React `19.3.0`, App Router, `cacheComponents: true`, `partialPrefetching: true` |
| Routes | Only `src/app/[locale]/page.tsx`, `[locale]/layout.tsx`, and `src/app/api/health/route.ts` |
| Routing/middleware | `src/proxy.ts` is locale-only (`next-intl`), matcher excludes `/api` |
| i18n | `en`/`ur`, prefix-always, RTL; only the `common` message namespace exists |
| Database | `src/db/env.ts` (lazy zod), `src/db/pool.ts` (single cached pool), `src/db/tx.ts` (`withTransaction`) |
| DB boundary | **No `src/db/index.ts` barrel**; health route imports `@/db/pool` directly (checklist C1 unresolved) |
| Pool options | No `search_path` pin, no `default_transaction_read_only` (checklist C2/C7 unresolved) |
| Transaction safety | No nested-transaction guard, no UUID validation (checklist C3 unresolved) |
| Auth code | **None.** No session, credential, cookie, CSRF, or login module |
| Auth dependency | `@node-rs/argon2` **not installed** |
| Startup gate | `src/instrumentation.ts` absent (correct: deferred until admin hardening) |
| Tests | 3 unit files / 49 tests (`messages`, `migrations`, `migrations-0003`); vitest `environment: node`; no integration harness |
| Database roles | `app_auth` (connlimit 10, `search_path=pg_catalog`, hardening settings), `app_runtime` SELECT-only, `app_migrator` owner — all verified earlier |
| Env template | `.env.example` already contains `AUTH_DATABASE_URL`, `AUTH_CSRF_*`, `CSRF_*` placeholders |
| Env actual | `.env.local` key names contain **no** `AUTH_DATABASE_URL` or `POSTGRES_AUTH_PASSWORD` (names inspected only; no values read) |

**Architectural constraint worth flagging now:** `app_auth` runs with `search_path=pg_catalog`, so every repository statement must schema-qualify (`app.sessions`, not `sessions`). Its `CONNECTION LIMIT 10` is cluster-wide, so the auth pool must stay small (2–4), and `idle_in_transaction_session_timeout=15s` means auth transactions must never span network calls.

---

## 3. Security gaps

| Requirement | Existing | Missing work | Relevant files | Security concern | Order |
|---|---|---|---|---|---|
| Separate auth pool via `AUTH_DATABASE_URL`, role `app_auth` | None | `auth/env.ts`, `auth/pool.ts`, role assertion | `src/db/env.ts`, new `src/db/auth/*` | Reusing the runtime pool would break the privilege model | 5.1 |
| Runtime pool stays `app_runtime`, no new grants | `pool.ts` uses `DATABASE_URL` only | Confirm role at startup/health; add pool options | `src/db/pool.ts` | Silent role substitution | 5.1/5.2 |
| Auth env validation | Only `DATABASE_URL` + `DB_*` | `AUTH_DATABASE_URL`, CSRF key ring, lifetimes | `src/db/env.ts` or `src/db/auth/env.ts` | Malformed keys → weak CSRF | 5.1/5.6 |
| Auth transaction helper | `withTransaction()` requires `tenantId`; no auth variant | `withAuthTransaction()` with no context until validated | `src/db/tx.ts`, `src/db/auth/tx.ts` | Setting context before validation | 5.2 |
| Argon2id hashing | Dependency absent | Add `@node-rs/argon2`, hasher + dummy hash | new `src/auth/password.ts` | Timing leaks, weak params | 5.4 |
| Opaque sessions, SHA-256 hash only | None | Token generator + hash + crypto utils | new `src/auth/tokens.ts` | Token in logs/URLs; non-CSPRNG | 5.3 |
| Cookie `__Host-igos_session` | None | Cookie builder with prod/dev name, flags, `Max-Age` | new `src/auth/cookies.ts` | `Domain`, `Secure`, over-long `Max-Age` | 5.3 |
| Session validation / refresh policy | None | Pure expiry + lifetime-invariant functions | new `src/auth/session-policy.ts` | Reviving idle sessions | 5.3 |
| CSRF signed token | None | Sign/verify, key ring, epoch, renewal window | new `src/auth/csrf.ts` | Forgeable/expired tokens | 5.6 |
| Active user/tenant/membership gate | DB helper exists | App-level rejection path + generic error | new `src/auth/session.ts` (PR 7) | Deactivated user still admitted | 5.7 (PR 7) |
| Generic errors + dummy verify | None | Uniform failure responses (PR 6) | PR 6 service | Enumeration | 5.4/5.7 |
| Safe auth event recording | `app.auth_events` exists, append-only | Insert helper with no token/secret fields | new `src/auth/events.ts` | Logging secrets | 5.5 |
| Rate limiting | Table + indexes exist | DB-backed limiter (PR 6) | PR 6 | Brute force | PR 6 |
| Guard / route protection | None (by design) | `requireSession()` in DAL (PR 7) | PR 7 | Unprotected pages | PR 7 |
| Invite-only provisioning | None | `app_migrator` CLI + redemption wrapper (PR 10) | PR 10 | Open registration | PR 10 |

Note: `app_auth` has `SELECT/INSERT/UPDATE` but **no `DELETE`** on `user_credentials`, and `SELECT/INSERT` only on `auth_events`. Repositories must match exactly — a delete path for credentials would fail at runtime, and event retention cleanup must be an `app_migrator` job (PR 11).

---

## 4. Approved vs deferred

**Approved (implement as written):**

1. Separate `app_auth` login and pool (`AUTH_DATABASE_URL`); `app_runtime` unchanged and read-only.
2. Opaque server-side sessions; only SHA-256 token hash stored.
3. Invite-only accounts; no public sign-up.
4. Argon2id, `m=19 MiB, t=2, p=1`, calibrate to ~100–500 ms, rehash on login; 12–128 char policy.
5. 30-minute idle / 12-hour absolute lifetime.
6. Cookie: `__Host-igos_session` (prod) / `igos_session` (dev), `HttpOnly`, `Secure` in prod, `SameSite=Lax`, `Path=/`, host-only, computed `Max-Age`.
7. No auth in `proxy.ts`; auth in DAL / Server Components / Server Actions.
8. Three-way gate: active membership + active user + active tenant.
9. Signed, session-bound, epoch-bound CSRF with rolling renewal and bounded previous-token overlap; `GET /api/auth/csrf` bootstrap.
10. Validate-on-render vs refresh-in-action separation; DB-time cookie lifetime invariant.
11. Generic errors, dummy Argon2 verify, DB-backed rate limits (10/account, 30/IP per 15 min).
12. `app_auth` has no `auth_tokens` access; redemption only via `app.redeem_auth_token()`.
13. No changes to `0001`/`0002`.

**Not approved / deferred — do not build:**

- §3.3 identity lookup functions (PROPOSED — NOT APPROVED).
- `sessions.csrf_hash` column (rejected; `csrf_prev_hash` is the approved mechanism).
- The 12-function identity design.
- Admin hardening (`TEMP` revoke, `public` `USAGE`, role settings, startup gate) — deferred, not PR 5.
- MFA, breach-list source, production mailer, trusted-proxy/IP topology, test-DB strategy, provisioning UI/RBAC.
- Tenant switch / password change (PR 9), invites (PR 10), sign-in UI (PR 8).
- The “C2–C6” items in checklist §10.3 are deferred implementation details for PR 6/7/9 — they refine, not remove, the approved design.

---

## 5. Proposed PR 5 task sequence

PR 5 per §4 is **infrastructure only** — no login UI, no session guard yet.

| Task | Scope | Exit criteria |
|---|---|---|
| **5.1 Auth DB connectivity** | `AUTH_DATABASE_URL` validation, dedicated auth pool, `app_auth` role assertion | Unit tests pass; importing the module without env fails fast with a clear error; no runtime pool change |
| **5.2 Auth transaction helper** | `withAuthTransaction()`; no tenant/user GUC until a validated row is supplied; short transaction guard | Pure tests; nested use rejected; no connection leak |
| **5.3 Token + cookie + expiry policy** | CSPRNG 256-bit token, SHA-256, base64url, cookie builder, DB-time lifetime invariant | Unit tests for CR-1…CR-7 style arithmetic (no DB) |
| **5.4 Password hasher** | Add `@node-rs/argon2`; PHC parse/rehash; fixed dummy hash | Unit tests; timing path exists for unknown user |
| **5.5 Auth repositories** | Parameterized SQL for credentials, sessions, events, identity `SELECT`; schema-qualified | Unit tests with mocked `PoolClient`; no string interpolation |
| **5.6 CSRF module** | Key-ring parse, sign/verify, epoch/renewal windows, constant-time compare | Unit tests mapping CS-1…CS-6, CS-12, CS-14 (pure) |
| **5.7 Wiring + docs** | Export barrel, lint boundary, short PR 5 report | `npm test`, `npm run lint`, `npm run typecheck` clean |

Keep it light: pure-module unit tests only in PR 5; no large integration suite (defer to PR 6/7 with a small test DB).

---

## 6. Exact files for the first implementation task (5.1)

**Create**

- `src/db/auth/env.ts` — zod schema for `AUTH_DATABASE_URL`, `AUTH_POOL_MAX` (default 4), `AUTH_CONNECT_TIMEOUT_MS`, `AUTH_STATEMENT_TIMEOUT_MS` (≤ 10 000, matching the role setting).
- `src/db/auth/pool.ts` — cached auth `Pool` (`server-only`), `application_name: "igos-auth"`, small max, `statement_timeout` ≤ role limit, `closeAuthPool()`.
- `src/db/auth/role.ts` — `assertAuthRole()` / `checkAuthRole()` verifying `current_user = 'app_auth'`, `rolsuper = false`, `rolbypassrls = false`.
- `src/db/auth/index.ts` — barrel (`getAuthPool`, `closeAuthPool`, `assertAuthRole`).
- `tests/unit/auth-env.test.ts` — validation and rejection cases (no DB).

**Modify**

- `eslint.config.mjs` — block direct `@/db/auth/pool` imports outside `src/db/auth/**` (mirrors checklist C1).

**Not touched in 5.1:** `src/db/pool.ts`, `src/db/tx.ts`, `src/db/env.ts`, `src/app/api/health/route.ts`, migrations, `.env.local`.

Do **not** add `AUTH_DATABASE_URL` to the existing `env.ts` schema — that would make every runtime DB path require auth credentials.

---

## 7. Blockers and open questions

**Blockers**

1. **`.env.local` lacks auth keys.** Only names were inspected; `AUTH_DATABASE_URL`, `POSTGRES_AUTH_PASSWORD`, `AUTH_CSRF_KEYS`, `AUTH_CSRF_ACTIVE_KID`, `CSRF_*` are absent. Live auth-pool verification is impossible until the user adds them. Not a blocker for writing 5.1 code.
2. **`@node-rs/argon2` is not installed.** Task 5.4 needs explicit approval to add a native dependency. Node is `v26.13.0`, matching the design's Node 26 note — still verify the package's prebuilt support during 5.4.
3. **No baseline commit.** Repo has 0 commits and 73 changed paths. PR diffs will be hard to review (checklist PR 0 still open).

**Open questions (need a decision, not guesswork)**

1. Auth pool size: `CONNECTION LIMIT 10` is cluster-wide. Recommend `AUTH_POOL_MAX=4` in dev; confirm.
2. Duration format: `.env.example` says values are "duration strings" (`2h`, `90m`) but no parser exists — confirm the accepted grammar before 5.6.
3. CSRF key ring: `AUTH_CSRF_KEYS` is JSON in an env var; confirm minimum secret length enforcement (32 bytes) and whether key IDs are validated as `[A-Za-z0-9_-]+`.
4. Test database strategy for PR 6/7 integration tests (dedicated DB vs `app_test` schema) — §5 decision #14.
5. Session lifetimes (30 m / 12 h) are listed as “retained” in §0.1 but also as an open decision in §5 #1 — confirm they are frozen for implementation.

---

## State confirmation

**No project or database state was changed during the review.**

- Only reads: file reads, `grep`, `ls`, `sed` (printing `.env.local` **key names only**), `node -v`, `git status`/`rev-list`.
- No SQL was executed; no database connection was opened; no migration was run.
- No files, `.env.local`, roles, grants, policies, tables, functions, backups, Git index, commits, or pushes were touched.
- No packages were installed and no implementation began.

*This report file was created at the user's explicit request after the review; it changes no database, application, environment, or Git state.*
