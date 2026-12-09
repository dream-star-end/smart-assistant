-- order-dependency: 20261209141001_site_pay_credit_ledger_add_check
-- 20261209141002_site_pay_credit_ledger_validate.sql (commercial; OCV5-1172)
-- Step 3 of 4: validate `credit_ledger_reason_check_v2` in its own transaction.
-- VALIDATE CONSTRAINT acquires only SHARE UPDATE EXCLUSIVE, allowing concurrent reads & writes.
-- Rollback: db/rollbacks/20261209141002_site_pay_credit_ledger_validate.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '300s';

ALTER TABLE credit_ledger VALIDATE CONSTRAINT credit_ledger_reason_check_v2;
