-- no-transaction
-- order-dependency: 20261209150003_orders_provider_swap
-- 20261209150004_orders_provider_order_unique_idx.sql (commercial)
-- Step 4 of 4: online CONCURRENTLY partial unique index on orders(provider, provider_order)
-- where provider_order IS NOT NULL, preventing replay of the same upstream transaction id
-- across multiple orders without blocking concurrent reads or writes.
-- Note: Steps 1-3 are separate-transaction ADD NOT VALID -> VALIDATE -> short swap (not
-- strictly lock-free, as swap takes brief ACCESS EXCLUSIVE bounded by lock_timeout=5s).
-- Rollback: db/rollbacks/20261209150004_orders_provider_order_unique_idx.sql.

-- compat: read-only preflight checking orders for duplicate non-null (provider, provider_order) and checking pg_class/pg_index for invalid/unready idx_orders_provider_order; mutates no schema or rows and is safe for old binaries and rollbacks
DO $$
DECLARE
  dup_provider TEXT;
  dup_provider_order TEXT;
  dup_count BIGINT;
  invalid_name TEXT;
BEGIN
  -- 1) Fail loud BEFORE CONCURRENTLY build if duplicate non-null (provider, provider_order) rows exist.
  --    NEVER auto-delete financial order rows; require manual statement reconciliation first.
  SELECT provider, provider_order, COUNT(*)
    INTO dup_provider, dup_provider_order, dup_count
    FROM orders
   WHERE provider_order IS NOT NULL
   GROUP BY provider, provider_order
  HAVING COUNT(*) > 1
   ORDER BY COUNT(*) DESC, provider, provider_order
   LIMIT 1;
  IF dup_count IS NOT NULL THEN
    RAISE EXCEPTION
      '20261209150004 fail-loud: duplicate non-null (provider, provider_order) detected in orders (provider=%, provider_order=%, rows=%). Manual financial reconciliation required (NEVER auto-delete order rows): inspect duplicates with SELECT id, order_no, user_id, provider, provider_order, status, amount_cents, created_at FROM orders WHERE (provider, provider_order) IN (SELECT provider, provider_order FROM orders WHERE provider_order IS NOT NULL GROUP BY provider, provider_order HAVING COUNT(*) > 1) ORDER BY provider, provider_order, id; reconcile against provider settlement statements before re-running migrate.',
      dup_provider, dup_provider_order, dup_count;
  END IF;

  -- 2) Fail loud if a prior failed CONCURRENTLY build left an INVALID/unready idx_orders_provider_order.
  SELECT c.relname
    INTO invalid_name
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.relname = 'idx_orders_provider_order'
     AND pg_table_is_visible(c.oid)
     AND (NOT i.indisvalid OR NOT i.indisready)
   LIMIT 1;
  IF invalid_name IS NOT NULL THEN
    RAISE EXCEPTION
      '20261209150004 fail-loud: invalid or unready index detected (%). Runbook: first reconcile any duplicate (provider, provider_order) rows in orders, then run DROP INDEX CONCURRENTLY %; and re-run migrate. Do not insert into schema_migrations.',
      invalid_name, invalid_name;
  END IF;
END $$;

-- compat: online CONCURRENTLY partial unique index enforcing (provider, provider_order) uniqueness when provider_order IS NOT NULL; zero table-write lock, safe for old binaries and rollback drops only this index
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_provider_order
  ON orders (provider, provider_order)
  WHERE provider_order IS NOT NULL;

-- compat: read-only pg_class/pg_index/pg_get_indexdef postflight verifying idx_orders_provider_order is bound to orders, unique, valid, ready, and matches (provider, provider_order) WHERE (provider_order IS NOT NULL); mutates no schema or rows and rollback drops only this index
DO $$
DECLARE
  idx_def TEXT;
BEGIN
  SELECT pg_get_indexdef(i.indexrelid)
    INTO idx_def
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    JOIN pg_class t ON t.oid = i.indrelid
   WHERE c.relname = 'idx_orders_provider_order'
     AND pg_table_is_visible(c.oid)
     AND t.relname = 'orders'
     AND pg_table_is_visible(t.oid)
     AND i.indisunique
     AND i.indisvalid
     AND i.indisready
   LIMIT 1;
  IF idx_def IS NULL THEN
    RAISE EXCEPTION '20261209150004 fail-loud: idx_orders_provider_order missing, not bound to orders, non-unique, or invalid/unready after CREATE UNIQUE INDEX CONCURRENTLY';
  END IF;
  IF idx_def !~* 'USING\s+btree\s+\(\s*"?provider"?\s*,\s*"?provider_order"?\s*\)\s+WHERE\s+\(+"?provider_order"?\s+IS\s+NOT\s+NULL\)+\s*$' THEN
    RAISE EXCEPTION '20261209150004 fail-loud: idx_orders_provider_order definition mismatch: %', idx_def;
  END IF;
END $$;
