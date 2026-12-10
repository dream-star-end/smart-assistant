-- Rollback for 20261209140865_pre_scope_site_pay_role_cutover.sql (OCV5-1185).
-- Prerequisite: roll back later site-pay migrations (20261209140900..20261210084500) first.
-- Deliberately retains all tightened PUBLIC/non-owner revocations (re-granting over-broad privileges
-- would reintroduce schema_migrations/orders/users write exposure), drops the 140865 scoping helpers
-- while keeping 140860 DML guard helpers intact for 140860 rollback, and removes the version row.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209140865_pre_scope_site_pay_role_cutover') THEN
    RAISE EXCEPTION '20261209140865_pre_scope_site_pay_role_cutover is not applied';
  END IF;
  IF EXISTS (
    SELECT 1 FROM schema_migrations
     WHERE version > '20261209140865_pre_scope_site_pay_role_cutover'
       AND (version LIKE '%site_pay%' OR version LIKE '%site_earnings%' OR version LIKE '2026120915000%')
  ) THEN
    RAISE EXCEPTION 'a later site-pay migration is applied; roll that back first';
  END IF;
END $$;

DROP FUNCTION IF EXISTS fn_site_pay_assert_terminal_privileges(BOOLEAN);
DROP FUNCTION IF EXISTS fn_site_pay_remediate_historical_cutover_leaks();
DROP FUNCTION IF EXISTS fn_site_pay_resolve_and_validate_bindings(BOOLEAN);
DROP FUNCTION IF EXISTS fn_site_pay_set_role_bindings(JSONB);
DROP FUNCTION IF EXISTS fn_site_pay_role_binding_manifest();
DROP FUNCTION IF EXISTS fn_site_pay_exec_as_owner(OID, TEXT);

DELETE FROM schema_migrations WHERE version = '20261209140865_pre_scope_site_pay_role_cutover';
COMMIT;
