-- Rollback for 20261209141001_site_pay_credit_ledger_add_check.sql (OCV5-1172).
-- Prerequisite: roll back 20261209141003 and 20261209141002 first.
-- Short metadata-only DROP of the parallel v2 constraint (no table scan).
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209141001_site_pay_credit_ledger_add_check') THEN
    RAISE EXCEPTION '20261209141001_site_pay_credit_ledger_add_check is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261209141001_site_pay_credit_ledger_add_check') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

ALTER TABLE credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_reason_check_v2;
DELETE FROM schema_migrations WHERE version = '20261209141001_site_pay_credit_ledger_add_check';
COMMIT;
