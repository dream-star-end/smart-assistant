-- no-transaction
-- order-dependency: 0362_developer_api_and_antigravity_egress
-- OCV5-1117: Online CONCURRENTLY partial indexes for Antigravity egress proxy binding
-- and Developer API protocol message audit queries.
-- Both preflight and postflight verify exact btree access method, target table/schema,
-- validity, non-uniqueness, exact key columns & order, sort/nulls direction, default
-- opclass & column collation, and exact canonical partial predicate so a misdefined
-- same-name index (e.g. WHERE egress_proxy_id IS NULL or wrong column order/direction)
-- always fails loud instead of being silently skipped by IF NOT EXISTS.

-- compat: read-only pg_class/pg_index/pg_am/pg_opclass preflight verifying any pre-existing same-name object in the target tables' schemas matches the exact 0363 index definition (btree, valid/ready/live, non-unique, exact key columns/order/direction, default opclass/collation, exact partial predicate); mutates no schema or rows and is safe for pre-0363 binaries and rollbacks
DO $$
DECLARE
  bad_objects TEXT;
BEGIN
  SELECT string_agg(
           req.name || ' (' ||
           CASE
             WHEN c.relkind = 'i' THEN COALESCE(pg_get_indexdef(c.oid), 'invalid index')
             ELSE 'relkind=' || c.relkind::text
           END || ')',
           '; ' ORDER BY req.name
         )
    INTO bad_objects
    FROM (
      VALUES
        (
          'idx_gemini_oauth_accounts_egress_proxy',
          'gemini_oauth_accounts'::regclass,
          1::smallint,
          ARRAY['egress_proxy_id']::text[],
          ARRAY[0]::int2[],
          '(egress_proxy_id IS NOT NULL)'
        ),
        (
          'idx_api_key_message_audit_protocol',
          'api_key_message_audit'::regclass,
          3::smallint,
          ARRAY['user_id', 'protocol', 'created_at']::text[],
          ARRAY[0, 0, 3]::int2[],
          '(protocol IS NOT NULL)'
        )
    ) AS req(name, tbl, expected_atts, expected_cols, expected_indoption, expected_pred)
    JOIN pg_class t ON t.oid = req.tbl
    JOIN pg_class c
      ON c.relname = req.name
     AND c.relnamespace = t.relnamespace
   WHERE NOT EXISTS (
     SELECT 1
       FROM pg_index i
       JOIN pg_am am ON am.oid = c.relam
      WHERE i.indexrelid = c.oid
        AND c.relkind = 'i'
        AND am.amname = 'btree'
        AND i.indrelid = req.tbl
        AND i.indisvalid
        AND i.indisready
        AND i.indislive
        AND NOT i.indisunique
        AND NOT i.indisprimary
        AND NOT i.indisexclusion
        AND i.indnatts = req.expected_atts
        AND i.indnkeyatts = req.expected_atts
        AND i.indexprs IS NULL
        AND ARRAY(
              SELECT a.attname::text
                FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a
                  ON a.attrelid = i.indrelid
                 AND a.attnum = k.attnum
                 AND NOT a.attisdropped
               ORDER BY k.ord
            ) = req.expected_cols
        AND ARRAY(
              SELECT opt.o::int2
                FROM unnest(i.indoption::int2[]) WITH ORDINALITY AS opt(o, ord)
               ORDER BY opt.ord
            ) = req.expected_indoption
        AND (
              SELECT count(*)
                FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a
                  ON a.attrelid = i.indrelid
                 AND a.attnum = k.attnum
                 AND NOT a.attisdropped
                JOIN unnest(i.indclass::oid[]) WITH ORDINALITY AS cls(opclass_oid, ord)
                  ON cls.ord = k.ord
                JOIN pg_opclass oc
                  ON oc.oid = cls.opclass_oid
                JOIN unnest(i.indcollation::oid[]) WITH ORDINALITY AS col(coll_oid, ord)
                  ON col.ord = k.ord
               WHERE oc.opcdefault
                 AND oc.opcmethod = c.relam
                 AND col.coll_oid = a.attcollation
            ) = req.expected_atts
        AND i.indpred IS NOT NULL
        AND pg_get_expr(i.indpred, i.indrelid) = req.expected_pred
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

-- compat: read-only pg_class/pg_index/pg_am/pg_opclass postflight verifying both new 0363 CONCURRENTLY partial non-unique btree indexes exist on the expected tables, are valid/ready/live, and match exact key columns, order, sort direction, default opclass/collation, and partial predicates; mutates no schema or rows and rollback drops only these two indexes
DO $$
DECLARE
  missing_or_mismatched TEXT;
BEGIN
  SELECT string_agg(req.name, ', ' ORDER BY req.name)
    INTO missing_or_mismatched
    FROM (
      VALUES
        (
          'idx_gemini_oauth_accounts_egress_proxy',
          'gemini_oauth_accounts'::regclass,
          1::smallint,
          ARRAY['egress_proxy_id']::text[],
          ARRAY[0]::int2[],
          '(egress_proxy_id IS NOT NULL)'
        ),
        (
          'idx_api_key_message_audit_protocol',
          'api_key_message_audit'::regclass,
          3::smallint,
          ARRAY['user_id', 'protocol', 'created_at']::text[],
          ARRAY[0, 0, 3]::int2[],
          '(protocol IS NOT NULL)'
        )
    ) AS req(name, tbl, expected_atts, expected_cols, expected_indoption, expected_pred)
    JOIN pg_class t ON t.oid = req.tbl
   WHERE NOT EXISTS (
     SELECT 1
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
       JOIN pg_am am ON am.oid = c.relam
      WHERE c.relname = req.name
        AND c.relnamespace = t.relnamespace
        AND c.relkind = 'i'
        AND am.amname = 'btree'
        AND i.indrelid = req.tbl
        AND i.indisvalid
        AND i.indisready
        AND i.indislive
        AND NOT i.indisunique
        AND NOT i.indisprimary
        AND NOT i.indisexclusion
        AND i.indnatts = req.expected_atts
        AND i.indnkeyatts = req.expected_atts
        AND i.indexprs IS NULL
        AND ARRAY(
              SELECT a.attname::text
                FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a
                  ON a.attrelid = i.indrelid
                 AND a.attnum = k.attnum
                 AND NOT a.attisdropped
               ORDER BY k.ord
            ) = req.expected_cols
        AND ARRAY(
              SELECT opt.o::int2
                FROM unnest(i.indoption::int2[]) WITH ORDINALITY AS opt(o, ord)
               ORDER BY opt.ord
            ) = req.expected_indoption
        AND (
              SELECT count(*)
                FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a
                  ON a.attrelid = i.indrelid
                 AND a.attnum = k.attnum
                 AND NOT a.attisdropped
                JOIN unnest(i.indclass::oid[]) WITH ORDINALITY AS cls(opclass_oid, ord)
                  ON cls.ord = k.ord
                JOIN pg_opclass oc
                  ON oc.oid = cls.opclass_oid
                JOIN unnest(i.indcollation::oid[]) WITH ORDINALITY AS col(coll_oid, ord)
                  ON col.ord = k.ord
               WHERE oc.opcdefault
                 AND oc.opcmethod = c.relam
                 AND col.coll_oid = a.attcollation
            ) = req.expected_atts
        AND i.indpred IS NOT NULL
        AND pg_get_expr(i.indpred, i.indrelid) = req.expected_pred
   );
  IF missing_or_mismatched IS NOT NULL THEN
    RAISE EXCEPTION '0363 fail-loud: required partial index(es) missing, invalid, or mismatched (%). Runbook: DROP INDEX CONCURRENTLY <name>; then re-run migrate.', missing_or_mismatched;
  END IF;
END $$;
