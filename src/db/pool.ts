import "server-only";

import { Pool, type PoolConfig } from "pg";

import { getEnv } from "./env";

/**
 * A single pool per process. In development the pool is cached on `globalThis`
 * so that hot reloads do not leak connections.
 */
const globalForDb = globalThis as unknown as {
  __islamicGovernancePool?: Pool;
};

export function getPool(): Pool {
  if (globalForDb.__islamicGovernancePool) {
    return globalForDb.__islamicGovernancePool;
  }

  const env = getEnv();

  const config: PoolConfig = {
    connectionString: env.DATABASE_URL,
    application_name: "islamic-governance-os",
    max: env.DB_POOL_MAX,
    idleTimeoutMillis: env.DB_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: env.DB_CONNECT_TIMEOUT_MS,
    statement_timeout: env.DB_STATEMENT_TIMEOUT_MS,
    query_timeout: env.DB_STATEMENT_TIMEOUT_MS,
    allowExitOnIdle: false,
    ...(env.DB_SSL ? { ssl: { rejectUnauthorized: true } } : {}),
  };

  const pool = new Pool(config);

  // An idle client error must never crash the process; the pool discards the
  // broken client and the next query checks out a fresh one.
  pool.on("error", (error) => {
    console.error("[db] idle client error:", error.message);
  });

  globalForDb.__islamicGovernancePool = pool;
  return pool;
}

export async function closePool(): Promise<void> {
  const pool = globalForDb.__islamicGovernancePool;
  if (!pool) {
    return;
  }
  globalForDb.__islamicGovernancePool = undefined;
  await pool.end();
}
