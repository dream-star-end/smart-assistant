-- order-dependency: 20261209150002_orders_provider_validate
-- 20261209150003_orders_provider_swap.sql (commercial)
-- Step 3 of 4: short metadata-only swap replacing legacy `orders_provider_check`
-- with already-validated `orders_provider_check_v2`.
-- Rollback: db/rollbacks/20261209150003_orders_provider_swap.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- compat: drop legacy single-provider orders_provider_check only after widened orders_provider_check_v2 is validated; old binaries writing 'hupijiao' remain unaffected
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_provider_check;
-- compat: metadata-only rename of validated orders_provider_check_v2 to canonical orders_provider_check; old binaries writing 'hupijiao' remain unaffected
ALTER TABLE orders RENAME CONSTRAINT orders_provider_check_v2 TO orders_provider_check;
