# Islamic Governance OS

A Pakistan-first Shariah governance and compliance workflow platform for Islamic
banking institutions. It is designed to sit alongside an existing core banking
system, not to replace it.

> **Status: foundation scaffold.** This repository currently contains project
> structure, bilingual routing, the database connection layer, a plain SQL
> migration runner, and local infrastructure. Authentication, business tables,
> approval workflows, and document management are **not** implemented yet.

## Stack

- Next.js 16 (App Router) and React 19
- TypeScript 5.9 in strict mode
- PostgreSQL 17 (local via Docker Compose)
- Tailwind CSS v4 and shadcn/ui
- `next-intl` for Urdu/English routing and RTL/LTR
- `pg` with hand-written SQL — no ORM and no ORM migrations
- Vitest for unit tests

## Prerequisites

- Node.js 24 or newer (developed on Node 26)
- npm 11 or newer
- Docker Engine with Docker Compose v2

## Quick start

```bash
npm install

# 1. Create local configuration (never commit it)
cp .env.example .env.local
# Replace every "change-me" value. Generate passwords with:
#   openssl rand -hex 24

# 2. Start PostgreSQL (first run creates the two database roles)
npm run db:up

# 3. Apply migrations
npm run db:migrate

# 4. Run the app
npm run dev
```

- English: <http://localhost:3000/en>
- Urdu: <http://localhost:3000/ur>
- Health: <http://localhost:3000/api/health>

The database port is bound to `127.0.0.1` only.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Production build |
| `npm run lint` | ESLint |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Unit tests |
| `npm run db:up` / `db:down` | Start/stop local PostgreSQL |
| `npm run db:logs` | Follow PostgreSQL logs |
| `npm run db:migrate` | Apply pending migrations |
| `npm run db:status` | Show applied and pending migrations |
| `npm run db:rollback` | Roll back the latest migration |

## Database access

Two roles are provisioned by `docker/postgres/init/01-roles.sh`:

- `app_migrator` — owns the schema and runs DDL. Used only by the migration
  runner through `MIGRATION_DATABASE_URL`.
- `app_runtime` — DML only, no DDL, `NOBYPASSRLS`. Used by the application
  through `DATABASE_URL`.

The split is what makes row-level security meaningful. Do not point the
application at the migrator role.

Tenant isolation is designed as two layers: explicit `tenant_id` predicates in
every query and RLS policies as defense-in-depth. See
`docs/adr/0001-multi-tenancy.md`.

## Migrations

Add a pair of files:

```
migrations/0002_create_example.up.sql
migrations/0002_create_example.down.sql
```

Then run `npm run db:migrate`. Applied files are checksum-verified and must never
be edited; add a new migration instead. See
`docs/adr/0003-plain-sql-migrations.md` for the full set of conventions.

No business tables exist yet. The first schema change must include its RLS
policy and tenant-isolation test.

## Internationalization

- Locales: `en` (LTR) and `ur` (RTL), always prefixed in the URL.
- Direction is set once on `<html dir>` by `src/app/[locale]/layout.tsx`.
- UI strings live in `messages/{en,ur}/<namespace>.json`.
- Use logical Tailwind utilities (`ms/me`, `ps/pe`, `start/end`) — never physical
  left/right utilities.
- `npm test` fails if the English and Urdu key sets diverge.

See `docs/adr/0004-i18n-and-direction.md`.

## Project structure

```
src/
├── app/[locale]/          # localized pages and layout (html lang/dir)
├── app/api/health/        # unauthenticated liveness probe
├── components/ui/         # shadcn primitives
├── db/                    # pool, environment validation, transactions
├── i18n/                  # routing, request config, navigation
├── lib/                   # cross-cutting helpers
├── modules/               # bounded contexts (added per approved scope)
└── proxy.ts               # locale negotiation only
migrations/                # plain SQL, sequential
scripts/db/migrate.mts     # migration runner
docs/adr/                  # architecture decisions
```

Modules follow `domain → application → infrastructure → ui`. A module may import
another module's domain/application exports, never its infrastructure or SQL.

## Security notes

- Secrets live only in `.env.local`, which is git-ignored. `.env.example`
  contains placeholders.
- The health endpoint returns no versions, configuration, or error details.
- Development must use synthetic data only. Never load real banking or customer
  data.
- The platform records and routes governance decisions. It does not issue
  Shariah rulings and makes no regulatory-approval claim.

## Not implemented (intentionally)

Authentication, sessions, RBAC, tenant tables, maker-checker workflows, audit
logs, document storage, and seed data. These require approved business scope and
separate reviewable changes.
