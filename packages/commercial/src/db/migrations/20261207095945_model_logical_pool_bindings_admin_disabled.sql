-- lock-timeout: 5s
-- order-dependency: 0350_commercial_three_layer_pool_unification
-- OCV5-1005: Distinguish explicit admin disables on model_logical_pool_bindings from
-- transient catalog / remote-pool auto-disables so catalog recovery restores enabled=TRUE
-- without overriding intentional admin PUT disables.
-- P1-1: Legacy manual admin disables only wrote enabled = FALSE before admin_disabled
-- existed. When adding admin_disabled for the first time, conservatively backfill existing
-- enabled = FALSE rows to admin_disabled = TRUE so manual disables are never silently
-- re-enabled on upgrade, while staying idempotent if re-run after the column exists.
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'model_logical_pool_bindings'
       AND column_name = 'admin_disabled'
  ) THEN
    ALTER TABLE model_logical_pool_bindings
      ADD COLUMN admin_disabled BOOLEAN NOT NULL DEFAULT FALSE;

    UPDATE model_logical_pool_bindings
       SET admin_disabled = TRUE
     WHERE enabled = FALSE
       AND admin_disabled = FALSE;
  END IF;
END
$$;
