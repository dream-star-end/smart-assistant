-- Rollback for 0358_model_logical_pool_bindings_admin_disabled.sql (OCV5-1005)
ALTER TABLE model_logical_pool_bindings
  DROP COLUMN IF EXISTS admin_disabled;
