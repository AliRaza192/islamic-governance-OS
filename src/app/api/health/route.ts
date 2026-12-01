import { connection } from "next/server";

import { getPool } from "@/db/pool";

/**
 * Liveness/readiness probe. It deliberately returns no configuration details,
 * versions, or error messages so it cannot be used for reconnaissance.
 */
export async function GET() {
  await connection();

  const startedAt = Date.now();

  try {
    await getPool().query("SELECT 1");

    return Response.json({
      status: "ok",
      checks: { database: "ok" },
      latencyMs: Date.now() - startedAt,
    });
  } catch {
    return Response.json(
      {
        status: "degraded",
        checks: { database: "unavailable" },
        latencyMs: Date.now() - startedAt,
      },
      { status: 503 },
    );
  }
}
