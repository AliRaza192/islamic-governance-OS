-- 0001_baseline (down)
-- migrate:destructive
-- Removes the application schema. Any objects created inside it are dropped.

DROP SCHEMA IF EXISTS app CASCADE;
