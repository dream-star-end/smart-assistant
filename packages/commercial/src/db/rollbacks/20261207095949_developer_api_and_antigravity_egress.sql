-- Rollback for 0362_developer_api_and_antigravity_egress.sql (OCV5-1117)
ALTER TABLE gemini_oauth_accounts
  DROP CONSTRAINT IF EXISTS gemini_oauth_accounts_egress_proxy_id_fkey,
  DROP COLUMN IF EXISTS persona_timezone,
  DROP COLUMN IF EXISTS egress_proxy_id;

ALTER TABLE api_key_message_audit
  DROP COLUMN IF EXISTS ttft_ms,
  DROP COLUMN IF EXISTS protocol;

ALTER TABLE user_api_keys
  DROP COLUMN IF EXISTS rpm_limit,
  DROP COLUMN IF EXISTS allowed_models,
  DROP COLUMN IF EXISTS expires_at;
