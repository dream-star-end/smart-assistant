-- Rollback for 20261229095038_restore_ccb_provider_check.sql (OCV5-1688).
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE model_catalog IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261229095038_restore_ccb_provider_check') THEN
    RAISE EXCEPTION '20261229095038_restore_ccb_provider_check is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261229095038_restore_ccb_provider_check') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

ALTER TABLE model_catalog DROP CONSTRAINT IF EXISTS model_catalog_ccb_needs_provider;

DELETE FROM schema_migrations WHERE version = '20261229095038_restore_ccb_provider_check';
COMMIT;
