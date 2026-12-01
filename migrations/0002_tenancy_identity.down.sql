-- 0002_tenancy_identity (down)
-- migrate:destructive

-- 1. Drop tables first: this removes the policies and triggers that depend on
--    app.current_tenant_is_authorized(), so the function can be dropped next.
--    No CASCADE: if a future tenant-owned table still references these tables,
--    the down migration must fail rather than silently delete tenant data.
DROP TABLE IF EXISTS app.tenant_memberships;
DROP TABLE IF EXISTS app.tenants;
DROP TABLE IF EXISTS app.app_users;

-- 2. Drop functions.
DROP FUNCTION IF EXISTS app.stamp_row_audit();
DROP FUNCTION IF EXISTS app.current_tenant_is_authorized();
DROP FUNCTION IF EXISTS app.require_tenant_id();
DROP FUNCTION IF EXISTS app.current_user_id();
DROP FUNCTION IF EXISTS app.current_tenant_id();

-- 3. Restore schema privileges removed by 0002.
--    app:    granted by 0001 (re-granted for exactness).
--    public: granted by docker/postgres/init/01-roles.sh.
GRANT USAGE ON SCHEMA app TO app_runtime;
GRANT USAGE ON SCHEMA public TO app_runtime;

-- 4. Restore 0001 default privileges verbatim, including SELECT.
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;

ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;

-- 5. Restore the built-in function default (EXECUTE to PUBLIC).
--    0001 did not alter function defaults.
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
