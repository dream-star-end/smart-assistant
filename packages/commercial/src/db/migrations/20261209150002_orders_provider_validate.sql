-- order-dependency: 20261209150001_orders_provider_add_check
-- 20261209150002_orders_provider_validate.sql (commercial)
-- Step 2 of 4: validate `orders_provider_check_v2` in its own transaction.
-- VALIDATE CONSTRAINT acquires only SHARE UPDATE EXCLUSIVE, allowing concurrent reads & writes.
-- Rollback: db/rollbacks/20261209150002_orders_provider_validate.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '300s';

-- compat: online VALIDATE CONSTRAINT (SHARE UPDATE EXCLUSIVE) on widened orders_provider_check_v2; allows concurrent reads and writes from old and new binaries
ALTER TABLE orders VALIDATE CONSTRAINT orders_provider_check_v2;
