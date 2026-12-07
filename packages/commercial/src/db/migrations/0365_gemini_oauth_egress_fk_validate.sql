-- order-dependency: 0364_gemini_oauth_egress_fk_not_valid
-- OCV5-1117: Validate gemini_oauth_accounts_egress_proxy_id_fkey in its own dedicated
-- transaction after 0362 (ADD COLUMN) and 0364 (ADD CONSTRAINT NOT VALID) have committed.
-- VALIDATE CONSTRAINT acquires only SHARE UPDATE EXCLUSIVE on gemini_oauth_accounts and
-- ROW SHARE on egress_proxies, allowing concurrent SELECT/INSERT/UPDATE/DELETE without blocking.

SET LOCAL lock_timeout = '5s';

-- compat: validates NOT VALID FK gemini_oauth_accounts_egress_proxy_id_fkey in an independent transaction after 0362 and 0364 committed; acquires SHARE UPDATE EXCLUSIVE only (never blocks reads/writes) and all pre-0362 rows have egress_proxy_id IS NULL
ALTER TABLE gemini_oauth_accounts
  VALIDATE CONSTRAINT gemini_oauth_accounts_egress_proxy_id_fkey;
