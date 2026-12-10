-- Rollback for 20261209151000_revoke_site_earnings_runtime_write.sql (OCV5-1172/OCV5-1183).
-- Deliberately retains tightened runtime privileges (re-granting DELETE/UPDATE/TRUNCATE would
-- reintroduce double-credit and silent-fund-loss risks), while removing the schema_migrations
-- version marker once later site-pay migrations (034000, 041500) are rolled back (orthogonal
-- non-site-pay migrations such as 20261210002000_org_* do not block site-pay rollback).
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209151000_revoke_site_earnings_runtime_write') THEN
    RAISE EXCEPTION '20261209151000_revoke_site_earnings_runtime_write is not applied';
  END IF;
  IF EXISTS (
    SELECT 1 FROM schema_migrations
     WHERE version > '20261209151000_revoke_site_earnings_runtime_write'
       AND (version LIKE '%site_pay%' OR version LIKE '%site_earnings%')
  ) THEN
    RAISE EXCEPTION 'a later site-pay migration is applied; roll that back first';
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = '20261209151000_revoke_site_earnings_runtime_write';
COMMIT;
