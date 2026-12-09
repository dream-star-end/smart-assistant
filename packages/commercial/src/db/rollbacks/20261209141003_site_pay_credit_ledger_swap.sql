-- Rollback for 20261209141003_site_pay_credit_ledger_swap.sql (OCV5-1172).
-- Zero-downtime rollback policy (#16):
--   NEVER hold an exclusive lock across VALIDATE CONSTRAINT in the same transaction on hot `credit_ledger`!
--   1) First disable SITE_PAY_ENABLED so no new 'site_earnings_transfer' rows are written.
--   2) This script checks that no 'site_earnings_transfer' rows exist, then restores the parallel
--      14-reason constraint as NOT VALID in a short metadata-only transaction (keeps the wide validated
--      constraint compatible with old & new binaries until step 3).
--   3) Optional separate operator commands (run in independent transactions outside this script):
--        ALTER TABLE credit_ledger VALIDATE CONSTRAINT credit_ledger_reason_check_legacy;
--        BEGIN; SET LOCAL lock_timeout='5s';
--        ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_reason_check;
--        ALTER TABLE credit_ledger RENAME CONSTRAINT credit_ledger_reason_check_legacy TO credit_ledger_reason_check;
--        COMMIT;
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209141003_site_pay_credit_ledger_swap') THEN
    RAISE EXCEPTION '20261209141003_site_pay_credit_ledger_swap is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261209141003_site_pay_credit_ledger_swap') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM credit_ledger WHERE reason = 'site_earnings_transfer') THEN
    RAISE EXCEPTION 'retained site_earnings_transfer rows prevent rollback';
  END IF;
END $$;

-- Keep the compatible 15-reason constraint active (renamed back to v2) and add the 14-reason constraint NOT VALID
-- WITHOUT scanning credit_ledger under lock.
ALTER TABLE credit_ledger RENAME CONSTRAINT credit_ledger_reason_check TO credit_ledger_reason_check_v2;
ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_reason_check CHECK (reason IN (
  'topup', 'chat', 'agent_chat', 'agent_subscription', 'refund', 'admin_adjust', 'promotion',
  'minimax_media', 'image_generation', 'subscription', 'subscription_expire', 'pack', 'muse_media',
  'media_studio'
)) NOT VALID;

DELETE FROM schema_migrations WHERE version = '20261209141003_site_pay_credit_ledger_swap';
COMMIT;
