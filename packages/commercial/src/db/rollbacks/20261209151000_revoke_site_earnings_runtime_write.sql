-- Rollback for 20261209151000_revoke_site_earnings_runtime_write.sql (OCV5-1172/OCV5-1183).
-- Intentionally a NO-OP: this migration only tightens runtime privileges on the append-only /
-- balance-bearing site-pay money tables. Re-granting DELETE/UPDATE/TRUNCATE would reintroduce
-- the double-credit and silent-fund-loss risks, so rollback deliberately does NOT restore them.
SELECT 1;
