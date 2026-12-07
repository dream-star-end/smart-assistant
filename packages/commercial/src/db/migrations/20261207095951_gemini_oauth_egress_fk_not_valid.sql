-- order-dependency: 20261207095950_developer_api_indexes
-- lock-timeout: 5s
-- OCV5-1117: Add NOT VALID foreign key from gemini_oauth_accounts.egress_proxy_id to
-- egress_proxies(id) in its own short metadata-only transaction after 0362 released all
-- ADD COLUMN locks and 0363 created the supporting partial index. No table scan runs here;
-- VALIDATE CONSTRAINT runs in a separate committed transaction in 0365.
-- If a constraint named gemini_oauth_accounts_egress_proxy_id_fkey already exists on
-- gemini_oauth_accounts, verify its exact catalog definition (contype='f', local/referenced
-- tables & columns, ON DELETE SET NULL, ON UPDATE NO ACTION, MATCH SIMPLE, non-deferrable)
-- and abort loudly on any mismatch instead of silently skipping creation.

SET LOCAL lock_timeout = '5s';

-- compat: adds NOT VALID foreign key on newly added nullable column gemini_oauth_accounts.egress_proxy_id in its own short metadata-only transaction (after 0362 committed and released user_api_keys/api_key_message_audit locks); performs no table scan, verifies any pre-existing same-name constraint's exact definition before skipping, and pre-0362 binaries leave egress_proxy_id NULL
DO $$
DECLARE
  existing RECORD;
BEGIN
  SELECT c.contype,
         c.conrelid,
         c.confrelid,
         c.confdeltype,
         c.confupdtype,
         c.confmatchtype,
         c.condeferrable,
         c.condeferred,
         cardinality(c.conkey) AS local_col_count,
         cardinality(c.confkey) AS ref_col_count,
         ARRAY(
           SELECT a.attname::text
             FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a
               ON a.attrelid = c.conrelid
              AND a.attnum = k.attnum
              AND NOT a.attisdropped
            ORDER BY k.ord
         ) AS local_cols,
         ARRAY(
           SELECT a.attname::text
             FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a
               ON a.attrelid = c.confrelid
              AND a.attnum = k.attnum
              AND NOT a.attisdropped
            ORDER BY k.ord
         ) AS ref_cols,
         pg_get_constraintdef(c.oid) AS condef
    INTO existing
    FROM pg_constraint c
   WHERE c.conname = 'gemini_oauth_accounts_egress_proxy_id_fkey'
     AND c.conrelid = 'gemini_oauth_accounts'::regclass;

  IF NOT FOUND THEN
    ALTER TABLE gemini_oauth_accounts
      ADD CONSTRAINT gemini_oauth_accounts_egress_proxy_id_fkey
      FOREIGN KEY (egress_proxy_id) REFERENCES egress_proxies(id)
      ON DELETE SET NULL NOT VALID;
  ELSIF existing.contype IS DISTINCT FROM 'f'
     OR existing.conrelid IS DISTINCT FROM 'gemini_oauth_accounts'::regclass
     OR existing.confrelid IS DISTINCT FROM 'egress_proxies'::regclass
     OR existing.local_col_count IS DISTINCT FROM 1
     OR existing.ref_col_count IS DISTINCT FROM 1
     OR existing.local_cols IS DISTINCT FROM ARRAY['egress_proxy_id']::text[]
     OR existing.ref_cols IS DISTINCT FROM ARRAY['id']::text[]
     OR existing.confdeltype IS DISTINCT FROM 'n'
     OR existing.confupdtype IS DISTINCT FROM 'a'
     OR existing.confmatchtype IS DISTINCT FROM 's'
     OR existing.condeferrable IS DISTINCT FROM FALSE
     OR existing.condeferred IS DISTINCT FROM FALSE
  THEN
    RAISE EXCEPTION '0364 fail-loud: existing constraint gemini_oauth_accounts_egress_proxy_id_fkey on gemini_oauth_accounts has unexpected definition (%) — expected FOREIGN KEY (egress_proxy_id) REFERENCES egress_proxies(id) ON DELETE SET NULL; aborting instead of skipping.',
      existing.condef;
  END IF;
END $$;
