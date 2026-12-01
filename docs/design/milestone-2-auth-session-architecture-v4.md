# Milestone 2 — Authentication & Session Architecture (v4)

- **Status:** Approved for implementation — §3.2 retained. §3.3 (identity lookup functions) remains **PROPOSED — NOT APPROVED**. `0003_auth_sessions` files exist (PR 3) but are **not applied**.
- **Date:** 30 November 2026
- **Supersedes:** `docs/design/milestone-2-auth-session-architecture-v3.md`
- **Scope:** Design and implementation plan. `0003_auth_sessions` SQL and tests exist (PR 3) but are not applied; no database data or privileges changed, no admin hardening, no push.
- **Prerequisite:** `0002_tenancy_identity` is applied. Admin hardening is not yet applied.
- **Database rule:** `0001` and `0002` remain unchanged. `0003` files are created (PR 3) but **not applied**.

---

## 0. v3 → v4 change summary

| # | Refinement | v3 | v4 |
|---|---|---|---|
| 1 | CSRF lifetime vs. session lifetime | A 2-hour CSRF max age with no renewal during idle refresh; an active session could outlive its CSRF token | The token is renewed on a rolling schedule before the 2-hour cap; active sessions continue making state-changing requests indefinitely |
| 2 | Multi-tab compatibility | Idle refresh did not rotate CSRF, so tabs stayed compatible but the token expired | Idle renewal issues a new token and keeps the **immediately previous** token valid until its own 2-hour expiry; forms rendered before the renewal keep working within that bounded overlap |
| 3 | Security-event rotation | Rotation replaced the cookie, but a still-valid old token could remain cryptographically valid because it was bound only to `sessionId` | Tokens include a signed `csrf_epoch`; security rotations increment the epoch, clear the previous-token record, and invalidate every old token immediately |
| 4 | Expired-token recovery | Not defined | An authenticated, same-origin `GET /api/auth/csrf` bootstrap endpoint issues a fresh token without extending session idle expiry; a rejected expired token returns `403` and clears only the CSRF cookie |
| 5 | Tests | CS-1–CS-17; idle refresh asserted “token unchanged” | Added CS-18–CS-25 for >2-hour active sessions, expired tokens, concurrent tabs, revoked sessions, epoch rotation, renewal races, and cookie limits |

**Prior change:** the v2 → v3 summary is in `docs/design/milestone-2-auth-session-architecture-v3.md` §0. Earlier summaries remain in v2 and v1.

### 0.1 Approved/retained decisions (unchanged)

1. `app_auth` remains a separate role from `app_runtime` and `app_migrator`.
2. `app_runtime` remains `SELECT`-only with `FORCE RLS`; it receives no auth-table access and no new write grants.
3. Sessions remain opaque and server-side; no JWT-only session.
4. Only a hash of the session token is stored.
5. Invite-only provisioning; no public self-registration.
6. Argon2id password hashing.
7. 30-minute idle / 12-hour absolute session lifetime (proposed values; see open decisions).
8. No authentication decisions in `src/proxy.ts`; auth runs in the Data Access Layer, server components, and server actions.
9. The three-way authorization gate remains: active membership + active user + active tenant.
10. No changes to `0001` or `0002`; `0003` SQL exists but is **not applied** in this task.

### 0.2 Review corrections applied in place (30 November 2026)

These are the C1–C3 corrections from `docs/reports/2026-11-30-milestone-2-balanced-implementation-plan.md` §1. They refine v4; they do not change any approved decision. They were documentation-only when written; the `0003` SQL was later created in PR 3 and is not applied.

| # | Correction | Where |
|---|---|---|
| C1 | The session-row lookup now selects `last_seen_at`, `csrf_epoch`, `csrf_prev_hash`, and `csrf_prev_expires_at` (needed for refresh-interval and CSRF-renewal logic) | §2.6 step 2 |
| C2 | Email verification happens only through the `SECURITY DEFINER` redemption function `app.redeem_auth_token(p_purpose, p_token)` (raw token in, hash/purpose/expiry/used-ness checked internally, `user_id` derived internally, token consumed atomically); `app_auth` loses all access to `app.auth_tokens` so it cannot mint tokens, and token-hash secrecy is not assumed | §3.2 |
| C3 | `csrf_failure` is added to the `app.auth_events.event` CHECK constraint | §3.2 |

**Proposed addition (30 November 2026, NOT APPROVED):** §3.3 records the investigation of Option 3 — narrow `SECURITY DEFINER` identity lookups instead of direct `app_auth` `SELECT` on `app_users`, `tenants`, and `tenant_memberships`. It is not part of the approved baseline, has not been reviewed, and is **not** reflected in `0003_auth_sessions`.

---

## 1. Current authentication and session status

**Status: runtime not implemented — 0%.** The identity schema exists and `0003` auth SQL is written, but nothing authenticates a user or establishes a session, and `0003` is not applied.

| Area | Current state |
|---|---|
| Auth dependencies | None. No `@node-rs/argon2`, NextAuth, Lucia, or session library. `IMPLEMENTATION_PLAN.md` only *proposes* `@node-rs/argon2` “when auth is approved.” |
| Auth source files | None. No sign-in, sign-out, password, cookie, or session code. |
| Identity schema | `app.app_users` (`id`, `email`, `display_name`, `is_active`, audit columns), `app.tenants`, `app.tenant_memberships`. No credentials or sessions. |
| Database roles | `app_migrator` and `app_runtime` only. No `app_auth`. |
| Runtime privileges | `app_runtime` is `SELECT`-only on the three identity tables, with `FORCE RLS`. It cannot write sessions, credentials, or auth events. |
| Transaction context | `withTransaction()` exists but requires a `tenantId` and optional `userId`; there is no trusted way to obtain either yet. |
| HTTP surface | Only `/api/health`. No auth routes or pages. `src/proxy.ts` is locale-only and explicitly says it must not make auth decisions. |
| Auth schema (`0003`) | `migrations/0003_auth_sessions.{up,down}.sql` exist (PR 3) but are **not applied**. No auth tables exist in the database. |
| Tests | 3 files / 49 tests: scaffold + `0003` structural tests. No auth runtime tests. |
| Hardening | `0002` applied. Admin hardening is **not** applied: `app_runtime` still has `TEMP`, no role settings, and the startup gate is not implemented. |
| Spec status | V4 explicitly excludes “authentication, sessions, credentials” (§17). This phase is greenfield and must not alter `0001`/`0002`. |

### Key architectural finding

The current runtime role is deliberately **read-only**. Authentication requires writes (sessions, credentials, attempt logs), so granting those writes to `app_runtime` would break the V4 privilege model. The architecture therefore needs a **third, narrowly scoped role: `app_auth`**.

---

## 2. Proposed authentication and session architecture

### 2.1 Principles

1. **Opaque, server-side sessions** — no JWT-only sessions. Revocation must be immediate.
2. **Two database identities per request** — `app_auth` for authentication/session state, `app_runtime` for tenant data.
3. **No auth decisions in `proxy.ts`** — proxy stays locale-only. Auth runs in the Data Access Layer / server components / server actions.
4. **Invite-only accounts** — no public self-registration. Users are provisioned by an administrator/invitation.
5. **Membership is authorization** — authentication proves identity; active membership + active user + active tenant remains the three-way gate.
6. **The client never supplies trusted `user_id` or `tenant_id`** — both come from the server-side session row.
7. **Fail closed** — missing/invalid/expired/revoked session means no tenant context and no tenant data.
8. **Cookie and database expiry move together** — any DB idle-extension is accompanied by a browser cookie refresh, capped by absolute expiry.
9. **Bootstrap before context** — the session token hash is validated before any trusted tenant/user context exists; context is then derived only from the validated DB row.
10. **CSRF is session-bound and signed** — not a bare random double-submit value.

### 2.2 Role separation

| Role | Purpose | Access |
|---|---|---|
| `app_migrator` | DDL only | Schema owner; never used by the app |
| `app_runtime` | Tenant data reads | `SELECT` on identity tables, RLS-forced, read-only; **unchanged** |
| `app_auth` (new) | Authentication/session service | `SELECT/INSERT/UPDATE/DELETE` on auth tables; `SELECT` on identity tables; no business-table access; no DDL |

`app_auth` is a separate login with its own secret (`AUTH_DATABASE_URL`), its own pool, and its own role assertions. A compromise of `app_runtime` does not grant session creation; a compromise of `app_auth` does not grant business-data writes.

### 2.3 Request flow

```text
Browser
  │  HttpOnly session cookie (opaque token)
  ▼
Next.js server (Node runtime)
  │
  ├─ proxy.ts: locale only (no auth)
  │
  ├─ requireSession()
  │     └─ app_auth pool
  │          1. hash token, exact-match session row
  │          2. set LOCAL context from the DB row
  │          3. validate active user/tenant/membership
  │          → { userId, tenantId, sessionId } or redirect/401
  │
  └─ withTransaction({ tenantId, userId })
        └─ app_runtime pool
             SET LOCAL app.tenant_id / app.user_id
             RLS enforces tenant isolation
```

The two pools are never joined in one transaction. Session validation happens first; tenant data access happens second with the verified context.

### 2.4 Sign-in flow

1. POST server action (or route handler) with `Origin`/CSRF validation.
2. Validate input with zod: normalized email, password length 12–128.
3. Rate-limit check by IP and by HMAC-hashed identifier.
4. Look up credential + user via `app_auth`.
5. If no user, verify against a fixed dummy Argon2id hash to equalize timing.
6. Verify Argon2id hash; rehash if parameters are outdated.
7. Reject inactive users, inactive tenants, or users with no active membership — always with the same generic error.
8. Generate a 256-bit random session token; store only its SHA-256 hash.
9. Create the session:
   - `active_tenant_id` set if exactly one active membership;
   - `NULL` if multiple, requiring tenant selection;
   - idle and absolute expiry set.
10. Generate a session-bound CSRF token (see §2.11), set both cookies, record a success event, and redirect to the app or tenant chooser.

### 2.5 Session validation and cookie refresh

Validation and refresh are deliberately separated by response capability:

| Context | Validate session | Extend DB idle expiry | Refresh browser cookie |
|---|---|---|---|
| Server Component render | yes | **no** | **no** (Next.js cannot set cookies during render) |
| Server Action | yes | yes | yes |
| Route Handler | yes | yes | yes |

This avoids the v1/v2 gap where the database session could slide while the browser cookie still expired at the old time. **The rule is: never extend the DB idle expiry unless the same response also refreshes the cookie.**

#### Validation sequence

1. Read the session cookie; reject if absent or malformed.
2. Hash the opaque token and query the session by exact `token_hash`.
3. Reject if:
   - no row;
   - `revoked_at` is not null;
   - `idle_expires_at <= now()`;
   - `absolute_expires_at <= now()`;
   - the associated user is inactive.
4. If `active_tenant_id` is set, validate the three-way gate (§2.6).
5. Return the validated `{ sessionId, userId, tenantId }`; memoise per request only (`React.cache`).

#### Refresh sequence (Server Action / Route Handler only)

1. Only after successful validation, and only when the refresh interval has elapsed (for example, 5 minutes since `last_seen_at`).
2. Update the DB in one statement. The `idle_expires_at > now()` guard is mandatory: an already idle-expired session must never be revived, even if the initial validation happened microseconds earlier.
   ```sql
   UPDATE app.sessions
   SET last_seen_at = now(),
       idle_expires_at = LEAST(now() + $idle_ttl, absolute_expires_at)
   WHERE id = $session_id
     AND revoked_at IS NULL
     AND idle_expires_at > now()
     AND absolute_expires_at > now()
   RETURNING idle_expires_at, absolute_expires_at, csrf_epoch, clock_timestamp() AS db_now;
   ```
   `clock_timestamp()` is returned so the lifetime calculation uses database time, not application clock arithmetic.
   `now()` is transaction-start time, so keep the refresh in its own short transaction. If validation and refresh share a transaction, also require `idle_expires_at > clock_timestamp()` so a session cannot be revived after a delay.
3. **If the `UPDATE` returns no row, reject the session and clear both the session and CSRF cookies.** No row means one of:
   - the session was revoked between validation and refresh;
   - it became idle-expired between validation and refresh;
   - it reached absolute expiry;
   - it was deleted.

   These cases are deliberately indistinguishable in the response. Do not issue a new cookie and do not fall back to the previously validated row.
4. Compute the remaining lifetime from the **database-returned** `idle_expires_at`, `absolute_expires_at`, and `db_now`:
   ```
   effectiveExpiry  = min(idle_expires_at, absolute_expires_at)
   remainingMs      = effectiveExpiry - db_now
   safeRemainingMs  = remainingMs - RESPONSE_SAFETY_MS   // e.g. 1000 ms
   ```
5. **If `remainingMs <= 0` or `safeRemainingMs < 1000`, reject and clear both cookies.** There is no “minimum Max-Age of 1 second” fallback. A session that has already expired, or has less than one safe second left, must not receive a cookie.
6. Otherwise:
   ```
   maxAgeSeconds = floor(safeRemainingMs / 1000)
   ```
   `RESPONSE_SAFETY_MS` is a conservative allowance for response transport. Immediately before `Set-Cookie`, re-check that the response has not consumed that margin; if it has, reject and clear both cookies rather than emit a stale cookie.
7. Re-set the session cookie with the **same token** and the new `Max-Age`. Idle refresh does not rotate the session token.
8. Refresh the CSRF cookie with the **same computed lifetime** so its expiry never exceeds the session’s DB expiry. Renew the CSRF token itself only when it has reached `CSRF_RENEW_AFTER` (90 minutes) or is within `CSRF_RENEW_LEAD` of its 2-hour cap:
   - record the replaced token’s SHA-256 hash and expiry in the session row’s `csrf_prev_hash` / `csrf_prev_expires_at` columns;
   - issue a new token with the same `csrf_epoch`;
   - accept the previous token only until `csrf_prev_expires_at` (its own 2-hour cap, itself capped by session absolute expiry).
   If renewal is not due, keep the current token and only refresh the cookie lifetime. Never rotate the CSRF token on a read-only render.
9. Send `Cache-Control: no-store` on the response.

#### Cookie lifetime invariant

```
maxAgeSeconds * 1000 <= remainingMs - RESPONSE_SAFETY_MS
                     <  remainingMs
                     =  min(idle_expires_at, absolute_expires_at) - db_now
```

A cookie is issued only when `maxAgeSeconds >= 1` and the safety-adjusted lifetime is positive. The absolute expiry is a hard ceiling; a sliding idle expiry can never extend the cookie past it. The same rule applies to the CSRF cookie.

#### Cookie-refresh tests

| # | Test | Expected |
|---|---|---|
| CR-1 | Session expires between initial validation and the refresh `UPDATE` | `UPDATE` returns 0 rows; request rejected; session and CSRF cookies cleared |
| CR-2 | Idle-expired session attempts refresh | `UPDATE` returns 0 rows because of `idle_expires_at > now()`; session is not revived; both cookies cleared |
| CR-3 | Session expires during cookie `Max-Age` calculation | `remainingMs <= 0` or `safeRemainingMs < 1000`; no `Set-Cookie`; both cookies cleared |
| CR-4 | Cookie is never issued beyond database expiry | `maxAgeSeconds * 1000 <= remainingMs - RESPONSE_SAFETY_MS < remainingMs` |
| CR-5 | Absolute expiry reached before refresh | `UPDATE` returns 0 rows; both cookies cleared |
| CR-6 | Session revoked concurrently | `UPDATE` returns 0 rows; both cookies cleared |
| CR-7 | Valid session with only a few seconds left | positive `Max-Age` that does not exceed remaining DB lifetime; no forced 1-second cookie |
| CR-8 | Response construction consumes the safety margin | reject and clear both cookies instead of emitting a stale cookie |
| CR-9 | Normal idle refresh before CSRF renewal is due | same session token; `Set-Cookie` lifetime recalculated; CSRF token and epoch unchanged; no `csrf_prev_hash` write |
| CR-10 | Read-only Server Component render | no DB idle extension and no cookie mutation |
| CR-11 | Idle refresh when CSRF renewal is due | new CSRF token; old token hash stored in `csrf_prev_hash` with its expiry; both lifetimes capped by session expiry |
| CR-12 | CSRF renewal races with revocation or epoch change | renewal `UPDATE` returns 0 rows; request rejected; session and CSRF cookies cleared; no new token issued |

#### Multi-tab and rotation

- All tabs share the same session and CSRF cookies. An idle renewal updates the CSRF cookie for every tab.
- A form rendered before the renewal carries the previous token. The server accepts it only while its SHA-256 hash matches `csrf_prev_hash` and `now < csrf_prev_expires_at`. This is the bounded overlap that keeps concurrent tabs compatible.
- Only the **immediately previous** token is accepted. A form older than one renewal generation is rejected with `403`; the tab reloads, or refreshes the form token from the CSRF bootstrap endpoint, before resubmitting.
- Security rotations (tenant switch, password change, privilege change) increment `csrf_epoch`, clear `csrf_prev_hash`, and issue a new token. Every older token is rejected immediately, including tokens in other tabs. This invalidation is intentional.
- If a renewal response races with a security rotation, the epoch check makes the older response lose; the client must re-bootstrap the CSRF token.

#### Why not refresh during page render?

Next.js allows cookie mutation only in Server Actions and Route Handlers. Extending the DB during a Server Component render would create a session whose browser cookie expires earlier than the DB row. The correct pattern is:

- validate on every render;
- refresh in a Server Action or a small authenticated Route Handler (for example, a periodic activity ping or an explicit “extend session” action);
- never put DB-backed auth refresh in `proxy.ts`.

### 2.6 Authentication RLS bootstrap

#### The bootstrap problem

RLS policies on `app.app_users`, `app.tenants`, and `app.tenant_memberships` depend on transaction-local GUCs (`app.user_id`, `app.tenant_id`). Before authentication, there is no trusted user or tenant. If session lookup depended on those GUCs, it would either fail closed to zero rows or require client-supplied context — which is untrusted.

Therefore, session resolution uses `app_auth` and an explicit, role-scoped policy. The **opaque token hash is the bearer credential**, and the **database session row is the trust anchor**.

#### Required order

1. **Validate the opaque session token hash.**
   - Read the cookie; reject if absent/malformed.
   - Hash the token (SHA-256) and query `app.sessions` by exact `token_hash`.
   - The query must be parameterized and must not accept a client-supplied user or tenant.
   - No trusted context is set yet.

2. **Read the associated session row.**
   - Select only the fields needed: `id`, `user_id`, `active_tenant_id`, `idle_expires_at`, `absolute_expires_at`, `revoked_at`, `last_seen_at`, `csrf_epoch`, `csrf_prev_hash`, `csrf_prev_expires_at`.
     - `last_seen_at` drives the refresh interval (§2.5).
     - `csrf_epoch` is checked against the CSRF token and incremented on security rotation (§2.11).
     - `csrf_prev_hash` / `csrf_prev_expires_at` implement the bounded previous-token overlap (§2.11); without them the multi-tab path cannot verify a pre-renewal form.
   - Reject missing, revoked, idle-expired, or absolutely expired rows.
   - `app_auth` uses an explicit RLS policy for this lookup; `app_runtime` has no access to `app.sessions`.

3. **Establish transaction-local context only from the validated database session.**
   ```sql
   SELECT set_config('app.user_id', $session_user_id, true),
          set_config('app.tenant_id', $session_tenant_id, true);
   ```
   - Values come from the session row, never from the cookie payload, request body, query string, or headers.
   - `set_config(..., true)` is transaction-local and cannot leak through the pooled connection.
   - If `active_tenant_id` is null, `app.tenant_id` is set to an empty string; the helper treats empty as NULL.

4. **Validate active user, active tenant, and active membership.**
   - Call `app.current_tenant_is_authorized()` (SECURITY DEFINER, fixed `search_path`, `row_security = on`) after setting the context.
   - It returns true only for an active membership with an active user and an active tenant.
   - If it returns false, clear the tenant context and reject tenant-scoped access.
   - Reusing the existing helper keeps the three-way gate in one place.

5. **Apply explicit RLS policies for the data phase.**
   - `app_auth` policies govern `sessions`, `user_credentials`, and `auth_events` only. It has no policy or grant on `auth_tokens`; token redemption is mediated by `app.redeem_auth_token()` (§3.2).
   - `app_runtime` policies govern identity and tenant data (`app_users` self-only, `tenant_memberships` self-only, `tenants` authorized-only).
   - When the request later opens a runtime transaction, the context is re-established from the validated session, not inherited from the auth transaction. This prevents cross-pool context leakage.

#### Security boundaries

| Boundary | Control |
|---|---|
| Before bootstrap | No `app.user_id` / `app.tenant_id` set; no tenant data query is allowed |
| Session lookup | `app_auth` only; exact token-hash match; unique index; no list/enumeration API |
| Context derivation | Only the validated DB session row; never client input |
| Three-way gate | Active membership + active user + active tenant via `current_tenant_is_authorized()` |
| Auth tables | `app_auth` only; `app_runtime` has no grants and no policies |
| Tenant data | `app_runtime` only; `FORCE RLS`; self-only identity/membership; authorized tenant |
| Role escalation | `NOINHERIT`; `SET ROLE` denied; `app_auth` cannot DDL |
| Token exposure | Only the opaque token cookie; only its hash is stored; never logged |

`app_auth` policies on auth tables are intentionally role-scoped, not tenant-scoped: session lookup happens before tenant context exists. The protection is the dedicated role, exact-token-hash lookup, least-privilege grants, parameterized SQL, and absence of an enumeration endpoint — not a tenant predicate on the bootstrap query. This residual trust is documented explicitly.

#### Cross-user and cross-tenant tests

| # | Test | Expected |
|---|---|---|
| RB-1 | `app_runtime` selects `app.sessions` | permission denied / no rows |
| RB-2 | `app_runtime` selects `app.user_credentials` | permission denied / no rows |
| RB-3 | `app_runtime` selects `app.auth_tokens` or `app.auth_events` | permission denied / no rows |
| RB-4 | `app_auth` resolves a valid token hash | exactly one session row |
| RB-5 | Wrong token hash | zero rows |
| RB-6 | Revoked / idle-expired / absolute-expired token | zero rows / rejected |
| RB-7 | No context before bootstrap | `current_setting('app.user_id', true)` is null/empty |
| RB-8 | Context after bootstrap | GUCs equal the session row’s `user_id` / `active_tenant_id` |
| RB-9 | Session for user A, tenant A | runtime reads only A’s tenant, user row, membership |
| RB-10 | Session for user A attempts tenant B without membership | helper false; zero rows |
| RB-11 | Inactive user | session rejected; no tenant data |
| RB-12 | Inactive tenant | helper false; no tenant data |
| RB-13 | Inactive membership | helper false; no tenant data |
| RB-14 | Forged GUC `app.tenant_id = B` under user A | still zero B rows (three-way gate + RLS) |
| RB-15 | `app_runtime` attempts `SET ROLE app_auth` | `42501` |
| RB-16 | `app_auth` attempts to read a tenant business table | permission denied |
| RB-17 | Old token after rotation | rejected; new token works |
| RB-18 | Session row for A cannot be used to read B’s identity/membership | zero rows |
| RB-19 | `app_auth` policy is not applied to `app_runtime` | `app_runtime` still denied |
| RB-20 | Auth SQL injection attempt through email/token input | parameterized; no context or row leak |

### 2.7 Logout and revocation

- **Logout:** POST + CSRF, set `revoked_at`, clear session and CSRF cookies.
- **Logout all:** revoke every session for the user.
- **Password change:** revoke all other sessions, rotate the current session token, increment `csrf_epoch`, clear `csrf_prev_hash`, and issue a new CSRF token.
- **Password reset:** revoke all sessions, mark token used.
- **Membership/tenant deactivation:** access fails on the next request because membership is revalidated. Optionally revoke matching sessions from an admin action.

### 2.8 Tenant selection and switching

- Multiple active memberships → session starts with `active_tenant_id = NULL`; app redirects to a tenant chooser.
- Tenant switch is a POST that validates an **active membership** before updating `active_tenant_id`.
- The client-supplied tenant ID is never trusted beyond that validation.
- Rotate the CSRF token on switch by incrementing `csrf_epoch`, clearing `csrf_prev_hash`, and issuing a new token; rotate the session token at the same time so the previous session cookie is also invalid.

### 2.9 Password hashing

- **Algorithm:** Argon2id via `@node-rs/argon2`.
- **Parameters:** start at OWASP minimum `m=19 MiB, t=2, p=1`, calibrate to ~100–500 ms on target hardware.
- **Storage:** PHC string in `app.user_credentials.password_hash`; parameters are embedded, enabling rehash-on-login.
- **Policy:** minimum 12 characters, maximum 128, no composition rules, reject common/breached passwords and values containing the email/display name. Do not trim passwords.
- **No pepper in this design** (rotation complexity); rely on Argon2id, DB access control, TLS, and encryption at rest.
- **Timing:** always perform an Argon2 verify, including unknown/inactive accounts.

### 2.10 Session cookie

| Attribute | Value |
|---|---|
| Name | `__Host-igos_session` in production; `igos_session` in local HTTP dev |
| Value | 256-bit random token, base64url |
| `HttpOnly` | yes |
| `Secure` | yes in production; configurable in dev |
| `SameSite` | `Lax` |
| `Path` | `/` |
| `Domain` | omitted (`__Host-` enforces host-only) |
| Max-Age | computed per §2.5 from DB-returned expiry and DB time; no fixed 1-second minimum; never beyond `min(idle_expires_at, absolute_expires_at)`; refreshed only with the DB idle extension |

Only the SHA-256 hash of the token is stored. Tokens are never logged, placed in URLs, or stored in `localStorage`.

### 2.11 CSRF: session-bound signed token

#### Design

Use a **session-bound, HMAC-signed token**. Verification is stateless for the current token; the only server-side CSRF state is the session row’s previous-token hash, used for the bounded multi-tab overlap.

Token format:

```text
v2.<kid>.<sessionId>.<epoch>.<issuedAt>.<nonce>.<mac>
```

- `v2` — format version.
- `kid` — key identifier for key-ring rotation.
- `sessionId` — binds the token to one server-side session.
- `epoch` — the session row’s `csrf_epoch`; increments on security rotation.
- `issuedAt` — Unix seconds.
- `nonce` — 128-bit random, base64url.
- `mac` — `base64url(HMAC-SHA256(key[kid], "v2|" + kid + "|" + sessionId + "|" + epoch + "|" + issuedAt + "|" + nonce))`.

Keys come from `AUTH_CSRF_KEYS` (JSON map of `kid` to 32+ byte secret) and `AUTH_CSRF_ACTIVE_KID`. Keys are never logged.

#### Lifetime and renewal policy

| Setting | Value | Purpose |
|---|---|---|
| `CSRF_MAX_AGE` | 2 hours | Hard cap on any single token |
| `CSRF_RENEW_AFTER` | 90 minutes | Renew on the next idle refresh once the token reaches this age |
| `CSRF_RENEW_LEAD` | 10 minutes | Renew early if the token is this close to its cap |
| `CSRF_CLOCK_SKEW` | 60 seconds | Tolerate small clock differences between instances |

The 2-hour cap is never extended. Instead, an active session receives a **new** token before the old one expires. Because renewal happens at 90 minutes, the old token still has about 30 minutes of valid life, which is the multi-tab overlap window. A session active for 12 hours therefore receives a fresh token roughly every 90 minutes and never reaches a state where its CSRF token has expired while the session is still valid.

#### Generation

1. **On session creation (sign-in):** generate `issuedAt`, `nonce`, and `epoch = 0`; sign with the active key; set the CSRF cookie. No previous-token record exists yet.
2. **On authenticated idle refresh (Server Action or Route Handler):** if `now - issuedAt >= CSRF_RENEW_AFTER` or `issuedAt + CSRF_MAX_AGE - now <= CSRF_RENEW_LEAD`, issue a new token with the **same epoch**. Before replacing it, write the old token’s SHA-256 hash and expiry to the session row:
   ```sql
   UPDATE app.sessions
   SET csrf_prev_hash = $old_token_sha256,
       csrf_prev_expires_at = LEAST($old_token_expires_at, absolute_expires_at)
   WHERE id = $session_id
     AND csrf_epoch = $epoch
     AND revoked_at IS NULL
     AND idle_expires_at > now()
     AND absolute_expires_at > now()
   RETURNING csrf_epoch;
   ```
   If this returns no row, the session was revoked or rotated concurrently: reject and clear both cookies. Do not issue a token. Run the session refresh and this previous-token write in the **same transaction**; if either `UPDATE` affects no row, roll back, reject, and clear both cookies. If the old token is already past `CSRF_MAX_AGE`, clear `csrf_prev_hash` instead of preserving it; there is nothing valid to overlap. If renewal is not due, leave `csrf_prev_hash` untouched and only refresh the CSRF cookie lifetime.
3. **On the CSRF bootstrap endpoint (`GET /api/auth/csrf`):** validate the session; if the current token is missing, expired, or within the renewal lead, issue a new token and set the cookie; otherwise return the current token. If the current token is expired or invalid, clear `csrf_prev_hash` first; there is no valid previous generation to preserve. This endpoint is same-origin, `Cache-Control: no-store`, and **does not** extend session idle expiry, change the tenant, or perform a state change.
4. **On security rotation:** increment `csrf_epoch`, clear `csrf_prev_hash` / `csrf_prev_expires_at`, and issue a new token. Old tokens fail the epoch check immediately, including in other tabs.
5. **Never** issue a token on an unauthenticated request, on a cross-site request, or in a response that is cacheable.
6. **Cookie attributes:** non-HttpOnly `__Host-igos_csrf` in production (`igos_csrf` in local dev), `Secure` in production, `SameSite=Lax`, `Path=/`. `Max-Age` is the session cookie lifetime computed in §2.5 and never exceeds `min(idle_expires_at, absolute_expires_at)`. If no positive safe lifetime remains, reject the session and clear both cookies.
7. **Form and fetch wiring:** embed the same token in server-rendered forms as a hidden field. For `fetch`, read the cookie and send `X-CSRF-Token`. The app shell calls the bootstrap endpoint on mount and at most every 15 minutes while the document is visible. A client that has held a form open across a renewal should refresh the token before submit; otherwise a stale token receives `403` and the page reloads.

The token contains no secret beyond the signature; it is safe for JavaScript to read, which is required for the double-submit check. The previous-token hash stored in the session row is not a usable token and is never exposed to the client.

#### Expired-token renewal

- A token older than `CSRF_MAX_AGE` is rejected with a generic `403` even when the session is valid. Clear the **CSRF cookie only**; keep the session cookie.
- The client obtains a fresh token from `GET /api/auth/csrf`, which is authenticated and same-origin. It may then retry a state-changing request once, but only because CSRF rejection happens before any handler runs, so no state was changed.
- If the session itself is expired, revoked, or idle-expired, the bootstrap endpoint returns `401` and clears all auth cookies; the user must sign in again.
- A tab holding a form rendered before a renewal continues to work while its token matches `csrf_prev_hash` and `now < csrf_prev_expires_at`. After that, the form is stale and must be reloaded.

#### Verification

For every state-changing request (`POST`, `PUT`, `PATCH`, `DELETE`):

1. Require same-origin `Origin` / `Sec-Fetch-Site`; reject cross-site.
2. Require the current CSRF cookie. Parse the cookie token and the hidden field or `X-CSRF-Token` header defensively; reject missing or malformed input.
3. Verify the **current cookie token**: known `kid`, supported version, `sessionId` equals the validated session, `epoch` equals the session row’s `csrf_epoch`, and `issuedAt` is within `CSRF_MAX_AGE` (allowing `CSRF_CLOCK_SKEW`). Recompute the HMAC and compare with `crypto.timingSafeEqual`.
4. Verify the **submitted token** with the same checks, including the same `sessionId` and `epoch`, and recompute its HMAC with `crypto.timingSafeEqual`.
5. Accept only if one of these is true:
   - the submitted token equals the current cookie token (constant-time comparison); or
   - `sha256(submitted token)` equals `csrf_prev_hash` **and** `now < csrf_prev_expires_at` **and** `csrf_prev_expires_at <= absolute_expires_at`.
6. Reject missing, mismatched, expired, wrong-epoch, wrong-session, or tampered tokens with a generic `403`.
7. On an expired or mismatched CSRF token, clear the CSRF cookie; do not clear the session cookie unless session validation itself failed.
8. Log the failure event without logging the token.

The previous-token branch is deliberately narrow: it accepts exactly the server-issued token that was current immediately before the last renewal, not “any valid token for this session.” That preserves the double-submit property and keeps the overlap bounded.

#### Rotation

- **Idle renewal:** new token, same `csrf_epoch`; the replaced token’s hash and expiry are recorded for the overlap window.
- **Login:** new session, new token, `epoch = 0`; no previous token.
- **Tenant switch:** increment `csrf_epoch`, clear the previous-token record, rotate the session token, and issue a new CSRF token. Old tokens fail immediately in every tab.
- **Password change / privilege change:** revoke other sessions; on the current session increment `csrf_epoch`, clear the previous-token record, rotate the session token, and issue a new CSRF token.
- **Logout / revocation:** clear the session and CSRF cookies; the previous-token record is irrelevant once the session is revoked.
- **Key rotation:** accept the previous `kid` for a bounded overlap, issue only the new `kid`, then retire the old key. Key rotation is independent of `csrf_epoch`.
- **Session token rotation** is always paired with an epoch increment or a new session row, so an old CSRF token cannot survive a session rotation.
- Only **one** previous token generation is retained. Older forms are rejected rather than silently accumulating overlap.

#### Why this design

- **Session-bound and epoch-bound:** a token from another session, or from before a security rotation, fails even if its signature is valid.
- **Cryptographically signed:** an attacker cannot forge a token even if they can set a cookie.
- **Constant-time verification:** HMAC and double-submit comparisons use `crypto.timingSafeEqual`.
- **Continuous beyond two hours:** rolling renewal means an active session never outlives its CSRF token.
- **Multi-tab compatible:** the immediately previous token remains valid until its own 2-hour expiry, so forms rendered before a renewal still work.
- **Bounded server state:** the current token is stateless; only the previous token’s hash and expiry live in the session row. No CSRF table or per-form nonce store is required.
- **Compatible with Server Actions and route handlers:** the same token works for forms and `fetch`.
- **Layered:** `SameSite=Lax` and `Origin` / `Sec-Fetch-Site` checks remain in place.
- **Cookie-bounded:** the CSRF cookie never outlives the session cookie or the database expiry.

#### CSRF tests

| # | Test | Expected |
|---|---|---|
| CS-1 | Valid signed token, matching cookie and form field | accepted |
| CS-2 | Tampered payload | rejected |
| CS-3 | Tampered signature | rejected |
| CS-4 | Token from another session | rejected |
| CS-5 | Token older than `CSRF_MAX_AGE` | rejected even when the session is valid |
| CS-6 | Missing token | rejected |
| CS-7 | Cookie/header mismatch | rejected unless the field matches `csrf_prev_hash` and the previous token has not expired |
| CS-8 | Cross-site `Origin` | rejected |
| CS-9 | State-changing request with `GET` | no state change |
| CS-10 | Rotation after login/tenant switch/password change | old token rejected immediately; new token accepted |
| CS-11 | Idle refresh before renewal is due | token and epoch unchanged; cookie lifetime refreshed |
| CS-12 | Unknown `kid` | rejected |
| CS-13 | Key-ring overlap | old `kid` accepted during window, then rejected |
| CS-14 | Malformed base64url / extra segments | rejected |
| CS-15 | Token not written to logs | asserted by log capture |
| CS-16 | CSRF cookie lifetime | no greater than the session cookie lifetime and never beyond `min(idle_expires_at, absolute_expires_at)` |
| CS-17 | Session refresh rejection | both session and CSRF cookies are cleared |
| CS-18 | Session continuously active beyond 2 hours | token renewed at 90 minutes; state-changing request after 2 hours succeeds; no 2-hour expiry gap |
| CS-19 | Expired CSRF token with a valid session | `403`; CSRF cookie cleared; `GET /api/auth/csrf` issues a fresh token; retry succeeds |
| CS-20 | Concurrent tabs across a renewal | tab A’s pre-renewal form is accepted via `csrf_prev_hash` until the old token’s 2-hour expiry; after expiry it is rejected and a reload works |
| CS-21 | Revoked session with a valid CSRF token | rejected at session validation; all auth cookies cleared; no state change |
| CS-22 | Tenant switch with another tab open | `csrf_epoch` increments; the other tab’s old token is rejected immediately; new token accepted |
| CS-23 | CSRF renewal races with revocation or epoch change | renewal `UPDATE` returns 0 rows; reject and clear both cookies; no new token issued |
| CS-24 | Two renewals in one session | only the immediately previous token is accepted; a token from two generations ago is rejected even if unexpired |
| CS-25 | Previous-token expiry bound | `csrf_prev_expires_at` never exceeds `absolute_expires_at`; expired previous tokens are rejected |

### 2.12 Rate limiting

DB-backed so it works across multiple Node instances:

- `app.auth_events` records `sign_in`, `password_reset`, `invite_accept` events with outcome, HMAC-hashed identifier, user ID when known, IP, and timestamp.
- Count failures in a sliding window:
  - account: 10 failures / 15 min;
  - IP: 30 failures / 15 min;
  - global: configurable cap.
- Serialize checks per identifier with `pg_advisory_xact_lock` to prevent race bypass.
- Return `429` with `Retry-After`; use the same response whether or not the account exists.
- No permanent lockout (avoids account-DoS); exponential delay + monitoring.
- Rate-limit password reset and invite acceptance too.
- Trust `X-Forwarded-For` only from a known proxy; otherwise use the socket address.

### 2.13 Account enumeration and timing

- Generic messages: “Unable to sign in.”
- Dummy Argon2 verify for unknown/inactive users.
- Password reset always returns the same response.
- Invite acceptance returns a generic invalid-token message.
- No “email already exists” path because self-registration is closed.
- Global email uniqueness remains a residual leak (§V4 R12); dummy hashing reduces timing-based confirmation.

### 2.14 Password reset and invitations

- Tokens: 256-bit random; store SHA-256 hash only; single use.
- Issued only by `app_migrator` (privileged CLI/worker). The `app_auth` role cannot insert, update, or delete token rows; it can only redeem a raw token through `app.redeem_auth_token()` (§3.2).
- Invite: 7-day expiry, bound to user/email; accepting sets password and verifies email.
- Reset: 30-minute expiry; accepting revokes all sessions.
- Email delivery goes through a `Mailer` adapter. In dev, use Mailpit or a file-based sink with `600` permissions. **Never log raw tokens.**
- Invalidate previous unused tokens for the same purpose when issuing a new one.
- Reset and invite forms use the same CSRF verification as sign-in.

**Privileged password-reset worker (recipient resolution).**

1. The worker obtains only the `user_id` from the `password_reset_request` event.
2. It resolves the recipient address exclusively by querying the canonical `app.app_users` record for that `user_id`.
3. It must never use an email address, recipient field, or other destination supplied by `app_auth` or by the event payload.
4. If the user does not exist, is inactive, or has no eligible canonical email, the worker issues and sends nothing.
5. The worker applies independent rate limits and deduplication, so a compromised `app_auth` cannot trigger reset-email floods.

### 2.15 Provisioning

- No public sign-up.
- For now, users/invites are created by a privileged CLI/seed as `app_migrator`; an admin UI/RBAC comes later.
- Synthetic data only in development.

---

## 3. Required database changes

### 3.1 Administrator operations (not a migration)

These cannot be done by `app_migrator` because it has `NOCREATEROLE`:

1. Create `app_auth`:
   ```sql
   CREATE ROLE app_auth LOGIN PASSWORD :'auth_password'
     NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
   GRANT CONNECT ON DATABASE islamic_governance_os TO app_auth;
   ```
2. Harden the role:
   ```sql
   ALTER ROLE app_auth CONNECTION LIMIT 10;
   ALTER ROLE app_auth SET search_path = pg_catalog;
   ALTER ROLE app_auth SET statement_timeout = '10s';
   ALTER ROLE app_auth SET idle_in_transaction_session_timeout = '15s';
   ALTER ROLE app_auth SET lock_timeout = '5s';
   ALTER ROLE app_auth SET row_security = on;
   -- default_transaction_read_only stays off: auth must write sessions
   ```
3. Add the same role creation to `docker/postgres/init/01-roles.sh` for fresh volumes.
4. Add `POSTGRES_AUTH_PASSWORD`, `AUTH_DATABASE_URL`, `AUTH_CSRF_KEYS`, `AUTH_CSRF_ACTIVE_KID`, and the CSRF lifetime settings (`CSRF_MAX_AGE`, `CSRF_RENEW_AFTER`, `CSRF_RENEW_LEAD`) to `.env.example`; never commit real values.
5. Verify `app_auth` has no `TEMP`, no `CREATE`, no `public` schema usage, and no superuser/BYPASSRLS. Until admin hardening, `TEMP` is inherited from `PUBLIC` — see "Deferred admin hardening" in §5 — so this check passes only after that step.

**Ordering:** create `app_auth` **before** applying the auth migration, because the migration grants privileges to it.

### 3.2 Migration `0003_auth_sessions` (created; not applied)

**Status:** SQL and structural tests exist (PR 3). §3.2 is **retained** for the initial release. The migration is **not applied**.

New objects in `app`:

| Object | Purpose |
|---|---|
| `app.user_credentials` | 1:1 with `app_users`; Argon2id PHC hash, password timestamps, last login |
| `app.sessions` | Opaque session records: token hash, user, active tenant, idle/absolute expiry, CSRF epoch and previous-token hash, revocation, IP/UA |
| `app.auth_events` | Append-only auth/security events for rate limiting and audit |
| `app.auth_tokens` | Invite and password-reset tokens (hash only, purpose, expiry, used_at) |
| `app.app_users.email_verified_at` | Optional; set when an invite/reset proves email control |

Schema outline:

```sql
ALTER TABLE app.app_users ADD COLUMN email_verified_at timestamptz;

CREATE TABLE app.user_credentials (
  user_id uuid PRIMARY KEY REFERENCES app.app_users(id) ON DELETE CASCADE,
  password_hash text NOT NULL,
  password_updated_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app.app_users(id) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE,
  active_tenant_id uuid REFERENCES app.tenants(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  idle_expires_at timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  csrf_epoch integer NOT NULL DEFAULT 0 CHECK (csrf_epoch >= 0),
  csrf_prev_hash bytea,
  csrf_prev_expires_at timestamptz,
  ip inet,
  user_agent text,
  CHECK (idle_expires_at <= absolute_expires_at),
  CHECK ((csrf_prev_hash IS NULL) = (csrf_prev_expires_at IS NULL)),
  CHECK (csrf_prev_expires_at IS NULL OR csrf_prev_expires_at <= absolute_expires_at)
);

CREATE TABLE app.auth_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  event text NOT NULL CHECK (event IN
    ('sign_in','sign_out','password_change','password_reset_request',
     'password_reset_complete','invite_accept','tenant_switch','csrf_failure')),
  outcome text NOT NULL CHECK (outcome IN ('success','failure','blocked')),
  reason_code text,
  identifier_hash bytea,
  user_id uuid REFERENCES app.app_users(id) ON DELETE SET NULL,
  ip inet,
  user_agent text
);

CREATE TABLE app.auth_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app.app_users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('invite','password_reset')),
  token_hash bytea NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_by uuid REFERENCES app.app_users(id) ON DELETE SET NULL,
  CHECK (expires_at > created_at)
);
```

Indexes: session user/tenant/expiry and `csrf_prev_expires_at` for cleanup; auth events `(identifier_hash, occurred_at desc)`, `(ip, occurred_at desc)`, `(user_id, occurred_at desc)`; auth tokens `(user_id, purpose)`.

RLS and grants:

- `ENABLE` + `FORCE ROW LEVEL SECURITY` on all four auth tables.
- `*_migrator_all` policies for `app_migrator`.
- `*_auth_all` policies for `app_auth` on `sessions` and `user_credentials` only. **No policy on `app.auth_tokens`** — `app_auth` has neither grants nor RLS access there.
- `app.auth_events`: `SELECT` + `INSERT` policies only; no `UPDATE`/`DELETE` grant (append-only).
- Add `app_auth` `SELECT` policies on `app_users`, `tenants`, `tenant_memberships`; **no** `UPDATE` policy and **no** table-level `UPDATE` grant on `app_users` for `app_auth`.
#### Email verification and token redemption (C2)

**Threat model:** the `app_auth` credential is compromised. It must not be able to verify an arbitrary account, and it must not be able to mint a token that it can then redeem.

| Actor | Issue tokens | Redeem tokens | Write `email_verified_at` |
|---|---|---|---|
| `app_auth` (compromised) | no | only with a raw token it does not possess | only by redeeming a valid, issued token |
| `app_migrator` / privileged CLI-worker | yes (invite, reset) | no (`EXECUTE` not granted) | no direct write needed |
| Browser (raw token from email) | no | presents the raw token to `app_auth` | indirectly |

Two earlier designs are rejected for this threat model:

1. **A `uuid`-taking verification function** — a compromised `app_auth` could verify any user.
2. **Granting `app_auth` `INSERT` on `app.auth_tokens`** — a compromised `app_auth` would choose its own raw token, store its SHA-256 hash, and redeem it. Reading hashes is not even required for that attack, so hash-only storage is not a sufficient boundary. Token-hash secrecy is explicitly **not** assumed; the boundary is that `app_auth` cannot create or modify token rows at all.

Email verification is written only by this `SECURITY DEFINER` redemption function. It has no `user_id` parameter, hashes the presented token internally, and consumes the token atomically:

```sql
CREATE FUNCTION app.redeem_auth_token(p_purpose text, p_token text)
RETURNS TABLE (user_id uuid, purpose text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
SET row_security = on
AS $$
DECLARE
  v_hash bytea := sha256(convert_to(p_token, 'UTF8'));
  v_user uuid;
BEGIN
  -- Bound the input, accept only known purposes, and do not trim the token.
  IF p_purpose IS NULL OR p_purpose NOT IN ('invite', 'password_reset')
     OR p_token IS NULL OR length(p_token) NOT BETWEEN 32 AND 256 THEN
    RETURN;
  END IF;

  -- Single use: the row lock serialises concurrent attempts, so only one caller
  -- can move used_at from NULL. Expiry is evaluated with database time.
  UPDATE app.auth_tokens AS t
     SET used_at = clock_timestamp()
   WHERE t.token_hash = v_hash
     AND t.purpose = p_purpose
     AND t.used_at IS NULL
     AND t.expires_at > clock_timestamp()
  RETURNING t.user_id INTO v_user;

  IF v_user IS NULL THEN
    RETURN;  -- missing, wrong purpose, used, or expired: one generic outcome
  END IF;

  -- user_id comes only from the redeemed row; never from the caller.
  UPDATE app.app_users
     SET email_verified_at = COALESCE(email_verified_at, clock_timestamp())
   WHERE id = v_user;

  RETURN QUERY SELECT v_user, p_purpose;
END;
$$;

ALTER FUNCTION app.redeem_auth_token(text, text) OWNER TO app_migrator;
REVOKE ALL ON FUNCTION app.redeem_auth_token(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.redeem_auth_token(text, text) TO app_auth;
```

Guarantees:

- **No arbitrary `user_id`.** The function derives the user from the token row; the caller cannot name a target.
- **Raw token only.** Hashing uses core `sha256()` (no `pgcrypto`). A leaked `token_hash` cannot be presented, because the function hashes its input and SHA-256 preimages are infeasible.
- **Validated atomically.** Purpose, expiry, and `used_at IS NULL` are enforced in the same `UPDATE` that consumes the token; verification is written in the same transaction.
- **Idempotent and non-destructive.** `COALESCE` never clears an existing `email_verified_at`.
- **Fail closed.** Any failure returns zero rows; the application must return one generic error and never log the token.
- The owner is `app_migrator`, whose `*_migrator_all` policy satisfies `FORCE RLS`, and the audit trigger that touches `updated_at` / `updated_by` runs with the definer's privileges. `app_auth` cannot `UPDATE` any column of `app_users` directly.

**Issuance boundary.** `app_auth` has no `SELECT`, `INSERT`, `UPDATE`, or `DELETE` on `app.auth_tokens`, so a compromised `app_auth` cannot create, extend, re-enable, or delete a token. Invites and reset tokens are minted by `app_migrator` through the privileged CLI/worker (§2.15). For in-app reset requests, `app_auth` records a `password_reset_request` event in `app.auth_events`; an out-of-band privileged worker issues the token. If in-app self-service issuance is added later, it must use a **separate** `app_provisioner` credential with `INSERT` on `auth_tokens` and **no** `EXECUTE` on `app.redeem_auth_token()` — issuance and redemption must never live on the same role.

- Grants:
  ```sql
  GRANT USAGE ON SCHEMA app TO app_auth;
  GRANT SELECT, INSERT, UPDATE, DELETE ON app.sessions TO app_auth;
  GRANT SELECT, INSERT, UPDATE ON app.user_credentials TO app_auth;
  GRANT SELECT, INSERT ON app.auth_events TO app_auth;
  GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_auth;
  GRANT EXECUTE ON FUNCTION app.redeem_auth_token(text, text) TO app_auth;
  GRANT EXECUTE ON FUNCTION app.current_tenant_is_authorized() TO app_auth;
  ```
- `app_runtime` receives **no new grants** and no access to auth tables.
- `PUBLIC` receives nothing.

**CSRF storage:** the current token is stateless; no CSRF table is required. The session row stores only `csrf_epoch`, plus the immediately previous token’s SHA-256 hash and expiry (`csrf_prev_hash`, `csrf_prev_expires_at`) for the bounded multi-tab overlap. The signing key lives only in the environment/key ring. `app_auth` already has `UPDATE` on `app.sessions`; no new grant is required.

Down migration:

- Revoke `app_auth` grants.
- Drop `app.redeem_auth_token(text, text)`.
- Drop `auth_tokens`, `auth_events`, `sessions`, `user_credentials` in dependency order.
- Drop `app_users.email_verified_at`.
- Mark `-- migrate:destructive`; role deletion is a separate administrator action.
- No `CASCADE` on tables that could hide dependent objects.

**No changes to `0001` or `0002`.**

### 3.3 PROPOSED — NOT APPROVED: identity lookup functions (Option 3)

> **Status: PROPOSED — NOT APPROVED.** This subsection records an investigated alternative to direct `app_auth` `SELECT` on the identity tables. §3.2 is retained for the initial release; this proposal is **not adopted**. It is not an approved decision, no v5 is created, and it is **not** implemented: `0003_auth_sessions` as written still grants table-level `SELECT` and still creates the three `*_auth_select` policies. No migration, role, database object, application code, or test was changed by this proposal.

#### Problem

Under §3.2, `app_auth` holds table-level `SELECT` on `app_users`, `app.tenants`, and `app.tenant_memberships`, with role-scoped `USING (true)` policies. This is v4-compliant and is recorded as a residual risk in §5, but a compromised `app_auth` credential can enumerate every user, tenant, and membership, and read identity fields beyond what sign-in and session bootstrap require.

#### Proposed functions

Two read-only functions replace direct identity reads during authentication. Both return only the columns the caller needs.

| Function | Returns | Semantics |
|---|---|---|
| `app.resolve_signin_identity(p_email text)` | `(user_id uuid, is_active boolean)` | Exact match on the canonical, already-normalized email. Zero rows for unknown email; at most one row otherwise. No pattern matching, no wildcard, no list variant. |
| `app.resolve_session_tenant(p_user_id uuid)` | `(active_tenant_id uuid, requires_tenant_selection boolean)` | Zero rows when the user has no active membership with an active tenant; one row with `active_tenant_id` set when exactly one active membership exists; one row with `active_tenant_id = NULL` and `requires_tenant_selection = true` when more than one exists. |

**Minimal returned fields.** Sign-in needs the user identity to load the credential and to reject inactive users; it does not need email, display name, audit columns, tenant names, or other members' data. Session issuance needs only the single-tenant decision from §2.4 step 9. No function returns a free-form row set.

**Membership and tenant validation after bootstrap is unchanged.** Once the session row is validated, §2.6 steps 3–4 still set transaction-local `app.user_id` / `app.tenant_id` from that row and call the existing `app.current_tenant_is_authorized()`. No new pair-checking function is proposed, because an argument-taking membership predicate would give a compromised `app_auth` an arbitrary (user, tenant) membership oracle; the existing GUC-driven helper keeps the gate in one place and is already `SECURITY DEFINER`.

#### Required function properties

- Owned by `app_migrator` (`ALTER FUNCTION ... OWNER TO app_migrator`).
- `SECURITY DEFINER`, with `SET search_path = pg_catalog, app` and `SET row_security = on`.
- `REVOKE ALL ... FROM PUBLIC`; `GRANT EXECUTE ... TO app_auth` only.
- No dynamic SQL; parameterized predicates only; no `INSERT`/`UPDATE`/`DELETE`; no logging of identifiers.
- The owner's existing `*_migrator_all` policies satisfy `FORCE RLS` inside the functions.

Illustrative shape only (not executed, not part of `0003`):

```sql
CREATE FUNCTION app.resolve_signin_identity(p_email text)
RETURNS TABLE (user_id uuid, is_active boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app
SET row_security = on
AS $$
  SELECT u.id, u.is_active
  FROM app.app_users AS u
  WHERE u.email = p_email
  LIMIT 1;
$$;
```

#### Grant and policy changes this would require

These are **not** present in `0003_auth_sessions` and would need approval before any migration carries them:

- Remove `GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_auth;` (§3.2 grants block).
- Remove the `app_users_auth_select`, `tenants_auth_select`, and `tenant_memberships_auth_select` policies. Leaving them without a grant would be inert, but a later accidental `GRANT SELECT` would silently re-widen access.
- Add `GRANT EXECUTE` on the two new functions to `app_auth`.
- Keep every other grant unchanged: auth-table DML, `app.auth_events` append-only access, `EXECUTE` on `app.redeem_auth_token()`, and `EXECUTE` on `app.current_tenant_is_authorized()`.
- `app_runtime` and `PUBLIC` receive nothing new.

#### RLS, tenant isolation, and enumeration

- Isolation moves from RLS policies to the functions' own predicates. Because `SECURITY DEFINER` bypasses the caller's RLS by design, each function must hard-code the active-user/active-tenant/active-membership conditions it needs and must never expose a generic query surface.
- Tenant isolation is preserved: the functions return data only for the single principal named by the lookup key (email or the already-validated session `user_id`), never a cross-tenant listing.
- Enumeration protection is bounded, not eliminated: a compromised `app_auth` can still learn whether one known email exists and how many active memberships that known `user_id` has. It can no longer page through all identities, read profile fields, or map the tenant population. Application-level generic errors, dummy Argon2 verification (§2.13), and rate limiting (§2.12) remain mandatory.
- Ownership, `search_path`, and `row_security = on` must be verified as part of PR 4, exactly like the redemption function.

#### Compatibility with the approved architecture

All retained decisions in §0.1 still hold: separate `app_auth`, opaque server-side sessions, hash-only tokens, invite-only provisioning, no auth decisions in `proxy.ts`, and the three-way gate. The only change is **how** `app_auth` reads identity data. This deviates from §3.2's grant block and from §2.6's assumption that `app_auth` holds identity `SELECT`; those two places would need amendment if this proposal is approved. §2.4 steps 4, 7, and 9 map onto the two functions without changing the sign-in sequence, and §2.6 step 4 keeps using `app.current_tenant_is_authorized()`.

#### Unresolved design decisions

1. **Tenant chooser data.** A user with several memberships needs tenant names before an `active_tenant_id` exists. No direct `tenants` `SELECT` would remain, so a self-bound function (for example a list of the caller's own active tenants) is likely required. Its shape and whether it is batch or single-tenant is undecided.
2. **Credential access.** `app_auth` still holds `SELECT`/`INSERT`/`UPDATE` on `app.user_credentials`, so it can read every Argon2id hash. Whether to move password verification behind a function (leaving rehash-on-login to a controlled write path) is undecided.
3. **Email normalization.** Whether the caller must pass the canonical form (current §2.4 practice) or the function normalizes with `lower(btrim(...))`.
4. **Inert policies.** Drop the three identity policies, or retain them as defence-in-depth with the grant removed.
5. **`is_active` disclosure.** Whether `resolve_signin_identity` returns `is_active` or the caller derives rejection from a narrower function result.
6. **Migration sequencing.** Revise `0003` before PR 4, or add `0004` after it; PR 3's current scope and tests would change either way.
7. **Function ownership.** `app_migrator` versus a dedicated function owner; and whether the sign-in lookup should be `LANGUAGE sql` (as illustrated) or `plpgsql` with explicit early returns.
8. **Membership-shape leakage.** Whether returning `requires_tenant_selection` is acceptable, or only `active_tenant_id` (NULL for both none and multiple) and a separate authenticated chooser decision.

---

## 4. Implementation plan — small, independently testable PRs

| PR | Scope | Tests / exit criteria |
|---|---|---|
| **0** | Baseline commit: configure Git identity, commit the current scaffold. Prerequisite for clean PRs. | Repo has a commit; no code change. |
| **1** | ADR + v4 design + implementation checklist. Decisions recorded: `app_auth`, opaque sessions, invite-only, cookie refresh, rolling signed CSRF. | Docs reviewed; no source/DB change. |
| **2** | `app_auth` role in `docker/postgres/init/01-roles.sh`; `.env.example` placeholders; administrator runbook for the existing volume. No DB apply. | Script lint/shellcheck; runbook reviewed. |
| **3** | `migrations/0003_auth_sessions.up.sql` / `.down.sql` + migration convention tests. **No apply.** | `npm test`; dry-run `--to 0003`; SQL diff reviewed. |
| **4** | Apply `0003` + create `app_auth` on the dev DB (explicit approval + backup). Verify tables, RLS, grants, role attributes. | Read-only verification queries; `app_runtime` still read-only; `app_auth` cannot DDL. |
| **5** | Auth infrastructure: `auth-pool.ts`, `withAuthTransaction`, `password-hasher.ts`, repositories, pure password/session/CSRF policy modules. Add `@node-rs/argon2`. | Unit tests for policy, hashing, expiry, token generation; lint/typecheck. |
| **6** | Sign-in application service + session issuance + rate limiting + CSRF token generation + `GET /api/auth/csrf` bootstrap endpoint. No UI. | Integration tests: success, wrong password, unknown email timing path, inactive user, no membership, rate limit, CSRF issuance and bootstrap. |
| **7** | Session resolution + RLS bootstrap + cookie refresh + CSRF rolling renewal + `csrf_prev_hash` overlap + `requireSession()` guard + sign-out/revocation. | RB-1–RB-20, CR-1–CR-12, CS-5/CS-18/CS-19/CS-23/CS-24, valid/expired/revoked session, logout, cookie flags. |
| **8** | Sign-in/sign-out UI, server actions, app-shell guard, i18n `auth` namespace, CSRF hidden field/header wiring, expired-token refresh handling. | Form validation, CS-1–CS-25, redirect/open-redirect tests, E2E sign-in/out. |
| **9** | Tenant chooser + tenant switch; password change + logout-all; `csrf_epoch` rotation and previous-token clearing on privilege changes. | Integration tests: multiple memberships, invalid tenant, membership deactivation, password change revokes sessions, CS-10/CS-20/CS-22. |
| **10** | Invitations + password reset + `Mailer` adapter (dev sink/Mailpit); token hashing, expiry, single use; CSRF on reset forms. | Integration tests: valid/expired/used token, reset revokes sessions, no token logging, CSRF. |
| **11** | Security hardening: CSP/headers, `no-store`, structured auth logs, CSRF key rotation, cleanup job for expired sessions/events and stale `csrf_prev_hash`, metrics; docs. | Header tests, key-rotation tests, cleanup test, lint/typecheck/test/build. |

### Dependency order

```text
PR 0 → PR 1 → PR 2 → PR 3 → PR 4 → PR 5 → PR 6 → PR 7 → PR 8 → PR 9 → PR 10 → PR 11
```

PR 2 and PR 3 can run in parallel after PR 1. PR 4 requires both.

### Acceptance criteria for the phase

1. `app_runtime` remains `SELECT`-only with `FORCE RLS`; no auth writes are granted to it.
2. Sign-in works only for active users with at least one active membership.
3. Session cookie is `HttpOnly`, `Secure` in production, `SameSite=Lax`, host-only.
4. Only a SHA-256 hash of the session token is stored.
5. Expired, revoked, idle-expired, and inactive-user sessions are rejected.
6. Tenant data requires an active membership + active user + active tenant.
7. Tenant switching validates membership server-side.
8. Logout and password change revoke sessions immediately.
9. Sign-in, reset, and invite endpoints are rate-limited and return generic errors.
10. No password, hash, token, or cookie appears in logs.
11. Auth pages/API responses are `no-store`; session reads are request-time.
12. **DB idle extension always refreshes the browser cookie; the lifetime is computed from DB-returned expiry and DB time; no 1-second minimum is forced; cookie expiry never exceeds `min(idle_expires_at, absolute_expires_at)`.**
13. **Session bootstrap follows the five-step order; context comes only from the validated DB row.**
14. **CSRF tokens are session-bound, epoch-bound, signed, verified in constant time, renewed before the 2-hour cap, and rotated on privilege changes.**
15. Lint, typecheck, tests, and build remain clean.
16. `0003` down restores the pre-auth schema; role removal is documented as an admin step.
17. **An idle-expired session cannot be revived; the refresh `UPDATE` includes `AND idle_expires_at > now()`.**
18. **A refresh that returns no row, or leaves no positive safe lifetime, rejects the session and clears both session and CSRF cookies.**
19. **A session active beyond 2 hours continues to make valid state-changing requests; the token is renewed at 90 minutes and the previous token is accepted only within its own 2-hour lifetime.**
20. **Concurrent tabs remain compatible within one renewal generation; security rotations increment `csrf_epoch` and invalidate every older token immediately.**
21. **An expired CSRF token is rejected without invalidating the session and can be renewed through the authenticated `GET /api/auth/csrf` endpoint; a revoked or expired session clears all auth cookies.**
22. **The CSRF cookie and the previous-token acceptance window never exceed the session cookie or database expiry.**

---

## 5. Remaining open security decisions

| # | Decision | Recommendation / note |
|---|---|---|
| 1 | Session idle / absolute lifetime | 30 minutes idle / 12 hours absolute (retained) |
| 2 | Where sliding refresh is triggered | Server Action or authenticated Route Handler; **not** during Server Component render and **not** in `proxy.ts` |
| 3 | CSRF key management | `AUTH_CSRF_KEYS` key ring with `kid`; rotate with overlap; consider KMS/secret manager in production |
| 4 | CSRF token max age and renewal | 2-hour hard cap; renew at 90 minutes on idle refresh; keep only the immediately previous token until its own 2-hour expiry; rotate `csrf_epoch` on privilege changes |
| 5 | Bootstrap policy breadth | `app_auth` role-scoped `USING (true)` policies for session lookup; accept and document the trusted-service boundary |
| 6 | MFA | Deferred; reserve schema/flow space |
| 7 | Email delivery | Mailpit/dev sink now; production provider and bounce handling later |
| 8 | Password breach-list source | Offline top-list or API; decide before enforcing rejection |
| 9 | Session binding to IP / user agent | Store for audit; do **not** hard-enforce (mobile/IPv6 breakage) |
| 10 | Rate-limit thresholds and DoS trade-off | 10/account, 30/IP per 15 min; monitor and tune |
| 11 | Account recovery without email | Out of scope; admin-assisted reset path needed |
| 12 | Trusted proxy / client IP source | Define deployment topology before enabling IP rate limits |
| 13 | Admin provisioning UI / RBAC | Deferred; CLI/seed as `app_migrator` for now |
| 14 | Test database strategy | Dedicated test DB with `app_auth`; never production |
| 15 | Git baseline commit | Recommended before PR 1 |
| 16 | Admin hardening timing | Before production; the startup gate must not be enabled until hardening is complete |
| 17 | `app_users.email_verified_at` | Recommended; set only by `app.redeem_auth_token(purpose, raw_token)` (§3.2). No `user_id` parameter, no direct table `UPDATE`, and `app_auth` has no `app.auth_tokens` access |
| 18 | Cookie `SameSite` | `Lax` retained for email-link usability; CSRF token remains mandatory |
| 19 | CSRF bootstrap endpoint | `GET /api/auth/csrf`, same-origin, authenticated, `no-store`; issues a token only, never extends session idle expiry or changes tenant |
| 20 | Multi-tab overlap length | One renewal generation (~30 minutes at the 90-minute renewal point); older forms require reload rather than unbounded overlap |
| 21 | `app_auth` identity access | **PROPOSED — NOT APPROVED.** Replace direct identity `SELECT` with narrow `SECURITY DEFINER` lookups; see §3.3 and its unresolved decisions. The approved baseline remains §3.2. |

### Deferred admin hardening — inherited `PUBLIC` privileges

Recorded here so it is not lost; **not** part of PR 2 or `0003`.

`app_auth` (like `app_runtime`) is a member of `PUBLIC`, and PostgreSQL grants `CONNECT` and `TEMP` on a new database to `PUBLIC` by default. The init script's explicit `GRANT CONNECT` is therefore redundant, and `app_auth` currently holds `TEMP` **through inheritance**, even though it was never granted directly. `has_database_privilege('app_auth', current_database(), 'TEMP')` returns `true` until this is revoked.

The correction is `PUBLIC`-wide, so it cannot be applied to one role in isolation and belongs in admin hardening (decision #16):

```sql
REVOKE TEMP ON DATABASE islamic_governance_os FROM PUBLIC;
-- CONNECT is already granted explicitly to app_migrator, app_runtime, app_auth;
-- revoke it from PUBLIC only if every other role is audited first.
```

After that step, re-check `TEMP`, `CREATE`, and `CONNECT` for all three roles and re-run the role verification in the `app_auth` runbook §4. Other implicit `PUBLIC` privileges (`EXECUTE` on built-in functions, `USAGE` on `pg_catalog`, read access to system catalogs) remain by design and are outside this item.

### Residual risks to record

- A compromised `app_auth` credential can read password hashes and create sessions, and can read all session rows needed for bootstrap. Mitigate with a separate secret, network restriction, connection limit, rotation, and monitoring.
- `app_auth` bootstrap policies are role-scoped, not tenant-scoped. This is intentional; the trust boundary is the dedicated role plus exact token-hash lookup.
- No MFA in v4.
- Rate limiting can be abused for temporary account/IP denial; monitor and keep windows short.
- Session theft remains possible; HttpOnly/Secure/SameSite, short idle expiry, and revocation reduce impact.
- CSRF key compromise allows token forgery; protect the key ring and rotate with overlap.
- A leaked CSRF token is usable only while it is the current token or the immediately previous token and within its 2-hour cap. Security rotations increment `csrf_epoch` and invalidate it immediately; `csrf_prev_hash` stores only a hash, not the token.
- The multi-tab overlap intentionally keeps the previous token valid for its remaining lifetime (about 30 minutes after a 90-minute renewal). A form older than one renewal generation is rejected and must be reloaded.
- Email enumeration is reduced but not fully eliminated by global email uniqueness.
- Two pools add operational complexity; keep the auth pool small and close both on shutdown.
- `@node-rs/argon2` is a native module; verify Node 26 compatibility in PR 5 and keep it out of the Edge runtime.

---

**No files were modified except this documentation, no migrations were created or applied, no database data or privileges were changed, no admin hardening was executed, and nothing was pushed.** Implementation awaits approval of the decisions above.
