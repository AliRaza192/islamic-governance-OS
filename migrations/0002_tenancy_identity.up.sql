-- 0002_tenancy_identity
-- Global identities, tenant roots, tenant-scoped membership.
-- No authentication credentials, no business-domain tables.

-- ---------------------------------------------------------------------------
-- 1. Default privileges
--    Applied BEFORE any object creation so new tables never inherit write
--    grants and new functions never inherit PUBLIC EXECUTE.
-- ---------------------------------------------------------------------------

ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE ALL ON TABLES FROM app_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 2. Context helpers and audit trigger
--    None of these reference the tables, so they are safe to create first.
-- ---------------------------------------------------------------------------

CREATE FUNCTION app.current_tenant_id()
RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid;
$$;

CREATE FUNCTION app.current_user_id()
RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid;
$$;

CREATE FUNCTION app.require_tenant_id()
RETURNS uuid
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant_id uuid := app.current_tenant_id();
BEGIN
  IF v_tenant_id IS NULL THEN
    RAISE EXCEPTION 'Tenant context is not set for this transaction'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN v_tenant_id;
END;
$$;

CREATE FUNCTION app.stamp_row_audit()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := now();
    NEW.created_by := app.current_user_id();
    NEW.updated_at := now();
    NEW.updated_by := app.current_user_id();
    RETURN NEW;
  END IF;

  NEW.created_at := OLD.created_at;
  NEW.created_by := OLD.created_by;
  NEW.updated_at := now();
  NEW.updated_by := COALESCE(app.current_user_id(), OLD.updated_by);

  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Tables
-- ---------------------------------------------------------------------------

CREATE TABLE app.app_users (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email        text        NOT NULL,
  display_name text        NOT NULL,
  is_active    boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,

  CONSTRAINT app_users_email_normalized
    CHECK (email = lower(btrim(email))),
  CONSTRAINT app_users_email_shape
    CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  CONSTRAINT app_users_display_name_not_blank
    CHECK (btrim(display_name) <> ''),
  CONSTRAINT app_users_updated_after_created
    CHECK (updated_at >= created_at),
  CONSTRAINT app_users_created_by_fk
    FOREIGN KEY (created_by) REFERENCES app.app_users(id) ON DELETE RESTRICT,
  CONSTRAINT app_users_updated_by_fk
    FOREIGN KEY (updated_by) REFERENCES app.app_users(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX app_users_email_key ON app.app_users (email);

CREATE TABLE app.tenants (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  slug       text        NOT NULL,
  name       text        NOT NULL,
  name_ur    text,
  is_active  boolean     NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  updated_by uuid,

  CONSTRAINT tenants_slug_format
    CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'),
  CONSTRAINT tenants_name_not_blank
    CHECK (btrim(name) <> ''),
  CONSTRAINT tenants_name_ur_not_blank
    CHECK (name_ur IS NULL OR btrim(name_ur) <> ''),
  CONSTRAINT tenants_updated_after_created
    CHECK (updated_at >= created_at),
  CONSTRAINT tenants_created_by_fk
    FOREIGN KEY (created_by) REFERENCES app.app_users(id) ON DELETE RESTRICT,
  CONSTRAINT tenants_updated_by_fk
    FOREIGN KEY (updated_by) REFERENCES app.app_users(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX tenants_slug_key ON app.tenants (slug);

CREATE TABLE app.tenant_memberships (
  tenant_id  uuid        NOT NULL,
  user_id    uuid        NOT NULL,
  is_active  boolean     NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  updated_by uuid,

  CONSTRAINT tenant_memberships_pkey
    PRIMARY KEY (tenant_id, user_id),
  CONSTRAINT tenant_memberships_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES app.tenants(id) ON DELETE RESTRICT,
  CONSTRAINT tenant_memberships_user_fk
    FOREIGN KEY (user_id) REFERENCES app.app_users(id) ON DELETE RESTRICT,
  CONSTRAINT tenant_memberships_updated_after_created
    CHECK (updated_at >= created_at),
  CONSTRAINT tenant_memberships_created_by_fk
    FOREIGN KEY (created_by) REFERENCES app.app_users(id) ON DELETE RESTRICT,
  CONSTRAINT tenant_memberships_updated_by_fk
    FOREIGN KEY (updated_by) REFERENCES app.app_users(id) ON DELETE RESTRICT
);

CREATE INDEX tenant_memberships_user_id_idx
  ON app.tenant_memberships (user_id);

-- ---------------------------------------------------------------------------
-- 4. Authorization helper
--    LANGUAGE sql bodies are validated at CREATE time, so this must come
--    after the tables it reads.
-- ---------------------------------------------------------------------------

CREATE FUNCTION app.current_tenant_is_authorized()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM app.tenant_memberships AS m
    JOIN app.app_users AS u ON u.id = m.user_id
    JOIN app.tenants   AS t ON t.id = m.tenant_id
    WHERE m.tenant_id = app.current_tenant_id()
      AND m.user_id   = app.current_user_id()
      AND m.is_active
      AND u.is_active
      AND t.is_active
  );
$$;

-- ---------------------------------------------------------------------------
-- 5. Function privileges
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION app.current_tenant_id()            FROM PUBLIC;
REVOKE ALL ON FUNCTION app.current_user_id()              FROM PUBLIC;
REVOKE ALL ON FUNCTION app.require_tenant_id()            FROM PUBLIC;
REVOKE ALL ON FUNCTION app.current_tenant_is_authorized() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.stamp_row_audit()              FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  app.current_tenant_id(),
  app.current_user_id(),
  app.current_tenant_is_authorized()
TO app_runtime;

-- ---------------------------------------------------------------------------
-- 6. Audit triggers
-- ---------------------------------------------------------------------------

CREATE TRIGGER app_users_stamp_row_audit
  BEFORE INSERT OR UPDATE ON app.app_users
  FOR EACH ROW EXECUTE FUNCTION app.stamp_row_audit();

CREATE TRIGGER tenants_stamp_row_audit
  BEFORE INSERT OR UPDATE ON app.tenants
  FOR EACH ROW EXECUTE FUNCTION app.stamp_row_audit();

CREATE TRIGGER tenant_memberships_stamp_row_audit
  BEFORE INSERT OR UPDATE ON app.tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION app.stamp_row_audit();

-- ---------------------------------------------------------------------------
-- 7. Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE app.app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.app_users FORCE ROW LEVEL SECURITY;

CREATE POLICY app_users_migrator_all
  ON app.app_users FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY app_users_runtime_select_self
  ON app.app_users FOR SELECT TO app_runtime
  USING (id = (SELECT app.current_user_id()));

ALTER TABLE app.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenants FORCE ROW LEVEL SECURITY;

CREATE POLICY tenants_migrator_all
  ON app.tenants FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY tenants_runtime_select_authorized
  ON app.tenants FOR SELECT TO app_runtime
  USING (
    id = (SELECT app.current_tenant_id())
    AND (SELECT app.current_tenant_is_authorized())
  );

ALTER TABLE app.tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tenant_memberships FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_memberships_migrator_all
  ON app.tenant_memberships FOR ALL TO app_migrator
  USING (true) WITH CHECK (true);

CREATE POLICY tenant_memberships_runtime_select_self
  ON app.tenant_memberships FOR SELECT TO app_runtime
  USING (user_id = (SELECT app.current_user_id()));

-- ---------------------------------------------------------------------------
-- 8. Table privileges
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO app_runtime;

REVOKE ALL ON app.app_users, app.tenants, app.tenant_memberships FROM app_runtime;
GRANT SELECT ON app.app_users, app.tenants, app.tenant_memberships TO app_runtime;

REVOKE USAGE ON SCHEMA public FROM app_runtime;

-- ---------------------------------------------------------------------------
-- 9. Documentation
-- ---------------------------------------------------------------------------

COMMENT ON TABLE app.tenants IS
  'Tenant root. One row per participating institution. Runtime is read-only.';
COMMENT ON TABLE app.app_users IS
  'Global identity. Authorization requires an active membership, an active user, and an active tenant.';
COMMENT ON TABLE app.tenant_memberships IS
  'Tenant-scoped membership. Membership alone is not authorization.';

COMMENT ON COLUMN app.tenants.slug IS
  'External identifier. Immutable by runtime; change requires a privileged admin path.';
COMMENT ON COLUMN app.tenants.is_active IS
  'Institution lifecycle flag. Never writable by the runtime role.';
COMMENT ON COLUMN app.tenants.created_at IS 'Server-set, immutable after insert.';
COMMENT ON COLUMN app.tenants.created_by IS 'Server-set, immutable after insert. NULL = system.';
COMMENT ON COLUMN app.tenants.updated_at IS 'Server-set on every update.';
COMMENT ON COLUMN app.tenants.updated_by IS 'Server-set from app.user_id, else previous value.';

COMMENT ON FUNCTION app.current_tenant_is_authorized() IS
  'True only for an active membership with an active user and an active tenant. Directly executable by app_runtime; see threat model.';
