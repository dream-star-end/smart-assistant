-- Rollback for 20261210034000_revoke_site_pay_balance_runtime_delete.sql (OCV5-1172/OCV5-1183).
-- Deliberately retains tightened runtime privileges (re-granting DELETE/UPDATE/TRUNCATE would
-- reintroduce silent-fund-loss and double-credit risks), while removing the schema_migrations
-- version marker so earlier migrations can be rolled back sequentially on an empty database.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261210034000_revoke_site_pay_balance_runtime_delete') THEN
    RAISE EXCEPTION '20261210034000_revoke_site_pay_balance_runtime_delete is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261210034000_revoke_site_pay_balance_runtime_delete') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = '20261210034000_revoke_site_pay_balance_runtime_delete';
COMMIT;
