-- order-dependency: 0363_developer_api_indexes
-- OCV5-1117: Add NOT VALID foreign key from gemini_oauth_accounts.egress_proxy_id to
-- egress_proxies(id) in its own short metadata-only transaction after 0362 released all
-- ADD COLUMN locks and 0363 created the supporting partial index. No table scan runs here;
-- VALIDATE CONSTRAINT runs in a separate committed transaction in 0365.

SET LOCAL lock_timeout = '5s';

-- compat: adds NOT VALID foreign key on newly added nullable column gemini_oauth_accounts.egress_proxy_id in its own short metadata-only transaction (after 0362 committed and released user_api_keys/api_key_message_audit locks); performs no table scan and pre-0362 binaries leave egress_proxy_id NULL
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
