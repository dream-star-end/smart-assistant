-- order-dependency: 20261208160001_tape_payload_compression_and_tier
-- 20261209140850_pre_revoke_site_pay_runtime_delete.sql (commercial; OCV5-1172/OCV5-1183/OCV5-1185)
-- Pure ACL-only pre-tightening transaction (ZERO CREATE TRIGGER / ZERO SHARE ROW EXCLUSIVE table
-- locks, so concurrent DML on existing tables cannot cause lock_timeout rollback of ACL revokes):
--   1) Commits BEFORE any pending 20261209140860..20261209150004 migration step so partially-
--      upgraded databases lose DELETE/TRUNCATE (and append-only UPDATE) in an independent low-lock
--      transaction before trigger installation or 150004 unique-index validation runs.
--   2) Unconditionally cleans PUBLIC even when openclaude_app does not exist yet at migrate time.
--   3) Hooks 0144 fn_model_authority_grant_app_role(p_role) AND provides atomic transactional
--      cutover helper fn_site_pay_provision_or_cutover_app_role(p_role, p_enable_login) so post-
--      migration role provisioning never grants a non-atomic window of DELETE/UPDATE privileges.
-- Rollback: db/rollbacks/20261209140850_pre_revoke_site_pay_runtime_delete.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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

  -- 1. Unconditionally strip destructive privileges from PUBLIC on all existing site-pay tables.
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
        RAISE EXCEPTION 'site-pay privilege guard fail-loud: PUBLIC still holds DELETE/TRUNCATE on %', t;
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
        RAISE EXCEPTION 'site-pay privilege guard fail-loud: PUBLIC still holds destructive privileges on append-only %', t;
      END IF;
    END IF;
  END LOOP;

  -- 2. When target runtime role exists, strip destructive privileges and assert inheritance-aware ACLs.
  IF v_role IS NOT NULL THEN
    FOREACH t IN ARRAY all_tbls LOOP
      v_oid := to_regclass('public.' || quote_ident(t));
      IF v_oid IS NOT NULL THEN
        EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE public.%I FROM %I', t, v_role);
        IF has_table_privilege(v_role, v_oid, 'DELETE')
           OR has_table_privilege(v_role, v_oid, 'TRUNCATE') THEN
          RAISE EXCEPTION 'site-pay privilege guard fail-loud: % still holds DELETE/TRUNCATE on %', v_role, t;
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
          RAISE EXCEPTION 'site-pay privilege guard fail-loud: % still holds destructive privileges on append-only %', v_role, t;
        END IF;
      END IF;
    END LOOP;
  END IF;
END $$;

REVOKE ALL ON FUNCTION fn_site_pay_tighten_runtime_privileges(TEXT) FROM PUBLIC;

-- Atomic single-transaction app-role cutover helper: grants public schema DML WITHOUT ever granting
-- DELETE/TRUNCATE on site-pay tables or UPDATE on append-only ledgers, runs 0144 + site-pay
-- privilege tightening and assertions in the same transaction, and only enables LOGIN at the end.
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

  -- Grant DML table-by-table, excluding site-pay tables from DELETE from the start.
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
