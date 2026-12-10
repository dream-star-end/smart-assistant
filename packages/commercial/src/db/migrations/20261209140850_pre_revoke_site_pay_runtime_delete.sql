-- order-dependency: 20261208160001_tape_payload_compression_and_tier
-- 20261209140850_pre_revoke_site_pay_runtime_delete.sql (commercial; OCV5-1172/OCV5-1183/OCV5-1185)
-- Pure ACL-only pre-tightening transaction (ZERO CREATE TRIGGER / ZERO SHARE ROW EXCLUSIVE table
-- locks, so concurrent DML on existing tables cannot cause lock_timeout rollback of ACL revokes):
--   1) Commits BEFORE any pending 20261209140860..20261209150004 migration step so partially-
--      upgraded databases lose PUBLIC, grant-option, and unauthorized non-owner privileges in an
--      independent low-lock transaction before trigger installation or 150004 runs.
--   2) Unconditionally strips ALL table-level, column-level, and sequence-level privileges from
--      PUBLIC on all 10 site-pay tables and both sequences, strips GRANT OPTION (with CASCADE)
--      from all non-owner roles, strips non-owner EXECUTE on site-pay helper functions, and
--      asserts inheritance- and SET-ROLE-aware effective privileges across pg_roles.
--   3) Hooks 0144 fn_model_authority_grant_app_role(p_role) AND provides atomic transactional
--      cutover helper fn_site_pay_provision_or_cutover_app_role(p_role, p_enable_login).
-- Rollback: db/rollbacks/20261209140850_pre_revoke_site_pay_runtime_delete.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: additive/idempotent helper function stripping PUBLIC, grant options, and unauthorized runtime/inherited/SET-ROLE write privileges on site-pay objects
CREATE OR REPLACE FUNCTION fn_site_pay_tighten_runtime_privileges(p_role TEXT DEFAULT NULL) RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  t TEXT;
  s TEXT;
  fn_sig TEXT;
  r RECORD;
  g RECORD;
  rl RECORD;
  eff RECORD;
  v_role TEXT;
  v_oid OID;
  v_owner_oid OID;
  v_is_allowed_writer BOOLEAN;
  v_role_is_writer BOOLEAN := FALSE;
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
  all_seqs CONSTANT TEXT[] := ARRAY[
    'site_payment_orders_id_seq',
    'creator_earning_ledger_id_seq'
  ];
  helper_fns CONSTANT TEXT[] := ARRAY[
    'public.fn_site_pay_forbid_destructive_dml()',
    'public.fn_site_pay_install_dml_guards()',
    'public.fn_site_pay_tighten_runtime_privileges(text)',
    'public.fn_site_pay_provision_or_cutover_app_role(text,boolean)',
    'public.fn_model_authority_grant_app_role(text)'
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

  IF v_role IS NOT NULL AND v_role NOT IN (
    'openclaude_model_admin',
    'openclaude_model_deploy',
    'oc_v5_selfhost_catalog_admin',
    'oc_v5_selfhost_model_deploy'
  ) THEN
    v_role_is_writer := TRUE;
  END IF;

  -- 1. Strip ALL PUBLIC privileges, ALL non-owner GRANT OPTIONs (cascading downstream sub-grants),
  --    and ALL unauthorized non-owner privileges across all 10 site-pay tables and columns.
  FOREACH t IN ARRAY all_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      SELECT relowner INTO v_owner_oid FROM pg_class WHERE oid = v_oid;

      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC CASCADE', t);
      FOR r IN
        SELECT attname FROM pg_attribute
         WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped
      LOOP
        EXECUTE format('REVOKE ALL (%I) ON TABLE public.%I FROM PUBLIC CASCADE', r.attname, t);
      END LOOP;

      FOR g IN
        SELECT DISTINCT pr.rolname
          FROM pg_roles pr
         WHERE pr.oid IN (
                 SELECT a.grantee
                   FROM pg_class c,
                        LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
                  WHERE c.oid = v_oid AND a.grantee <> 0 AND a.grantee <> v_owner_oid
                 UNION
                 SELECT a.grantor
                   FROM pg_class c,
                        LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
                  WHERE c.oid = v_oid AND a.grantor <> 0 AND a.grantor <> v_owner_oid
                 UNION
                 SELECT a.grantee
                   FROM pg_attribute att,
                        LATERAL aclexplode(att.attacl) a
                  WHERE att.attrelid = v_oid
                    AND att.attnum > 0
                    AND NOT att.attisdropped
                    AND att.attacl IS NOT NULL
                    AND a.grantee <> 0
                    AND a.grantee <> v_owner_oid
                 UNION
                 SELECT a.grantor
                   FROM pg_attribute att,
                        LATERAL aclexplode(att.attacl) a
                  WHERE att.attrelid = v_oid
                    AND att.attnum > 0
                    AND NOT att.attisdropped
                    AND att.attacl IS NOT NULL
                    AND a.grantor <> 0
                    AND a.grantor <> v_owner_oid
               )
      LOOP
        -- First cascade-revoke GRANT OPTION so any downstream sub-grants issued by g are removed.
        EXECUTE format('REVOKE GRANT OPTION FOR ALL ON TABLE public.%I FROM %I CASCADE', t, g.rolname);
        FOR r IN
          SELECT attname FROM pg_attribute
           WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped
        LOOP
          EXECUTE format(
            'REVOKE GRANT OPTION FOR ALL (%I) ON TABLE public.%I FROM %I CASCADE',
            r.attname, t, g.rolname
          );
        END LOOP;

        v_is_allowed_writer := (
          g.rolname = 'openclaude_app'
          OR (v_role_is_writer AND g.rolname = v_role)
        );
        IF v_is_allowed_writer THEN
          EXECUTE format(
            'REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE',
            t, g.rolname
          );
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped
          LOOP
            EXECUTE format('REVOKE REFERENCES (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, t, g.rolname);
          END LOOP;
          IF t = ANY (app_tbls) THEN
            EXECUTE format('REVOKE UPDATE ON TABLE public.%I FROM %I CASCADE', t, g.rolname);
            FOR r IN
              SELECT attname FROM pg_attribute
               WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped
            LOOP
              EXECUTE format('REVOKE UPDATE (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, t, g.rolname);
            END LOOP;
          END IF;
        ELSIF g.rolname IN ('openclaude_model_deploy', 'oc_v5_selfhost_model_deploy') THEN
          EXECUTE format(
            'REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE',
            t, g.rolname
          );
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped
          LOOP
            EXECUTE format(
              'REVOKE INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE public.%I FROM %I CASCADE',
              r.attname, r.attname, r.attname, t, g.rolname
            );
          END LOOP;
        ELSE
          EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I CASCADE', t, g.rolname);
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped
          LOOP
            EXECUTE format('REVOKE ALL (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, t, g.rolname);
          END LOOP;
        END IF;
      END LOOP;

      -- Catalog ACL invariants: ZERO PUBLIC grants, ZERO non-owner GRANT OPTIONs or non-owner grantors,
      -- ZERO non-owner DELETE/TRUNCATE/REFERENCES/TRIGGER (or append-only UPDATE).
      IF EXISTS (
        SELECT 1
          FROM pg_class c,
               LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
         WHERE c.oid = v_oid
           AND (
             a.grantee = 0
             OR (
               a.grantee <> v_owner_oid
               AND (
                 a.is_grantable
                 OR a.grantor <> v_owner_oid
                 OR a.privilege_type IN ('DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
                 OR (t = ANY (app_tbls) AND a.privilege_type = 'UPDATE')
               )
             )
           )
      ) OR EXISTS (
        SELECT 1
          FROM pg_attribute att,
               LATERAL aclexplode(att.attacl) a
         WHERE att.attrelid = v_oid
           AND att.attnum > 0
           AND NOT att.attisdropped
           AND att.attacl IS NOT NULL
           AND (
             a.grantee = 0
             OR (
               a.grantee <> v_owner_oid
               AND (
                 a.is_grantable
                 OR a.grantor <> v_owner_oid
                 OR a.privilege_type = 'REFERENCES'
                 OR (t = ANY (app_tbls) AND a.privilege_type = 'UPDATE')
               )
             )
           )
      ) THEN
        RAISE EXCEPTION 'site-pay privilege guard fail-loud: direct ACL or grant-option violation on %', t;
      END IF;

      -- Inheritance-aware & SET-ROLE-aware effective privilege verification across ALL non-superuser roles (including predefined role memberships)!
      FOR rl IN
        SELECT oid, rolname
          FROM pg_roles
         WHERE NOT rolsuper
           AND left(rolname, 3) <> 'pg_'
           AND oid <> v_owner_oid
      LOOP
        v_is_allowed_writer := (
          rl.rolname = 'openclaude_app'
          OR (v_role_is_writer AND rl.rolname = v_role)
        );

        FOR eff IN
          SELECT er.oid, er.rolname, er.rolsuper
            FROM pg_roles er
           WHERE pg_has_role(rl.oid, er.oid, 'MEMBER')
        LOOP
          IF eff.rolsuper OR eff.oid = v_owner_oid THEN
            RAISE EXCEPTION 'site-pay privilege guard fail-loud: non-superuser role % has MEMBER/SET ROLE path to superuser or owner % on %', rl.rolname, eff.rolname, t;
          END IF;

          IF NOT v_is_allowed_writer THEN
            IF has_table_privilege(eff.oid, v_oid, 'INSERT')
               OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
               OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
               OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE') THEN
              RAISE EXCEPTION 'site-pay privilege guard fail-loud: unauthorized role % (via %) holds effective INSERT/UPDATE on %', rl.rolname, eff.rolname, t;
            END IF;
            IF rl.rolname NOT IN ('openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
               AND (has_table_privilege(eff.oid, v_oid, 'SELECT')
                    OR has_any_column_privilege(eff.oid, v_oid, 'SELECT')) THEN
              RAISE EXCEPTION 'site-pay privilege guard fail-loud: unauthorized role % (via %) holds effective SELECT on %', rl.rolname, eff.rolname, t;
            END IF;
          END IF;

          IF has_table_privilege(eff.oid, v_oid, 'DELETE')
             OR has_table_privilege(eff.oid, v_oid, 'TRUNCATE')
             OR has_table_privilege(eff.oid, v_oid, 'REFERENCES')
             OR has_table_privilege(eff.oid, v_oid, 'TRIGGER')
             OR has_any_column_privilege(eff.oid, v_oid, 'REFERENCES')
             OR (t = ANY (app_tbls)
                 AND (has_table_privilege(eff.oid, v_oid, 'UPDATE')
                      OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE'))) THEN
            RAISE EXCEPTION 'site-pay privilege guard fail-loud: role % (via %) holds effective destructive privilege on %', rl.rolname, eff.rolname, t;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;

  -- 2. Sequences: strip PUBLIC, strip non-owner GRANT OPTIONs, strip non-owner UPDATE (setval), and verify effective privileges.
  FOREACH s IN ARRAY all_seqs LOOP
    v_oid := to_regclass('public.' || quote_ident(s));
    IF v_oid IS NOT NULL THEN
      SELECT relowner INTO v_owner_oid FROM pg_class WHERE oid = v_oid;
      EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM PUBLIC CASCADE', s);
      FOR g IN
        SELECT DISTINCT pr.rolname
          FROM pg_roles pr
         WHERE pr.oid IN (
                 SELECT a.grantee
                   FROM pg_class c,
                        LATERAL aclexplode(COALESCE(c.relacl, acldefault('s', c.relowner))) a
                  WHERE c.oid = v_oid AND a.grantee <> 0 AND a.grantee <> v_owner_oid
                 UNION
                 SELECT a.grantor
                   FROM pg_class c,
                        LATERAL aclexplode(COALESCE(c.relacl, acldefault('s', c.relowner))) a
                  WHERE c.oid = v_oid AND a.grantor <> 0 AND a.grantor <> v_owner_oid
               )
      LOOP
        EXECUTE format('REVOKE GRANT OPTION FOR ALL ON SEQUENCE public.%I FROM %I CASCADE', s, g.rolname);
        v_is_allowed_writer := (
          g.rolname = 'openclaude_app'
          OR (v_role_is_writer AND g.rolname = v_role)
          OR g.rolname IN ('openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
        );
        IF v_is_allowed_writer THEN
          EXECUTE format('REVOKE UPDATE ON SEQUENCE public.%I FROM %I CASCADE', s, g.rolname);
        ELSE
          EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM %I CASCADE', s, g.rolname);
        END IF;
      END LOOP;

      IF EXISTS (
        SELECT 1
          FROM pg_class c,
               LATERAL aclexplode(COALESCE(c.relacl, acldefault('s', c.relowner))) a
         WHERE c.oid = v_oid
           AND (
             a.grantee = 0
             OR (
               a.grantee <> v_owner_oid
               AND (a.is_grantable OR a.grantor <> v_owner_oid OR a.privilege_type = 'UPDATE')
             )
           )
      ) THEN
        RAISE EXCEPTION 'site-pay privilege guard fail-loud: sequence ACL or grant-option violation on %', s;
      END IF;

      FOR rl IN
        SELECT oid, rolname
          FROM pg_roles
         WHERE NOT rolsuper
           AND left(rolname, 3) <> 'pg_'
           AND oid <> v_owner_oid
      LOOP
        FOR eff IN
          SELECT er.oid, er.rolname, er.rolsuper
            FROM pg_roles er
           WHERE pg_has_role(rl.oid, er.oid, 'MEMBER')
        LOOP
          IF eff.rolsuper OR eff.oid = v_owner_oid THEN
            RAISE EXCEPTION 'site-pay privilege guard fail-loud: role % has MEMBER/SET ROLE path to superuser or sequence owner % on %', rl.rolname, eff.rolname, s;
          END IF;
          IF has_sequence_privilege(eff.oid, v_oid, 'UPDATE') THEN
            RAISE EXCEPTION 'site-pay privilege guard fail-loud: role % (via %) holds effective sequence UPDATE on %', rl.rolname, eff.rolname, s;
          END IF;
          IF rl.rolname NOT IN ('openclaude_app', 'openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
             AND NOT (v_role_is_writer AND rl.rolname = v_role)
             AND (has_sequence_privilege(eff.oid, v_oid, 'USAGE')
                  OR has_sequence_privilege(eff.oid, v_oid, 'SELECT')) THEN
            RAISE EXCEPTION 'site-pay privilege guard fail-loud: unauthorized role % (via %) holds effective sequence USAGE/SELECT on %', rl.rolname, eff.rolname, s;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;

  -- 3. Helper functions: strip EXECUTE from PUBLIC and ALL non-owner roles, and verify effective EXECUTE.
  FOREACH fn_sig IN ARRAY helper_fns LOOP
    v_oid := to_regprocedure(fn_sig);
    IF v_oid IS NOT NULL THEN
      SELECT proowner INTO v_owner_oid FROM pg_proc WHERE oid = v_oid;
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC CASCADE', fn_sig);
      FOR g IN
        SELECT DISTINCT pr.rolname
          FROM pg_roles pr
         WHERE pr.oid IN (
                 SELECT a.grantee
                   FROM pg_proc p,
                        LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                  WHERE p.oid = v_oid AND a.grantee <> 0 AND a.grantee <> v_owner_oid
                 UNION
                 SELECT a.grantor
                   FROM pg_proc p,
                        LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                  WHERE p.oid = v_oid AND a.grantor <> 0 AND a.grantor <> v_owner_oid
               )
      LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I CASCADE', fn_sig, g.rolname);
      END LOOP;

      IF EXISTS (
        SELECT 1
          FROM pg_proc p,
               LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
         WHERE p.oid = v_oid
           AND a.grantee <> v_owner_oid
      ) THEN
        RAISE EXCEPTION 'site-pay privilege guard fail-loud: non-owner EXECUTE remains on %', fn_sig;
      END IF;

      FOR rl IN
        SELECT oid, rolname
          FROM pg_roles
         WHERE NOT rolsuper
           AND left(rolname, 3) <> 'pg_'
           AND oid <> v_owner_oid
      LOOP
        FOR eff IN
          SELECT er.oid, er.rolname, er.rolsuper
            FROM pg_roles er
           WHERE pg_has_role(rl.oid, er.oid, 'MEMBER')
        LOOP
          IF eff.rolsuper OR eff.oid = v_owner_oid OR has_function_privilege(eff.oid, v_oid, 'EXECUTE') THEN
            RAISE EXCEPTION 'site-pay privilege guard fail-loud: non-owner role % (via %) holds effective EXECUTE or owner path on %', rl.rolname, eff.rolname, fn_sig;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- compat: revokes PUBLIC EXECUTE on internal privilege tightening helper
REVOKE ALL ON FUNCTION fn_site_pay_tighten_runtime_privileges(TEXT) FROM PUBLIC;

-- compat: additive atomic single-transaction app-role cutover helper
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

-- compat: revokes PUBLIC EXECUTE on admin-only cutover helper
REVOKE ALL ON FUNCTION fn_site_pay_provision_or_cutover_app_role(TEXT, BOOLEAN) FROM PUBLIC;

-- compat: hooks 0144 fn_model_authority_grant_app_role when present so role cutover enforces site-pay least privilege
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
