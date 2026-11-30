-- Rollback for 0352_commercial_sites_overhaul_p0_p2.sql
-- Only run manually if 0352 must be reverted; additive tables/columns are otherwise safe to leave inert.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DROP TABLE IF EXISTS user_site_sso_codes;
DROP TABLE IF EXISTS user_site_referrals;
DROP TABLE IF EXISTS user_site_cron_jobs;
ALTER TABLE user_sites DROP COLUMN IF EXISTS source_dir;
ALTER TABLE user_sites DROP COLUMN IF EXISTS allow_indexing;
