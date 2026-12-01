# ADR 0003 — Plain SQL migrations with an in-repo runner

- **Status:** Accepted
- **Date:** 2026-11-27

## Context

The project requires PostgreSQL schema changes to be reviewable as SQL, without
an ORM or an ORM migration tool. Migration history must be verifiable, and two
concurrent deploys must not race.

## Decision

Use sequential, hand-written SQL files and a small runner in
`scripts/db/migrate.mts`.

Conventions:

- `migrations/0001_description.up.sql` and `.down.sql`, four digits, increasing.
- Applied files are immutable. The runner stores a SHA-256 checksum and aborts
  if an applied file changes.
- Each migration and its ledger row commit in the same transaction.
- `-- migrate:no-transaction` opts a file out (for example
  `CREATE INDEX CONCURRENTLY`). Such a file cannot be atomic; this is documented
  at the point of use.
- `-- migrate:destructive` in a down file requires `--allow-destructive`.
- A session-level advisory lock serialises concurrent runners.
- The ledger (`public.schema_migrations`) is created by the runner, not by a
  migration, so a fresh database can bootstrap itself.
- Seed data is **not** a migration. Development seeds must be synthetic and live
  in a separate script that refuses to run in production.

Commands:

```bash
npm run db:migrate                 # apply pending migrations
npm run db:status                  # show applied/pending
npm run db:rollback                # roll back the latest migration
npm run db:migrate -- --dry-run    # print the plan without executing
```

## Consequences

- Schema history is plain SQL and can be reviewed without tool-specific
  knowledge.
- Destructive rollbacks are possible but require an explicit flag; production
  rollbacks should still be treated as incidents.
- Statements that cannot run in a transaction need care: the ledger insert
  happens after the statement, so a crash in between requires manual repair.
- No ORM or schema-diff tooling may be introduced without superseding this ADR.
