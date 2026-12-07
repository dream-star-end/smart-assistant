-- Rollback for 0364_gemini_oauth_egress_fk_not_valid.sql (OCV5-1117)
SET LOCAL lock_timeout = '5s';

ALTER TABLE gemini_oauth_accounts
  DROP CONSTRAINT IF EXISTS gemini_oauth_accounts_egress_proxy_id_fkey;
