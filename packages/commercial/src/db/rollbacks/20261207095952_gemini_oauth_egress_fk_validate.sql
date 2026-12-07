-- Rollback for 0365_gemini_oauth_egress_fk_validate.sql (OCV5-1117)
-- 0365 only marks gemini_oauth_accounts_egress_proxy_id_fkey as VALID; dropping the
-- constraint itself is handled by rollbacks/0364_gemini_oauth_egress_fk_not_valid.sql.
SELECT 1;
