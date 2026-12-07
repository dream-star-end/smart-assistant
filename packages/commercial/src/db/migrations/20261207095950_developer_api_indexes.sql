-- no-transaction
-- order-dependency: 20261207095949_developer_api_and_antigravity_egress
-- OCV5-1117: Online CONCURRENTLY partial indexes for Antigravity egress proxy binding
-- and Developer API protocol message audit queries.
-- Both preflight and postflight verify exact btree access method, target table/schema,
-- validity, non-uniqueness, exact key columns/order, sort/nulls direction, default
-- opclass/collation, and canonical partial predicate so any misdefined same-name index
-- fails loud instead of being silently skipped by IF NOT EXISTS.

-- compat: read-only catalog preflight verifying any pre-existing same-name object in target schemas matches the exact 0363 index spec; mutates no schema or rows and is safe for pre-0363 binaries and rollbacks
DO $$
DECLARE
  bad_objects TEXT;
BEGIN
  SELECT string_agg(
           req.name || ' (' ||
           CASE WHEN c.relkind = 'i' THEN COALESCE(pg_get_indexdef(c.oid), 'invalid index')
                ELSE 'relkind=' || c.relkind::text END || ')',
           '; ' ORDER BY req.name
         )
    INTO bad_objects
    FROM (
      VALUES
        ('idx_gemini_oauth_accounts_egress_proxy', 'gemini_oauth_accounts'::regclass, 1::smallint,
         ARRAY['egress_proxy_id']::text[], ARRAY[0]::int2[], '(egress_proxy_id IS NOT NULL)'),
        ('idx_api_key_message_audit_protocol', 'api_key_message_audit'::regclass, 3::smallint,
         ARRAY['user_id', 'protocol', 'created_at']::text[], ARRAY[0, 0, 3]::int2[], '(protocol IS NOT NULL)')
    ) AS req(name, tbl, atts, cols, opts, pred)
    JOIN pg_class t ON t.oid = req.tbl
    JOIN pg_class c ON c.relname = req.name AND c.relnamespace = t.relnamespace
   WHERE NOT EXISTS (
     SELECT 1
       FROM pg_index i
       JOIN pg_am am ON am.oid = c.relam
      WHERE i.indexrelid = c.oid
        AND c.relkind = 'i' AND am.amname = 'btree' AND i.indrelid = req.tbl
        AND i.indisvalid AND i.indisready AND i.indislive
        AND NOT i.indisunique AND NOT i.indisprimary AND NOT i.indisexclusion
        AND i.indnatts = req.atts AND i.indnkeyatts = req.atts AND i.indexprs IS NULL
        AND (
          SELECT count(*)
            FROM unnest(i.indkey::int2[], i.indoption::int2[], i.indclass::oid[], i.indcollation::oid[])
                 WITH ORDINALITY AS u(attnum, opt, opc, coll, ord)
            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum AND NOT a.attisdropped
            JOIN pg_opclass oc ON oc.oid = u.opc
           WHERE a.attname::text = req.cols[u.ord::int]
             AND u.opt = req.opts[u.ord::int]
             AND oc.opcdefault AND oc.opcmethod = c.relam AND u.coll = a.attcollation
        ) = req.atts
        AND i.indpred IS NOT NULL AND pg_get_expr(i.indpred, i.indrelid) = req.pred
   );
  IF bad_objects IS NOT NULL THEN
    RAISE EXCEPTION '0363 fail-loud: conflicting, invalid, or mismatched index object(s) detected (%). Runbook: inspect pg_index/pg_class and DROP INDEX CONCURRENTLY <name>; then re-run migrate. Do not insert into schema_migrations.', bad_objects;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_gemini_oauth_accounts_egress_proxy
  ON gemini_oauth_accounts (egress_proxy_id)
  WHERE egress_proxy_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_api_key_message_audit_protocol
  ON api_key_message_audit (user_id, protocol, created_at DESC)
  WHERE protocol IS NOT NULL;

-- compat: read-only catalog postflight verifying both 0363 CONCURRENTLY partial btree indexes exist on expected tables, are valid/ready/live, and match exact keys, sort order, default opclass/collation, and partial predicates; mutates no schema or rows and rollback drops only these two indexes
DO $$
DECLARE
  missing_or_mismatched TEXT;
BEGIN
  SELECT string_agg(req.name, ', ' ORDER BY req.name)
    INTO missing_or_mismatched
    FROM (
      VALUES
        ('idx_gemini_oauth_accounts_egress_proxy', 'gemini_oauth_accounts'::regclass, 1::smallint,
         ARRAY['egress_proxy_id']::text[], ARRAY[0]::int2[], '(egress_proxy_id IS NOT NULL)'),
        ('idx_api_key_message_audit_protocol', 'api_key_message_audit'::regclass, 3::smallint,
         ARRAY['user_id', 'protocol', 'created_at']::text[], ARRAY[0, 0, 3]::int2[], '(protocol IS NOT NULL)')
    ) AS req(name, tbl, atts, cols, opts, pred)
    JOIN pg_class t ON t.oid = req.tbl
   WHERE NOT EXISTS (
     SELECT 1
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
       JOIN pg_am am ON am.oid = c.relam
      WHERE c.relname = req.name AND c.relnamespace = t.relnamespace
        AND c.relkind = 'i' AND am.amname = 'btree' AND i.indrelid = req.tbl
        AND i.indisvalid AND i.indisready AND i.indislive
        AND NOT i.indisunique AND NOT i.indisprimary AND NOT i.indisexclusion
        AND i.indnatts = req.atts AND i.indnkeyatts = req.atts AND i.indexprs IS NULL
        AND (
          SELECT count(*)
            FROM unnest(i.indkey::int2[], i.indoption::int2[], i.indclass::oid[], i.indcollation::oid[])
                 WITH ORDINALITY AS u(attnum, opt, opc, coll, ord)
            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum AND NOT a.attisdropped
            JOIN pg_opclass oc ON oc.oid = u.opc
           WHERE a.attname::text = req.cols[u.ord::int]
             AND u.opt = req.opts[u.ord::int]
             AND oc.opcdefault AND oc.opcmethod = c.relam AND u.coll = a.attcollation
        ) = req.atts
        AND i.indpred IS NOT NULL AND pg_get_expr(i.indpred, i.indrelid) = req.pred
   );
  IF missing_or_mismatched IS NOT NULL THEN
    RAISE EXCEPTION '0363 fail-loud: required partial index(es) missing, invalid, or mismatched (%). Runbook: DROP INDEX CONCURRENTLY <name>; then re-run migrate.', missing_or_mismatched;
  END IF;
END $$;
