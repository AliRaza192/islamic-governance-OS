import "server-only";

import type { PoolClient } from "pg";

import { getPool } from "./pool";

/**
 * The tenant and actor for a unit of work. These values are set as
 * transaction-local PostgreSQL settings so row-level security policies can
 * read them via `current_setting('app.tenant_id', true)`.
 *
 * `SET LOCAL` scopes the values to the transaction, which prevents a pooled
 * connection from leaking one tenant's context into another request.
 */
export type TenantContext = {
  tenantId: string;
  userId?: string;
};

export async function withTransaction<T>(
  context: TenantContext,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();

  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)",
      [context.tenantId, context.userId ?? ""],
    );

    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
