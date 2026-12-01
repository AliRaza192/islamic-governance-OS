import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Structural tests for `0003_auth_sessions`.
 *
 * These run without a database. This PR must not apply the migration or
 * execute SQL, so the suite asserts the reviewed SQL guarantees directly:
 * object shape, grants, RLS, and the exact single-use redemption statement.
 *
 * Behavioural verification against a real Postgres belongs to PR 4.
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

const rawUp = readFileSync(`${MIGRATIONS_DIR}/0003_auth_sessions.up.sql`, "utf8");
const rawDown = readFileSync(
  `${MIGRATIONS_DIR}/0003_auth_sessions.down.sql`,
  "utf8",
);

/** Strip SQL line comments so prose cannot satisfy or break an assertion. */
function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "");
}

const up = stripComments(rawUp).replace(/\s+/g, " ").trim();
const down = stripComments(rawDown).replace(/\s+/g, " ").trim();
const upOriginal = rawUp;

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("0003_auth_sessions — role safety", () => {
  it("never creates, alters, or drops a database role", () => {
    expect(up).not.toMatch(/\bCREATE ROLE\b/);
    expect(up).not.toMatch(/\bALTER ROLE\b/);
    expect(up).not.toMatch(/\bDROP ROLE\b/);
    expect(down).not.toMatch(/\bCREATE ROLE\b/);
    expect(down).not.toMatch(/\bALTER ROLE\b/);
    expect(down).not.toMatch(/\bDROP ROLE\b/);
  });

  it("does not create extensions; sha256() is a core function", () => {
    expect(up).not.toMatch(/\bCREATE EXTENSION\b/);
    expect(up).not.toMatch(/\bpgcrypto\b/);
  });

  it("grants nothing to app_runtime or PUBLIC", () => {
    expect(up).not.toMatch(/\bTO app_runtime\b/);
    expect(up).not.toMatch(/\bTO PUBLIC\b/);
  });

  it("adds app_users.email_verified_at", () => {
    expect(up).toContain(
      "ALTER TABLE app.app_users ADD COLUMN email_verified_at timestamptz;",
    );
  });
});

describe("0003_auth_sessions — auth tables", () => {
  it("creates user_credentials keyed 1:1 to app_users", () => {
    expect(up).toContain("CREATE TABLE app.user_credentials (");
    expect(up).toMatch(
      /user_id uuid PRIMARY KEY REFERENCES app\.app_users\(id\) ON DELETE CASCADE,/,
    );
    expect(up).toContain("password_hash text NOT NULL,");
    expect(up).toContain("password_updated_at timestamptz NOT NULL DEFAULT now(),");
    expect(up).toContain("last_login_at timestamptz,");
  });

  it("creates sessions with hashed token, expiry, revocation, and CSRF state", () => {
    expect(up).toContain("CREATE TABLE app.sessions (");
    expect(up).toContain("token_hash bytea NOT NULL UNIQUE,");
    expect(up).toContain("active_tenant_id uuid");
    expect(up).toContain("idle_expires_at timestamptz NOT NULL,");
    expect(up).toContain("absolute_expires_at timestamptz NOT NULL,");
    expect(up).toContain("revoked_at timestamptz,");
    expect(up).toContain("revoked_reason text,");
    expect(up).toContain("csrf_epoch integer NOT NULL DEFAULT 0,");
    expect(up).toContain("csrf_prev_hash bytea,");
    expect(up).toContain("csrf_prev_expires_at timestamptz,");
    expect(up).toMatch(/ip inet,\s*user_agent text,/);
  });

  it("enforces session lifetime and CSRF invariants in the schema", () => {
    expect(up).toContain("CHECK (csrf_epoch >= 0)");
    expect(up).toContain("CHECK (idle_expires_at <= absolute_expires_at)");
    expect(up).toContain(
      "CHECK ((csrf_prev_hash IS NULL) = (csrf_prev_expires_at IS NULL))",
    );
    expect(up).toMatch(
      /CHECK \(csrf_prev_expires_at IS NULL OR csrf_prev_expires_at <= absolute_expires_at\)/,
    );
  });

  it("creates auth_events with csrf_failure (C3) in the event constraint", () => {
    expect(up).toContain("CREATE TABLE app.auth_events (");
    for (const event of [
      "sign_in",
      "sign_out",
      "password_change",
      "password_reset_request",
      "password_reset_complete",
      "invite_accept",
      "tenant_switch",
      "csrf_failure",
    ]) {
      expect(up, event).toContain(`'${event}'`);
    }
    expect(up).toMatch(
      /CHECK \(outcome IN \('success', 'failure', 'blocked'\)\)/,
    );
  });

  it("creates auth_tokens with hash-only, purpose, expiry, and single-use columns", () => {
    expect(up).toContain("CREATE TABLE app.auth_tokens (");
    expect(up).toContain("purpose text NOT NULL,");
    expect(up).toContain("token_hash bytea NOT NULL UNIQUE,");
    expect(up).toContain("used_at timestamptz,");
    expect(up).toMatch(
      /CHECK \(purpose IN \('invite', 'password_reset'\)\)/,
    );
    expect(up).toContain("CHECK (expires_at > created_at)");
  });

  it("indexes session, event, and token lookup paths", () => {
    expect(up).toContain("CREATE INDEX sessions_user_id_idx");
    expect(up).toContain("CREATE INDEX sessions_active_tenant_id_idx");
    expect(up).toContain("CREATE INDEX sessions_idle_expires_at_idx");
    expect(up).toContain("CREATE INDEX sessions_absolute_expires_at_idx");
    expect(up).toContain("CREATE INDEX sessions_csrf_prev_expires_at_idx");
    expect(up).toContain("CREATE INDEX auth_events_identifier_hash_idx");
    expect(up).toContain("CREATE INDEX auth_events_ip_idx");
    expect(up).toContain("CREATE INDEX auth_events_user_id_idx");
    expect(up).toContain("CREATE INDEX auth_tokens_user_purpose_idx");
  });
});

describe("0003_auth_sessions — grants", () => {
  it("grants exactly the approved app_auth privileges", () => {
    expect(up).toContain("GRANT USAGE ON SCHEMA app TO app_auth;");
    expect(up).toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON app.sessions TO app_auth;",
    );
    expect(up).toContain(
      "GRANT SELECT, INSERT, UPDATE ON app.user_credentials TO app_auth;",
    );
    expect(up).toContain(
      "GRANT SELECT, INSERT ON app.auth_events TO app_auth;",
    );
    expect(up).toContain(
      "GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_auth;",
    );
  });

  it("gives app_auth no access to auth_tokens (issuance boundary)", () => {
    // No GRANT (or REVOKE, which would imply a prior grant) touches auth_tokens
    // for app_auth in the up migration.
    expect(up).not.toMatch(/(GRANT|REVOKE)[^;]*app\.auth_tokens[^;]*app_auth/);
    expect(up).not.toMatch(/ON app\.auth_tokens[^;]*TO app_auth/);
  });

  it("does not grant app_auth UPDATE on app_users or DELETE/UPDATE on auth_events", () => {
    expect(up).not.toMatch(/GRANT[^;]*UPDATE[^;]*ON app\.app_users[^;]*app_auth/);
    expect(up).not.toMatch(/GRANT[^;]*(DELETE|UPDATE)[^;]*ON app\.auth_events/);
  });
});

describe("0003_auth_sessions — row-level security", () => {
  it.each([
    "app.user_credentials",
    "app.sessions",
    "app.auth_events",
    "app.auth_tokens",
  ])("enables and forces RLS on %s", (table) => {
    expect(up).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
    expect(up).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
  });

  it.each([
    "user_credentials",
    "sessions",
    "auth_events",
    "auth_tokens",
  ])("has a migrator-all policy on %s", (table) => {
    expect(up).toContain(`CREATE POLICY ${table}_migrator_all`);
    expect(up).toMatch(
      new RegExp(
        `CREATE POLICY ${table}_migrator_all ON app\\.${table} FOR ALL TO app_migrator USING \\(true\\) WITH CHECK \\(true\\)`,
      ),
    );
  });

  it("gives app_auth full policies only on sessions and user_credentials", () => {
    expect(up).toMatch(
      /CREATE POLICY sessions_auth_all ON app\.sessions FOR ALL TO app_auth USING \(true\) WITH CHECK \(true\)/,
    );
    expect(up).toMatch(
      /CREATE POLICY user_credentials_auth_all ON app\.user_credentials FOR ALL TO app_auth USING \(true\) WITH CHECK \(true\)/,
    );
  });

  it("makes auth_events append-only for app_auth", () => {
    expect(up).toMatch(
      /CREATE POLICY auth_events_auth_select ON app\.auth_events FOR SELECT TO app_auth USING \(true\)/,
    );
    expect(up).toMatch(
      /CREATE POLICY auth_events_auth_insert ON app\.auth_events FOR INSERT TO app_auth WITH CHECK \(true\)/,
    );
    expect(up).not.toMatch(
      /CREATE POLICY auth_events_[a-z_]* ON app\.auth_events FOR (ALL|UPDATE|DELETE|TRUNCATE)[^;]*app_auth/,
    );
  });

  it("adds no app_auth policy on auth_tokens", () => {
    expect(up).not.toMatch(/CREATE POLICY [a-z_]+ ON app\.auth_tokens[^;]*app_auth/);
  });

  it("adds role-scoped SELECT policies for identity bootstrap", () => {
    expect(up).toMatch(
      /CREATE POLICY app_users_auth_select ON app\.app_users FOR SELECT TO app_auth USING \(true\)/,
    );
    expect(up).toMatch(
      /CREATE POLICY tenants_auth_select ON app\.tenants FOR SELECT TO app_auth USING \(true\)/,
    );
    expect(up).toMatch(
      /CREATE POLICY tenant_memberships_auth_select ON app\.tenant_memberships FOR SELECT TO app_auth USING \(true\)/,
    );
  });

  it("gives app_auth no identity-table write policy", () => {
    expect(up).not.toMatch(
      /CREATE POLICY [a-z_]+ ON app\.(app_users|tenants|tenant_memberships) FOR (ALL|INSERT|UPDATE|DELETE)[^;]*app_auth/,
    );
  });
});

describe("0003_auth_sessions — token redemption (C2)", () => {
  it("is a SECURITY DEFINER function owned by app_migrator", () => {
    expect(up).toContain(
      "CREATE FUNCTION app.redeem_auth_token(p_purpose text, p_token text) RETURNS TABLE (user_id uuid, purpose text) LANGUAGE plpgsql SECURITY DEFINER",
    );
    expect(up).toContain("SET search_path = pg_catalog, app");
    expect(up).toContain("SET row_security = on");
    expect(up).toContain(
      "ALTER FUNCTION app.redeem_auth_token(text, text) OWNER TO app_migrator;",
    );
  });

  it("takes no user identifier from the caller", () => {
    expect(up).not.toMatch(/p_user_id|p_user /);
    expect(up).not.toContain("p_user uuid");
  });

  it("bounds input and accepts only known purposes", () => {
    expect(up).toContain(
      "IF p_purpose IS NULL OR p_purpose NOT IN ('invite', 'password_reset') OR p_token IS NULL OR length(p_token) NOT BETWEEN 32 AND 256 THEN",
    );
  });

  it("derives user_id from the redeemed row and never from input", () => {
    expect(up).toContain("RETURNING t.user_id INTO v_user");
    expect(up).toContain("WHERE id = v_user");
    expect(up).toContain("RETURN QUERY SELECT v_user, p_purpose;");
  });

  it("consumes the token in one atomic update (concurrent redemption boundary)", () => {
    expect(occurrences(up, "UPDATE app.auth_tokens")).toBe(1);
    expect(up).toMatch(
      /UPDATE app\.auth_tokens AS t SET used_at = clock_timestamp\(\) WHERE t\.token_hash = v_hash/,
    );
    // The single-use guard and expiry check live in the same statement as the
    // write, so row locking lets exactly one concurrent caller win.
    expect(up).toContain("AND t.used_at IS NULL");
    expect(up).toContain("AND t.expires_at > clock_timestamp()");
    // No read-then-write lookup of the token row.
    expect(up).not.toMatch(/SELECT[^;]*FROM app\.auth_tokens/);
  });

  it("rejects reuse, wrong purpose, and expired tokens with one generic outcome", () => {
    expect(up).toContain("AND t.purpose = p_purpose");
    expect(up).toContain("AND t.used_at IS NULL");
    expect(up).toContain("AND t.expires_at > clock_timestamp()");
    expect(up).toContain("IF v_user IS NULL THEN RETURN;");
  });

  it("verifies email idempotently without a direct app_auth write", () => {
    expect(up).toMatch(
      /UPDATE app\.app_users SET email_verified_at = COALESCE\(email_verified_at, clock_timestamp\(\)\) WHERE id = v_user/,
    );
  });

  it("is executable by app_auth only", () => {
    expect(up).toContain(
      "REVOKE ALL ON FUNCTION app.redeem_auth_token(text, text) FROM PUBLIC;",
    );
    expect(up).toContain(
      "GRANT EXECUTE ON FUNCTION app.redeem_auth_token(text, text) TO app_auth;",
    );
    expect(up).toContain(
      "GRANT EXECUTE ON FUNCTION app.current_tenant_is_authorized() TO app_auth;",
    );
  });
});

describe("0003_auth_sessions — down migration", () => {
  it("is marked destructive", () => {
    expect(rawDown).toMatch(/^\s*--\s*migrate:destructive\b/m);
  });

  it("drops the function and the tables in dependency order", () => {
    const functionIndex = down.indexOf(
      "DROP FUNCTION IF EXISTS app.redeem_auth_token(text, text);",
    );
    const tokensIndex = down.indexOf("DROP TABLE IF EXISTS app.auth_tokens;");
    const eventsIndex = down.indexOf("DROP TABLE IF EXISTS app.auth_events;");
    const sessionsIndex = down.indexOf("DROP TABLE IF EXISTS app.sessions;");
    const credentialsIndex = down.indexOf(
      "DROP TABLE IF EXISTS app.user_credentials;",
    );

    expect(functionIndex).toBeGreaterThan(-1);
    expect(tokensIndex).toBeGreaterThan(functionIndex);
    expect(eventsIndex).toBeGreaterThan(tokensIndex);
    expect(sessionsIndex).toBeGreaterThan(eventsIndex);
    expect(credentialsIndex).toBeGreaterThan(sessionsIndex);
  });

  it("revokes the helper EXECUTE grant added by the up migration (C1)", () => {
    const revokeIndex = down.indexOf(
      "REVOKE EXECUTE ON FUNCTION app.current_tenant_is_authorized() FROM app_auth;",
    );
    const firstDropIndex = down.indexOf("DROP TABLE IF EXISTS app.auth_tokens;");

    expect(revokeIndex).toBeGreaterThan(-1);
    expect(firstDropIndex).toBeGreaterThan(-1);
    // The grant is on a 0002 object, so it must be revoked before this
    // migration's own objects are dropped.
    expect(revokeIndex).toBeLessThan(firstDropIndex);
  });

  it("drops the column and the app_auth identity policies", () => {
    expect(down).toContain(
      "ALTER TABLE app.app_users DROP COLUMN IF EXISTS email_verified_at;",
    );
    for (const policy of [
      "tenant_memberships_auth_select",
      "tenants_auth_select",
      "app_users_auth_select",
    ]) {
      expect(down, policy).toContain(`DROP POLICY IF EXISTS ${policy}`);
    }
  });

  it("revokes the app_auth grants", () => {
    expect(down).toContain("REVOKE ALL ON app.sessions FROM app_auth;");
    expect(down).toContain("REVOKE ALL ON app.user_credentials FROM app_auth;");
    expect(down).toContain("REVOKE ALL ON app.auth_events FROM app_auth;");
    expect(down).toContain("REVOKE USAGE ON SCHEMA app FROM app_auth;");
  });

  it("uses no CASCADE and does not touch app_runtime", () => {
    expect(down).not.toMatch(/\bCASCADE\b/);
    expect(down).not.toMatch(/\bapp_runtime\b/);
  });

  it("keeps the up migration free of no-transaction directives", () => {
    expect(upOriginal).not.toMatch(/^\s*--\s*migrate:no-transaction\b/m);
  });
});
