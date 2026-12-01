-- 0001_baseline
-- Establishes the application schema and the baseline grants for the runtime
-- role. No business tables are created in this migration.

CREATE SCHEMA IF NOT EXISTS app;

COMMENT ON SCHEMA app IS
  'Application objects for Islamic Governance OS. Tenant-owned tables live here.';

GRANT USAGE ON SCHEMA app TO app_runtime;

-- Future tables created by app_migrator in this schema are automatically
-- usable by app_runtime. Row-level security remains the enforcement point.
ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;

ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;
