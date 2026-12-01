# Milestone 2 — Authentication & Session Architecture (v1)

- **Status:** Proposed — awaiting approval
- **Date:** 28 November 2026
- **Scope:** Design and implementation plan only. No source changes, no migrations created or applied, no database data or privileges changed, no admin hardening, no push.
- **Prerequisite:** `0002_tenancy_identity` is applied. Admin hardening is not yet applied.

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
  │          sessions + app_users + memberships/tenants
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
10. Set the session cookie; record a success event; redirect to the app or tenant chooser.

### 2.5 Session validation flow

1. Read the cookie; hash the token.
2. Query the session joined to `app_users` where:
   - `revoked_at IS NULL`
   - `idle_expires_at > now()`
   - `absolute_expires_at > now()`
   - user `is_active`
3. If `active_tenant_id` is set, validate the three-way gate via `app.current_tenant_is_authorized()` (granted to `app_auth`).
4. Refresh `last_seen_at` / `idle_expires_at` at most once every 5 minutes, capped by absolute expiry.
5. Memoise the result **per request** only (`React.cache`). Do not cache session validity across requests.
6. On failure: clear the cookie and redirect to sign-in (pages) or return `401` (APIs).

### 2.6 Logout and revocation

- **Logout:** POST + CSRF, set `revoked_at`, clear cookie.
- **Logout all:** revoke every session for the user.
- **Password change:** revoke all other sessions, rotate the current token, update the hash.
- **Password reset:** revoke all sessions, mark token used.
- **Membership/tenant deactivation:** access fails on the next request because membership is revalidated. Optionally revoke matching sessions from an admin action.

### 2.7 Tenant selection and switching

- Multiple active memberships → session starts with `active_tenant_id = NULL`; app redirects to a tenant chooser.
- Tenant switch is a POST that validates an **active membership** before updating `active_tenant_id`.
- The client-supplied tenant ID is never trusted beyond that validation.
- Rotate the CSRF token on switch; optionally rotate the session token.

### 2.8 Password hashing

- **Algorithm:** Argon2id via `@node-rs/argon2`.
- **Parameters:** start at OWASP minimum `m=19 MiB, t=2, p=1`, calibrate to ~100–500 ms on target hardware.
- **Storage:** PHC string in `app.user_credentials.password_hash`; parameters are embedded, enabling rehash-on-login.
- **Policy:** minimum 12 characters, maximum 128, no composition rules, reject common/breached passwords and values containing the email/display name. Do not trim passwords.
- **No pepper in v1** (rotation complexity); rely on Argon2id, DB access control, TLS, and encryption at rest.
- **Timing:** always perform an Argon2 verify, including unknown/inactive accounts.

### 2.9 Session cookie

| Attribute | Value |
|---|---|
| Name | `__Host-igos_session` in production; `igos_session` in local HTTP dev |
| Value | 256-bit random token, base64url |
| `HttpOnly` | yes |
| `Secure` | yes in production; configurable in dev |
| `SameSite` | `Lax` |
| `Path` | `/` |
| `Domain` | omitted (`__Host-` enforces host-only) |
| Max-Age | aligned with idle expiry |

Only the SHA-256 hash of the token is stored. Tokens are never logged, placed in URLs, or stored in `localStorage`.

### 2.10 CSRF and browser security

- `SameSite=Lax` as the first layer.
- Explicit `Origin` / `Sec-Fetch-Site` checks on every state-changing request.
- Double-submit CSRF token: random cookie + hidden form field / header, compared with `timingSafeEqual`; rotate on login and tenant switch.
- Server Actions rely on Next’s built-in origin checks plus the explicit check above.
- No CORS on auth endpoints.
- Security headers: `frame-ancestors 'none'`, `form-action 'self'`, `base-uri 'self'`, `object-src 'none'`, HSTS in production.
- Authenticated pages and auth responses: `Cache-Control: no-store`, `Vary: Cookie`.
- With `cacheComponents: true`, session reads are request-time. Use `Suspense`/`instant = false` or a per-request `cache()`; never cache session-derived HTML at a CDN.

### 2.11 Rate limiting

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

### 2.12 Account enumeration and timing

- Generic messages: “Unable to sign in.”
- Dummy Argon2 verify for unknown/inactive users.
- Password reset always returns the same response.
- Invite acceptance returns a generic invalid-token message.
- No “email already exists” path because self-registration is closed.
- Global email uniqueness remains a residual leak (§V4 R12); dummy hashing reduces timing-based confirmation.

### 2.13 Password reset and invitations

- Tokens: 256-bit random; store SHA-256 hash only; single use.
- Invite: 7-day expiry, bound to user/email; accepting sets password and verifies email.
- Reset: 30-minute expiry; accepting revokes all sessions.
- Email delivery goes through a `Mailer` adapter. In dev, use Mailpit or a file-based sink with `600` permissions. **Never log raw tokens.**
- Invalidate previous unused tokens for the same purpose when issuing a new one.

### 2.14 Provisioning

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
4. Add `POSTGRES_AUTH_PASSWORD` and `AUTH_DATABASE_URL` to `.env.example`; never commit real values.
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
| **1** | ADR + `docs/design/auth-session-v1.md` + implementation checklist. Decisions recorded: `app_auth`, opaque sessions, invite-only, durations. | Docs reviewed; no source/DB change. |
| **2** | `app_auth` role in `docker/postgres/init/01-roles.sh`; `.env.example` placeholders; administrator runbook for the existing volume. No DB apply. | Script lint/shellcheck; runbook reviewed. |
| **3** | `migrations/0003_auth_sessions.up.sql` / `.down.sql` + migration convention tests. **No apply.** | `npm test`; dry-run `--to 0003`; SQL diff reviewed. |
| **4** | Apply `0003` + create `app_auth` on the dev DB (explicit approval + backup). Verify tables, RLS, grants, role attributes. | Read-only verification queries; `app_runtime` still read-only; `app_auth` cannot DDL. |
| **5** | Auth infrastructure: `auth-pool.ts`, `withAuthTransaction`, `password-hasher.ts`, repositories, pure password/session policy modules. Add `@node-rs/argon2`. | Unit tests for policy, hashing, expiry, token generation; lint/typecheck. |
| **6** | Sign-in application service + session issuance + rate limiting. No UI. | Integration tests: success, wrong password, unknown email timing path, inactive user, no membership, rate limit. |
| **7** | Session resolution, cookie helpers, `requireSession()` guard, sign-out/revocation. | Integration tests: valid/expired/revoked session, inactive user/tenant/membership, logout, cookie flags. |
| **8** | Sign-in/sign-out UI, server actions, app-shell guard, i18n `auth` namespace. | Form validation tests; redirect/open-redirect tests; E2E sign-in/out. |
| **9** | Tenant chooser + tenant switch; password change + logout-all. | Integration tests: multiple memberships, invalid tenant, membership deactivation, password change revokes sessions. |
| **10** | Invitations + password reset + `Mailer` adapter (dev sink/Mailpit); token hashing, expiry, single use. | Integration tests: valid/expired/used token, reset revokes sessions, no token logging. |
| **11** | Security hardening: CSP/headers, `no-store`, structured auth logs, cleanup job for expired sessions/events, metrics; docs. | Header tests, cleanup test, lint/typecheck/test/build. |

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
12. Lint, typecheck, tests, and build remain clean.
13. `0003` down restores the pre-auth schema; role removal is documented as an admin step.

---

## 5. Open decisions requiring approval

| # | Decision | Recommendation |
|---|---|---|
| 1 | Add `app_auth` role vs grant auth writes to `app_runtime` vs use only `SECURITY DEFINER` functions | **`app_auth`** — preserves read-only runtime and avoids expanding definer surface |
| 2 | Session idle / absolute lifetime | 30 minutes idle / 12 hours absolute |
| 3 | Invite-only vs public self-registration | **Invite-only** |
| 4 | Email delivery provider | Defer; Mailpit in dev, adapter in production |
| 5 | MFA timeline | Defer; reserve schema space |
| 6 | Rate-limit thresholds and lockout style | 10/account, 30/IP per 15 min; no permanent lockout |
| 7 | Add `app_users.email_verified_at` now | Yes, set by invite/reset acceptance |
| 8 | Test database strategy | Dedicated test DB; `app_auth` role; never production |
| 9 | Git baseline commit | Recommended before PR 1 |
| 10 | Admin hardening timing | Before production; auth can be developed before it, but the startup gate must not be enabled until hardening is complete |

### Residual risks to record

- A compromised `app_auth` credential can read password hashes and create sessions. Mitigate with a separate secret, network restriction, connection limit, rotation, and monitoring.
- No MFA in v1.
- Rate limiting can be abused for temporary account/IP denial; monitor and keep windows short.
- Session theft remains possible; HttpOnly/Secure/SameSite, short idle expiry, and revocation reduce impact.
- Email enumeration is reduced but not fully eliminated by global email uniqueness.
- Two pools add operational complexity; keep the auth pool small and close both on shutdown.
- `@node-rs/argon2` is a native module; verify Node 26 compatibility in PR 5 and keep it out of the Edge runtime.

---

**No files were modified, no migrations were created or applied, no database data or privileges were changed, no admin hardening was executed, and nothing was pushed.** This is the architecture and plan only; implementation awaits approval of the decisions above.
