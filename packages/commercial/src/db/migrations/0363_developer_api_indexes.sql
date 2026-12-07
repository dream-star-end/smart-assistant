-- no-transaction
-- order-dependency: 0362_developer_api_and_antigravity_egress
-- OCV5-1117: Online CONCURRENTLY partial indexes for Antigravity egress proxy binding
-- and Developer API protocol message audit queries.

-- compat: read-only pg_class/pg_index preflight checking only the two new 0363 index names for indisvalid=false; mutates no schema or rows and is safe for pre-0363 binaries and rollbacks
DO $$
DECLARE
  invalid_names TEXT;
BEGIN
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
    INTO invalid_names
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.relname IN (
     'idx_gemini_oauth_accounts_egress_proxy',
     'idx_api_key_message_audit_protocol'
   )
     AND NOT i.indisvalid;
  IF invalid_names IS NOT NULL THEN
    RAISE EXCEPTION '0363 fail-loud: invalid index(es) detected (%). Runbook: DROP INDEX CONCURRENTLY <name>; then re-run migrate. Do not insert into schema_migrations.', invalid_names;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_gemini_oauth_accounts_egress_proxy
  ON gemini_oauth_accounts (egress_proxy_id)
  WHERE egress_proxy_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_api_key_message_audit_protocol
  ON api_key_message_audit (user_id, protocol, created_at DESC)
  WHERE protocol IS NOT NULL;

-- compat: read-only pg_class/pg_index postflight verifying both new 0363 CONCURRENTLY indexes are valid; mutates no schema or rows and rollback drops only these two indexes
DO $$
DECLARE
  missing_or_invalid TEXT;
BEGIN
  SELECT string_agg(req.name, ', ' ORDER BY req.name)
    INTO missing_or_invalid
    FROM (
      VALUES
        ('idx_gemini_oauth_accounts_egress_proxy'),
        ('idx_api_key_message_audit_protocol')
    ) AS req(name)
   WHERE NOT EXISTS (
     SELECT 1
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.relname = req.name
        AND i.indisvalid
   );
  IF missing_or_invalid IS NOT NULL THEN
    RAISE EXCEPTION '0363 fail-loud: required index(es) missing or invalid (%). Runbook: DROP INDEX CONCURRENTLY <name>; then re-run migrate.', missing_or_invalid;
  END IF;
END $$;
