-- Rollback for 20261209150002_orders_provider_validate.sql.
-- Prerequisite: roll back 20261209150004 and 20261209150003 first.
-- Metadata-only marker rollback (zero lock on orders).
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209150002_orders_provider_validate') THEN
    RAISE EXCEPTION '20261209150002_orders_provider_validate is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261209150002_orders_provider_validate') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

DELETE FROM schema_migrations WHERE version = '20261209150002_orders_provider_validate';
COMMIT;
