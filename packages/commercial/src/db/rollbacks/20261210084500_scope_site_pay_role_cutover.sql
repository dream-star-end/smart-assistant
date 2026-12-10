-- Rollback for 20261210084500_scope_site_pay_role_cutover.sql (OCV5-1185).
-- Deliberately retains all scoped site-pay role cutover helpers, tightened PUBLIC/non-owner privileges,
-- DML guards, and 0144/0154 owner-safe grant hooks (re-granting over-broad privileges on
-- schema_migrations, orders, credit_ledger, or users would reintroduce privilege-escalation and fund risks),
-- while removing the schema_migrations version marker so earlier migrations can roll back sequentially.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261210084500_scope_site_pay_role_cutover') THEN
    RAISE EXCEPTION '20261210084500_scope_site_pay_role_cutover is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261210084500_scope_site_pay_role_cutover') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = '20261210084500_scope_site_pay_role_cutover';
COMMIT;
