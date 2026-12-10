-- order-dependency: 20261209141000_site_pay_plan_b
-- 20261209141001_site_pay_credit_ledger_add_check.sql (commercial; OCV5-1172)
-- Step 2 of 4: isolated single-statement metadata-only ADD CONSTRAINT NOT VALID on `credit_ledger`.
-- Holds lock only for catalog update (zero table scan, zero unrelated DDL in same transaction).
-- Rollback: db/rollbacks/20261209141001_site_pay_credit_ledger_add_check.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- compat: additive NOT VALID parallel CHECK constraint widening credit_ledger.reason to include site_earnings_transfer; metadata-only catalog update with zero table scan
ALTER TABLE credit_ledger
  ADD CONSTRAINT credit_ledger_reason_check_v2 CHECK (reason IN (
    'topup', 'chat', 'agent_chat', 'agent_subscription', 'refund', 'admin_adjust', 'promotion',
    'minimax_media', 'image_generation', 'subscription', 'subscription_expire', 'pack', 'muse_media',
    'media_studio', 'site_earnings_transfer'
  )) NOT VALID;
