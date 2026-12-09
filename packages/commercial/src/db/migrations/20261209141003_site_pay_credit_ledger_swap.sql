-- order-dependency: 20261209141002_site_pay_credit_ledger_validate
-- 20261209141003_site_pay_credit_ledger_swap.sql (commercial; OCV5-1172)
-- Step 4 of 4: short metadata-only swap replacing legacy `credit_ledger_reason_check`
-- with already-validated `credit_ledger_reason_check_v2`.
-- Rollback: db/rollbacks/20261209141003_site_pay_credit_ledger_swap.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_reason_check;
ALTER TABLE credit_ledger RENAME CONSTRAINT credit_ledger_reason_check_v2 TO credit_ledger_reason_check;
