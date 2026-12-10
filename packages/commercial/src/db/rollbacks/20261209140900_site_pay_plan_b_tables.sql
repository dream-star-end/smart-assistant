-- Rollback for 20261209140900_site_pay_plan_b_tables.sql (OCV5-1172).
-- Prerequisite: disable SITE_PAY_ENABLED, drain callbacks & sweepers, and roll back 141003/141002/141001/141000/140950 first.
-- Acquires deterministic ACCESS EXCLUSIVE locks on tables 1-4 BEFORE checking emptiness so no
-- concurrent write can slip in between the retention check and DROP TABLE. Refuses if ANY table has rows.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE
  site_pay_daily_usage,
  site_payment_orders,
  site_payment_applications,
  site_payment_configs
  IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209140900_site_pay_plan_b_tables') THEN
    RAISE EXCEPTION '20261209140900_site_pay_plan_b_tables is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261209140900_site_pay_plan_b_tables') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM site_pay_daily_usage)
     OR EXISTS (SELECT 1 FROM site_payment_orders)
     OR EXISTS (SELECT 1 FROM site_payment_applications)
     OR EXISTS (SELECT 1 FROM site_payment_configs) THEN
    RAISE EXCEPTION 'retained site payment records prevent rollback; disable feature flag and retain tables instead';
  END IF;
END $$;

DROP TABLE IF EXISTS site_pay_daily_usage;
DROP TABLE IF EXISTS site_payment_orders;
DROP TABLE IF EXISTS site_payment_applications;
DROP TABLE IF EXISTS site_payment_configs;

DELETE FROM schema_migrations WHERE version = '20261209140900_site_pay_plan_b_tables';
COMMIT;
