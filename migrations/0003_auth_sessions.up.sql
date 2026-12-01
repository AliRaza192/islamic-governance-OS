-- 0003_auth_sessions
-- Authentication and session state on top of the 0002 identity tables.
--
-- Prerequisite: the app_auth role must already exist (administrator action,
-- see docs/runbooks/app-auth-role.md). This migration grants privileges to it
-- and never creates or alters a role.
--
-- Privilege boundary:
--   app_auth    - DML on auth tables, SELECT on identity tables, EXECUTE on
--                 app.redeem_auth_token() and app.current_tenant_is_authorized()
--   app_runtime - unchanged; no auth-table grant and no auth-table policy
--   PUBLIC      - nothing
--
-- Design: docs/design/milestone-2-auth-session-architecture-v4.md §3.2
-- (corrections C1–C3 applied).

-- ---------------------------------------------------------------------------
-- 1. Email verification marker
--    Written only by app.redeem_auth_token(); app_auth has no UPDATE privilege
--    on app.app_users and no UPDATE policy for that table.
-- ---------------------------------------------------------------------------

ALTER TABLE app.app_users ADD COLUMN email_verified_at timestamptz;

-- ---------------------------------------------------------------------------
-- 2. Tables
-- ---------------------------------------------------------------------------

CREATE TABLE app.user_credentials (
  user_id             uuid        PRIMARY KEY
                      REFERENCES app.app_users(id) ON DELETE CASCADE,
  password_hash       text        NOT NULL,
  password_updated_at timestamptz NOT NULL DEFAULT now(),
  last_login_at       timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.sessions (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid        NOT NULL
                      REFERENCES app.app_users(id) ON DELETE CASCADE,
  token_hash          bytea       NOT NULL UNIQUE,
  active_tenant_id    uuid
                      REFERENCES app.tenants(id) ON DELETE RESTRICT,
  created_at          timestamptz NOT NULL DEFAULT now(),
  last_seen_at        timestamptz NOT NULL DEFAULT now(),
  idle_expires_at     timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at          timestamptz,
  revoked_reason      text,
  csrf_epoch          integer     NOT NULL DEFAULT 0,
  csrf_prev_hash      bytea,
  csrf_prev_expires_at timestamptz,
  ip                  inet,
  user_agent          text,

  CONSTRAINT sessions_csrf_epoch_non_negative
    CHECK (csrf_epoch >= 0),
  CONSTRAINT sessions_idle_within_absolute
    CHECK (idle_expires_at <= absolute_expires_at),
  CONSTRAINT sessions_csrf_prev_pair
    CHECK ((csrf_prev_hash IS NULL) = (csrf_prev_expires_at IS NULL)),
  CONSTRAINT sessions_csrf_prev_within_absolute
    CHECK (csrf_prev_expires_at IS NULL
           OR csrf_prev_expires_at <= absolute_expires_at)
);

CREATE TABLE app.auth_events (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  event           text        NOT NULL,
  outcome         text        NOT NULL,
  reason_code     text,
  identifier_hash bytea,
  user_id         uuid        REFERENCES app.app_users(id) ON DELETE SET NULL,
  ip              inet,
  user_agent      text,

  CONSTRAINT auth_events_event_known
    CHECK (event IN
      ('sign_in', 'sign_out', 'password_change', 'password_reset_request',
       'password_reset_complete', 'invite_accept', 'tenant_switch',
       'csrf_failure')),
  CONSTRAINT auth_events_outcome_known
    CHECK (outcome IN ('success', 'failure', 'blocked'))
);

CREATE TABLE app.auth_tokens (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid        NOT NULL
             REFERENCES app.app_users(id) ON DELETE CASCADE,
  purpose    text        NOT NULL,
  token_hash bytea       NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_by uuid        REFERENCES app.app_users(id) ON DELETE SET NULL,

  CONSTRAINT auth_tokens_purpose_known
    CHECK (purpose IN ('invite', 'password_reset')),
  CONSTRAINT auth_tokens_expires_after_created
    CHECK (expires_at > created_at)
);

-- ---------------------------------------------------------------------------
-- 3. Indexes
-- ---------------------------------------------------------------------------

CREATE INDEX sessions_user_id_idx
  ON app.sessions (user_id);

CREATE INDEX sessions_active_tenant_id_idx
  ON app.sessions (active_tenant_id);

CREATE INDEX sessions_idle_expires_at_idx
  ON app.sessions (idle_expires_at);

CREATE INDEX sessions_absolute_expires_at_idx
  ON app.sessions (absolute_expires_at);

CREATE INDEX sessions_csrf_prev_expires_at_idx
  ON app.sessions (csrf_prev_expires_at)
  WHERE csrf_prev_hash IS NOT NULL;

CREATE INDEX auth_events_identifier_hash_idx
  ON app.auth_events (identifier_hash, occurred_at DESC);

CREATE INDEX auth_events_ip_idx
  ON app.auth_events (ip, occurred_at DESC);

CREATE INDEX auth_events_user_id_idx
  ON app.auth_events (user_id, occurred_at DESC);

CREATE INDEX auth_tokens_user_purpose_idx
  ON app.auth_tokens (user_id, purpose);

-- ---------------------------------------------------------------------------
-- 4. Token redemption (C2)
--    Email verification is written only here. There is no user_id parameter:
--    the target user comes from the redeemed token row, and the raw token is
--    consumed atomically so a token can be used exactly once.
-- ---------------------------------------------------------------------------

CREATE FUNCTION app.redeem_auth_token(p_purpose text, p_token text)
RETURNS TABLE (user_id uuid, purpose text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
SET row_security = on
AS $$
DECLARE
  v_hash bytea := sha256(convert_to(p_token, 'UTF8'));
  v_user uuid;
BEGIN
  -- Bound the input, accept only known purposes, and do not trim the token.
  IF p_purpose IS NULL OR p_purpose NOT IN ('invite', 'password_reset')
     OR p_token IS NULL OR length(p_token) NOT BETWEEN 32 AND 256 THEN
    RETURN;
  END IF;

  -- Single use: the row lock serialises concurrent attempts, so only one
  -- caller can move used_at from NULL. Expiry uses database time.
  UPDATE app.auth_tokens AS t
     SET used_at = clock_timestamp()
   WHERE t.token_hash = v_hash
     AND t.purpose = p_purpose
     AND t.used_at IS NULL
     AND t.expires_at > clock_timestamp()
  RETURNING t.user_id INTO v_user;

  IF v_user IS NULL THEN
    RETURN;  -- missing, wrong purpose, used, or expired: one generic outcome
  END IF;

  -- user_id comes only from the redeemed row; never from the caller.
  UPDATE app.app_users
     SET email_verified_at = COALESCE(email_verified_at, clock_timestamp())
   WHERE id = v_user;

  RETURN QUERY SELECT v_user, p_purpose;
END;
$$;

-- The owner's *_migrator_all policy satisfies FORCE RLS for both updates, and
-- the app_users audit trigger runs with the definer's privileges.
ALTER FUNCTION app.redeem_auth_token(text, text) OWNER TO app_migrator;

-- ---------------------------------------------------------------------------
-- 5. Function privileges
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION app.redeem_auth_token(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.redeem_auth_token(text, text) TO app_auth;

GRANT EXECUTE ON FUNCTION app.current_tenant_is_authorized() TO app_auth;

-- ---------------------------------------------------------------------------
-- 6. Row-level security
--    app_auth policies are role-scoped, not tenant-scoped: session bootstrap
--    happens before any trusted tenant/user context exists. The protections
--    are the dedicated role, exact token-hash lookup, least-privilege grants,
--    and the absence of an enumeration endpoint.
-- ---------------------------------------------------------------------------

ALTER TABLE app.user_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.user_credentials FORCE ROW LEVEL SECURITY;

CREATE POLICY user_credentials_migrator_all
  ON app.user_credentials FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY user_credentials_auth_all
  ON app.user_credentials FOR ALL TO app_auth
  USING (true) WITH CHECK (true);

ALTER TABLE app.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.sessions FORCE ROW LEVEL SECURITY;

CREATE POLICY sessions_migrator_all
  ON app.sessions FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY sessions_auth_all
  ON app.sessions FOR ALL TO app_auth
  USING (true) WITH CHECK (true);

ALTER TABLE app.auth_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.auth_events FORCE ROW LEVEL SECURITY;

CREATE POLICY auth_events_migrator_all
  ON app.auth_events FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

-- Append-only for app_auth: SELECT and INSERT policies only. No UPDATE,
-- DELETE, or TRUNCATE policy and no such table grant.
CREATE POLICY auth_events_auth_select
  ON app.auth_events FOR SELECT TO app_auth
  USING (true);

CREATE POLICY auth_events_auth_insert
  ON app.auth_events FOR INSERT TO app_auth
  WITH CHECK (true);

-- auth_tokens is not reachable by app_auth at all: no grant, no policy.
-- RLS is still enabled and forced so only the migrator owner can read it.
ALTER TABLE app.auth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.auth_tokens FORCE ROW LEVEL SECURITY;

CREATE POLICY auth_tokens_migrator_all
  ON app.auth_tokens FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

-- Identity reads for bootstrap and three-way gate validation.
CREATE POLICY app_users_auth_select
  ON app.app_users FOR SELECT TO app_auth
  USING (true);

CREATE POLICY tenants_auth_select
  ON app.tenants FOR SELECT TO app_auth
  USING (true);

CREATE POLICY tenant_memberships_auth_select
  ON app.tenant_memberships FOR SELECT TO app_auth
  USING (true);

-- ---------------------------------------------------------------------------
-- 7. Privileges
--    app_runtime receives nothing here; its 0002 read-only boundary stands.
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO app_auth;

GRANT SELECT, INSERT, UPDATE, DELETE ON app.sessions TO app_auth;
GRANT SELECT, INSERT, UPDATE ON app.user_credentials TO app_auth;
GRANT SELECT, INSERT ON app.auth_events TO app_auth;
GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_auth;

-- Deliberately absent: any privilege on app.auth_tokens (no SELECT, INSERT,
-- UPDATE, DELETE, TRUNCATE), UPDATE on app.app_users, and DELETE on
-- app.auth_events.

-- ---------------------------------------------------------------------------
-- 8. Documentation
-- ---------------------------------------------------------------------------

COMMENT ON TABLE app.user_credentials IS
  '1:1 credential record. Argon2id PHC hash only; no plaintext password. Writable by app_auth.';
COMMENT ON TABLE app.sessions IS
  'Opaque server-side sessions. Only the SHA-256 token hash is stored. Bootstrap is app_auth-only.';
COMMENT ON TABLE app.auth_events IS
  'Append-only authentication events for rate limiting and audit. app_auth may SELECT and INSERT only.';
COMMENT ON TABLE app.auth_tokens IS
  'Invite and password-reset tokens (hash only). app_auth has no access; redemption goes through app.redeem_auth_token().';

COMMENT ON COLUMN app.app_users.email_verified_at IS
  'Set only by app.redeem_auth_token() after a valid invite or password-reset token is redeemed.';

COMMENT ON COLUMN app.sessions.token_hash IS
  'SHA-256 of the opaque session token. The raw token is never stored.';
COMMENT ON COLUMN app.sessions.csrf_epoch IS
  'Incremented on security rotation. Tokens from an older epoch are rejected immediately.';
COMMENT ON COLUMN app.sessions.csrf_prev_hash IS
  'SHA-256 of the immediately previous CSRF token, for the bounded multi-tab overlap only.';
COMMENT ON COLUMN app.sessions.csrf_prev_expires_at IS
  'Expiry of the previous CSRF token. Never beyond absolute_expires_at.';

COMMENT ON FUNCTION app.redeem_auth_token(text, text) IS
  'Single-use redemption of an invite or password-reset token. Derives user_id internally and verifies email. Executable by app_auth only.';
