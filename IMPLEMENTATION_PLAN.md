# Islamic Governance OS — Implementation Plan (Draft for Approval)

**Status:** Proposed — awaiting approval. No code, dependencies, or database objects have been created.
**Date:** 27 November 2026
**Repository:** `/home/aliraza/Desktop/islamic-governance-os`

---

## Environment inspection

| Check | Result |
|---|---|
| Directory | `/home/aliraza/Desktop/islamic-governance-os` — **completely empty** |
| Git | Not a repository |
| Node / npm | v26.13.0 / 11.20.0 |
| Git | 2.43.0 |
| Docker / Compose | **Not installed** |
| PostgreSQL (`psql`) | **Not installed** |
| pnpm / yarn | Not installed |
| OS | Ubuntu 24.04.5 LTS |
| npm registry | Reachable; latest versions verified (Next 16.4.6, React 19.3.1, Tailwind 4.3.5, next-intl 4.16.2, pg 8.23.1, zod 4.6.7, TS 7.0.2) |

Two blockers to resolve before scaffolding: **Docker is missing** (needs `sudo`), and **TypeScript's `latest` is now 7.0.2** (the native compiler), which we should not adopt blind.

---

## 1. Proposed folder structure

Modular monolith: one deployable, hard internal boundaries, organized by business capability rather than by technical layer.

```
islamic-governance-os/
├── docs/
│   ├── architecture.md
│   ├── security.md
│   ├── i18n.md
│   └── adr/                      # one file per approved decision
├── migrations/                   # plain SQL, sequential, reviewed like code
│   ├── 0001_extensions.up.sql
│   └── 0001_extensions.down.sql
├── scripts/
│   └── db/
│       ├── migrate.ts            # ~150-line runner (see §4)
│       └── seed-dev.ts           # synthetic data only, blocked in prod
├── src/
│   ├── app/
│   │   ├── [locale]/
│   │   │   ├── layout.tsx        # <html lang dir>, fonts, providers
│   │   │   ├── (public)/         # marketing, legal, disclaimer
│   │   │   ├── (auth)/           # sign-in, MFA
│   │   │   └── (app)/            # authenticated shell
│   │   │       ├── layout.tsx    # tenant switch, nav, user menu
│   │   │       └── ...
│   │   ├── api/health/route.ts
│   │   └── globals.css
│   ├── modules/                  # bounded contexts
│   │   ├── tenancy/              # institutions, branches, settings
│   │   ├── identity/             # users, sessions, credentials
│   │   ├── access/               # roles, permissions, assignments
│   │   ├── workflow/             # maker-checker state machines
│   │   ├── audit/                # append-only activity log
│   │   ├── documents/            # evidence metadata + storage adapter
│   │   └── <domain>/             # added only when scoped with the client
│   │       ├── domain/           # types + pure rules (no I/O)
│   │       ├── application/      # use cases, transactions, authz checks
│   │       ├── infrastructure/   # SQL, storage, external adapters
│   │       └── ui/               # server components + forms
│   ├── db/
│   │   ├── pool.ts               # server-only pg Pool singleton
│   │   ├── tx.ts                 # withTransaction + tenant context
│   │   ├── env.ts                # zod-validated environment
│   │   └── types.ts              # row types (hand-written, no codegen yet)
│   ├── components/ui/            # shadcn primitives only
│   ├── lib/                      # cross-cutting, dependency-free helpers
│   ├── i18n/                     # routing.ts, request.ts, navigation.ts
│   └── proxy.ts                  # Next 16 locale routing (was middleware.ts)
├── messages/
│   ├── en/{common,auth,workflow}.json
│   └── ur/{common,auth,workflow}.json
├── tests/
│   ├── unit/
│   ├── integration/              # runs against a real Postgres
│   └── e2e/                      # Playwright, deferred
├── docker/postgres/init/         # dev-only role/bootstrap SQL
├── docker-compose.yml
├── .env.example
├── next.config.ts
└── tsconfig.json
```

**Boundary rule:** a module may import another module's `domain` and `application` exports, never its `infrastructure` or SQL. Cross-module side effects go through explicit domain events. This is what keeps a monolith from decaying into a ball of mud.

---

## 2. Dependencies and why

### Runtime (proposed, not installed)

| Package | Why |
|---|---|
| `next@16.4.x`, `react@19.3.x`, `react-dom` | Framework |
| `next-intl@4.16.x` | Locale routing, ICU messages, server-component translations, RTL-aware formatting. Replaces i18next + react-i18next + a routing layer |
| `pg@8.23.x` | Postgres driver; supports pools, transactions, `LISTEN/NOTIFY`, typed errors |
| `zod@4.6.x` | One schema library for env validation **and** request/input validation at module boundaries |
| `server-only` | Compile-time guard so DB/env code cannot be imported into a client component |
| `clsx`, `tailwind-merge`, `class-variance-authority`, `lucide-react` | Required by shadcn/ui primitives |
| `@node-rs/argon2` | Argon2id password hashing — **only when auth is approved**, not now |

### Dev

| Package | Why |
|---|---|
| `typescript`, `@types/node`, `@types/react`, `@types/react-dom`, `@types/pg` | Types |
| `tailwindcss@4.3.x`, `@tailwindcss/postcss` | Tailwind v4 (CSS-first config, logical-property utilities) |
| `eslint`, `eslint-config-next` | Lint, including Next-specific rules |
| `vitest` | Unit + integration tests; fast, TS-native |
| `@playwright/test` | E2E — deferred until there is a flow worth testing |

### Deliberately excluded

Prisma / Drizzle / Kysely (explicitly out of scope), NextAuth (auth model undecided), axios (use `fetch`), moment/dayjs (`Intl` covers it), i18next, jest, nodemon/ts-node (Node 26 runs TS natively), any state manager or component kit beyond shadcn.

**On TypeScript:** `latest` is 7.0.2. Recommendation is to pin **5.9.3** for the first milestone and revisit after the scaffold compiles cleanly under it — the risk of tooling friction (shadcn transforms, ESLint parser) isn't worth paying on day one. Flagged as a decision in §6.

---

## 3. Secure PostgreSQL access without an ORM

**Two database roles, two connection strings:**

- `app_migrator` — owns schema, runs DDL. Used only by the migration script.
- `app_runtime` — `NOSUPERUSER NOBYPASSRLS`, `SELECT/INSERT/UPDATE/DELETE` only, no DDL. Used by the app.

This split is what makes row-level security meaningful; a superuser connection silently defeats it.

**Connection module (`src/db/pool.ts`):**
- `import "server-only"` at the top.
- One `Pool` per process, cached on `globalThis` in development so HMR doesn't leak connections.
- `DATABASE_URL` read only from env — never `NEXT_PUBLIC_`, never in source. Env is validated by zod at boot; the process fails fast on a missing or malformed value.
- Pool sizing from env (`max`, `idleTimeoutMillis`, `connectionTimeoutMillis`), plus `statement_timeout`, `query_timeout`, and `application_name` so slow queries are attributable in `pg_stat_activity`.
- TLS: `sslmode=verify-full` with a mounted CA in production. Local Docker uses the internal network only.

**Query discipline:**
- Parameterized queries exclusively (`$1, $2`); no string interpolation into SQL, ever.
- `withTransaction(fn)` acquires a dedicated client, `BEGIN` / `COMMIT` / `ROLLBACK`, always releases.
- Inside every transaction: `SET LOCAL app.tenant_id = $1` and `app.user_id = $1`. RLS policies read these via `current_setting(..., true)`, and `SET LOCAL` scopes them to the transaction so pooled connections can't leak tenant context between requests.
- Tenant identity is passed **explicitly** into application services (not read from a cookie inside the repository layer). Implicit magic is how cross-tenant bugs happen.
- Postgres errors are mapped to domain errors; raw driver messages never reach the client.

**Not yet decided (needs approval):** whether RLS is the primary isolation boundary or defense-in-depth behind explicit `WHERE tenant_id = $1`. Recommendation: both — explicit predicates *and* RLS — because a missed predicate should fail closed.

---

## 4. Plain SQL migration system

A ~150-line TypeScript runner in `scripts/db/migrate.ts`, driven by `npm run db:migrate`. No ORM, no migration library, no generated SQL.

**Conventions**
- `migrations/0001_description.up.sql` / `.down.sql`, four-digit sequential, never edited after being applied.
- Every file runs in its own transaction: `BEGIN` → SQL → insert ledger row → `COMMIT`.
- Files that cannot run in a transaction (e.g. `CREATE INDEX CONCURRENTLY`) start with a `-- migrate:no-transaction` directive.

**Ledger table** (created by the runner itself, not by a migration):

```sql
schema_migrations (
  version        integer primary key,
  name           text not null,
  checksum       text not null,        -- sha256 of the up file
  applied_at     timestamptz not null default now(),
  applied_by     text not null,
  execution_ms   integer not null
)
```

**Runner behavior**
- Takes `pg_advisory_lock` so two deploys can't race.
- Verifies checksums of already-applied files and **aborts on drift** rather than silently continuing.
- Refuses to start if the database has objects but no ledger (prevents adopting a stray DB).
- Refuses out-of-order versions.
- Flags: `--dry-run`, `--to <version>`, `down` (one step, and refuses destructive downs without `--allow-destructive`).
- Runs as `app_migrator` via `MIGRATION_DATABASE_URL`, separate from the app's credentials.

Down migrations are written "where practical": `DROP`/`ALTER ... DROP` is reversible; data-destroying reversals are marked `-- irreversible` and require an explicit flag.

Seeding is **not** a migration. `scripts/db/seed-dev.ts` inserts obviously synthetic institutions and users only, and hard-exits if `NODE_ENV=production`.

---

## 5. Urdu/English + RTL/LTR in the App Router

**Routing.** `next-intl` with `localePrefix: "always"` → `/en/...` and `/ur/...`. Config lives in `src/i18n/routing.ts` (locales, default locale) and `src/i18n/request.ts` (loads and merges message namespaces). Locale negotiation runs in `src/proxy.ts` — Next 16 renamed `middleware.ts` to `proxy.ts`, and the current next-intl guidance will be confirmed during setup rather than assumed.

**Document direction.** `src/app/[locale]/layout.tsx` resolves the locale, calls `setRequestLocale`, and renders:

```tsx
<html lang={locale} dir={locale === "ur" ? "rtl" : "ltr"}>
```

`dir` on `<html>` makes the whole document flow correct — no per-component mirroring logic.

**Styling.** Logical utilities only: `ms-*/me-*`, `ps-*/pe-*`, `start-*/end-*`, `text-start/text-end`, `border-s/e`, `rounded-s/e`. A lint rule (added later) flags `ml-/mr-/pl-/pr-/left-/right-`. This is the difference between real RTL and a mirrored-looking app that breaks on the third screen.

**Typography.** Urdu needs a deliberate choice: Nastaliq (authentic, tall line-height, poor for dense tabular UI) vs Naskh (compact, better for forms and tables). Recommendation: **Noto Nastaliq Urdu for headings/marketing, Noto Naskh Arabic for UI** — but this is a design decision, not one to make silently. Fonts loaded via `next/font` with per-locale CSS variables, `font-display: swap`.

**Formatting.** All numbers, dates, and currency via `Intl.*` keyed by locale (`PKR`, `Asia/Karachi`, UTC storage). Whether to *display* Hijri dates alongside Gregorian is a decision in §6.

**Content.** UI strings live in `messages/{en,ur}/*.json`, namespaced per module. A key-parity test fails CI when `ur` is missing a key. Machine translation is acceptable for UI chrome only — **never** for Shariah, legal, or regulatory text; those get professional translation and a recorded reviewer.

**Database content.** Two options: bilingual columns (`name_en`, `name_ur`) or a translations table. Recommendation: bilingual columns for reference data (institution names, role labels, workflow states) and a translations table only if long-form documents appear later. Stored customer/user-entered content is never translated.

**Mixed content.** English terms inside Urdu sentences get `<span lang="en" dir="ltr">` so bidi rendering stays correct.

---

## 6. Decisions requiring approval

| # | Decision | Recommendation |
|---|---|---|
| 1 | **Tenancy model** — shared schema + `tenant_id` + RLS, vs schema-per-tenant, vs DB-per-tenant | Shared schema + RLS. Simpler ops, one migration path, adequate for Pakistan-first mid-size institutions |
| 2 | **RLS role** — is RLS the primary boundary or defense-in-depth? | Both: explicit `tenant_id` predicates + `FORCE ROW LEVEL SECURITY` on tenant tables |
| 3 | **Authentication** — build minimal session auth vs external IdP (Keycloak/Authentik) vs NextAuth | Build minimal opaque-session auth (httpOnly cookie, Argon2id, server-side sessions table). SSO/SAML deferred |
| 4 | **RBAC shape** — fixed roles in code vs roles/permissions tables | Tables, tenant-scoped assignments, permission strings checked in `application/` |
| 5 | **Workflow engine** — generic versioned state machine vs per-domain explicit states | Small table-driven state machine, versioned definitions, **defined with the client per domain**. Approval steps will not be invented |
| 6 | **Audit log** — plain append-only vs tamper-evident hash chain | Append-only + `REVOKE UPDATE/DELETE` now; hash chaining in phase 2 if regulators require it |
| 7 | **Document storage** — local volume vs S3-compatible (MinIO) | Storage adapter interface; local volume in dev, S3-compatible in prod. Metadata + SHA-256 in DB, no public URLs, all downloads authorized through the app |
| 8 | **Bilingual DB content** — bilingual columns vs translations table | Bilingual columns for reference data; revisit for long documents |
| 9 | **Urdu typography** — Nastaliq vs Naskh for UI | Nastaliq headings + Naskh UI |
| 10 | **Hijri calendar display** | Gregorian primary, Hijri secondary/optional per institution setting |
| 11 | **TypeScript version** — 7.0.2 vs 5.9.3 | Pin 5.9.3 for milestone 1, revisit after scaffold |
| 12 | **Deployment target** — long-running Node server vs serverless | Long-running Node (persistent pool, file writes, background jobs). Rules out Edge runtime for DB code |
| 13 | **Docker** — install Docker vs native PostgreSQL | Install Docker + Compose, since it's in the stated stack. Needs `sudo` |
| 14 | **Package manager** | npm (already present) unless pnpm is preferred |
| 15 | **Money/numeric** — precision policy | `NUMERIC` only, never float. Exact scale per field (amounts vs profit-sharing ratios) to be agreed per schema |
| 16 | **Domain scope** — which modules come first | Needs client input. Nothing beyond tenancy/identity/access/workflow/audit/documents gets scaffolded until scoped |

**Compliance posture to enforce unless told otherwise:** the platform records and routes decisions; it does not generate Shariah rulings, and no seeded content claims regulatory approval. A visible disclaimer ships with the first UI.

---

## 7. Exact commands (for approval — not yet run)

**Stage 0 — repository**
```bash
cd /home/aliraza/Desktop/islamic-governance-os
git init -b main
# .gitignore must include .env*, node_modules, .next, coverage
```

**Stage 1 — Docker (requires sudo; alternative: native postgresql-16)**
```bash
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2
sudo usermod -aG docker "$USER"   # log out/in afterwards
```

**Stage 2 — Next.js scaffold** (directory is empty, so in-place is safe)
```bash
npx create-next-app@16.4.6 . \
  --typescript --tailwind --eslint --app --src-dir \
  --import-alias "@/*" --use-npm
```

**Stage 3 — dependencies**
```bash
npm install next-intl pg zod server-only \
  clsx tailwind-merge class-variance-authority lucide-react
npm install -D @types/pg typescript@5.9.3
npx shadcn@latest init
```

**Stage 4 — local database**
```bash
# .env created from .env.example; generated password, never committed
docker compose up -d postgres
npm run db:migrate -- --dry-run
```

**Stage 5 — verify**
```bash
npm run lint && npx tsc --noEmit && npm run build
```

---

## Scope of the first implementation step (after approval)

Scaffold only: project structure, env validation, DB pool + transaction helper, migration runner, locale routing with `en`/`ur`, RTL shell, one health endpoint, `docker-compose.yml`, `.env.example`, and ADRs 1–3. **No tables, no auth, no business modules.**

Approval is needed on decisions 1–16, plus confirmation on how Docker should be handled. Implementation then proceeds in that order, one reviewable step at a time.
