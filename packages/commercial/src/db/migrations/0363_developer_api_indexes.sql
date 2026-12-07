-- no-transaction
-- order-dependency: 0362_developer_api_and_antigravity_egress
-- OCV5-1117: Online CONCURRENTLY partial indexes for Antigravity egress proxy binding
-- and Developer API protocol message audit queries.

-- compat: read-only pg_class/pg_index preflight checking only the two new 0363 index names in the target tables' schemas for invalid, wrong-table, non-index, or unexpectedly unique objects; mutates no schema or rows and is safe for pre-0363 binaries and rollbacks
DO $$
DECLARE
  bad_objects TEXT;
BEGIN
  SELECT string_agg(req.name || ' (' || c.relkind::text || ')', ', ' ORDER BY req.name)
    INTO bad_objects
    FROM (
      VALUES
        ('idx_gemini_oauth_accounts_egress_proxy', 'gemini_oauth_accounts'::regclass),
        ('idx_api_key_message_audit_protocol', 'api_key_message_audit'::regclass)
    ) AS req(name, tbl)
    JOIN pg_class t ON t.oid = req.tbl
    JOIN pg_class c
      ON c.relname = req.name
     AND c.relnamespace = t.relnamespace
    LEFT JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.relkind <> 'i'
      OR i.indexrelid IS NULL
      OR NOT i.indisvalid
      OR i.indrelid IS DISTINCT FROM req.tbl
      OR i.indisunique;
  IF bad_objects IS NOT NULL THEN
    RAISE EXCEPTION '0363 fail-loud: conflicting or invalid index object(s) detected (%). Runbook: inspect pg_index/pg_class and DROP INDEX CONCURRENTLY <name> if invalid; then re-run migrate. Do not insert into schema_migrations.', bad_objects;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_gemini_oauth_accounts_egress_proxy
  ON gemini_oauth_accounts (egress_proxy_id)
  WHERE egress_proxy_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_api_key_message_audit_protocol
  ON api_key_message_audit (user_id, protocol, created_at DESC)
  WHERE protocol IS NOT NULL;

-- compat: read-only pg_class/pg_index postflight verifying both new 0363 CONCURRENTLY partial non-unique indexes exist on the expected tables and are valid; mutates no schema or rows and rollback drops only these two indexes
DO $$
DECLARE
  missing_or_invalid TEXT;
BEGIN
  SELECT string_agg(req.name, ', ' ORDER BY req.name)
    INTO missing_or_invalid
    FROM (
      VALUES
        ('idx_gemini_oauth_accounts_egress_proxy', 'gemini_oauth_accounts'::regclass),
        ('idx_api_key_message_audit_protocol', 'api_key_message_audit'::regclass)
    ) AS req(name, tbl)
    JOIN pg_class t ON t.oid = req.tbl
   WHERE NOT EXISTS (
     SELECT 1
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.relname = req.name
        AND c.relnamespace = t.relnamespace
        AND c.relkind = 'i'
        AND i.indrelid = req.tbl
        AND i.indisvalid
        AND NOT i.indisunique
        AND i.indpred IS NOT NULL
   );
  IF missing_or_invalid IS NOT NULL THEN
    RAISE EXCEPTION '0363 fail-loud: required partial index(es) missing or invalid (%). Runbook: DROP INDEX CONCURRENTLY <name>; then re-run migrate.', missing_or_invalid;
  END IF;
END $$;
