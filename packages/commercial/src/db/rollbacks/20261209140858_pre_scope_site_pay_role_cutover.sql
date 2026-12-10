-- Rollback for 20261209140858_pre_scope_site_pay_role_cutover.sql (OCV5-1172/OCV5-1183/OCV5-1185).
-- Deliberately retains tightened PUBLIC/runtime privileges and scoped cutover helper definitions
-- (re-granting non-site-pay table DML or PUBLIC privileges would reintroduce privilege-escalation risks),
-- removing only the version marker once later site-pay migrations are rolled back.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209140858_pre_scope_site_pay_role_cutover') THEN
    RAISE EXCEPTION '20261209140858_pre_scope_site_pay_role_cutover is not applied';
  END IF;
  IF EXISTS (
    SELECT 1 FROM schema_migrations
     WHERE version > '20261209140858_pre_scope_site_pay_role_cutover'
       AND (version LIKE '%site_pay%' OR version LIKE '%site_earnings%' OR version LIKE '2026120915000%')
  ) THEN
    RAISE EXCEPTION 'a later site-pay migration is applied; roll that back first';
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = '20261209140858_pre_scope_site_pay_role_cutover';
COMMIT;
