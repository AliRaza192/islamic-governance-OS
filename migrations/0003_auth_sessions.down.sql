-- 0003_auth_sessions (down)
-- migrate:destructive
--
-- Removes the authentication schema and restores the app_users shape from
-- 0002. Role removal (app_auth itself) is a separate administrator action;
-- this migration never drops or alters a role.
--
-- No CASCADE: if a later object still depends on these tables, the rollback
-- must fail rather than silently delete authentication or identity data.

-- 1. Function and its grants, plus the helper grant this migration added on a
--    0002 object. Both revokes must run while the function still exists.
REVOKE EXECUTE ON FUNCTION app.redeem_auth_token(text, text) FROM app_auth;
REVOKE EXECUTE ON FUNCTION app.current_tenant_is_authorized() FROM app_auth;
DROP FUNCTION IF EXISTS app.redeem_auth_token(text, text);

-- 2. app_auth policies added by 0003 on identity tables.
DROP POLICY IF EXISTS tenant_memberships_auth_select ON app.tenant_memberships;
DROP POLICY IF EXISTS tenants_auth_select ON app.tenants;
DROP POLICY IF EXISTS app_users_auth_select ON app.app_users;

-- 3. app_auth table and schema grants.
REVOKE ALL ON app.sessions FROM app_auth;
REVOKE ALL ON app.user_credentials FROM app_auth;
REVOKE ALL ON app.auth_events FROM app_auth;
REVOKE ALL ON app.auth_tokens FROM app_auth;
REVOKE ALL ON app.app_users FROM app_auth;
REVOKE ALL ON app.tenants FROM app_auth;
REVOKE ALL ON app.tenant_memberships FROM app_auth;
REVOKE USAGE ON SCHEMA app FROM app_auth;

-- 4. Tables in dependency order. Policies and triggers on them go with them.
DROP TABLE IF EXISTS app.auth_tokens;
DROP TABLE IF EXISTS app.auth_events;
DROP TABLE IF EXISTS app.sessions;
DROP TABLE IF EXISTS app.user_credentials;

-- 5. Column added by 0003.
ALTER TABLE app.app_users DROP COLUMN IF EXISTS email_verified_at;
