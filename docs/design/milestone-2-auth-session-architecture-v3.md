# Milestone 2 — Authentication & Session Architecture (v3)

- **Status:** Proposed — awaiting approval
- **Date:** 30 November 2026
- **Supersedes:** `docs/design/milestone-2-auth-session-architecture-v2.md`
- **Scope:** Design and implementation plan only. No source changes, no migrations created or applied, no database data or privileges changed, no admin hardening, no push.
- **Prerequisite:** `0002_tenancy_identity` is applied. Admin hardening is not yet applied.
- **Database rule:** `0001` and `0002` remain unchanged. `0003` is proposed but **not created**.

---

## 0. v2 → v3 change summary

| # | Refinement | v2 | v3 |
|---|---|---|---|
| 1 | Refresh cannot revive an expired session | Refresh `UPDATE` guarded by `revoked_at IS NULL` and `absolute_expires_at > now()` | Added `AND idle_expires_at > now()`; an already idle-expired session can never be revived |
| 2 | No-row refresh handling | No-row update implied rejection, but cookie cleanup was not explicit | If the `UPDATE` returns no row, reject the session and clear **both** session and CSRF cookies |
| 3 | Cookie `Max-Age` calculation | `max(1, floor((expiry - now) / 1000))` could issue a 1-second cookie after expiry | Remaining lifetime uses DB-returned expiry and DB time; no minimum of 1; if no positive safe lifetime remains, reject and clear both cookies; cookie expiry never exceeds idle or absolute DB expiry |
| 4 | Tests | General cookie-refresh tests | Added the four required race/expiry cases plus the cookie-lifetime invariant |

**Prior change:** the v1 → v2 summary is in `docs/design/milestone-2-auth-session-architecture-v2.md` §0.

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
10. No changes to `0001` or `0002`; no `0003` creation in this task.

---

## 1. Current authentication and session status

**Status: not implemented — 0%.** The identity schema exists, but nothing authenticates a user or establishes a session.

| Area | Current state |
|---|---|
| Auth dependencies | None. No `@node-rs/argon2`, NextAuth, Lucia, or session library. `IMPLEMENTATION_PLAN.md` only *proposes* `@node-rs/argon2` “when auth is approved.” |
| Auth source files | None. No sign-in, sign-out, password, cookie, or session code. |
| Identity schema | `app.app_users` (`id`, `email`, `display_name`, `is_active`, audit columns), `app.tenants`, `app.tenant_memberships`. No credentials or sessions. |
| Database roles | `app_migrator` and `app_runtime` only. No `app_auth`. |
| Runtime privileges | `app_runtime` is `SELECT`-only on the three identity tables, with `FORCE RLS`. It cannot write sessions, credentials, or auth events. |
| Transaction context | `withTransaction()` exists but requires a `tenantId` and optional `userId`; there is no trusted way to obtain either yet. |
| HTTP surface | Only `/api/health`. No auth routes or pages. `src/proxy.ts` is locale-only and explicitly says it must not make auth decisions. |
| Tests | 2 files / 8 scaffold tests. No auth tests. |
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
   RETURNING idle_expires_at, absolute_expires_at, clock_timestamp() AS db_now;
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
8. Refresh the CSRF cookie with the **same computed lifetime** so its expiry never exceeds the session’s DB expiry. Do not rotate the CSRF token on idle refresh.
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
| CR-9 | Normal idle refresh | same session token; `Set-Cookie` lifetime recalculated; CSRF token unchanged |
| CR-10 | Read-only Server Component render | no DB idle extension and no cookie mutation |

#### Multi-tab and rotation

- Idle refresh uses the same token, so multiple tabs remain valid.
- Privilege changes (password change, tenant switch, role change) may rotate the token and CSRF token; other tabs are then intentionally invalidated.
- If a refresh response and a rotation response race, the last valid `Set-Cookie` wins; the older token is revoked.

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
   - Select only the fields needed: `id`, `user_id`, `active_tenant_id`, `idle_expires_at`, `absolute_expires_at`, `revoked_at`.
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
   - `app_auth` policies govern auth tables (`sessions`, `user_credentials`, `auth_events`, `auth_tokens`).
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
- **Password change:** revoke all other sessions, rotate the current token and CSRF token, update the hash.
- **Password reset:** revoke all sessions, mark token used.
- **Membership/tenant deactivation:** access fails on the next request because membership is revalidated. Optionally revoke matching sessions from an admin action.

### 2.8 Tenant selection and switching

- Multiple active memberships → session starts with `active_tenant_id = NULL`; app redirects to a tenant chooser.
- Tenant switch is a POST that validates an **active membership** before updating `active_tenant_id`.
- The client-supplied tenant ID is never trusted beyond that validation.
- Rotate the CSRF token on switch; optionally rotate the session token.

### 2.9 Password hashing

- **Algorithm:** Argon2id via `@node-rs/argon2`.
- **Parameters:** start at OWASP minimum `m=19 MiB, t=2, p=1`, calibrate to ~100–500 ms on target hardware.
- **Storage:** PHC string in `app.user_credentials.password_hash`; parameters are embedded, enabling rehash-on-login.
- **Policy:** minimum 12 characters, maximum 128, no composition rules, reject common/breached passwords and values containing the email/display name. Do not trim passwords.
- **No pepper in v1** (rotation complexity); rely on Argon2id, DB access control, TLS, and encryption at rest.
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

Use a **stateless, session-bound, HMAC-signed token**. It is not a bare random double-submit value.

Token format:

```text
v1.<kid>.<sessionId>.<issuedAt>.<nonce>.<mac>
```

- `v1` — format version.
- `kid` — key identifier for rotation.
- `sessionId` — binds the token to one server-side session.
- `issuedAt` — Unix seconds.
- `nonce` — 128-bit random, base64url.
- `mac` — `base64url(HMAC-SHA256(key[kid], "v1|" + kid + "|" + sessionId + "|" + issuedAt + "|" + nonce))`.

Keys come from `AUTH_CSRF_KEYS` (JSON map of `kid` to 32+ byte secret) and `AUTH_CSRF_ACTIVE_KID`. Keys are never logged.

#### Generation

1. On session creation, generate `issuedAt` and `nonce`.
2. Sign with the active key.
3. Set a non-HttpOnly cookie:
   - name: `__Host-igos_csrf` in production, `igos_csrf` in local dev;
   - `Secure` in production;
   - `SameSite=Lax`;
   - `Path=/`;
   - `Max-Age` equal to the session cookie lifetime computed in §2.5; never beyond `min(idle_expires_at, absolute_expires_at)`. If no positive safe lifetime remains, reject the session and clear both cookies.
4. Embed the same token in server-rendered forms as a hidden field. For `fetch`, read the cookie and send `X-CSRF-Token`.

The token contains no secret beyond the signature; it is safe for JavaScript to read, which is required for the double-submit check.

#### Verification

For every state-changing request (`POST`, `PUT`, `PATCH`, `DELETE`):

1. Require same-origin `Origin` / `Sec-Fetch-Site`; reject cross-site.
2. Parse the token defensively; reject malformed input.
3. Verify `kid` is known, version is supported, and `sessionId` equals the current validated session.
4. Verify `issuedAt` is within the CSRF max age (for example, 2 hours).
5. Recompute the HMAC and compare with `crypto.timingSafeEqual`.
6. Compare the token from the cookie with the hidden field or `X-CSRF-Token` header using constant-time comparison.
7. Reject missing, mismatched, expired, or tampered tokens with a generic `403`.
8. Log the failure event without logging the token.

#### Rotation

- New token on login, tenant switch, password change, and privilege change.
- Do **not** rotate on idle refresh; that would break multi-tab use.
- Clear both cookies on logout.
- Key rotation: accept the previous `kid` for a bounded overlap, issue only the new `kid`, then retire the old key.
- Session token rotation invalidates the old CSRF token automatically because the `sessionId` no longer matches.

#### Why this design

- **Session-bound:** a token from another session fails the `sessionId` check.
- **Cryptographically signed:** an attacker cannot forge a token even if they can set a cookie.
- **Stateless:** no CSRF table or per-form nonce store is required.
- **Rotatable:** `kid` supports key rotation.
- **Compatible with Server Actions and route handlers:** the same token works for forms and `fetch`.
- **Layered:** `SameSite=Lax` and Origin checks remain in place.

#### CSRF tests

| # | Test | Expected |
|---|---|---|
| CS-1 | Valid signed token, matching cookie and form field | accepted |
| CS-2 | Tampered payload | rejected |
| CS-3 | Tampered signature | rejected |
| CS-4 | Token from another session | rejected |
| CS-5 | Expired `issuedAt` | rejected |
| CS-6 | Missing token | rejected |
| CS-7 | Cookie/header mismatch | rejected |
| CS-8 | Cross-site `Origin` | rejected |
| CS-9 | State-changing request with `GET` | no state change |
| CS-10 | Rotation after login/tenant switch/password change | old token rejected, new accepted |
| CS-11 | Idle refresh | CSRF token remains valid (not rotated) |
| CS-12 | Unknown `kid` | rejected |
| CS-13 | Key-ring overlap | old `kid` accepted during window, then rejected |
| CS-14 | Malformed base64url / extra segments | rejected |
| CS-15 | Token not written to logs | asserted by log capture |
| CS-16 | CSRF cookie lifetime | no greater than the session cookie lifetime and never beyond `min(idle_expires_at, absolute_expires_at)` |
| CS-17 | Session refresh rejection | both session and CSRF cookies are cleared |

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
- Invite: 7-day expiry, bound to user/email; accepting sets password and verifies email.
- Reset: 30-minute expiry; accepting revokes all sessions.
- Email delivery goes through a `Mailer` adapter. In dev, use Mailpit or a file-based sink with `600` permissions. **Never log raw tokens.**
- Invalidate previous unused tokens for the same purpose when issuing a new one.
- Reset and invite forms use the same CSRF verification as sign-in.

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
4. Add `POSTGRES_AUTH_PASSWORD`, `AUTH_DATABASE_URL`, `AUTH_CSRF_KEYS`, and `AUTH_CSRF_ACTIVE_KID` to `.env.example`; never commit real values.
5. Verify `app_auth` has no `TEMP`, no `CREATE`, no `public` schema usage, and no superuser/BYPASSRLS.

**Ordering:** create `app_auth` **before** applying the auth migration, because the migration grants privileges to it.

### 3.2 Migration `0003_auth_sessions` (proposed; not created)

New objects in `app`:

| Object | Purpose |
|---|---|
| `app.user_credentials` | 1:1 with `app_users`; Argon2id PHC hash, password timestamps, last login |
| `app.sessions` | Opaque session records: token hash, user, active tenant, idle/absolute expiry, revocation, IP/UA |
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
  ip inet,
  user_agent text,
  CHECK (idle_expires_at <= absolute_expires_at)
);

CREATE TABLE app.auth_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  event text NOT NULL CHECK (event IN
    ('sign_in','sign_out','password_change','password_reset_request',
     'password_reset_complete','invite_accept','tenant_switch')),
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

Indexes: session user/tenant/expiry; auth events `(identifier_hash, occurred_at desc)`, `(ip, occurred_at desc)`, `(user_id, occurred_at desc)`; auth tokens `(user_id, purpose)`.

RLS and grants:

- `ENABLE` + `FORCE ROW LEVEL SECURITY` on all four auth tables.
- `*_migrator_all` policies for `app_migrator`.
- `*_auth_all` policies for `app_auth` on `sessions`, `user_credentials`, `auth_tokens`.
- `app.auth_events`: `SELECT` + `INSERT` policies only; no `UPDATE`/`DELETE` grant (append-only).
- Add `app_auth` `SELECT` policies on `app_users`, `tenants`, `tenant_memberships`; `UPDATE (email_verified_at)` on `app_users` only.
- Grants:
  ```sql
  GRANT USAGE ON SCHEMA app TO app_auth;
  GRANT SELECT, INSERT, UPDATE, DELETE ON
    app.sessions, app.auth_tokens TO app_auth;
  GRANT SELECT, INSERT, UPDATE ON app.user_credentials TO app_auth;
  GRANT SELECT, INSERT ON app.auth_events TO app_auth;
  GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_auth;
  GRANT UPDATE (email_verified_at) ON app.app_users TO app_auth;
  GRANT EXECUTE ON FUNCTION app.current_tenant_is_authorized() TO app_auth;
  ```
- `app_runtime` receives **no new grants** and no access to auth tables.
- `PUBLIC` receives nothing.

**CSRF storage:** none. The signed token is stateless; no database column is required. The signing key lives only in the environment/key ring.

Down migration:

- Revoke `app_auth` grants.
- Drop `auth_tokens`, `auth_events`, `sessions`, `user_credentials` in dependency order.
- Drop `app_users.email_verified_at`.
- Mark `-- migrate:destructive`; role deletion is a separate administrator action.
- No `CASCADE` on tables that could hide dependent objects.

**No changes to `0001` or `0002`.**

---

## 4. Implementation plan — small, independently testable PRs

| PR | Scope | Tests / exit criteria |
|---|---|---|
| **0** | Baseline commit: configure Git identity, commit the current scaffold. Prerequisite for clean PRs. | Repo has a commit; no code change. |
| **1** | ADR + v3 design + implementation checklist. Decisions recorded: `app_auth`, opaque sessions, invite-only, cookie refresh, signed CSRF. | Docs reviewed; no source/DB change. |
| **2** | `app_auth` role in `docker/postgres/init/01-roles.sh`; `.env.example` placeholders; administrator runbook for the existing volume. No DB apply. | Script lint/shellcheck; runbook reviewed. |
| **3** | `migrations/0003_auth_sessions.up.sql` / `.down.sql` + migration convention tests. **No apply.** | `npm test`; dry-run `--to 0003`; SQL diff reviewed. |
| **4** | Apply `0003` + create `app_auth` on the dev DB (explicit approval + backup). Verify tables, RLS, grants, role attributes. | Read-only verification queries; `app_runtime` still read-only; `app_auth` cannot DDL. |
| **5** | Auth infrastructure: `auth-pool.ts`, `withAuthTransaction`, `password-hasher.ts`, repositories, pure password/session policy modules. Add `@node-rs/argon2`. | Unit tests for policy, hashing, expiry, token generation; lint/typecheck. |
| **6** | Sign-in application service + session issuance + rate limiting + CSRF token generation. No UI. | Integration tests: success, wrong password, unknown email timing path, inactive user, no membership, rate limit, CSRF issuance. |
| **7** | Session resolution + RLS bootstrap + cookie refresh + `requireSession()` guard + sign-out/revocation. | RB-1–RB-20, CR-1–CR-10, valid/expired/revoked session, logout, cookie flags. |
| **8** | Sign-in/sign-out UI, server actions, app-shell guard, i18n `auth` namespace, CSRF hidden field/header wiring. | Form validation, CS-1–CS-17, redirect/open-redirect tests, E2E sign-in/out. |
| **9** | Tenant chooser + tenant switch; password change + logout-all; CSRF rotation on privilege changes. | Integration tests: multiple memberships, invalid tenant, membership deactivation, password change revokes sessions, CSRF rotation. |
| **10** | Invitations + password reset + `Mailer` adapter (dev sink/Mailpit); token hashing, expiry, single use; CSRF on reset forms. | Integration tests: valid/expired/used token, reset revokes sessions, no token logging, CSRF. |
| **11** | Security hardening: CSP/headers, `no-store`, structured auth logs, CSRF key rotation, cleanup job for expired sessions/events, metrics; docs. | Header tests, key-rotation tests, cleanup test, lint/typecheck/test/build. |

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
14. **CSRF tokens are session-bound, signed, verified in constant time, and rotated on privilege changes.**
15. Lint, typecheck, tests, and build remain clean.
16. `0003` down restores the pre-auth schema; role removal is documented as an admin step.
17. **An idle-expired session cannot be revived; the refresh `UPDATE` includes `AND idle_expires_at > now()`.**
18. **A refresh that returns no row, or leaves no positive safe lifetime, rejects the session and clears both session and CSRF cookies.**

---

## 5. Remaining open security decisions

| # | Decision | Recommendation / note |
|---|---|---|
| 1 | Session idle / absolute lifetime | 30 minutes idle / 12 hours absolute (retained) |
| 2 | Where sliding refresh is triggered | Server Action or authenticated Route Handler; **not** during Server Component render and **not** in `proxy.ts` |
| 3 | CSRF key management | `AUTH_CSRF_KEYS` key ring with `kid`; rotate with overlap; consider KMS/secret manager in production |
| 4 | CSRF token max age | 2 hours, with rotation on privilege changes |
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
| 17 | `app_users.email_verified_at` | Recommended; set by invite/reset acceptance |
| 18 | Cookie `SameSite` | `Lax` retained for email-link usability; CSRF token remains mandatory |

### Residual risks to record

- A compromised `app_auth` credential can read password hashes and create sessions, and can read all session rows needed for bootstrap. Mitigate with a separate secret, network restriction, connection limit, rotation, and monitoring.
- `app_auth` bootstrap policies are role-scoped, not tenant-scoped. This is intentional; the trust boundary is the dedicated role plus exact token-hash lookup.
- No MFA in v3.
- Rate limiting can be abused for temporary account/IP denial; monitor and keep windows short.
- Session theft remains possible; HttpOnly/Secure/SameSite, short idle expiry, and revocation reduce impact.
- CSRF key compromise allows token forgery; protect the key ring and rotate with overlap.
- Email enumeration is reduced but not fully eliminated by global email uniqueness.
- Two pools add operational complexity; keep the auth pool small and close both on shutdown.
- `@node-rs/argon2` is a native module; verify Node 26 compatibility in PR 5 and keep it out of the Edge runtime.

---

**No files were modified except this documentation, no migrations were created or applied, no database data or privileges were changed, no admin hardening was executed, and nothing was pushed.** Implementation awaits approval of the decisions above.
