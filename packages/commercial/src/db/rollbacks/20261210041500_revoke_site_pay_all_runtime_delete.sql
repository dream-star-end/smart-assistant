-- Rollback for 20261210041500_revoke_site_pay_all_runtime_delete.sql (OCV5-1172/OCV5-1183/OCV5-1185).
-- Deliberately retains all tightened runtime privileges, DML guards, and 0144 cutover hook
-- (re-granting DELETE/UPDATE/TRUNCATE would reintroduce fund-loss and double-credit risks),
-- while removing the schema_migrations version marker so earlier migrations can be rolled back
-- sequentially on an empty database when needed.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261210041500_revoke_site_pay_all_runtime_delete') THEN
    RAISE EXCEPTION '20261210041500_revoke_site_pay_all_runtime_delete is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261210041500_revoke_site_pay_all_runtime_delete') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = '20261210041500_revoke_site_pay_all_runtime_delete';
COMMIT;
