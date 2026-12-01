# Milestone 2 — Balanced Implementation Plan (Review Response)

- **Status:** Proposed — awaiting approval
- **Date:** 30 November 2026
- **Scope:** Review of `milestone-2-auth-session-architecture-v4.md`, implementation boundary, and roadmap. No source, migration, database, role, or Git changes were made while producing this review.
- **Verification run:** `npm run lint` (clean), `npm run typecheck` (clean), `npm test` (2 files, 8 tests passing).

---

## 1. Verdict on v4

**v4 is acceptable as the authentication architecture. It does not need a v5 redesign.**

It is internally consistent on the main flows: opaque sessions, paired DB/cookie expiry, idle-expiry protection, RLS bootstrap, CSRF renewal, multi-tab overlap, tenant switching, and epoch-based invalidation.

However, there are a few small corrections and two business-foundation decisions that must be settled before coding.

### Small corrections to v4

| # | Issue | Smallest correction | Needed before |
|---|---|---|---|
| 1 | The session row query in §2.6 lists only identity/expiry fields. It omits `last_seen_at`, `csrf_epoch`, `csrf_prev_hash`, and `csrf_prev_expires_at`. | Add those four fields to the SELECT. Without them, the refresh interval and CSRF renewal cannot work. | PR 7 |
| 2 | `app_auth` is supposed to update `app_users.email_verified_at`, but `app_users` has `FORCE RLS` and there is no explicit `app_auth` UPDATE policy. The audit trigger also touches `updated_at`/`updated_by`. | Prefer a small `SECURITY DEFINER` function owned by `app_migrator`, e.g. `app.mark_email_verified(uuid)`, with `EXECUTE` granted only to `app_auth`. That avoids broad table-update grants and trigger privilege problems. Alternatively, add an explicit UPDATE policy plus the necessary column grants. | PR 3 |
| 3 | `app.auth_events.event` has no `csrf_failure` value, but the design says to log CSRF failures. | Add `csrf_failure` to the event CHECK constraint, or state clearly that CSRF failures go only to structured application logs. | PR 3 |
| 4 | Two tabs can trigger CSRF renewal at the same moment. Both may issue different new tokens, one overwrites `csrf_prev_hash`, and the losing tab's token becomes neither current nor previous. | Serialize renewal per session with a row lock and make renewal idempotent, or use a compare-and-swap version. Add a test for this race. This is a multi-tab reliability bug, not a security bypass. | PR 7 |
| 5 | `csrf_prev_expires_at` should be compared using database time, not application time. | Return `clock_timestamp()` and perform the expiry check in SQL, or otherwise use DB time. This avoids clock-skew gaps between app servers and Postgres. | PR 7 |
| 6 | PR 0 (baseline commit) is still blocked because this task forbids Git configuration and commits. | Needs separate user authorization. It is repository hygiene, not a design flaw. | Before PR 2 ideally |

These are implementation-level corrections. They do not change the approved auth decisions.

### Business gaps outside v4

v4 deliberately covers authentication only. The first business module exposes two missing decisions:

| Gap | Why it matters | Proposed smallest decision |
|---|---|---|
| No write role for business data | `app_runtime` is deliberately `SELECT`-only. The Shariah module must create products, submit them, add observations, and record decisions. No current role can do that. | Add a separate `app_business` login role: `NOBYPASSRLS`, `NOINHERIT`, no DDL, no auth-table access, DML only on allow-listed business tables, with `FORCE RLS`. Keep `app_runtime` read-only. |
| No tenant role/permission model | Maker-checker requires knowing who is a maker, reviewer, and approver. Membership alone does not define that. | Add a small `app.tenant_member_roles` table with roles such as `tenant_admin`, `product_maker`, `shariah_reviewer`, `shariah_approver`. |
| No business audit trail | `app.auth_events` is for authentication, not product decisions. | Add an append-only `app.business_audit_events` table: tenant, actor, entity, action, old/new status, reason, metadata, request ID, timestamp. No UPDATE/DELETE. |

These are new decisions, not silent changes to v4. They must be approved before the Shariah module.

---

## 2. What is already completed

| Area | Status |
|---|---|
| Next.js scaffold, bilingual shell, RTL direction handling | Complete |
| `0001` and `0002` migrations | Applied |
| Identity tables: users, tenants, memberships | Created |
| RLS, `FORCE RLS`, tenant authorization helper | Applied and verified |
| `app_runtime` read-only role | Active |
| Backup and migration reports | Complete |
| Auth design v1–v4 | Complete; v4 is the current blueprint |
| Lint, typecheck, tests | Clean; 8 tests passing |
| Authentication code | **Not started** |
| `app_auth` role | **Does not exist** |
| `0003_auth_sessions` migration | **Written (PR 3); not applied** |
| Business modules | **Not started** |

So the database identity foundation is real, but nobody can sign in yet.

---

## 3. Implementation boundary

### A. Must complete before Shariah Product Approval development

| Work | Why it is essential |
|---|---|
| PR 2: `app_auth` role script, env placeholders, runbook | Prepares least-privilege auth database access without applying it |
| PR 3: `0003_auth_sessions` migration files and tests | Defines sessions, credentials, auth events, auth tokens |
| PR 4: Apply `0003` and create `app_auth` on dev DB | Makes auth tables and role real; requires approval + backup |
| PR 5: Auth infrastructure | Auth pool, password hashing, repositories, session/CSRF policy |
| PR 6: Sign-in service and rate limiting | Real authentication, session issuance, CSRF token issuance |
| PR 7: Session resolution, RLS bootstrap, refresh, guard, logout | Makes sessions usable and tenant-safe |
| PR 8: Sign-in/sign-out UI and app-shell guard | First visible authentication milestone |
| PR 9: Tenant chooser/switch and password change | Required for multi-tenant users and account security |
| PR 10a: Invite acceptance and admin provisioning | Real users need a safe onboarding path |
| New foundation F1: `app_business` role, tenant roles, business audit, RLS tests | The business module cannot write or audit without this |
| Essential tests | Auth tests, tenant-isolation tests, maker-checker tests, audit tests |

### B. Can be completed alongside business development

- PR 11 operational hardening: metrics, cleanup jobs, CSP/headers, structured logs.
- Self-service password reset, if an admin-assisted reset path exists.
- Better admin UI, audit viewer, notifications, usability improvements.
- Additional document validation and upload ergonomics.
- Observability dashboards and alert tuning.

### C. Must complete before production deployment

- Admin hardening of `app_runtime` and `app_auth`.
- MFA decision and implementation based on deployment risk.
- Secret manager/KMS and key rotation.
- Backup and restore drills.
- Production TLS, reverse proxy, CSP, monitoring, incident response.
- Object-storage encryption, virus scanning, retention policies.
- Security review/penetration testing.

**Why this differs from a simple PR list:** v4's PR 0–11 is an auth plan. It does not include a business write role, tenant roles, or business audit. Those belong in F1 before the module. Also, `app_runtime` cannot simply be granted writes without changing an approved decision, so a separate `app_business` role is the safer path.

---

## 4. Practical roadmap

| Stage | Work | What becomes visible |
|---|---|---|
| **PR 0** | Baseline commit | Repository hygiene only; currently blocked by the no-commit restriction |
| **PR 2** | `app_auth` role script, env placeholders, runbook | No UI; prepares the role safely |
| **PR 3** | `0003` migration files + tests | No DB change; reviewable SQL |
| **PR 4** | Apply `0003`, create `app_auth`, verify | Auth tables and role exist; **approval + backup required** |
| **PR 5** | Auth infrastructure | Internal only |
| **PR 6** | Sign-in service, rate limiting, CSRF issuance | Internal only |
| **PR 7** | Session resolution, RLS bootstrap, refresh, guard | Internal only |
| **PR 8** | Sign-in/sign-out UI and app shell | **First real app: users can sign in and out** |
| **PR 9** | Tenant chooser/switch, password change | Users can select a tenant and manage their password |
| **PR 10a** | Invite acceptance and admin provisioning | Administrators can onboard real users |
| **F1** | Business write role, tenant roles, audit foundation | Foundation for maker-checker; **approval + backup required** |
| **S1–S5** | Shariah Product Approval module | Product drafts, documents, review, decisions, history |
| **PR 11 / C** | Remaining hardening and production work | Continues in parallel; required before deployment |

**Shariah Product Approval development begins after PR 8/9, invite acceptance, and F1 — not after PR 11.** Production hardening continues alongside.

---

## 5. Exact next PR

### PR 2 — Prepare `app_auth` without applying it

**Purpose in simple language:** teach the local database setup how to create a separate, limited login for authentication. We do not create it yet, and we do not touch the running database.

**Files expected to change:**

| File | Change |
|---|---|
| `docker/postgres/init/01-roles.sh` | Add `POSTGRES_AUTH_PASSWORD` requirement; create `app_auth` idempotently with `LOGIN`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOINHERIT`, `NOBYPASSRLS`; grant `CONNECT`; set connection limit, `search_path`, timeouts, `row_security`; do **not** grant table privileges here |
| `.env.example` | Add `POSTGRES_AUTH_PASSWORD`, `AUTH_DATABASE_URL`, `AUTH_CSRF_KEYS`, `AUTH_CSRF_ACTIVE_KID`, `CSRF_MAX_AGE`, `CSRF_RENEW_AFTER`, `CSRF_RENEW_LEAD` placeholders |
| `docs/runbooks/app-auth-role.md` | New runbook for fresh-volume and existing-volume role creation, verification queries, and secret handling |
| `docs/implementation/milestone-2-checklist.md` | Mark PR 2 scope and verification references |

No change to `docker-compose.yml` is needed because it already passes `.env.local` to the Postgres container.

**Tests and verification:**

- `bash -n docker/postgres/init/01-roles.sh`
- `shellcheck docker/postgres/init/01-roles.sh` if installed
- `docker compose --env-file .env.local config` — configuration only; do not start the database
- `npm run lint`
- `npm run typecheck`
- `npm test`
- Static check that the role is idempotent, has no superuser/createdb/createrole/bypassrls, and that no real secret appears in `.env.example`
- Runbook review

**Completion condition:** the script, env example, and runbook are reviewed; all checks pass; no `app_auth` role has been created and no database object changed.

**Database approval:** PR 2 requires none. **PR 4** is the first step that applies SQL and creates the role; it requires explicit approval and a fresh backup.

**PR 0 note:** the repo still has no baseline commit. Because this task forbids Git configuration and commits, PR 0 needs separate authorization. If you prefer to proceed without it, PR 2 can be reviewed as a working-tree diff, but a baseline commit will make later reviews much cleaner.

---

## 6. Shariah Product Approval — initial scope

This is a scope definition only. Do not implement it yet.

### In scope

- Create and edit a Shariah product draft.
- Product details: names in English and Urdu, description, category, risk/Shariah classification, effective dates.
- Supporting documents: upload, list, replace, and retain document versions.
- Maker-checker workflow:
  - Maker creates and submits.
  - Reviewer reviews and records observations.
  - Approver approves, rejects, or returns for revision.
  - Maker cannot approve their own product.
  - Rejection and return require a reason.
- Decision history and immutable audit trail.
- Tenant-level isolation on every product, document, observation, and decision.
- English and Urdu UI with RTL support.

### Minimal role model

- `tenant_admin` — manages roles and tenant settings.
- `product_maker` — creates and revises products.
- `shariah_reviewer` — reviews and records observations.
- `shariah_approver` — makes final decisions.

A user may hold more than one role, but the same user cannot be both maker and approver for the same product.

### Dependencies

- Completed auth/session/tenant switching.
- `app_business` write role with RLS.
- Tenant role assignments.
- Business audit table.
- Document metadata table and private storage adapter.
- `messages/en/shariah.json` and `messages/ur/shariah.json`.
- RLS and maker-checker tests.

### Explicitly deferred

- Configurable workflow designer.
- E-signatures.
- External regulator portals.
- AI-assisted review.
- Advanced notifications.
- Production virus scanning and long-term retention.

---

## 7. Development visibility rule

For every future implementation PR:

1. Keep the change small and reviewable.
2. Run tests, lint, typecheck, and build where applicable.
3. Show exactly what became functional in the application.
4. Avoid documentation-only PRs unless a decision or runbook is genuinely required.
5. Stop after the PR and wait for review and approval before starting the next.

---

## 8. Exact next action

No code or database change has been made.

**Recommended next action after your approval:**

1. Apply the small v4 corrections C1–C3 in place — no new document version.
2. Resolve the baseline-commit decision if you want clean PR review.
3. Execute **PR 2 only**: `app_auth` role script, `.env.example`, runbook, checklist.
4. Stop for review. Do not apply `0003` or create `app_auth` until PR 4 is separately approved with a fresh backup.
