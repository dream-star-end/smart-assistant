-- order-dependency: 20261209151000_revoke_site_earnings_runtime_write
-- 20261210034000_revoke_site_pay_balance_runtime_delete.sql (commercial; OCV5-1172/OCV5-1183)
-- Dedicated forward-only migration version stripping ALL PUBLIC table/column privileges and
-- runtime DELETE/TRUNCATE (plus append-only UPDATE) on balance-bearing and financial site-pay tables.
-- Idempotent; mutates no schema or rows.

-- compat: strips all PUBLIC table/column privileges on balance-bearing site-pay tables and revokes DELETE/TRUNCATE from openclaude_app; normal owner and authorized app queries remain intact
DO $$
DECLARE
  t TEXT;
  r RECORD;
  v_oid OID;
  protected CONSTANT TEXT[] := ARRAY[
    'site_creator_accounts',
    'site_payment_orders',
    'site_pay_refunds',
    'creator_payout_requests',
    'site_pay_daily_usage',
    'creator_earning_ledger',
    'site_earnings_transfers'
  ];
  append_only CONSTANT TEXT[] := ARRAY[
    'creator_earning_ledger',
    'site_earnings_transfers'
  ];
BEGIN
  FOREACH t IN ARRAY protected LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC CASCADE', t);
      FOR r IN
        SELECT attname FROM pg_attribute
         WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped
      LOOP
        EXECUTE format('REVOKE ALL (%I) ON TABLE public.%I FROM PUBLIC CASCADE', r.attname, t);
      END LOOP;

      IF EXISTS (
        SELECT 1
          FROM pg_class c,
               LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
         WHERE c.oid = v_oid AND a.grantee = 0
      ) OR EXISTS (
        SELECT 1
          FROM pg_attribute att,
               LATERAL aclexplode(att.attacl) a
         WHERE att.attrelid = v_oid
           AND att.attnum > 0
           AND NOT att.attisdropped
           AND att.attacl IS NOT NULL
           AND a.grantee = 0
      ) THEN
        RAISE EXCEPTION '20261210034000 fail-loud: PUBLIC still holds table or column privilege(s) on %', t;
      END IF;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    FOREACH t IN ARRAY protected LOOP
      v_oid := to_regclass('public.' || quote_ident(t));
      IF v_oid IS NOT NULL THEN
        EXECUTE format('REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM openclaude_app CASCADE', t);
        IF has_table_privilege('openclaude_app', v_oid, 'DELETE')
           OR has_table_privilege('openclaude_app', v_oid, 'TRUNCATE') THEN
          RAISE EXCEPTION '20261210034000 fail-loud: openclaude_app still holds DELETE/TRUNCATE on %', t;
        END IF;
      END IF;
    END LOOP;

    FOREACH t IN ARRAY append_only LOOP
      v_oid := to_regclass('public.' || quote_ident(t));
      IF v_oid IS NOT NULL THEN
        EXECUTE format('REVOKE DELETE, UPDATE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM openclaude_app CASCADE', t);
        FOR r IN
          SELECT attname FROM pg_attribute
           WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped
        LOOP
          EXECUTE format('REVOKE UPDATE (%I), REFERENCES (%I) ON TABLE public.%I FROM openclaude_app CASCADE', r.attname, r.attname, t);
        END LOOP;
        IF has_table_privilege('openclaude_app', v_oid, 'DELETE')
           OR has_table_privilege('openclaude_app', v_oid, 'UPDATE')
           OR has_table_privilege('openclaude_app', v_oid, 'TRUNCATE')
           OR has_any_column_privilege('openclaude_app', v_oid, 'UPDATE') THEN
          RAISE EXCEPTION '20261210034000 fail-loud: openclaude_app still holds write-destructive privileges on %', t;
        END IF;
      END IF;
    END LOOP;
  END IF;
END $$;
