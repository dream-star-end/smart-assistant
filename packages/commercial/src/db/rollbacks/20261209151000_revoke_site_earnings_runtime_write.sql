-- Rollback for 20261209151000_revoke_site_earnings_runtime_write.sql (OCV5-1172/OCV5-1183).
-- Intentionally a NO-OP: this migration only tightens runtime privileges on the append-only
-- site_earnings_transfers replay-guard table. Re-granting DELETE/UPDATE/TRUNCATE would
-- reintroduce the double-credit risk, so rollback deliberately does NOT restore them.
SELECT 1;
