-- Rollback for 20261209150003_orders_provider_swap.sql.
--
-- Operational safety prerequisites (MUST follow in order):
--   1) Stop all new `wechat_v3` writes first (e.g., switch PAYMENT_PROVIDER=hupijiao and drain traffic).
--   2) NEVER abandon `20261209150004` financial uniqueness protection (`idx_orders_provider_order`)
--      before confirming that `orders` has ZERO `wechat_v3` rows and that `50003` can safely succeed!
--      If `wechat_v3` rows exist, abort rollback and keep the 50001-50004 schema (fully compatible
--      with old binaries) so duplicate-settlement uniqueness protection is never lost.
--   3) Once zero `wechat_v3` rows are verified and `50004` is rolled back, this transaction acquires
--      `LOCK TABLE orders IN SHARE ROW EXCLUSIVE MODE` BEFORE checking for `wechat_v3` rows, closing
--      the concurrent insert window between the check, narrow constraint validation, and swap.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '300s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE orders IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209150003_orders_provider_swap') THEN
    RAISE EXCEPTION '20261209150003_orders_provider_swap is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261209150003_orders_provider_swap') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first (only after confirming zero wechat_v3 rows)';
  END IF;
  IF EXISTS (SELECT 1 FROM orders WHERE provider = 'wechat_v3') THEN
    RAISE EXCEPTION 'retained wechat_v3 order rows prevent rollback';
  END IF;
END $$;

-- Holding SHARE ROW EXCLUSIVE blocks any concurrent wechat_v3 write while we add and VALIDATE the
-- narrow legacy constraint, then atomically swap names back to the post-50002 state.
ALTER TABLE orders ADD CONSTRAINT orders_provider_check_legacy CHECK (provider IN ('hupijiao')) NOT VALID;
ALTER TABLE orders VALIDATE CONSTRAINT orders_provider_check_legacy;
ALTER TABLE orders RENAME CONSTRAINT orders_provider_check TO orders_provider_check_v2;
ALTER TABLE orders RENAME CONSTRAINT orders_provider_check_legacy TO orders_provider_check;

DELETE FROM schema_migrations WHERE version = '20261209150003_orders_provider_swap';
COMMIT;
