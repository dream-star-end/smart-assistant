-- no-transaction
-- Rollback for 20261209150004_orders_provider_order_unique_idx.sql (run outside transaction).
--
-- IMPORTANT FINANCIAL SAFETY PRECONDITION:
--   Dropping `idx_orders_provider_order` removes DB-level duplicate-settlement uniqueness on
--   orders(provider, provider_order). NEVER run this rollback unless:
--     1) All new `wechat_v3` writes have been stopped, AND
--     2) ZERO `wechat_v3` rows exist in `orders` (verified below BEFORE dropping the index), so
--        rolling back `20261209150003` immediately afterward will NOT abort and leave the database
--        without financial uniqueness protection.
--   If `wechat_v3` orders already exist, DO NOT drop `idx_orders_provider_order`; roll back only
--   application binaries (the 50001-50004 schema is 100% backward-compatible with old binaries).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209150004_orders_provider_order_unique_idx') THEN
    RAISE EXCEPTION '20261209150004_orders_provider_order_unique_idx is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261209150004_orders_provider_order_unique_idx') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM orders WHERE provider = 'wechat_v3') THEN
    RAISE EXCEPTION 'retained wechat_v3 order rows exist: refusing to drop idx_orders_provider_order because 20261209150003 rollback would abort and leave orders without financial uniqueness protection';
  END IF;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS idx_orders_provider_order;

DELETE FROM schema_migrations
 WHERE version = '20261209150004_orders_provider_order_unique_idx';
