-- Rollback for 20261209140860_site_pay_install_dml_guards.sql (OCV5-1172/OCV5-1183/OCV5-1185).
-- Prerequisite: roll back 20261209140900..20261210041500 site-pay tables first.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209140860_site_pay_install_dml_guards') THEN
    RAISE EXCEPTION '20261209140860_site_pay_install_dml_guards is not applied';
  END IF;
  IF EXISTS (
    SELECT 1 FROM schema_migrations
     WHERE version > '20261209140860_site_pay_install_dml_guards'
       AND (version LIKE '%site_pay%' OR version LIKE '%site_earnings%' OR version LIKE '2026120915000%')
  ) THEN
    RAISE EXCEPTION 'a later site-pay migration is applied; roll that back first';
  END IF;
END $$;

DROP FUNCTION IF EXISTS fn_site_pay_install_dml_guards();
DROP FUNCTION IF EXISTS fn_site_pay_forbid_destructive_dml();

DELETE FROM schema_migrations WHERE version = '20261209140860_site_pay_install_dml_guards';
COMMIT;
