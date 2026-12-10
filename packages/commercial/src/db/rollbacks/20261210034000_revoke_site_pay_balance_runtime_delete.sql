-- Rollback for 20261210034000_revoke_site_pay_balance_runtime_delete.sql (OCV5-1172/OCV5-1183).
-- Intentionally a NO-OP: this migration only tightens runtime privileges on balance-bearing and
-- financial-evidence site-pay tables. Re-granting DELETE/UPDATE/TRUNCATE would reintroduce the
-- silent-fund-loss and double-credit risks, so rollback deliberately does NOT restore them.
SELECT 1;
