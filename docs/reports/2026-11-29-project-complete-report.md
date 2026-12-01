# Islamic Governance OS — Complete Project Report

- **Report date:** 29 November 2026
- **Repository:** `/home/aliraza/Desktop/islamic-governance-os`
- **Branch:** `main`
- **Report type:** Complete project status, architecture, progress, and next-step report
- **Language:** Roman Urdu / Hinglish with English technical terms

---

## 1. Executive summary

**Islamic Governance OS** ek Pakistan-first **Shariah governance aur compliance workflow platform** hai jo Islamic banking institutions ke liye banaya ja raha hai. Yeh core banking system ko replace nahi karta — uske **saath** chalta hai aur governance decisions ko record, route, aur audit karta hai.

**Aaj ki haalat mein:**

| Sawal | Jawab |
|---|---|
| Project kis stage par hai? | Foundation mukammal; tenancy/identity ka database schema apply ho chuka hai; authentication aur business modules shuru nahi hue |
| Code chal raha hai? | Haan — lint, typecheck, unit tests, aur production build sab clean hain |
| Database ready hai? | Haan — Docker/PostgreSQL running hai, aur `0001` + `0002` live verified applied hain |
| Login ho sakta hai? | **Nahi** — authentication implement nahi hui |
| Koi business workflow hai? | **Nahi** — workflow, RBAC, audit log, documents, aur Shariah/business modules abhi nahi hain |
| Git safe hai? | **Nahi** — repository mein abhi bhi **0 commits** hain; sab kuch staged/untracked hai |
| Overall progress | Foundation **100%**, Milestone 2 **~30–35%**, end-to-end product **~15–20%** (estimate) |

**Short verdict:** Architecture aur foundation strong hai. Database identity schema bhi apply ho chuka hai. Lekin product abhi **usable application nahi** hai — sirf ek bilingual scaffold + database foundation + identity tables hain. Agla asli kaam **authentication, DB hardening, aur integration tests** hai.

---

## 2. Yeh project kya hai?

### 2.1 Maqsad

Islamic banks mein Shariah governance ke liye:

- Shariah approval/fatwa requests ko record karna
- Maker-checker (prepare → review → approve) workflows chalana
- Har decision ka audit trail rakhna
- Supporting documents/evidence attach karna
- Institution (tenant) aur branch level par data isolate rakhna
- Urdu aur English dono mein kaam karna, RTL/LTR support ke saath

### 2.2 Yeh project kya nahi hai

Documentation mein clearly likha gaya hai:

- Yeh core banking system ko replace nahi karta.
- Yeh khud Shariah rulings/fatwas **issue nahi karta**.
- Yeh kisi regulatory approval ka dawa nahi karta.
- Abhi koi real banking/customer data load nahi karna — sirf synthetic development data.

### 2.3 Kis ke liye banega (planned users)

- Islamic bank ke Shariah compliance officers
- Shariah board members / reviewers
- Governance administrators
- Internal audit teams
- Institution/branch administrators

Yeh roles abhi code mein nahi hain; yeh future RBAC milestone ka hissa hain.

---

## 3. Technology stack

| Layer | Technology | Kaam |
|---|---|---|
| Framework | Next.js 16.4.6 (App Router) | Server-rendered app, routing, API routes |
| UI | React 19.3.0 | Components |
| Language | TypeScript 5.9.3 (strict) | Type safety |
| Styling | Tailwind CSS v4 + shadcn/ui | UI primitives, RTL-aware styling |
| i18n | `next-intl` 4.16.2 | English/Urdu routing, translations, direction |
| Database | PostgreSQL 17 (Docker Compose) | Primary data store |
| DB driver | `pg` 8.23.1 with raw SQL | No ORM, full SQL control |
| Validation | Zod 4.6.7 | Environment + input validation |
| Testing | Vitest 5.1.2 | Unit tests |
| Migrations | Custom plain-SQL runner (`scripts/db/migrate.mts`) | Versioned, checksum-verified migrations |

**Deliberately excluded:** Prisma/Drizzle/Kysely, NextAuth, axios, moment/dayjs, i18next, Jest, state managers. Documentation ke mutabiq yeh choices intentional hain.

---

## 4. Architecture — kaam kaise hota hai

### 4.1 Modular monolith

Project ek hi deployable Next.js app hai, lekin andar se business capabilities mein divided hai:

```text
src/
├── app/[locale]/          # localized pages + layout (<html lang dir>)
├── app/api/health/        # liveness/readiness probe
├── components/ui/         # shadcn primitives
├── db/                    # env validation, pool, transactions
├── i18n/                  # routing, request config, navigation
├── lib/                   # shared helpers
├── modules/               # bounded contexts (abhi khali)
└── proxy.ts               # sirf locale negotiation
```

Rule: ek module doosre module ka `domain`/`application` import kar sakta hai, lekin `infrastructure` ya SQL nahi. Isse monolith dheere dheere "ball of mud" banne se bachaya jata hai.

### 4.2 Request flow — aaj kya hota hai

1. User `/` open karta hai.
2. `src/proxy.ts` locale negotiate karta hai aur `/en` ya `/ur` par redirect karta hai.
3. `src/app/[locale]/layout.tsx`:
   - locale validate karta hai,
   - `<html lang="en|ur" dir="ltr|rtl">` set karta hai,
   - English ke liye Geist, Urdu ke liye Noto Naskh/Nastaliq fonts load karta hai,
   - `NextIntlClientProvider` ke through messages deta hai.
4. `src/app/[locale]/page.tsx` ek placeholder scaffold page render karta hai:
   - brand, tagline,
   - language switch buttons,
   - "Foundation scaffold" status,
   - compliance disclaimer.
5. `/api/health` database ko `SELECT 1` bhej kar `200` ya `503` return karta hai.

**Aaj koi authenticated area, dashboard, ya business route nahi hai.**

### 4.3 Database access model

Do alag PostgreSQL roles hain — yeh security ka core design hai:

| Role | Kiska | Rights |
|---|---|---|
| `app_migrator` | Sirf migration runner | Schema owner, DDL, migrations ledger |
| `app_runtime` | Next.js application | DML only, no DDL, `NOBYPASSRLS`, non-superuser |

Isi split ki wajah se Row-Level Security (RLS) meaningful hoti hai. Agar app superuser se connect kare to RLS bypass ho jayegi.

**Connection layer:**

- `src/db/env.ts` — Zod se environment validate karta hai; missing/invalid value par fail fast.
- `src/db/pool.ts` — ek process mein ek `pg.Pool`; development mein `globalThis` par cache taake HMR connections leak na kare.
- `src/db/tx.ts` — `withTransaction(context, work)`:
  - `BEGIN`
  - `set_config('app.tenant_id', ..., true)`
  - `set_config('app.user_id', ..., true)`
  - work complete hone par `COMMIT`, error par `ROLLBACK`, phir client release.

`SET LOCAL` isliye use hota hai taake pooled connection par ek tenant ka context doosre request mein leak na ho.

### 4.4 Multi-tenancy model

Decision: **single database, single `app` schema, shared tables with `tenant_id` + RLS**.

Do layers:

1. **Explicit predicates** — har query `tenant_id` filter karegi.
2. **Row-Level Security** — `ENABLE` + `FORCE ROW LEVEL SECURITY`, policies `current_setting('app.tenant_id', true)` check karti hain.

Tenant-owned tables ke liye composite keys (`tenant_id` included) required hain taake cross-tenant references structurally impossible hon.

### 4.5 Migration system

Custom plain-SQL runner:

- Files: `migrations/0001_description.up.sql` + `.down.sql`
- Four-digit, strictly increasing versions
- Har migration apne transaction mein chalti hai
- SHA-256 checksum ledger mein store hota hai; applied file badalne par runner abort karta hai
- `pg_advisory_lock` concurrent deploys ko serialize karta hai
- `--dry-run`, `--to`, `status`, `down`, `--allow-destructive` supported
- Destructive down ke liye `-- migrate:destructive` marker zaroori

Ledger: `public.schema_migrations` (runner khud banata hai, migration nahi).

### 4.6 Bilingual + RTL design

- Locales: `en` (LTR), `ur` (RTL), URL always prefixed.
- Direction `<html dir>` par set hoti hai — per-component mirroring nahi.
- Tailwind logical utilities only (`ms/me`, `ps/pe`, `start/end`); physical `ml/mr/left/right` review mein bug maane jate hain.
- Messages: `messages/{en,ur}/<namespace>.json`
- Unit test English/Urdu key parity enforce karta hai.
- Shariah/legal text ke liye machine translation allowed nahi; professional translation + recorded reviewer chahiye.

---

## 5. Ab tak kya ban chuka hai

### 5.1 Milestone 1 — Foundation (100% complete)

| Cheez | Status | Detail |
|---|---|---|
| Next.js 16 scaffold | ✅ | App Router, strict TypeScript, src directory |
| Folder structure | ✅ | `app`, `modules`, `db`, `i18n`, `docs`, `scripts`, `tests` |
| Bilingual routing | ✅ | `/en`, `/ur`, RTL/LTR, locale negotiation |
| Message files + parity test | ✅ | English/Urdu keys identical |
| DB env validation | ✅ | Zod, fail-fast |
| DB pool | ✅ | Cached singleton, timeouts, SSL option |
| Transaction helper | ✅ | Tenant/user context, commit/rollback |
| Two DB roles | ✅ | `app_migrator`, `app_runtime` |
| Plain-SQL migration runner | ✅ | Checksums, advisory lock, dry-run, rollback |
| `0001_baseline` | ✅ applied | `app` schema, default ACLs |
| Docker Compose PostgreSQL | ✅ | Loopback-only, healthcheck, init roles |
| Health endpoint | ✅ | DB ping, no sensitive details |
| ADRs 0001–0004 | ✅ | Tenancy, roles, migrations, i18n |
| Lint / typecheck / tests / build | ✅ | Sab clean |

### 5.2 Milestone 2 — Tenancy & Identity

Yeh milestone do hisson mein hai: **design** aur **implementation**.

**Design (100% complete):**

- `docs/design/milestone-2-tenancy-identity-v4.md` — 1,458 lines ki complete spec
- `docs/implementation/milestone-2-checklist.md` — 339 lines, 7 phases, 17-conflict register
- Readiness review, pre-application checks, backup verification reports

**Database schema (applied):**

Migration `0002_tenancy_identity` **28 Nov 2026 17:25 UTC** par apply hui. Report ke mutabiq:

| Object | Detail |
|---|---|
| `app.app_users` | Global identity (email, display name, active flag, audit columns) |
| `app.tenants` | Tenant root (slug, English/Urdu name, active flag) |
| `app.tenant_memberships` | Tenant-scoped membership, composite PK `(tenant_id, user_id)` |
| 5 functions | `current_tenant_id`, `current_user_id`, `require_tenant_id`, `stamp_row_audit`, `current_tenant_is_authorized` |
| 3 audit triggers | Har table par `stamp_row_audit` |
| 6 RLS policies | 3 owner policies + 3 runtime SELECT policies |
| Grants | `app_runtime` ko sirf `SELECT`; `public` schema USAGE revoked |

**Verification report ke mutabiq:**

- RLS + FORCE RLS teeno tables par `true`
- `app_runtime` non-superuser, `NOBYPASSRLS`
- Runtime ko INSERT/UPDATE/DELETE nahi
- Runtime ko `current_tenant_is_authorized()` execute karne ki permission hai
- Bina context ke runtime ko zero rows dikhte hain
- `0001` checksum intact; `0002` ledger checksum file hash se match karta hai

**Implementation phases (3–7) abhi baqi hain:**

| Phase | Kaam | Status |
|---|---|---|
| 0 | Readiness review | ✅ |
| 1 | `0002` up/down files | ✅ |
| 2 | `0002` apply + verify | ✅ |
| 3 | `runtime-identity.ts` + 32 unit tests | ❌ |
| 4 | DB barrel, pool hardening, nested-tx guard, health update, ESLint rule | ❌ |
| 5 | Admin hardening + `instrumentation.ts` startup gate | ❌ |
| 6 | Integration tests (groups A–K) | ❌ |
| 7 | README/IMPLEMENTATION_PLAN status update | ❌ |

### 5.3 Authentication — design only, 0% implementation

`docs/design/milestone-2-auth-session-architecture-v2.md` (660 lines) propose karta hai:

- `app_auth` naam ka **teesra role** (auth writes ke liye)
- Opaque, server-side sessions; sirf token hash DB mein
- Argon2id password hashing
- Invite-only accounts, public self-registration nahi
- Session-bound signed CSRF token
- 30 min idle / 12 hour absolute session
- `proxy.ts` mein koi auth decision nahi
- Auth Data Access Layer / server components / server actions mein
- 11 chhote PRs ka plan

**Lekin:** koi auth dependency, route, page, session table, ya cookie code maujood nahi hai.

### 5.4 Documentation

| Document | Status |
|---|---|
| ADR 0001 — Multi-tenancy | ✅ Accepted |
| ADR 0002 — Separate DB roles | ✅ Accepted |
| ADR 0003 — Plain SQL migrations | ✅ Accepted |
| ADR 0004 — i18n + direction | ✅ Accepted |
| Milestone 2 design v1–v4 | ✅ v4 current |
| Milestone 2 checklist | ✅ |
| Auth session design v1–v2 | ✅ v2 current |
| Verification reports | ✅ 6 reports |
| README | ⚠️ Outdated (still says no business tables/auth, foundation scaffold) |
| IMPLEMENTATION_PLAN | ⚠️ Still "proposed / awaiting approval" |

---

## 6. Current codebase inventory

### 6.1 Source files (14 total under `src/`)

```text
src/app/[locale]/layout.tsx
src/app/[locale]/page.tsx
src/app/api/health/route.ts
src/app/globals.css
src/components/ui/button.tsx
src/db/env.ts
src/db/pool.ts
src/db/tx.ts
src/i18n/navigation.ts
src/i18n/request.ts
src/i18n/routing.ts
src/lib/utils.ts
src/proxy.ts
src/app/favicon.ico
```

### 6.2 Database and scripts

```text
migrations/0001_baseline.up.sql / .down.sql
migrations/0002_tenancy_identity.up.sql / .down.sql
scripts/db/migrate.mts
docker/postgres/init/01-roles.sh
docker-compose.yml
```

### 6.3 Tests (2 files, 8 tests)

```text
tests/unit/messages.test.ts    # locale key parity, no empty translations
tests/unit/migrations.test.ts  # naming, ordering, up/down pairing
```

**Koi integration test, auth test, ya E2E test nahi hai.**

### 6.4 Files jo design mein hain lekin abhi nahi bane

```text
src/db/runtime-identity.ts       # pure validator
src/db/runtime-assertion.ts      # role assertion
src/db/health.ts                 # pingDatabase()
src/db/index.ts                  # public DB barrel
src/instrumentation.ts           # startup fail-closed gate
tests/unit/runtime-identity.test.ts
tests/integration/tenancy-identity.test.ts
```

---

## 7. Aaj ki verification (29 Nov 2026)

Yeh checks is report ke waqt chalaye gaye:

| Check | Command | Result |
|---|---|---|
| Unit tests | `npm test` | ✅ 2 files, 8 tests passed |
| Lint | `npm run lint` | ✅ clean |
| TypeScript | `npm run typecheck` | ✅ clean |
| Production build | `npm run build` | ✅ success |
| Migration status | `npm run db:status` | ✅ `Applied: 2` — `0001_baseline`, `0002_tenancy_identity` |
| Migration hashes | `sha256sum` | ✅ `0002` hashes ledger/report se match |
| Docker container | `docker compose ps` | ✅ `igos-postgres` up, healthy, `127.0.0.1:5432` |
| Git | `git log` | ❌ 0 commits |

**Build output routes:**

```text
○ /_not-found
ƒ /[locale]
ƒ /en
ƒ /ur
ƒ /api/health
ƒ Proxy (Middleware)
```

**Live database verification (Docker on hone ke baad):**

| Check | Result |
|---|---|
| `igos-postgres` container | ✅ Up, healthy |
| Ledger | ✅ `0001_baseline` + `0002_tenancy_identity` applied |
| `0002` checksum | ✅ `eb5f67228f71…` ledger se match |
| Tables | ✅ `app_users`, `tenants`, `tenant_memberships` |
| RLS + FORCE RLS | ✅ Teeno tables par `true` |
| Policies | ✅ 6 policies (3 owner + 3 runtime SELECT) |
| `app_runtime` role | ✅ Non-superuser, `NOBYPASSRLS`, login allowed |
| Runtime privileges | ✅ `SELECT` yes; `INSERT/UPDATE/DELETE` no; `public` USAGE no |
| Runtime without context | ✅ 0 rows; `current_tenant_is_authorized() = false` |
| Audit triggers | ✅ Teeno tables par present |
| Admin hardening | ❌ Abhi nahi — `TEMP` privilege abhi bhi `true`, role settings khali |

**Live HTTP smoke test (dev server):**

| Route | Result |
|---|---|
| `GET /` | ✅ `307 → /en` |
| `GET /en` | ✅ `200`, `<html lang="en" dir="ltr">` |
| `GET /ur` | ✅ `200`, `<html lang="ur" dir="rtl">` |
| `GET /api/health` | ✅ `200`, `{"status":"ok","checks":{"database":"ok"},"latencyMs":134}` |

---

## 8. Progress scorecard

| Area | Status | Progress (estimate) |
|---|---|---|
| Foundation / scaffold | Complete, verified | **100%** |
| Bilingual UI shell | Complete placeholder | **100%** |
| DB connection + roles | Complete | **100%** |
| Migration system | Complete | **100%** |
| Tenancy/identity design | Complete v4 spec | **100%** |
| Tenancy/identity schema | `0002` applied | **100%** |
| Milestone 2 code phases 3–7 | Not started | **0%** |
| **Milestone 2 overall** | Design + schema done | **~30–35%** |
| Auth/session design | v2 proposed | **100% (design)** |
| Auth/session implementation | Nothing built | **0%** |
| RBAC (roles/permissions) | Not started | **0%** |
| Maker-checker workflow | Not started | **0%** |
| Audit log | Not started (only row audit columns) | **0%** |
| Document storage | Not started | **0%** |
| Business/Shariah modules | Not started | **0%** |
| Integration/E2E tests | Not started | **0%** |
| **End-to-end product** | Foundation-heavy | **~15–20%** |

**Simple lafzon mein:**

- **Jo bana hai:** ek secure, bilingual, well-documented foundation + applied identity schema.
- **Jo nahi bana:** login, dashboard, approvals, audit trail, documents, aur asli business workflows.
- **Product abhi end user ke liye usable nahi hai.** Yeh ek engineering foundation hai, finished app nahi.

---

## 9. Kaam kis tarah ho raha hai (process)

Project **document-driven aur approval-gated** hai:

1. Pehle design document likha jata hai (v1 → v2 → v3 → v4, conflicts fix karte hue).
2. Readiness review hota hai — current codebase vs design conflicts identify hote hain.
3. Implementation checklist banti hai — exact file inventory aur phases ke saath.
4. Har phase chhota, reviewable step hota hai.
5. Database change se pehle backup + verification.
6. Har step ke baad lint / typecheck / test / build verify hota hai.
7. Koi DB change approval ke bagair apply nahi hota.
8. `.env.local` kabhi commit nahi hota; `app_runtime` ko app DDL ke liye use nahi karta.

Yeh process slow lag sakta hai, lekin banking/Shariah compliance domain mein yeh deliberate hai: ghalat schema ya cross-tenant leak baad mein fix karna bohat mehnga hota hai.

---

## 10. Blockers aur gaps

### 10.1 Sabse bada process blocker — Git

- Repository mein **0 commits** hain.
- `git user.name` / `user.email` set nahi hain.
- 53 files staged hain; 2 reports untracked (purani status summary + yeh report).
- Iske bagair safe incremental work aur rollback mushkil hai.

**Fix:**

```bash
git config user.name "Your Name"
git config user.email "you@example.com"
git commit -m "chore: scaffold foundation with i18n, db layer, and tenancy schema"
```

### 10.2 Database running hai

- Docker daemon ab running hai; `igos-postgres` healthy hai.
- `npm run db:status` ab `Applied: 2` deta hai.
- `0001` + `0002` live verified hain.
- Database ka structure ready hai, lekin app ke paas abhi auth nahi hai — is liye DB ka use sirf health check tak limited hai.

### 10.3 Admin hardening nahi hui

Design ke mutabiq abhi bhi:

- `app_runtime` ke paas `TEMP` privilege hai (PUBLIC ke through)
- role-level `default_transaction_read_only` set nahi
- `search_path` role setting nahi
- startup gate (`instrumentation.ts`) nahi hai

Yeh Phase 5 ka kaam hai aur explicit approval mangta hai.

### 10.4 Authentication nahi hai

- Koi user login nahi kar sakta.
- Koi trusted `user_id` / `tenant_id` establish nahi hota.
- Isliye koi bhi route tenant tables read nahi kar sakta — yeh deliberately safe hai.
- Auth ke bagair workflow/RBAC start karna dangerous hoga.

### 10.5 Integration tests nahi hain

- Sirf 8 unit tests hain.
- RLS policies, cross-tenant isolation, write denial, audit triggers — sab **design mein tested** hain lekin **execute nahi hue**.
- Design doc khud kehta hai: "Tests are designed, not executed."

### 10.6 Documentation drift

- `README.md` abhi bhi kehta hai "foundation scaffold" aur "no business tables".
- Purani `2026-11-28-project-status-summary.md` kehti hai `0002` apply nahi hui — lekin baad ki report (`22:26`) confirm karti hai ke apply ho chuki hai.
- `IMPLEMENTATION_PLAN.md` abhi bhi "proposed, awaiting approval" hai.

**Yeh report un dono ko supersede karti hai.** README/plan update Phase 7 mein karna chahiye.

---

## 11. Next steps — recommended roadmap

### Immediate (is hafte)

1. **Git identity set karke initial commit** — sabse pehle.
2. **Docker start + `npm run db:up` + `npm run db:status`** — confirm `0001` + `0002` applied.
3. **Phase 3:** `src/db/runtime-identity.ts` + 32 unit tests.
4. **Phase 4:** DB barrel, pool `options`, nested-transaction guard, UUID validation, health route update, ESLint import rule.
5. **Phase 5 (approval ke baad):** admin hardening + `src/instrumentation.ts` startup gate.
6. **Phase 6:** real PostgreSQL ke against integration tests (groups A–K).
7. **Phase 7:** README + IMPLEMENTATION_PLAN update.

### Auth milestone (uske baad)

Auth v2 design ke 11 PRs:

1. ADR + design + checklist
2. `app_auth` role + `.env.example` + admin runbook
3. `0003_auth_sessions` migration (no apply)
4. Apply `0003` + create `app_auth` (approval + backup)
5. Auth infrastructure: pool, hasher, repositories, policy modules
6. Sign-in service + session issuance + rate limiting + CSRF
7. Session resolution + RLS bootstrap + cookie refresh + sign-out
8. Sign-in/sign-out UI + server actions + app-shell guard
9. Tenant chooser + switch + password change + logout-all
10. Invitations + password reset + mailer
11. Security hardening: CSP, headers, logs, cleanup, metrics

### Auth ke baad

- RBAC: roles, permissions, tenant-scoped assignments
- Workflow: maker-checker state machine (client ke saath define hoga)
- Audit log: append-only, tamper-evident option
- Documents: storage adapter + SHA-256 metadata
- Business/Shariah domain modules (client scope approval ke baad)
- Production hardening: TLS, backups, SSO/SAML, Hijri calendar, Urdu typography

### 11.1 Target end-to-end user journey (jab platform complete ho)

Yeh woh real flow hai jo end user ko milega:

```text
Admin invite karta hai
        ↓
User invite accept karta hai + password set karta hai
        ↓
User sign-in karta hai (Argon2id + opaque session cookie)
        ↓
User apna tenant/institution select karta hai
        ↓
Dashboard: pending requests, approvals, audit summary
        ↓
Shariah/approval request create hoti hai
        ↓
Supporting documents attach hotay hain (hash + metadata)
        ↓
Maker submit karta hai
        ↓
Checker review karta hai (approve / reject / return)
        ↓
Approval complete → decision record + audit event
        ↓
Audit trail aur reports dekh sakte hain
        ↓
Logout / session revoke
```

Har step par:
- tenant isolation (RLS + explicit `tenant_id`)
- role-based permission check
- audit event
- Urdu/English UI
- server-side authorization (client par bharosa nahi)

### 11.2 End-to-end delivery stages

| Stage | Scope | Deliverable | Done criteria | Depends on |
|---|---|---|---|---|
| **0** | Git baseline | Initial commit | Repo has commits; clean working tree | Git identity |
| **1** | Milestone 2 complete | Phases 3–7 code + tests | Runtime identity validator, DB barrel, hardening, startup gate, integration tests A–K, docs updated | Stage 0 |
| **2** | Authentication | `app_auth` role, `0003_auth_sessions`, sign-in/out, sessions, CSRF, rate limiting | Auth PRs 2–11 complete; active user + membership required; session revocation works | Stage 1 |
| **3** | RBAC | Roles, permissions, tenant-scoped assignments | Permission checks server-side; unauthorized access tests pass | Stage 2 |
| **4** | Workflow | Maker-checker state machine, versioned definitions | Client-approved states; approve/reject/return flows tested; no invented Shariah steps | Stage 3 |
| **5** | Audit + documents | Append-only audit events, storage adapter, SHA-256 metadata | Every state change audited; downloads authorized; no public URLs | Stage 4 |
| **6** | Business/Shariah modules | Client-scoped domain modules | Scope approved by client; each module has domain/application/infrastructure/ui + tests | Stage 5 + client scope |
| **7** | Production hardening | TLS, backups, monitoring, SSO/SAML, Hijri calendar, Urdu typography, deployment runbook | Security review passed; backup/restore tested; production checklist signed off | Stage 6 |

**Important:** Stage 4 (workflow) aur Stage 6 (business modules) **client approval ke bagair define nahi honge**. Platform governance decisions record karta hai; Shariah rulings generate nahi karta.

### 11.3 Har stage ka definition of done

Koi bhi stage "complete" tabhi maana jayega jab:

1. **Code:** lint, typecheck, unit tests, build sab clean.
2. **Database:** migration up + down, RLS policy, tenant-isolation test, backup/restore verification.
3. **Security:** authorization server-side, no secrets in code/logs, least-privilege role, audit event.
4. **i18n:** English + Urdu keys complete; RTL layout verified.
5. **Docs:** design/ADR/checklist updated; status report updated.
6. **Review:** human approval before apply/deploy.

### 11.4 Estimated sequence (dates nahi, sirf order)

```text
Stage 0  Git baseline
   ↓
Stage 1  Milestone 2 complete
   ↓
Stage 2  Authentication
   ↓
Stage 3  RBAC
   ↓
Stage 4  Workflow (client-approved)
   ↓
Stage 5  Audit + Documents
   ↓
Stage 6  Business/Shariah modules (client-scoped)
   ↓
Stage 7  Production hardening
```

**Kitna waqt lagega?** Iska seedha jawab possible nahi, kyunki Stage 4 aur 6 client scope/approval par depend karte hain. Lekin sequence clear hai: pehle security foundation (Stages 0–2), phir authorization/workflow (3–5), phir business functionality (6), phir production readiness (7).

---

## 12. Local run karne ka tarika

```bash
cd /home/aliraza/Desktop/islamic-governance-os

# 1. Dependencies (already installed)
npm install

# 2. Local config (already exists)
# cp .env.example .env.local
# phir har "change-me" ko real random password se replace karein

# 3. Docker start karein (Docker Desktop on)
npm run db:up

# 4. Migrations apply/check
npm run db:status
npm run db:migrate

# 5. App start
npm run dev
```

URLs:

- English: <http://localhost:3000/en>
- Urdu: <http://localhost:3000/ur>
- Health: <http://localhost:3000/api/health>

Useful commands:

```bash
npm test                 # unit tests
npm run lint             # ESLint
npm run typecheck        # tsc --noEmit
npm run build            # production build
npm run db:logs          # Postgres logs
npm run db:rollback      # last migration rollback
```

---

## 13. Git status (report ke waqt)

- **Commits:** 0
- **Staged:** 53 files
- **Untracked:** 2 reports (purani status summary + yeh report)
- **Branch:** `main`
- **`.env.local`:** present, git-ignored, not staged
- **Remote push:** nahi hua

**Recommendation:** pehla commit banate waqt report files bhi include karein, phir har milestone ke liye chhota commit rakhein.

---

## 14. Important correction / documentation note

Purani file:

```text
docs/reports/2026-11-28-project-status-summary.md
```

us mein likha hai ke `0002` apply nahi hui aur down migration nahi bani. Woh **16:09** par likhi gayi thi. Uske baad:

- `migrations/0002_tenancy_identity.down.sql` **22:16** par bani
- `0002` **22:25 UTC** par apply hui
- Verification report **22:26** par likhi gayi

Isliye **current truth** yeh hai:

- `0002` applied hai
- up/down dono files maujood hain
- runtime role read-only hai
- admin hardening abhi baqi hai

Purani status summary ko historical document samjhein; is nayi report ko current status maanein.

---

## 15. Final verdict

**Kya yeh project achi tarah ban raha hai?**

Haan. Foundation ka quality level high hai:

- Clear architecture decisions (ADRs)
- Secure DB role separation
- Real RLS + FORCE RLS design
- Checksum-verified migrations
- Bilingual/RTL ko shuru se treat kiya gaya
- Har cheez documentation aur approval ke saath ho rahi hai
- Lint, typecheck, tests, build sab clean hain

**Lekin honesty zaroori hai:**

- Abhi koi user login nahi kar sakta.
- Koi approval workflow nahi hai.
- Koi dashboard ya business screen nahi hai.
- RLS policies live DB mein verified hain, lekin automated integration tests mein nahi.
- Git history zero hai.
- Admin hardening abhi baqi hai (`TEMP` privilege aur role settings).
- README aur plan outdated hain.

**Progress summary:**

```text
Foundation + identity schema   ████████████████████  100%  (technical base)
Milestone 2 complete           ███████░░░░░░░░░░░░░   30–35%
Auth implementation            ░░░░░░░░░░░░░░░░░░░░    0%
Business workflows             ░░░░░░░░░░░░░░░░░░░░    0%
Overall product                ████░░░░░░░░░░░░░░░░   15–20%
```

**Agla qadam:** Git initial commit → Docker start → Phase 3 (runtime identity + tests) → Phase 4 (DB hardening code) → Phase 5 (admin hardening + startup gate) → Phase 6 (integration tests). Uske baad authentication, phir RBAC/workflow.

Yeh project abhi **"secure foundation ready"** stage par hai, **"usable product"** stage par nahi. Lekin direction, architecture, aur documentation ki quality ko dekhte hue next milestones ka risk manageable hai.
