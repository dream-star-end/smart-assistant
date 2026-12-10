-- Rollback for 20261209150001_orders_provider_add_check.sql.
-- Prerequisite: roll back 20261209150004, 20261209150003, and 20261209150002 first.
-- Short metadata-only DROP of the parallel v2 constraint (no table scan).
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209150001_orders_provider_add_check') THEN
    RAISE EXCEPTION '20261209150001_orders_provider_add_check is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261209150001_orders_provider_add_check') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_provider_check_v2;
DELETE FROM schema_migrations WHERE version = '20261209150001_orders_provider_add_check';
COMMIT;
