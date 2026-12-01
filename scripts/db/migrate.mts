/**
 * Plain SQL migration runner.
 *
 * Conventions:
 *   migrations/0001_description.up.sql
 *   migrations/0001_description.down.sql
 *
 * - Versions are four-digit and strictly increasing.
 * - Each migration runs in its own transaction, together with its ledger row.
 * - A file whose first line is `-- migrate:no-transaction` runs outside a
 *   transaction (for statements such as CREATE INDEX CONCURRENTLY).
 * - A down file containing `-- migrate:destructive` requires
 *   `--allow-destructive`.
 * - Applied checksums are verified on every run; edited migrations abort the
 *   run instead of silently drifting.
 *
 * Usage:
 *   node --env-file-if-exists=.env.local scripts/db/migrate.ts [up]
 *   node ... scripts/db/migrate.ts status
 *   node ... scripts/db/migrate.ts down [--allow-destructive]
 *   node ... scripts/db/migrate.ts up --dry-run [--to 0002]
 */

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import pg from "pg";
import type { Client } from "pg";

const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../migrations",
);

/** Stable key so concurrent deploys serialize on the same advisory lock. */
const ADVISORY_LOCK_KEY = 720_261_127;

const UP_FILE = /^(\d{4})_([a-z0-9_]+)\.up\.sql$/;
const DOWN_FILE = /^(\d{4})_([a-z0-9_]+)\.down\.sql$/;
const NO_TRANSACTION = /^\s*--\s*migrate:no-transaction\b/m;
const DESTRUCTIVE = /^\s*--\s*migrate:destructive\b/m;

type Migration = {
  version: number;
  name: string;
  checksum: string;
  upSql: string;
  downSql: string | null;
  downIsDestructive: boolean;
};

type Command = "up" | "down" | "status";

function sha256(content: string): string {
  return createHash("sha256").update(content.replace(/\r\n/g, "\n")).digest("hex");
}

async function loadMigrations(): Promise<Migration[]> {
  const entries = await readdir(MIGRATIONS_DIR, { withFileTypes: true });
  const names = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);

  const upFiles = names.filter((name) => UP_FILE.test(name)).sort();
  const downFiles = new Set(names.filter((name) => DOWN_FILE.test(name)));

  const migrations: Migration[] = [];
  const seen = new Set<number>();

  for (const fileName of upFiles) {
    const match = UP_FILE.exec(fileName);
    if (!match) continue;

    const version = Number(match[1]);
    const name = match[2];

    if (seen.has(version)) {
      throw new Error(`Duplicate migration version ${match[1]} (${fileName})`);
    }
    seen.add(version);

    const upSql = await readFile(path.join(MIGRATIONS_DIR, fileName), "utf8");
    const downFileName = `${match[1]}_${name}.down.sql`;
    const hasDown = downFiles.has(downFileName);
    const downSql = hasDown
      ? await readFile(path.join(MIGRATIONS_DIR, downFileName), "utf8")
      : null;

    migrations.push({
      version,
      name,
      checksum: sha256(upSql),
      upSql,
      downSql,
      downIsDestructive: downSql !== null && DESTRUCTIVE.test(downSql),
    });
  }

  for (let index = 1; index < migrations.length; index += 1) {
    if (migrations[index].version <= migrations[index - 1].version) {
      throw new Error(
        `Migration versions are not strictly increasing: ${migrations[index - 1].version} then ${migrations[index].version}`,
      );
    }
  }

  return migrations;
}

async function ensureLedger(client: Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version      integer PRIMARY KEY,
      name         text NOT NULL,
      checksum     text NOT NULL,
      applied_at   timestamptz NOT NULL DEFAULT now(),
      applied_by   text NOT NULL,
      execution_ms integer NOT NULL
    )
  `);
}

async function getApplied(
  client: Client,
): Promise<Map<number, { name: string; checksum: string }>> {
  const result = await client.query<{
    version: number;
    name: string;
    checksum: string;
  }>("SELECT version, name, checksum FROM public.schema_migrations ORDER BY version");

  return new Map(
    result.rows.map((row) => [
      row.version,
      { name: row.name, checksum: row.checksum },
    ]),
  );
}

function verifyChecksums(
  migrations: Migration[],
  applied: Map<number, { name: string; checksum: string }>,
): void {
  const byVersion = new Map(migrations.map((migration) => [migration.version, migration]));
  const problems: string[] = [];

  for (const [version, record] of applied) {
    const migration = byVersion.get(version);

    if (!migration) {
      problems.push(
        `version ${version} is recorded as applied but no migration file exists`,
      );
      continue;
    }

    if (migration.checksum !== record.checksum) {
      problems.push(
        `version ${version} (${migration.name}) changed after it was applied`,
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Migration history does not match the files on disk:\n  - ${problems.join(
        "\n  - ",
      )}\nNever edit an applied migration; add a new one instead.`,
    );
  }
}

async function applyMigration(
  client: Client,
  migration: Migration,
  dryRun: boolean,
): Promise<void> {
  const noTransaction = NO_TRANSACTION.test(migration.upSql);

  console.log(
    `${dryRun ? "[dry-run] " : ""}apply ${String(migration.version).padStart(4, "0")}_${migration.name}${noTransaction ? " (no transaction)" : ""}`,
  );

  if (dryRun) return;

  const startedAt = Date.now();

  if (!noTransaction) {
    await client.query("BEGIN");
  }

  try {
    await client.query(migration.upSql);

    await client.query(
      `INSERT INTO public.schema_migrations
         (version, name, checksum, applied_by, execution_ms)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        migration.version,
        migration.name,
        migration.checksum,
        process.env.USER ?? "unknown",
        Date.now() - startedAt,
      ],
    );

    if (!noTransaction) {
      await client.query("COMMIT");
    }
  } catch (error) {
    if (!noTransaction) {
      await client.query("ROLLBACK");
    }
    throw error;
  }
}

async function rollbackMigration(
  client: Client,
  migration: Migration,
  dryRun: boolean,
): Promise<void> {
  if (!migration.downSql) {
    throw new Error(
      `Migration ${migration.version}_${migration.name} has no down file and cannot be rolled back`,
    );
  }

  const noTransaction = NO_TRANSACTION.test(migration.downSql);

  console.log(
    `${dryRun ? "[dry-run] " : ""}rollback ${String(migration.version).padStart(4, "0")}_${migration.name}${noTransaction ? " (no transaction)" : ""}`,
  );

  if (dryRun) return;

  if (!noTransaction) {
    await client.query("BEGIN");
  }

  try {
    await client.query(migration.downSql);
    await client.query("DELETE FROM public.schema_migrations WHERE version = $1", [
      migration.version,
    ]);

    if (!noTransaction) {
      await client.query("COMMIT");
    }
  } catch (error) {
    if (!noTransaction) {
      await client.query("ROLLBACK");
    }
    throw error;
  }
}

function parseArgs(argv: string[]) {
  const command = (["up", "down", "status"].includes(argv[0] ?? "")
    ? argv[0]
    : "up") as Command;

  const toIndex = argv.indexOf("--to");
  const to = toIndex >= 0 ? Number(argv[toIndex + 1]) : undefined;

  if (toIndex >= 0 && (!Number.isInteger(to) || (to as number) <= 0)) {
    throw new Error("--to requires a positive migration version");
  }

  return {
    command,
    dryRun: argv.includes("--dry-run"),
    allowDestructive: argv.includes("--allow-destructive"),
    to,
  };
}

async function main(): Promise<void> {
  const { command, dryRun, allowDestructive, to } = parseArgs(
    process.argv.slice(2),
  );

  const migrations = await loadMigrations();
  const connectionString = process.env.MIGRATION_DATABASE_URL;

  if (!connectionString) {
    throw new Error(
      "MIGRATION_DATABASE_URL is required. It must use the app_migrator role, not app_runtime.",
    );
  }

  const client = new pg.Client({
    connectionString,
    application_name: "igos-migrator",
  });

  await client.connect();

  try {
    await client.query("SELECT pg_advisory_lock($1)", [ADVISORY_LOCK_KEY]);
    await ensureLedger(client);

    const applied = await getApplied(client);
    verifyChecksums(migrations, applied);

    const pending = migrations.filter(
      (migration) =>
        !applied.has(migration.version) &&
        (to === undefined || migration.version <= to),
    );

    if (command === "status") {
      console.log(`Applied: ${applied.size}`);
      for (const migration of migrations) {
        const state = applied.has(migration.version) ? "applied" : "pending";
        console.log(
          `  ${String(migration.version).padStart(4, "0")}_${migration.name}  ${state}`,
        );
      }
      return;
    }

    if (command === "down") {
      const appliedMigrations = migrations
        .filter((migration) => applied.has(migration.version))
        .sort((a, b) => b.version - a.version);

      const latest = appliedMigrations[0];

      if (!latest) {
        console.log("Nothing to roll back.");
        return;
      }

      if (latest.downIsDestructive && !allowDestructive) {
        throw new Error(
          `Rollback of ${latest.version}_${latest.name} is marked destructive. Re-run with --allow-destructive if this is intentional.`,
        );
      }

      await rollbackMigration(client, latest, dryRun);
      return;
    }

    if (pending.length === 0) {
      console.log("Database is up to date.");
      return;
    }

    for (const migration of pending) {
      await applyMigration(client, migration, dryRun);
    }

    if (!dryRun) {
      console.log(`Applied ${pending.length} migration(s).`);
    }
  } finally {
    await client
      .query("SELECT pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY])
      .catch(() => undefined);
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(
    `Migration failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
