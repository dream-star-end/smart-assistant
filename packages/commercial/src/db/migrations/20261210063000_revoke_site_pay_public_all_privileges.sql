-- order-dependency: 20261210041500_revoke_site_pay_all_runtime_delete
-- 20261210063000_revoke_site_pay_public_all_privileges.sql (commercial; OCV5-1172/OCV5-1183/OCV5-1185)
-- Dedicated forward-only terminal migration version sorting AFTER 20261210041500 so EVERY database
-- (including any database that already recorded <= 20261210041500 under an earlier commit) executes
-- complete PUBLIC, grant-option, auxiliary-role, sequence, and function privilege tightening and
-- fail-loud terminal verification:
--   1) Refreshes fn_site_pay_forbid_destructive_dml, fn_site_pay_install_dml_guards (zero DDL lock
--      escalation when valid BEFORE ROW triggers already exist), fn_site_pay_tighten_runtime_privileges,
--      fn_site_pay_provision_or_cutover_app_role, and the 0144 fn_model_authority_grant_app_role hook.
--   2) Strips ALL PUBLIC table/column/sequence/function privileges, cascades REVOKE GRANT OPTION
--      across all non-owner roles (eliminating transitive sub-grants), and sweeps unauthorized
--      non-owner ACLs.
--   3) Runs fail-loud terminal verification asserting:
--      - All 10 site-pay tables and 2 sequences exist;
--      - PUBLIC (grantee=0) holds ZERO table/column/sequence/function privileges;
--      - ZERO non-owner ACL entries carry is_grantable=TRUE or non-owner grantor;
--      - Across ALL non-superuser roles in pg_roles, inheritance- and SET-ROLE-aware checks prove
--        no unauthorized role can inherit or SET ROLE into owner/writer roles or exercise INSERT /
--        UPDATE / DELETE / TRUNCATE / REFERENCES / TRIGGER / sequence UPDATE / helper EXECUTE;
--      - Owner-proof row-level triggers exist on all 7 financial/balance/quota/ledger tables (plus
--        BEFORE UPDATE on both append-only ledgers) with exact function OID, BEFORE ROW event bitmask,
--        and tgenabled IN ('O', 'A').
-- Rollback: db/rollbacks/20261210063000_revoke_site_pay_public_all_privileges.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: refreshes row-level DML guard trigger function blocking runtime DELETE on financial tables and UPDATE on append-only ledgers
CREATE OR REPLACE FUNCTION fn_site_pay_forbid_destructive_dml() RETURNS TRIGGER
  LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'site-pay protected table % forbids runtime %', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;

-- compat: revokes PUBLIC EXECUTE on trigger function
REVOKE ALL ON FUNCTION fn_site_pay_forbid_destructive_dml() FROM PUBLIC;

-- compat: refreshes idempotent trigger installer avoiding unnecessary DROP TRIGGER lock escalation when valid BEFORE ROW triggers exist
CREATE OR REPLACE FUNCTION fn_site_pay_install_dml_guards() RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  t TEXT;
  v_oid OID;
  v_fn_oid OID := 'public.fn_site_pay_forbid_destructive_dml()'::regprocedure;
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
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      IF EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = v_oid AND tgname = 'trg_site_pay_no_truncate_stmt' AND NOT tgisinternal
      ) THEN
        EXECUTE format('DROP TRIGGER trg_site_pay_no_truncate_stmt ON public.%I', t);
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = v_oid
           AND tgname = 'trg_site_pay_no_delete_row'
           AND NOT tgisinternal
           AND tgfoid = v_fn_oid
           AND tgenabled IN ('O', 'A')
           AND tgtype = 11
           AND tgqual IS NULL
           AND tgattr = ''::int2vector
           AND tgnargs = 0
      ) THEN
        IF EXISTS (
          SELECT 1 FROM pg_trigger
           WHERE tgrelid = v_oid AND tgname = 'trg_site_pay_no_delete_row' AND NOT tgisinternal
        ) THEN
          EXECUTE format('DROP TRIGGER trg_site_pay_no_delete_row ON public.%I', t);
        END IF;
        EXECUTE format(
          'CREATE TRIGGER trg_site_pay_no_delete_row BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()',
          t
        );
      END IF;
    END IF;
  END LOOP;

  FOREACH t IN ARRAY app_only_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = v_oid
           AND tgname = 'trg_site_pay_no_update_row'
           AND NOT tgisinternal
           AND tgfoid = v_fn_oid
           AND tgenabled IN ('O', 'A')
           AND tgtype = 19
           AND tgqual IS NULL
           AND tgattr = ''::int2vector
           AND tgnargs = 0
      ) THEN
        IF EXISTS (
          SELECT 1 FROM pg_trigger
           WHERE tgrelid = v_oid AND tgname = 'trg_site_pay_no_update_row' AND NOT tgisinternal
        ) THEN
          EXECUTE format('DROP TRIGGER trg_site_pay_no_update_row ON public.%I', t);
        END IF;
        EXECUTE format(
          'CREATE TRIGGER trg_site_pay_no_update_row BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()',
          t
        );
      END IF;
    END IF;
  END LOOP;
END $$;

-- compat: revokes PUBLIC EXECUTE on admin trigger installer
REVOKE ALL ON FUNCTION fn_site_pay_install_dml_guards() FROM PUBLIC;

-- compat: refreshes fn_site_pay_tighten_runtime_privileges with grant-option cascade and inheritance/SET-ROLE effective privilege assertions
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
        RAISE EXCEPTION '20261210063000 fail-loud: direct ACL or grant-option violation on %', t;
      END IF;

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
            RAISE EXCEPTION '20261210063000 fail-loud: non-superuser role % has MEMBER/SET ROLE path to superuser or owner % on %', rl.rolname, eff.rolname, t;
          END IF;

          IF NOT v_is_allowed_writer THEN
            IF has_table_privilege(eff.oid, v_oid, 'INSERT')
               OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
               OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
               OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE') THEN
              RAISE EXCEPTION '20261210063000 fail-loud: unauthorized role % (via %) holds effective INSERT/UPDATE on %', rl.rolname, eff.rolname, t;
            END IF;
            IF rl.rolname NOT IN ('openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
               AND (has_table_privilege(eff.oid, v_oid, 'SELECT')
                    OR has_any_column_privilege(eff.oid, v_oid, 'SELECT')) THEN
              RAISE EXCEPTION '20261210063000 fail-loud: unauthorized role % (via %) holds effective SELECT on %', rl.rolname, eff.rolname, t;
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
            RAISE EXCEPTION '20261210063000 fail-loud: role % (via %) holds effective destructive privilege on %', rl.rolname, eff.rolname, t;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;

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
        RAISE EXCEPTION '20261210063000 fail-loud: sequence ACL or grant-option violation on %', s;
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
            RAISE EXCEPTION '20261210063000 fail-loud: role % has MEMBER/SET ROLE path to superuser or sequence owner % on %', rl.rolname, eff.rolname, s;
          END IF;
          IF has_sequence_privilege(eff.oid, v_oid, 'UPDATE') THEN
            RAISE EXCEPTION '20261210063000 fail-loud: role % (via %) holds effective sequence UPDATE on %', rl.rolname, eff.rolname, s;
          END IF;
          IF rl.rolname NOT IN ('openclaude_app', 'openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
             AND NOT (v_role_is_writer AND rl.rolname = v_role)
             AND (has_sequence_privilege(eff.oid, v_oid, 'USAGE')
                  OR has_sequence_privilege(eff.oid, v_oid, 'SELECT')) THEN
            RAISE EXCEPTION '20261210063000 fail-loud: unauthorized role % (via %) holds effective sequence USAGE/SELECT on %', rl.rolname, eff.rolname, s;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;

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
        RAISE EXCEPTION '20261210063000 fail-loud: non-owner EXECUTE remains on %', fn_sig;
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
            RAISE EXCEPTION '20261210063000 fail-loud: non-owner role % (via %) holds effective EXECUTE or owner path on %', rl.rolname, eff.rolname, fn_sig;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- compat: revokes PUBLIC EXECUTE on internal privilege tightening helper
REVOKE ALL ON FUNCTION fn_site_pay_tighten_runtime_privileges(TEXT) FROM PUBLIC;

-- compat: refreshes atomic single-transaction app-role cutover helper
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

SELECT fn_site_pay_install_dml_guards();
SELECT fn_site_pay_tighten_runtime_privileges(NULL);

-- compat: read-only terminal verification asserting all 10 tables, 2 sequences, triggers, grant-options, and inheritance/SET-ROLE invariants
DO $$
DECLARE
  t TEXT;
  s TEXT;
  fn_sig TEXT;
  rl RECORD;
  eff RECORD;
  v_oid OID;
  v_owner_oid OID;
  v_fn_oid OID := to_regprocedure('public.fn_site_pay_forbid_destructive_dml()');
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
  no_del_tbls CONSTANT TEXT[] := ARRAY[
    'site_pay_daily_usage',
    'site_payment_orders',
    'site_pay_refunds',
    'site_creator_accounts',
    'creator_earning_ledger',
    'site_earnings_transfers',
    'creator_payout_requests'
  ];
  app_tbls CONSTANT TEXT[] := ARRAY[
    'creator_earning_ledger',
    'site_earnings_transfers'
  ];
  all_seqs CONSTANT TEXT[] := ARRAY[
    'site_payment_orders_id_seq',
    'creator_earning_ledger_id_seq'
  ];
  guard_fns CONSTANT TEXT[] := ARRAY[
    'public.fn_site_pay_forbid_destructive_dml()',
    'public.fn_site_pay_install_dml_guards()',
    'public.fn_site_pay_tighten_runtime_privileges(text)',
    'public.fn_site_pay_provision_or_cutover_app_role(text,boolean)'
  ];
BEGIN
  IF v_fn_oid IS NULL THEN
    RAISE EXCEPTION '20261210063000 terminal check fail-loud: fn_site_pay_forbid_destructive_dml() missing';
  END IF;

  FOREACH t IN ARRAY all_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NULL THEN
      RAISE EXCEPTION '20261210063000 terminal check fail-loud: expected site-pay table % is missing', t;
    END IF;
    SELECT relowner INTO v_owner_oid FROM pg_class WHERE oid = v_oid;

    IF EXISTS (
      SELECT 1
        FROM pg_class c,
             LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
       WHERE c.oid = v_oid
         AND (
           a.grantee = 0
           OR (a.grantee <> v_owner_oid AND (a.is_grantable OR a.grantor <> v_owner_oid))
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
           OR (a.grantee <> v_owner_oid AND (a.is_grantable OR a.grantor <> v_owner_oid))
         )
    ) THEN
      RAISE EXCEPTION '20261210063000 terminal check fail-loud: PUBLIC or grant-option/sub-grant remains on %', t;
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
          RAISE EXCEPTION '20261210063000 terminal check fail-loud: role % has MEMBER/SET ROLE path to superuser or owner % on %', rl.rolname, eff.rolname, t;
        END IF;
        IF rl.rolname <> 'openclaude_app'
           AND (has_table_privilege(eff.oid, v_oid, 'INSERT')
                OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
                OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
                OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE')) THEN
          RAISE EXCEPTION '20261210063000 terminal check fail-loud: unauthorized role % (via %) holds effective INSERT/UPDATE on %', rl.rolname, eff.rolname, t;
        END IF;
        IF rl.rolname NOT IN ('openclaude_app', 'openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
           AND (has_table_privilege(eff.oid, v_oid, 'SELECT')
                OR has_any_column_privilege(eff.oid, v_oid, 'SELECT')) THEN
          RAISE EXCEPTION '20261210063000 terminal check fail-loud: unauthorized role % (via %) holds effective SELECT on %', rl.rolname, eff.rolname, t;
        END IF;
        IF has_table_privilege(eff.oid, v_oid, 'DELETE')
           OR has_table_privilege(eff.oid, v_oid, 'TRUNCATE')
           OR has_table_privilege(eff.oid, v_oid, 'REFERENCES')
           OR has_table_privilege(eff.oid, v_oid, 'TRIGGER')
           OR has_any_column_privilege(eff.oid, v_oid, 'REFERENCES')
           OR (t = ANY (app_tbls)
               AND (has_table_privilege(eff.oid, v_oid, 'UPDATE')
                    OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE'))) THEN
          RAISE EXCEPTION '20261210063000 terminal check fail-loud: role % (via %) holds effective destructive privilege on %', rl.rolname, eff.rolname, t;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  FOREACH t IN ARRAY no_del_tbls LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
       WHERE tgrelid = to_regclass('public.' || quote_ident(t))
         AND tgname = 'trg_site_pay_no_delete_row'
         AND NOT tgisinternal
         AND tgfoid = v_fn_oid
         AND tgenabled IN ('O', 'A')
         AND tgtype = 11
         AND tgqual IS NULL
         AND tgattr = ''::int2vector
         AND tgnargs = 0
    ) THEN
      RAISE EXCEPTION '20261210063000 terminal check fail-loud: exact BEFORE DELETE ROW trigger missing or misconfigured on %', t;
    END IF;
  END LOOP;

  FOREACH t IN ARRAY app_tbls LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
       WHERE tgrelid = to_regclass('public.' || quote_ident(t))
         AND tgname = 'trg_site_pay_no_update_row'
         AND NOT tgisinternal
         AND tgfoid = v_fn_oid
         AND tgenabled IN ('O', 'A')
         AND tgtype = 19
         AND tgqual IS NULL
         AND tgattr = ''::int2vector
         AND tgnargs = 0
    ) THEN
      RAISE EXCEPTION '20261210063000 terminal check fail-loud: exact BEFORE UPDATE ROW trigger missing or misconfigured on %', t;
    END IF;
  END LOOP;

  FOREACH s IN ARRAY all_seqs LOOP
    v_oid := to_regclass('public.' || quote_ident(s));
    IF v_oid IS NULL THEN
      RAISE EXCEPTION '20261210063000 terminal check fail-loud: expected site-pay sequence % is missing', s;
    END IF;
    SELECT relowner INTO v_owner_oid FROM pg_class WHERE oid = v_oid;
    IF EXISTS (
      SELECT 1
        FROM pg_class c,
             LATERAL aclexplode(COALESCE(c.relacl, acldefault('s', c.relowner))) a
       WHERE c.oid = v_oid
         AND (
           a.grantee = 0
           OR (a.grantee <> v_owner_oid AND (a.is_grantable OR a.grantor <> v_owner_oid OR a.privilege_type = 'UPDATE'))
         )
    ) THEN
      RAISE EXCEPTION '20261210063000 terminal check fail-loud: sequence ACL or grant-option violation on %', s;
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
        IF eff.rolsuper OR eff.oid = v_owner_oid OR has_sequence_privilege(eff.oid, v_oid, 'UPDATE') THEN
          RAISE EXCEPTION '20261210063000 terminal check fail-loud: role % (via %) holds sequence owner/UPDATE path on %', rl.rolname, eff.rolname, s;
        END IF;
        IF rl.rolname NOT IN ('openclaude_app', 'openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
           AND (has_sequence_privilege(eff.oid, v_oid, 'USAGE')
                OR has_sequence_privilege(eff.oid, v_oid, 'SELECT')) THEN
          RAISE EXCEPTION '20261210063000 terminal check fail-loud: unauthorized role % (via %) holds sequence USAGE/SELECT on %', rl.rolname, eff.rolname, s;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  FOREACH fn_sig IN ARRAY guard_fns LOOP
    v_oid := to_regprocedure(fn_sig);
    IF v_oid IS NULL THEN
      RAISE EXCEPTION '20261210063000 terminal check fail-loud: expected helper function % is missing', fn_sig;
    END IF;
    SELECT proowner INTO v_owner_oid FROM pg_proc WHERE oid = v_oid;
    IF EXISTS (
      SELECT 1
        FROM pg_proc p,
             LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
       WHERE p.oid = v_oid
         AND a.grantee <> v_owner_oid
    ) THEN
      RAISE EXCEPTION '20261210063000 terminal check fail-loud: non-owner EXECUTE remains on %', fn_sig;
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
          RAISE EXCEPTION '20261210063000 terminal check fail-loud: non-owner role % (via %) holds effective EXECUTE on %', rl.rolname, eff.rolname, fn_sig;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
