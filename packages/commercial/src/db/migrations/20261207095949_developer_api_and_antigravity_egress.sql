-- order-dependency: 20261207095948_commercial_minimax_m4_catalog
-- lock-timeout: 5s
-- OCV5-1117: Purely additive nullable columns for Developer API key controls,
-- protocol/TTFT message audit fields, and optional Antigravity egress proxy + timezone binding.
-- Only metadata-only nullable ADD COLUMN statements execute in this transaction (no default
-- rewrite, no FK creation/validation, no index builds) so ACCESS EXCLUSIVE locks on
-- user_api_keys, api_key_message_audit, and gemini_oauth_accounts release immediately on COMMIT.
-- Online CONCURRENTLY indexes live in 20261207095950; NOT VALID FK creation and independent-transaction
-- VALIDATE CONSTRAINT live in 20261207095951 and 20261207095952 respectively.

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
