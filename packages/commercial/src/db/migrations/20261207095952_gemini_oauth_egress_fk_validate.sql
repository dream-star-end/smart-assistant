-- order-dependency: 20261207095951_gemini_oauth_egress_fk_not_valid
-- lock-timeout: 5s
-- OCV5-1117: Validate gemini_oauth_accounts_egress_proxy_id_fkey in its own dedicated
-- transaction after 0362 (ADD COLUMN) and 0364 (ADD CONSTRAINT NOT VALID) have committed.
-- Preflight verifies the constraint exists and matches the exact expected FK definition
-- (contype='f', local/referenced tables & columns, ON DELETE SET NULL, ON UPDATE NO ACTION,
-- MATCH SIMPLE, non-deferrable) before scanning; VALIDATE CONSTRAINT acquires only
-- SHARE UPDATE EXCLUSIVE on gemini_oauth_accounts and ROW SHARE on egress_proxies,
-- allowing concurrent SELECT/INSERT/UPDATE/DELETE without blocking; postflight re-verifies
-- the exact definition and convalidated=true under the acquired lock before COMMIT.

SET LOCAL lock_timeout = '5s';

-- compat: read-only pg_constraint preflight verifying gemini_oauth_accounts_egress_proxy_id_fkey exists with exact FK definition (ON DELETE SET NULL) before validating; mutates no schema or rows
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
    RAISE EXCEPTION '0365 fail-loud: constraint gemini_oauth_accounts_egress_proxy_id_fkey missing on gemini_oauth_accounts; run 0364 first.';
  END IF;

  IF existing.contype IS DISTINCT FROM 'f'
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
    RAISE EXCEPTION '0365 fail-loud: refusing to validate gemini_oauth_accounts_egress_proxy_id_fkey with unexpected definition (%) — expected FOREIGN KEY (egress_proxy_id) REFERENCES egress_proxies(id) ON DELETE SET NULL.',
      existing.condef;
  END IF;
END $$;

-- compat: validates NOT VALID FK gemini_oauth_accounts_egress_proxy_id_fkey in an independent transaction after 0362 and 0364 committed; acquires SHARE UPDATE EXCLUSIVE only (never blocks reads/writes) and all pre-0362 rows have egress_proxy_id IS NULL
ALTER TABLE gemini_oauth_accounts
  VALIDATE CONSTRAINT gemini_oauth_accounts_egress_proxy_id_fkey;

-- compat: read-only pg_constraint postflight re-verifying exact FK definition (ON DELETE SET NULL) and convalidated=true under the SHARE UPDATE EXCLUSIVE lock held by VALIDATE CONSTRAINT before COMMIT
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
         c.convalidated,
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
    RAISE EXCEPTION '0365 fail-loud: constraint gemini_oauth_accounts_egress_proxy_id_fkey missing after VALIDATE CONSTRAINT; rolling back.';
  END IF;

  IF existing.convalidated IS DISTINCT FROM TRUE
     OR existing.contype IS DISTINCT FROM 'f'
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
    RAISE EXCEPTION '0365 fail-loud: post-validate check failed for gemini_oauth_accounts_egress_proxy_id_fkey (validated=%, def=%); rolling back.',
      existing.convalidated,
      existing.condef;
  END IF;
END $$;
