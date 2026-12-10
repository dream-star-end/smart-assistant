-- order-dependency: 20261209141003_site_pay_credit_ledger_swap
-- 20261209150001_orders_provider_add_check.sql (commercial)
-- Step 1 of 4: isolated single-statement metadata-only ADD CONSTRAINT NOT VALID on `orders`.
-- Widens `orders.provider` to accept both 'hupijiao' and 'wechat_v3' without a full table scan.
-- Rollback: db/rollbacks/20261209150001_orders_provider_add_check.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- compat: additive NOT VALID parallel CHECK constraint widening orders.provider to ('hupijiao', 'wechat_v3'); metadata-only catalog update with zero table scan, pre-migration binaries writing 'hupijiao' remain valid
ALTER TABLE orders
  ADD CONSTRAINT orders_provider_check_v2 CHECK (provider IN ('hupijiao', 'wechat_v3')) NOT VALID;
