-- Rollback for 20261209140950_site_pay_plan_b_refunds_alerts.sql (OCV5-1172).
-- Prerequisite: disable SITE_PAY_ENABLED, drain callbacks & sweepers, and roll back 141003/141002/141001/141000 first.
-- Acquires deterministic ACCESS EXCLUSIVE locks on refund & patrol alert tables BEFORE checking emptiness.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE
  site_pay_refunds,
  site_pay_patrol_alerts
  IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209140950_site_pay_plan_b_refunds_alerts') THEN
    RAISE EXCEPTION '20261209140950_site_pay_plan_b_refunds_alerts is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261209140950_site_pay_plan_b_refunds_alerts') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM site_pay_refunds)
     OR EXISTS (SELECT 1 FROM site_pay_patrol_alerts) THEN
    RAISE EXCEPTION 'retained site payment records prevent rollback; disable feature flag and retain tables instead';
  END IF;
END $$;

DROP TABLE IF EXISTS site_pay_refunds;
DROP TABLE IF EXISTS site_pay_patrol_alerts;

DELETE FROM schema_migrations WHERE version = '20261209140950_site_pay_plan_b_refunds_alerts';
COMMIT;
