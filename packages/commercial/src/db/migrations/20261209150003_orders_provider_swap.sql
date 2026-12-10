-- order-dependency: 20261209150002_orders_provider_validate
-- 20261209150003_orders_provider_swap.sql (commercial)
-- Step 3 of 4: short metadata-only swap replacing legacy `orders_provider_check`
-- with already-validated `orders_provider_check_v2` (allows ONLY 'hupijiao' and 'wechat_v3').
-- Rollback: db/rollbacks/20261209150003_orders_provider_swap.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- compat: read-only pg_constraint preflight verifying orders_provider_check_v2 is validated and enforces provider IN ('hupijiao', 'wechat_v3') before dropping legacy orders_provider_check; mutates no schema or rows
DO $$
DECLARE
  v2_def TEXT;
  expected_def CONSTANT TEXT := $def$CHECK ((provider = ANY (ARRAY['hupijiao'::text, 'wechat_v3'::text])))$def$;
BEGIN
  SELECT pg_get_constraintdef(c.oid)
    INTO v2_def
    FROM pg_constraint c
   WHERE c.conrelid = 'orders'::regclass
     AND c.conname = 'orders_provider_check_v2'
     AND c.contype = 'c'
     AND c.convalidated;
  IF v2_def IS NULL THEN
    RAISE EXCEPTION '20261209150003 fail-loud: validated orders_provider_check_v2 missing on orders';
  END IF;
  IF v2_def IS DISTINCT FROM expected_def THEN
    RAISE EXCEPTION '20261209150003 fail-loud: orders_provider_check_v2 definition mismatch: %', v2_def;
  END IF;
END $$;

-- compat: drop legacy single-provider orders_provider_check only after widened orders_provider_check_v2 is validated and definition-verified; old binaries writing 'hupijiao' remain unaffected
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_provider_check;
-- compat: metadata-only rename of validated orders_provider_check_v2 to canonical orders_provider_check; old binaries writing 'hupijiao' remain unaffected
ALTER TABLE orders RENAME CONSTRAINT orders_provider_check_v2 TO orders_provider_check;
