-- order-dependency: 20261210034000_revoke_site_pay_balance_runtime_delete
-- 20261210041500_revoke_site_pay_all_runtime_delete.sql (commercial; OCV5-1172/OCV5-1183/OCV5-1185)
-- Final forward-only terminal verification & privilege/trigger/0144-cutover enforcement across all
-- 10 site-pay tables:
--   1) Unconditionally strips DELETE, TRUNCATE from PUBLIC on all 10 site-pay tables and strips
--      table + column UPDATE from PUBLIC on creator_earning_ledger and site_earnings_transfers
--      (verified via pg_class.relacl / pg_attribute.attacl aclexplode grantee=0 assertions, even
--      when openclaude_app has not been provisioned yet).
--   2) Ensures owner-proof BEFORE DELETE/TRUNCATE (and append-only BEFORE UPDATE) triggers are
--      installed on all 7 non-cascading financial/balance/quota/ledger tables.
--   3) Ensures fn_model_authority_grant_app_role(p_role) (0144 cutover entrypoint) invokes
--      fn_site_pay_tighten_runtime_privileges(p_role) so post-migration role provisioning cannot
--      re-introduce DELETE/UPDATE via GRANT ... ON ALL TABLES.
--   4) When openclaude_app exists, strips DELETE/TRUNCATE on all 10 tables and table + column
--      UPDATE on both append-only tables, asserting inheritance-aware ACLs fail-loud.
-- Rollback: db/rollbacks/20261210041500_revoke_site_pay_all_runtime_delete.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION fn_site_pay_forbid_destructive_dml() RETURNS TRIGGER
  LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'site-pay protected table % forbids runtime %', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;

REVOKE ALL ON FUNCTION fn_site_pay_forbid_destructive_dml() FROM PUBLIC;

CREATE OR REPLACE FUNCTION fn_site_pay_install_dml_guards() RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  t TEXT;
  no_del_tbls CONSTANT TEXT[] := ARRAY[
    'site_pay_daily_usage',
    'site_payment_orders',
    'site_pay_refunds',
    'site_creator_accounts',
    'creator_earning_ledger',
    'site_earnings_transfers',
    'creator_payout_requests'
  ];
  app_only_tbls CONSTANT TEXT[] := ARRAY[
    'creator_earning_ledger',
    'site_earnings_transfers'
  ];
BEGIN
  FOREACH t IN ARRAY no_del_tbls LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = to_regclass('public.' || quote_ident(t))
           AND tgname = 'trg_site_pay_no_delete_row'
           AND NOT tgisinternal
      ) THEN
        EXECUTE format(
          'CREATE TRIGGER trg_site_pay_no_delete_row BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()',
          t
        );
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = to_regclass('public.' || quote_ident(t))
           AND tgname = 'trg_site_pay_no_truncate_stmt'
           AND NOT tgisinternal
      ) THEN
        EXECUTE format(
          'CREATE TRIGGER trg_site_pay_no_truncate_stmt BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()',
          t
        );
      END IF;
    END IF;
  END LOOP;

  FOREACH t IN ARRAY app_only_tbls LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = to_regclass('public.' || quote_ident(t))
           AND tgname = 'trg_site_pay_no_update_row'
           AND NOT tgisinternal
      ) THEN
        EXECUTE format(
          'CREATE TRIGGER trg_site_pay_no_update_row BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()',
          t
        );
      END IF;
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION fn_site_pay_install_dml_guards() FROM PUBLIC;

CREATE OR REPLACE FUNCTION fn_site_pay_tighten_runtime_privileges(p_role TEXT DEFAULT NULL) RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  t TEXT;
  r RECORD;
  v_role TEXT;
  v_oid OID;
  all_tbls CONSTANT TEXT[] := ARRAY[
    'site_payment_configs',
    'site_payment_applications',
    'site_pay_daily_usage',
    'site_payment_orders',
    'site_pay_refunds',
    'site_creator_accounts',
    'creator_earning_ledger',
    'site_earnings_transfers',
    'creator_payout_requests',
    'site_pay_patrol_alerts'
  ];
  app_tbls CONSTANT TEXT[] := ARRAY[
    'creator_earning_ledger',
    'site_earnings_transfers'
  ];
BEGIN
  IF p_role IS NOT NULL AND btrim(p_role) <> '' THEN
    v_role := btrim(p_role);
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      RAISE EXCEPTION 'fn_site_pay_tighten_runtime_privileges: role % does not exist', v_role
        USING ERRCODE = 'undefined_object';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    v_role := 'openclaude_app';
  ELSE
    v_role := NULL;
  END IF;

  FOREACH t IN ARRAY all_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE public.%I FROM PUBLIC', t);
      IF EXISTS (
        SELECT 1
          FROM pg_class c,
               LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
         WHERE c.oid = v_oid
           AND a.grantee = 0
           AND a.privilege_type IN ('DELETE', 'TRUNCATE')
      ) THEN
        RAISE EXCEPTION '20261210041500 fail-loud: PUBLIC still holds DELETE/TRUNCATE on %', t;
      END IF;
    END IF;
  END LOOP;

  FOREACH t IN ARRAY app_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      EXECUTE format('REVOKE DELETE, UPDATE, TRUNCATE ON TABLE public.%I FROM PUBLIC', t);
      FOR r IN
        SELECT attname FROM pg_attribute
         WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped
      LOOP
        EXECUTE format('REVOKE UPDATE (%I) ON TABLE public.%I FROM PUBLIC', r.attname, t);
      END LOOP;
      IF EXISTS (
        SELECT 1
          FROM pg_class c,
               LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
         WHERE c.oid = v_oid
           AND a.grantee = 0
           AND a.privilege_type IN ('DELETE', 'UPDATE', 'TRUNCATE')
      ) OR EXISTS (
        SELECT 1
          FROM pg_attribute att,
               LATERAL aclexplode(att.attacl) a
         WHERE att.attrelid = v_oid
           AND att.attnum > 0
           AND NOT att.attisdropped
           AND att.attacl IS NOT NULL
           AND a.grantee = 0
           AND a.privilege_type = 'UPDATE'
      ) THEN
        RAISE EXCEPTION '20261210041500 fail-loud: PUBLIC still holds destructive privileges on append-only %', t;
      END IF;
    END IF;
  END LOOP;

  IF v_role IS NOT NULL THEN
    FOREACH t IN ARRAY all_tbls LOOP
      v_oid := to_regclass('public.' || quote_ident(t));
      IF v_oid IS NOT NULL THEN
        EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE public.%I FROM %I', t, v_role);
        IF has_table_privilege(v_role, v_oid, 'DELETE')
           OR has_table_privilege(v_role, v_oid, 'TRUNCATE') THEN
          RAISE EXCEPTION '20261210041500 fail-loud: % still holds DELETE/TRUNCATE on %', v_role, t;
        END IF;
      END IF;
    END LOOP;

    FOREACH t IN ARRAY app_tbls LOOP
      v_oid := to_regclass('public.' || quote_ident(t));
      IF v_oid IS NOT NULL THEN
        EXECUTE format('REVOKE DELETE, UPDATE, TRUNCATE ON TABLE public.%I FROM %I', t, v_role);
        FOR r IN
          SELECT attname FROM pg_attribute
           WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped
        LOOP
          EXECUTE format('REVOKE UPDATE (%I) ON TABLE public.%I FROM %I', r.attname, t, v_role);
        END LOOP;
        IF has_table_privilege(v_role, v_oid, 'DELETE')
           OR has_table_privilege(v_role, v_oid, 'UPDATE')
           OR has_table_privilege(v_role, v_oid, 'TRUNCATE')
           OR has_any_column_privilege(v_role, v_oid, 'UPDATE') THEN
          RAISE EXCEPTION '20261210041500 fail-loud: % still holds destructive privileges on append-only %', v_role, t;
        END IF;
      END IF;
    END LOOP;
  END IF;
END $$;

REVOKE ALL ON FUNCTION fn_site_pay_tighten_runtime_privileges(TEXT) FROM PUBLIC;

CREATE OR REPLACE FUNCTION fn_site_pay_provision_or_cutover_app_role(
  p_role TEXT DEFAULT 'openclaude_app',
  p_enable_login BOOLEAN DEFAULT TRUE
) RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  v_role TEXT := btrim(COALESCE(p_role, ''));
  v_can_alter_role BOOLEAN := FALSE;
  r RECORD;
  site_pay_all CONSTANT TEXT[] := ARRAY[
    'site_payment_configs',
    'site_payment_applications',
    'site_pay_daily_usage',
    'site_payment_orders',
    'site_pay_refunds',
    'site_creator_accounts',
    'creator_earning_ledger',
    'site_earnings_transfers',
    'creator_payout_requests',
    'site_pay_patrol_alerts'
  ];
  site_pay_mut CONSTANT TEXT[] := ARRAY[
    'site_payment_configs',
    'site_payment_applications',
    'site_pay_daily_usage',
    'site_payment_orders',
    'site_pay_refunds',
    'site_creator_accounts',
    'creator_payout_requests',
    'site_pay_patrol_alerts'
  ];
  site_pay_app CONSTANT TEXT[] := ARRAY[
    'creator_earning_ledger',
    'site_earnings_transfers'
  ];
  t TEXT;
BEGIN
  IF v_role = '' OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % does not exist', v_role
      USING ERRCODE = 'undefined_object';
  END IF;

  SELECT (rolsuper OR rolcreaterole)
    INTO v_can_alter_role
    FROM pg_roles
   WHERE rolname = current_user;

  IF v_can_alter_role THEN
    EXECUTE format('ALTER ROLE %I NOLOGIN', v_role);
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', v_role);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', v_role);

  FOR r IN
    SELECT tablename
      FROM pg_tables
     WHERE schemaname = 'public'
       AND NOT (tablename = ANY (site_pay_all))
       AND tablename NOT IN (
         'model_catalog',
         'model_aliases',
         'model_security_epoch',
         'model_runtime_requirements',
         'model_authority_deploy_state'
       )
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I', r.tablename, v_role);
  END LOOP;

  FOREACH t IN ARRAY site_pay_mut LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO %I', t, v_role);
    END IF;
  END LOOP;

  FOREACH t IN ARRAY site_pay_app LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO %I', t, v_role);
    END IF;
  END LOOP;

  IF to_regprocedure('public.fn_model_authority_grant_app_role(text)') IS NOT NULL THEN
    PERFORM fn_model_authority_grant_app_role(v_role);
  END IF;
  PERFORM fn_site_pay_tighten_runtime_privileges(v_role);

  IF p_enable_login AND v_can_alter_role THEN
    EXECUTE format('ALTER ROLE %I LOGIN', v_role);
  END IF;
END $$;

REVOKE ALL ON FUNCTION fn_site_pay_provision_or_cutover_app_role(TEXT, BOOLEAN) FROM PUBLIC;

DO $$
BEGIN
  IF to_regprocedure('public.fn_model_authority_grant_app_role(text)') IS NOT NULL THEN
    CREATE OR REPLACE FUNCTION fn_model_authority_grant_app_role(p_role TEXT) RETURNS VOID
      LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = p_role) THEN
        RAISE EXCEPTION 'fn_model_authority_grant_app_role: role % does not exist', p_role
          USING ERRCODE = 'undefined_object';
      END IF;

      EXECUTE format(
        'REVOKE ALL ON TABLE model_catalog, model_aliases, model_security_epoch, model_runtime_requirements, model_authority_deploy_state FROM %I', p_role);
      EXECUTE format(
        'GRANT SELECT ON TABLE model_catalog, model_aliases, model_security_epoch, model_runtime_requirements TO %I', p_role);

      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_stage_version(TEXT, TEXT, TEXT, TEXT, INTEGER, JSONB, INTEGER, BIGINT) FROM %I', p_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_switch_version(TEXT, TEXT, TEXT, TEXT, INTEGER, JSONB, INTEGER, BIGINT, INTEGER) FROM %I', p_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_activate(TEXT, BIGINT) FROM %I', p_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_disable(TEXT, BIGINT) FROM %I', p_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_activate_entry(BIGINT, INTEGER, BIGINT) FROM %I', p_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_disable_entry(BIGINT, INTEGER, BIGINT) FROM %I', p_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_retire_entry(BIGINT, BIGINT) FROM %I', p_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_drop_staged(TEXT, BIGINT) FROM %I', p_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_alias_set(TEXT, TEXT, BIGINT) FROM %I', p_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_alias_remove(TEXT) FROM %I', p_role);

      PERFORM fn_site_pay_tighten_runtime_privileges(p_role);
    END $fn$;

    REVOKE ALL ON FUNCTION fn_model_authority_grant_app_role(TEXT) FROM PUBLIC;
  END IF;
END $$;

SELECT fn_site_pay_tighten_runtime_privileges(NULL);
SELECT fn_site_pay_install_dml_guards();
