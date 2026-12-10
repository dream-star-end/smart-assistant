-- Rollback for 20261210084500_scope_site_pay_role_cutover.sql (OCV5-1172/OCV5-1183/OCV5-1185).
-- Deliberately retains all tightened PUBLIC/runtime privileges, DML guards, 0144 cutover hook,
-- and strictly site-pay-scoped fn_site_pay_provision_or_cutover_app_role definition (never
-- re-granting schema_migrations/orders write or DELETE/UPDATE/TRUNCATE), while removing the
-- schema_migrations version marker so earlier migrations can be rolled back sequentially on an
-- empty database when needed.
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
