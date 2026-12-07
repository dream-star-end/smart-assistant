-- no-transaction
-- Rollback for 0363_developer_api_indexes.sql (OCV5-1117; run outside transaction)
DROP INDEX CONCURRENTLY IF EXISTS idx_api_key_message_audit_protocol;
DROP INDEX CONCURRENTLY IF EXISTS idx_gemini_oauth_accounts_egress_proxy;
