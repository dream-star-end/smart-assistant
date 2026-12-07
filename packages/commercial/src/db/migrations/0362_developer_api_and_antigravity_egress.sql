-- order-dependency: 0361_selfhost_minimax_m4_catalog
-- OCV5-1117: Additive zero-downtime schema extensions for Developer API key controls,
-- protocol/TTFT message audit fields, and optional Antigravity egress proxy + timezone binding.
-- Online CONCURRENTLY indexes live separately in 0363_developer_api_indexes.sql (-- no-transaction).

SET LOCAL lock_timeout = '5s';

ALTER TABLE user_api_keys
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS allowed_models TEXT[],
  ADD COLUMN IF NOT EXISTS rpm_limit INTEGER;

ALTER TABLE api_key_message_audit
  ADD COLUMN IF NOT EXISTS protocol TEXT,
  ADD COLUMN IF NOT EXISTS ttft_ms INTEGER;

ALTER TABLE gemini_oauth_accounts
  ADD COLUMN IF NOT EXISTS egress_proxy_id BIGINT,
  ADD COLUMN IF NOT EXISTS persona_timezone TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'gemini_oauth_accounts_egress_proxy_id_fkey'
       AND conrelid = 'gemini_oauth_accounts'::regclass
  ) THEN
    ALTER TABLE gemini_oauth_accounts
      ADD CONSTRAINT gemini_oauth_accounts_egress_proxy_id_fkey
      FOREIGN KEY (egress_proxy_id) REFERENCES egress_proxies(id)
      ON DELETE SET NULL NOT VALID;
  END IF;
END $$;

ALTER TABLE gemini_oauth_accounts
  VALIDATE CONSTRAINT gemini_oauth_accounts_egress_proxy_id_fkey;
