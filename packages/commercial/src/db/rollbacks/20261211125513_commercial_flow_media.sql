-- Rollback for 20261211125513_commercial_flow_media.sql (OCV5-1206).
-- Disable OC_FLOW_BRIDGE_ENABLED before rollback. Refuses once any Flow charge exists in
-- credit_ledger or flow_media_jobs so billing history is never silently orphaned.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE flow_media_jobs, flow_bridge_credentials, credit_ledger IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261211125513_commercial_flow_media') THEN
    RAISE EXCEPTION '20261211125513_commercial_flow_media is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261211125513_commercial_flow_media') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM credit_ledger WHERE reason = 'flow_media')
     OR EXISTS (SELECT 1 FROM flow_media_jobs WHERE cost_credits IS NOT NULL) THEN
    RAISE EXCEPTION 'retained Flow charges prevent rollback';
  END IF;
END $$;

ALTER TABLE credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_reason_check;
ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_reason_check CHECK (reason IN (
  'topup','chat','agent_chat','agent_subscription','refund','admin_adjust','promotion',
  'minimax_media','image_generation','subscription','subscription_expire','pack',
  'muse_media','media_studio','site_earnings_transfer'
));

DROP TABLE IF EXISTS flow_media_jobs;
DROP TABLE IF EXISTS flow_bridge_credentials;
DELETE FROM schema_migrations WHERE version = '20261211125513_commercial_flow_media';
COMMIT;
