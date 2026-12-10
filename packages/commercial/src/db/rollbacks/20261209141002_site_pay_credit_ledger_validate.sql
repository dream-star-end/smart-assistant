-- Rollback for 20261209141002_site_pay_credit_ledger_validate.sql (OCV5-1172).
-- Prerequisite: roll back 20261209141003 first. Metadata-only marker rollback (zero lock on credit_ledger).
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209141002_site_pay_credit_ledger_validate') THEN
    RAISE EXCEPTION '20261209141002_site_pay_credit_ledger_validate is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261209141002_site_pay_credit_ledger_validate') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = '20261209141002_site_pay_credit_ledger_validate';
COMMIT;
