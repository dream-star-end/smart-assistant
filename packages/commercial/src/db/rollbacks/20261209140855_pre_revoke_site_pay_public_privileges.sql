-- Rollback for 20261209140855_pre_revoke_site_pay_public_privileges.sql (OCV5-1172/OCV5-1183/OCV5-1185).
-- Deliberately retains tightened PUBLIC and runtime privileges (re-granting PUBLIC or DELETE/UPDATE
-- would reintroduce balance-tampering and fund-loss risks), removing only the version marker so
-- earlier migrations can be rolled back sequentially on an empty database when needed.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209140855_pre_revoke_site_pay_public_privileges') THEN
    RAISE EXCEPTION '20261209140855_pre_revoke_site_pay_public_privileges is not applied';
  END IF;
  IF EXISTS (
    SELECT 1 FROM schema_migrations
     WHERE version > '20261209140855_pre_revoke_site_pay_public_privileges'
       AND (version LIKE '%site_pay%' OR version LIKE '%site_earnings%' OR version LIKE '2026120915000%')
  ) THEN
    RAISE EXCEPTION 'a later site-pay migration is applied; roll that back first';
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = '20261209140855_pre_revoke_site_pay_public_privileges';
COMMIT;
