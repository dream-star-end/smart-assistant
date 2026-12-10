-- order-dependency: 20261210063000_revoke_site_pay_public_all_privileges
-- 20261210084500_scope_site_pay_role_cutover.sql (commercial; OCV5-1172/OCV5-1183/OCV5-1185)
-- Dedicated forward-only terminal migration version sorting AFTER 20261210063000 remediating legacy cutover over-grants across public and enforcing full role-manifest & positive DML invariants.
-- Rollback: db/rollbacks/20261210084500_scope_site_pay_role_cutover.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: defines/refreshes row-level DML guard trigger function (pg_proc metadata only; zero table lock)
CREATE OR REPLACE FUNCTION fn_site_pay_forbid_destructive_dml() RETURNS TRIGGER
  LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'site-pay protected table % forbids runtime %', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;

-- compat: revokes PUBLIC EXECUTE on trigger function
REVOKE ALL ON FUNCTION fn_site_pay_forbid_destructive_dml() FROM PUBLIC;

-- compat: defines/refreshes idempotent trigger installer function (pg_proc metadata only; zero table lock until invoked)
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

-- compat: refreshes fn_site_pay_tighten_runtime_privileges with same-tx app writability check, grant-option cascade re-anchoring, and full public deploy/admin manifest reconciliation
CREATE OR REPLACE FUNCTION fn_site_pay_tighten_runtime_privileges(p_role TEXT DEFAULT NULL) RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  t TEXT;
  s TEXT;
  fn_sig TEXT;
  w TEXT;
  d TEXT;
  adm TEXT;
  r RECORD;
  g RECORD;
  rl RECORD;
  eff RECORD;
  rel_rec RECORD;
  fn_rec RECORD;
  v_role TEXT;
  v_role_oid OID;
  v_app_oid OID;
  v_app_non_owner BOOLEAN := FALSE;
  v_app_entry_ord BOOLEAN := FALSE;
  v_app_entry_cl BOOLEAN := FALSE;
  v_oid OID;
  v_owner_oid OID;
  v_owner_name TEXT;
  v_raw_comment TEXT;
  v_comment_json JSONB;
  v_persisted_writers TEXT[] := ARRAY[]::TEXT[];
  v_valid_custom_writers TEXT[] := ARRAY[]::TEXT[];
  v_allowed_writers TEXT[] := ARRAY[]::TEXT[];
  v_deploy_roles TEXT[] := ARRAY[]::TEXT[];
  v_admin_roles TEXT[] := ARRAY[]::TEXT[];
  v_cand TEXT;
  v_cand_oid OID;
  v_cand_eligible BOOLEAN;
  v_is_allowed_writer BOOLEAN;
  v_keep_sel TEXT[];
  v_keep_ins TEXT[];
  v_keep_upd TEXT[];
  v_keep_usage TEXT[];
  v_dep_keep_sel TEXT[];
  v_dep_keep_usage TEXT[];
  v_had_sel BOOLEAN;
  v_had_ins BOOLEAN;
  v_had_upd BOOLEAN;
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
  ext_protected_tbls CONSTANT TEXT[] := ARRAY[
    'schema_migrations',
    'orders',
    'credit_ledger'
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
    'public.fn_model_authority_grant_app_role(text)',
    'public.fn_model_authority_grant_admin_role(text)',
    'public.fn_model_authority_grant_deploy_role(text)'
  ];
  -- Exact 4 read-only model-authority tables from 0144 (note: openclaude_app legitimately writes model_pricing & model_visibility_grants)
  model_ro_tbls CONSTANT TEXT[] := ARRAY[
    'model_catalog',
    'model_aliases',
    'model_security_epoch',
    'model_runtime_requirements'
  ];
  selfhost_admin_remote_tbls CONSTANT TEXT[] := ARRAY[
    'remote_agent_bindings',
    'remote_agent_nodes',
    'remote_agent_profiles',
    'remote_model_offers'
  ];
BEGIN
  IF p_role IS NOT NULL AND btrim(p_role) <> '' THEN
    v_role := btrim(p_role);
    SELECT oid INTO v_role_oid FROM pg_roles WHERE rolname = v_role;
    IF v_role_oid IS NULL THEN
      RAISE EXCEPTION 'fn_site_pay_tighten_runtime_privileges: role % does not exist', v_role
        USING ERRCODE = 'undefined_object';
    END IF;
  END IF;

  -- Step 1: revoke PUBLIC EXECUTE on all fn_model_% and fn_site_pay_% functions, and revoke non-owner EXECUTE on helper_fns
  FOR fn_rec IN
    SELECT p.oid, p.oid::regprocedure::text AS sig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND (p.proname LIKE 'fn_model_%' OR p.proname LIKE 'fn_site_pay_%')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC CASCADE', fn_rec.sig);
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
        RAISE EXCEPTION 'site_pay_tighten fail-loud: non-owner EXECUTE remains on %', fn_sig;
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
            RAISE EXCEPTION 'site_pay_tighten fail-loud: non-owner role % (via %) holds effective EXECUTE or owner path on %', rl.rolname, eff.rolname, fn_sig;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;

  -- Step 1b: if openclaude_app exists as a non-superuser non-owner runtime role, pre-clean any leaked 0144 authority grants
  --          BEFORE evaluating writer eligibility so openclaude_app is NEVER mistakenly stripped of orders/credit_ledger DML!
  SELECT oid INTO v_app_oid FROM pg_roles WHERE rolname = 'openclaude_app';
  IF v_app_oid IS NOT NULL THEN
    v_app_non_owner := NOT EXISTS (
      SELECT 1 FROM pg_roles pr
       WHERE pr.oid = v_app_oid
         AND (
           pr.rolsuper
           OR EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = pr.oid)
           OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public' AND nspowner = pr.oid)
           OR EXISTS (
             SELECT 1 FROM pg_class oc JOIN pg_namespace onsp ON onsp.oid = oc.relnamespace
              WHERE onsp.nspname = 'public' AND oc.relowner = pr.oid
           )
           OR EXISTS (
             SELECT 1 FROM pg_proc op JOIN pg_namespace onsp ON onsp.oid = op.pronamespace
              WHERE onsp.nspname = 'public' AND op.proowner = pr.oid
           )
         )
    );
    IF v_app_non_owner THEN
      IF to_regclass('public.orders') IS NOT NULL THEN
        v_app_entry_ord := has_table_privilege(v_app_oid, to_regclass('public.orders'), 'SELECT,INSERT,UPDATE');
      END IF;
      IF to_regclass('public.credit_ledger') IS NOT NULL THEN
        v_app_entry_cl := has_table_privilege(v_app_oid, to_regclass('public.credit_ledger'), 'SELECT,INSERT');
      END IF;

      IF to_regclass('public.model_authority_deploy_state') IS NOT NULL THEN
        REVOKE ALL ON TABLE public.model_authority_deploy_state FROM openclaude_app CASCADE;
        FOR r IN
          SELECT attname FROM pg_attribute
           WHERE attrelid = to_regclass('public.model_authority_deploy_state') AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
        LOOP
          EXECUTE format('REVOKE ALL (%I) ON TABLE public.model_authority_deploy_state FROM openclaude_app CASCADE', r.attname);
        END LOOP;
      END IF;
      FOREACH t IN ARRAY model_ro_tbls LOOP
        v_oid := to_regclass('public.' || quote_ident(t));
        IF v_oid IS NOT NULL THEN
          EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM openclaude_app CASCADE', t);
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
          LOOP
            EXECUTE format('REVOKE INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE public.%I FROM openclaude_app CASCADE', r.attname, r.attname, r.attname, t);
          END LOOP;
        END IF;
      END LOOP;
      FOR fn_rec IN
        SELECT p.oid::regprocedure::text AS sig
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND (p.proname LIKE 'fn_model_%' OR p.proname LIKE 'fn_site_pay_%')
      LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM openclaude_app CASCADE', fn_rec.sig);
      END LOOP;
    END IF;
  END IF;

  -- Step 2: load persisted custom writers from owner-only COMMENT ON FUNCTION metadata
  v_raw_comment := COALESCE(
    obj_description('public.fn_site_pay_tighten_runtime_privileges(text)'::regprocedure, 'pg_proc'),
    ''
  );
  IF left(btrim(v_raw_comment), 1) = '{' THEN
    BEGIN
      v_comment_json := v_raw_comment::jsonb;
      IF jsonb_typeof(v_comment_json -> 'site_pay_writers') = 'array' THEN
        SELECT COALESCE(array_agg(DISTINCT btrim(elem) ORDER BY btrim(elem)), ARRAY[]::TEXT[])
          INTO v_persisted_writers
          FROM jsonb_array_elements_text(v_comment_json -> 'site_pay_writers') AS elem
         WHERE btrim(elem) <> '' AND btrim(elem) <> 'openclaude_app';
      END IF;
    EXCEPTION WHEN others THEN
      v_persisted_writers := ARRAY[]::TEXT[];
    END;
  END IF;

  FOREACH v_cand IN ARRAY (ARRAY['openclaude_app'] || v_persisted_writers) LOOP
    SELECT oid INTO v_cand_oid FROM pg_roles WHERE rolname = v_cand;
    IF v_cand_oid IS NOT NULL
       AND lower(v_cand) <> 'public'
       AND left(v_cand, 3) <> 'pg_'
       AND v_cand NOT IN (
         'openclaude_model_admin',
         'openclaude_model_deploy',
         'oc_v5_selfhost_catalog_admin',
         'oc_v5_selfhost_model_deploy'
       ) THEN
      v_cand_eligible := NOT EXISTS (
        SELECT 1
          FROM pg_roles er
         WHERE pg_has_role(v_cand_oid, er.oid, 'MEMBER')
           AND (
             er.rolsuper
             OR er.rolcreaterole
             OR er.rolcreatedb
             OR er.rolbypassrls
             OR er.rolreplication
             OR left(er.rolname, 3) = 'pg_'
             OR er.rolname IN (
               'openclaude_model_admin',
               'openclaude_model_deploy',
               'oc_v5_selfhost_catalog_admin',
               'oc_v5_selfhost_model_deploy'
             )
             OR EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = er.oid)
             OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public' AND nspowner = er.oid)
             OR EXISTS (
               SELECT 1 FROM pg_class oc JOIN pg_namespace onsp ON onsp.oid = oc.relnamespace
                WHERE onsp.nspname = 'public' AND oc.relowner = er.oid
             )
             OR EXISTS (
               SELECT 1 FROM pg_proc op JOIN pg_namespace onsp ON onsp.oid = op.pronamespace
                WHERE onsp.nspname = 'public' AND op.proowner = er.oid
             )
             OR (
               to_regclass('public.model_authority_deploy_state') IS NOT NULL
               AND (
                 has_table_privilege(er.oid, to_regclass('public.model_authority_deploy_state'), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(er.oid, to_regclass('public.model_authority_deploy_state'), 'SELECT,INSERT,UPDATE,REFERENCES')
               )
             )
             OR EXISTS (
               SELECT 1
                 FROM pg_class mc
                 JOIN pg_namespace mn ON mn.oid = mc.relnamespace
                WHERE mn.nspname = 'public'
                  AND mc.relname = ANY (model_ro_tbls)
                  AND (
                    has_table_privilege(er.oid, mc.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                    OR has_any_column_privilege(er.oid, mc.oid, 'INSERT,UPDATE,REFERENCES')
                  )
             )
             OR EXISTS (
               SELECT 1
                 FROM pg_proc mp
                 JOIN pg_namespace mn ON mn.oid = mp.pronamespace
                WHERE mn.nspname = 'public'
                  AND (mp.proname LIKE 'fn_model_%' OR mp.proname LIKE 'fn_site_pay_%')
                  AND has_function_privilege(er.oid, mp.oid, 'EXECUTE')
             )
           )
      );
      IF v_cand_eligible THEN
        v_allowed_writers := array_append(v_allowed_writers, v_cand);
        IF v_cand <> 'openclaude_app' THEN
          v_valid_custom_writers := array_append(v_valid_custom_writers, v_cand);
        END IF;
      ELSIF v_cand = 'openclaude_app' THEN
        -- Fail closed BEFORE revoking orders/credit_ledger if openclaude_app holds disqualifying privileged/owner/model memberships
        RAISE EXCEPTION 'site_pay_tighten fail-loud: openclaude_app holds disqualifying privileged, owner, or separated model-authority memberships; refusing to strip business DML';
      END IF;
    END IF;
  END LOOP;

  IF v_valid_custom_writers IS DISTINCT FROM v_persisted_writers THEN
    IF EXISTS (
      SELECT 1
        FROM pg_proc p
        JOIN pg_roles cur ON cur.rolname = current_user
       WHERE p.oid = 'public.fn_site_pay_tighten_runtime_privileges(text)'::regprocedure
         AND (cur.rolsuper OR pg_has_role(cur.oid, p.proowner, 'MEMBER'))
    ) THEN
      EXECUTE format(
        'COMMENT ON FUNCTION public.fn_site_pay_tighten_runtime_privileges(text) IS %L',
        jsonb_build_object('site_pay_writers', to_jsonb(v_valid_custom_writers))::text
      );
    END IF;
  END IF;

  -- Step 3: classify separated model_deploy and model_admin roles dynamically by name or capability
  SELECT COALESCE(array_agg(pr.rolname ORDER BY pr.rolname), ARRAY[]::TEXT[])
    INTO v_deploy_roles
    FROM pg_roles pr
   WHERE NOT pr.rolsuper
     AND left(pr.rolname, 3) <> 'pg_'
     AND NOT (pr.rolname = ANY (v_allowed_writers))
     AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = pr.oid)
     AND NOT EXISTS (
       SELECT 1 FROM pg_class oc JOIN pg_namespace onsp ON onsp.oid = oc.relnamespace
        WHERE onsp.nspname = 'public' AND oc.relowner = pr.oid
     )
     AND (
       pr.rolname IN ('openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
       OR (
         to_regclass('public.model_authority_deploy_state') IS NOT NULL
         AND EXISTS (
           SELECT 1
             FROM pg_roles er,
                  pg_class mc,
                  LATERAL aclexplode(COALESCE(mc.relacl, acldefault('r', mc.relowner))) ma
            WHERE pg_has_role(pr.oid, er.oid, 'MEMBER')
              AND mc.oid = to_regclass('public.model_authority_deploy_state')
              AND ma.grantee = er.oid
              AND ma.grantee <> mc.relowner
              AND ma.privilege_type IN ('INSERT', 'UPDATE')
         )
       )
     );

  SELECT COALESCE(array_agg(pr.rolname ORDER BY pr.rolname), ARRAY[]::TEXT[])
    INTO v_admin_roles
    FROM pg_roles pr
   WHERE NOT pr.rolsuper
     AND left(pr.rolname, 3) <> 'pg_'
     AND NOT (pr.rolname = ANY (v_allowed_writers))
     AND NOT (pr.rolname = ANY (v_deploy_roles))
     AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = pr.oid)
     AND NOT EXISTS (
       SELECT 1 FROM pg_class oc JOIN pg_namespace onsp ON onsp.oid = oc.relnamespace
        WHERE onsp.nspname = 'public' AND oc.relowner = pr.oid
     )
     AND (
       pr.rolname IN ('openclaude_model_admin', 'oc_v5_selfhost_catalog_admin')
       OR (
         to_regprocedure('public.fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)') IS NOT NULL
         AND EXISTS (
           SELECT 1
             FROM pg_roles er,
                  pg_proc mp,
                  LATERAL aclexplode(COALESCE(mp.proacl, acldefault('f', mp.proowner))) ma
            WHERE pg_has_role(pr.oid, er.oid, 'MEMBER')
              AND mp.oid = to_regprocedure('public.fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)')
              AND ma.grantee = er.oid
              AND ma.grantee <> mp.proowner
              AND ma.privilege_type = 'EXECUTE'
         )
       )
     );

  -- Step 4: tighten all 10 site-pay tables with upstream GRANT OPTION cascade re-anchoring
  FOREACH t IN ARRAY all_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      SELECT c.relowner, pr.rolname
        INTO v_owner_oid, v_owner_name
        FROM pg_class c
        JOIN pg_roles pr ON pr.oid = c.relowner
       WHERE c.oid = v_oid;

      v_keep_sel := ARRAY[]::TEXT[];
      v_keep_ins := ARRAY[]::TEXT[];
      v_keep_upd := ARRAY[]::TEXT[];
      v_dep_keep_sel := ARRAY[]::TEXT[];
      FOREACH w IN ARRAY v_allowed_writers LOOP
        IF has_table_privilege(w, v_oid, 'SELECT') THEN v_keep_sel := array_append(v_keep_sel, w); END IF;
        IF has_table_privilege(w, v_oid, 'INSERT') THEN v_keep_ins := array_append(v_keep_ins, w); END IF;
        IF NOT (t = ANY (app_tbls)) AND has_table_privilege(w, v_oid, 'UPDATE') THEN
          v_keep_upd := array_append(v_keep_upd, w);
        END IF;
      END LOOP;
      FOREACH d IN ARRAY v_deploy_roles LOOP
        IF has_table_privilege(d, v_oid, 'SELECT') THEN v_dep_keep_sel := array_append(v_dep_keep_sel, d); END IF;
      END LOOP;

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

        IF g.rolname = ANY (v_allowed_writers) THEN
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
        ELSIF g.rolname = ANY (v_deploy_roles) THEN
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

      FOREACH w IN ARRAY v_keep_sel LOOP
        IF NOT has_table_privilege(w, v_oid, 'SELECT') THEN
          EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I GRANTED BY %I', t, w, v_owner_name);
        END IF;
      END LOOP;
      FOREACH w IN ARRAY v_keep_ins LOOP
        IF NOT has_table_privilege(w, v_oid, 'INSERT') THEN
          EXECUTE format('GRANT INSERT ON TABLE public.%I TO %I GRANTED BY %I', t, w, v_owner_name);
        END IF;
      END LOOP;
      FOREACH w IN ARRAY v_keep_upd LOOP
        IF NOT has_table_privilege(w, v_oid, 'UPDATE') THEN
          EXECUTE format('GRANT UPDATE ON TABLE public.%I TO %I GRANTED BY %I', t, w, v_owner_name);
        END IF;
      END LOOP;
      FOREACH d IN ARRAY v_dep_keep_sel LOOP
        IF NOT has_table_privilege(d, v_oid, 'SELECT') THEN
          EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I GRANTED BY %I', t, d, v_owner_name);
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
        RAISE EXCEPTION 'site_pay_tighten fail-loud: direct ACL or grant-option violation on %', t;
      END IF;

      FOR rl IN
        SELECT oid, rolname
          FROM pg_roles
         WHERE NOT rolsuper
           AND left(rolname, 3) <> 'pg_'
           AND oid <> v_owner_oid
      LOOP
        v_is_allowed_writer := (rl.rolname = ANY (v_allowed_writers));
        FOR eff IN
          SELECT er.oid, er.rolname, er.rolsuper
            FROM pg_roles er
           WHERE pg_has_role(rl.oid, er.oid, 'MEMBER')
        LOOP
          IF eff.rolsuper OR eff.oid = v_owner_oid THEN
            RAISE EXCEPTION 'site_pay_tighten fail-loud: non-superuser role % has MEMBER/SET ROLE path to superuser or owner % on %', rl.rolname, eff.rolname, t;
          END IF;

          IF NOT v_is_allowed_writer THEN
            IF has_table_privilege(eff.oid, v_oid, 'INSERT')
               OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
               OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
               OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE') THEN
              RAISE EXCEPTION 'site_pay_tighten fail-loud: unauthorized role % (via %) holds effective INSERT/UPDATE on %', rl.rolname, eff.rolname, t;
            END IF;
            IF NOT (rl.rolname = ANY (v_deploy_roles))
               AND (has_table_privilege(eff.oid, v_oid, 'SELECT')
                    OR has_any_column_privilege(eff.oid, v_oid, 'SELECT')) THEN
              RAISE EXCEPTION 'site_pay_tighten fail-loud: unauthorized role % (via %) holds effective SELECT on %', rl.rolname, eff.rolname, t;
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
            RAISE EXCEPTION 'site_pay_tighten fail-loud: role % (via %) holds effective destructive privilege on %', rl.rolname, eff.rolname, t;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;

  -- Step 5: tighten both site-pay sequences with upstream GRANT OPTION cascade re-anchoring
  FOREACH s IN ARRAY all_seqs LOOP
    v_oid := to_regclass('public.' || quote_ident(s));
    IF v_oid IS NOT NULL THEN
      SELECT c.relowner, pr.rolname
        INTO v_owner_oid, v_owner_name
        FROM pg_class c
        JOIN pg_roles pr ON pr.oid = c.relowner
       WHERE c.oid = v_oid;

      v_keep_usage := ARRAY[]::TEXT[];
      v_keep_sel := ARRAY[]::TEXT[];
      v_dep_keep_usage := ARRAY[]::TEXT[];
      v_dep_keep_sel := ARRAY[]::TEXT[];
      FOREACH w IN ARRAY v_allowed_writers LOOP
        IF has_sequence_privilege(w, v_oid, 'USAGE') THEN v_keep_usage := array_append(v_keep_usage, w); END IF;
        IF has_sequence_privilege(w, v_oid, 'SELECT') THEN v_keep_sel := array_append(v_keep_sel, w); END IF;
      END LOOP;
      FOREACH d IN ARRAY v_deploy_roles LOOP
        IF has_sequence_privilege(d, v_oid, 'USAGE') THEN v_dep_keep_usage := array_append(v_dep_keep_usage, d); END IF;
        IF has_sequence_privilege(d, v_oid, 'SELECT') THEN v_dep_keep_sel := array_append(v_dep_keep_sel, d); END IF;
      END LOOP;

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
        IF (g.rolname = ANY (v_allowed_writers)) OR (g.rolname = ANY (v_deploy_roles)) THEN
          EXECUTE format('REVOKE UPDATE ON SEQUENCE public.%I FROM %I CASCADE', s, g.rolname);
        ELSE
          EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM %I CASCADE', s, g.rolname);
        END IF;
      END LOOP;

      FOREACH w IN ARRAY v_keep_usage LOOP
        IF NOT has_sequence_privilege(w, v_oid, 'USAGE') THEN
          EXECUTE format('GRANT USAGE ON SEQUENCE public.%I TO %I GRANTED BY %I', s, w, v_owner_name);
        END IF;
      END LOOP;
      FOREACH w IN ARRAY v_keep_sel LOOP
        IF NOT has_sequence_privilege(w, v_oid, 'SELECT') THEN
          EXECUTE format('GRANT SELECT ON SEQUENCE public.%I TO %I GRANTED BY %I', s, w, v_owner_name);
        END IF;
      END LOOP;
      FOREACH d IN ARRAY v_dep_keep_usage LOOP
        IF NOT has_sequence_privilege(d, v_oid, 'USAGE') THEN
          EXECUTE format('GRANT USAGE ON SEQUENCE public.%I TO %I GRANTED BY %I', s, d, v_owner_name);
        END IF;
      END LOOP;
      FOREACH d IN ARRAY v_dep_keep_sel LOOP
        IF NOT has_sequence_privilege(d, v_oid, 'SELECT') THEN
          EXECUTE format('GRANT SELECT ON SEQUENCE public.%I TO %I GRANTED BY %I', s, d, v_owner_name);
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
        RAISE EXCEPTION 'site_pay_tighten fail-loud: sequence ACL or grant-option violation on %', s;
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
            RAISE EXCEPTION 'site_pay_tighten fail-loud: role % has MEMBER/SET ROLE path to superuser or sequence owner % on %', rl.rolname, eff.rolname, s;
          END IF;
          IF has_sequence_privilege(eff.oid, v_oid, 'UPDATE') THEN
            RAISE EXCEPTION 'site_pay_tighten fail-loud: role % (via %) holds effective sequence UPDATE on %', rl.rolname, eff.rolname, s;
          END IF;
          IF NOT (rl.rolname = ANY (v_allowed_writers))
             AND NOT (rl.rolname = ANY (v_deploy_roles))
             AND (has_sequence_privilege(eff.oid, v_oid, 'USAGE')
                  OR has_sequence_privilege(eff.oid, v_oid, 'SELECT')) THEN
            RAISE EXCEPTION 'site_pay_tighten fail-loud: unauthorized role % (via %) holds effective sequence USAGE/SELECT on %', rl.rolname, eff.rolname, s;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;

  -- Step 6: tighten schema_migrations, orders, and credit_ledger with GRANT OPTION cascade re-anchoring
  FOREACH t IN ARRAY ext_protected_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      SELECT c.relowner, pr.rolname
        INTO v_owner_oid, v_owner_name
        FROM pg_class c
        JOIN pg_roles pr ON pr.oid = c.relowner
       WHERE c.oid = v_oid;

      v_keep_sel := ARRAY[]::TEXT[];
      v_keep_ins := ARRAY[]::TEXT[];
      v_keep_upd := ARRAY[]::TEXT[];
      v_dep_keep_sel := ARRAY[]::TEXT[];
      FOREACH w IN ARRAY v_allowed_writers LOOP
        IF has_table_privilege(w, v_oid, 'SELECT') THEN v_keep_sel := array_append(v_keep_sel, w); END IF;
        IF t <> 'schema_migrations' AND has_table_privilege(w, v_oid, 'INSERT') THEN
          v_keep_ins := array_append(v_keep_ins, w);
        END IF;
        IF t = 'orders' AND has_table_privilege(w, v_oid, 'UPDATE') THEN
          v_keep_upd := array_append(v_keep_upd, w);
        END IF;
      END LOOP;
      FOREACH d IN ARRAY v_deploy_roles LOOP
        IF has_table_privilege(d, v_oid, 'SELECT') THEN v_dep_keep_sel := array_append(v_dep_keep_sel, d); END IF;
      END LOOP;

      IF EXISTS (
        SELECT 1
          FROM pg_class c,
               LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
         WHERE c.oid = v_oid AND a.grantee = 0
      ) THEN
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC CASCADE', t);
      END IF;
      FOR r IN
        SELECT att.attname
          FROM pg_attribute att
         WHERE att.attrelid = v_oid
           AND att.attnum > 0
           AND NOT att.attisdropped
           AND att.attacl IS NOT NULL
           AND EXISTS (SELECT 1 FROM aclexplode(att.attacl) a WHERE a.grantee = 0)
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
           WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
        LOOP
          EXECUTE format(
            'REVOKE GRANT OPTION FOR ALL (%I) ON TABLE public.%I FROM %I CASCADE',
            r.attname, t, g.rolname
          );
        END LOOP;

        IF t = 'schema_migrations' THEN
          IF (g.rolname = ANY (v_allowed_writers)) OR (g.rolname = ANY (v_deploy_roles)) THEN
            EXECUTE format(
              'REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE',
              t, g.rolname
            );
            FOR r IN
              SELECT attname FROM pg_attribute
               WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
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
               WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
            LOOP
              EXECUTE format('REVOKE ALL (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, t, g.rolname);
            END LOOP;
          END IF;
        ELSE
          IF g.rolname = ANY (v_allowed_writers) THEN
            EXECUTE format(
              'REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE',
              t, g.rolname
            );
            FOR r IN
              SELECT attname FROM pg_attribute
               WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
            LOOP
              EXECUTE format('REVOKE REFERENCES (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, t, g.rolname);
            END LOOP;
            IF t = 'credit_ledger' THEN
              EXECUTE format('REVOKE UPDATE ON TABLE public.%I FROM %I CASCADE', t, g.rolname);
              FOR r IN
                SELECT attname FROM pg_attribute
                 WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
              LOOP
                EXECUTE format('REVOKE UPDATE (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, t, g.rolname);
              END LOOP;
            END IF;
          ELSIF g.rolname = ANY (v_deploy_roles) THEN
            EXECUTE format(
              'REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE',
              t, g.rolname
            );
            FOR r IN
              SELECT attname FROM pg_attribute
               WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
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
               WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
            LOOP
              EXECUTE format('REVOKE ALL (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, t, g.rolname);
            END LOOP;
          END IF;
        END IF;
      END LOOP;

      FOREACH w IN ARRAY v_keep_sel LOOP
        IF NOT has_table_privilege(w, v_oid, 'SELECT') THEN
          EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I GRANTED BY %I', t, w, v_owner_name);
        END IF;
      END LOOP;
      FOREACH w IN ARRAY v_keep_ins LOOP
        IF NOT has_table_privilege(w, v_oid, 'INSERT') THEN
          EXECUTE format('GRANT INSERT ON TABLE public.%I TO %I GRANTED BY %I', t, w, v_owner_name);
        END IF;
      END LOOP;
      FOREACH w IN ARRAY v_keep_upd LOOP
        IF NOT has_table_privilege(w, v_oid, 'UPDATE') THEN
          EXECUTE format('GRANT UPDATE ON TABLE public.%I TO %I GRANTED BY %I', t, w, v_owner_name);
        END IF;
      END LOOP;
      FOREACH d IN ARRAY v_dep_keep_sel LOOP
        IF NOT has_table_privilege(d, v_oid, 'SELECT') THEN
          EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I GRANTED BY %I', t, d, v_owner_name);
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
                 OR (t = 'schema_migrations' AND a.privilege_type IN ('INSERT', 'UPDATE'))
                 OR (t = 'credit_ledger' AND a.privilege_type = 'UPDATE')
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
                 OR (t = 'schema_migrations' AND a.privilege_type IN ('INSERT', 'UPDATE'))
                 OR (t = 'credit_ledger' AND a.privilege_type = 'UPDATE')
               )
             )
           )
      ) THEN
        RAISE EXCEPTION 'site_pay_tighten fail-loud: direct ACL or grant-option violation on %', t;
      END IF;

      FOR rl IN
        SELECT oid, rolname
          FROM pg_roles
         WHERE NOT rolsuper
           AND left(rolname, 3) <> 'pg_'
           AND oid <> v_owner_oid
      LOOP
        v_is_allowed_writer := (rl.rolname = ANY (v_allowed_writers));
        FOR eff IN
          SELECT er.oid, er.rolname, er.rolsuper
            FROM pg_roles er
           WHERE pg_has_role(rl.oid, er.oid, 'MEMBER')
        LOOP
          IF eff.rolsuper OR eff.oid = v_owner_oid THEN
            RAISE EXCEPTION 'site_pay_tighten fail-loud: non-superuser role % has MEMBER/SET ROLE path to superuser or owner % on %', rl.rolname, eff.rolname, t;
          END IF;

          IF has_table_privilege(eff.oid, v_oid, 'DELETE')
             OR has_table_privilege(eff.oid, v_oid, 'TRUNCATE')
             OR has_table_privilege(eff.oid, v_oid, 'REFERENCES')
             OR has_table_privilege(eff.oid, v_oid, 'TRIGGER')
             OR has_any_column_privilege(eff.oid, v_oid, 'REFERENCES') THEN
            RAISE EXCEPTION 'site_pay_tighten fail-loud: role % (via %) holds effective destructive privilege on %', rl.rolname, eff.rolname, t;
          END IF;

          IF t = 'schema_migrations' THEN
            IF has_table_privilege(eff.oid, v_oid, 'INSERT')
               OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
               OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
               OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE') THEN
              RAISE EXCEPTION 'site_pay_tighten fail-loud: role % (via %) holds effective write privilege on schema_migrations', rl.rolname, eff.rolname;
            END IF;
          ELSE
            IF t = 'credit_ledger'
               AND (has_table_privilege(eff.oid, v_oid, 'UPDATE')
                    OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE')) THEN
              RAISE EXCEPTION 'site_pay_tighten fail-loud: role % (via %) holds effective UPDATE on credit_ledger', rl.rolname, eff.rolname;
            END IF;
            IF NOT v_is_allowed_writer THEN
              IF has_table_privilege(eff.oid, v_oid, 'INSERT')
                 OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
                 OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
                 OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE') THEN
                RAISE EXCEPTION 'site_pay_tighten fail-loud: unauthorized role % (via %) holds effective INSERT/UPDATE on %', rl.rolname, eff.rolname, t;
              END IF;
              IF NOT (rl.rolname = ANY (v_deploy_roles))
                 AND (has_table_privilege(eff.oid, v_oid, 'SELECT')
                      OR has_any_column_privilege(eff.oid, v_oid, 'SELECT')) THEN
                RAISE EXCEPTION 'site_pay_tighten fail-loud: unauthorized role % (via %) holds effective SELECT on %', rl.rolname, eff.rolname, t;
              END IF;
            END IF;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;

  -- Same-transaction positive writability assertion for openclaude_app on orders & credit_ledger
  IF v_app_non_owner THEN
    IF v_app_entry_ord
       AND NOT (
         has_table_privilege(v_app_oid, to_regclass('public.orders'), 'SELECT')
         AND has_table_privilege(v_app_oid, to_regclass('public.orders'), 'INSERT')
         AND has_table_privilege(v_app_oid, to_regclass('public.orders'), 'UPDATE')
       ) THEN
      RAISE EXCEPTION 'site_pay_tighten fail-loud: openclaude_app lost or lacks full SELECT/INSERT/UPDATE on public.orders';
    END IF;
    IF v_app_entry_cl
       AND NOT (
         has_table_privilege(v_app_oid, to_regclass('public.credit_ledger'), 'SELECT')
         AND has_table_privilege(v_app_oid, to_regclass('public.credit_ledger'), 'INSERT')
       ) THEN
      RAISE EXCEPTION 'site_pay_tighten fail-loud: openclaude_app lost or lacks full SELECT/INSERT on public.credit_ledger';
    END IF;
  END IF;

  -- Step 7: reconcile separated model_deploy roles across ALL remaining public relations & sequences
  FOREACH d IN ARRAY v_deploy_roles LOOP
    SELECT oid INTO v_cand_oid FROM pg_roles WHERE rolname = d;
    FOR rel_rec IN
      SELECT c.oid, c.relname, c.relkind, c.relowner, pr.rolname AS owner_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_roles pr ON pr.oid = c.relowner
       WHERE n.nspname = 'public'
         AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
         AND c.relowner <> v_cand_oid
         AND NOT (c.relname = ANY (all_tbls))
         AND NOT (c.relname = ANY (all_seqs))
         AND NOT (c.relname = ANY (ext_protected_tbls))
         AND (
           EXISTS (
             SELECT 1
               FROM aclexplode(
                      CASE WHEN c.relacl IS NOT NULL THEN c.relacl
                           WHEN c.relkind = 'S' THEN acldefault('s', c.relowner)
                           ELSE acldefault('r', c.relowner) END
                    ) a
              WHERE a.grantee = v_cand_oid OR a.grantor = v_cand_oid
           )
           OR (
             c.relkind <> 'S'
             AND EXISTS (
               SELECT 1
                 FROM pg_attribute att,
                      LATERAL aclexplode(att.attacl) a
                WHERE att.attrelid = c.oid
                  AND att.attnum > 0
                  AND NOT att.attisdropped
                  AND att.attacl IS NOT NULL
                  AND (a.grantee = v_cand_oid OR a.grantor = v_cand_oid)
             )
           )
         )
    LOOP
      IF rel_rec.relkind = 'S' THEN
        v_had_ins := has_sequence_privilege(v_cand_oid, rel_rec.oid, 'USAGE');
        v_had_sel := has_sequence_privilege(v_cand_oid, rel_rec.oid, 'SELECT');
        EXECUTE format('REVOKE GRANT OPTION FOR ALL ON SEQUENCE public.%I FROM %I CASCADE', rel_rec.relname, d);
        EXECUTE format('REVOKE UPDATE ON SEQUENCE public.%I FROM %I CASCADE', rel_rec.relname, d);
        IF v_had_ins AND NOT has_sequence_privilege(v_cand_oid, rel_rec.oid, 'USAGE') THEN
          EXECUTE format('GRANT USAGE ON SEQUENCE public.%I TO %I GRANTED BY %I', rel_rec.relname, d, rel_rec.owner_name);
        END IF;
        IF v_had_sel AND NOT has_sequence_privilege(v_cand_oid, rel_rec.oid, 'SELECT') THEN
          EXECUTE format('GRANT SELECT ON SEQUENCE public.%I TO %I GRANTED BY %I', rel_rec.relname, d, rel_rec.owner_name);
        END IF;
      ELSE
        v_had_sel := has_table_privilege(v_cand_oid, rel_rec.oid, 'SELECT');
        v_had_ins := has_table_privilege(v_cand_oid, rel_rec.oid, 'INSERT');
        v_had_upd := has_table_privilege(v_cand_oid, rel_rec.oid, 'UPDATE');
        EXECUTE format('REVOKE GRANT OPTION FOR ALL ON TABLE public.%I FROM %I CASCADE', rel_rec.relname, d);
        FOR r IN
          SELECT attname FROM pg_attribute
           WHERE attrelid = rel_rec.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
        LOOP
          EXECUTE format('REVOKE GRANT OPTION FOR ALL (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, rel_rec.relname, d);
        END LOOP;

        IF rel_rec.relname = 'model_security_epoch' THEN
          EXECUTE format('REVOKE INSERT, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE', rel_rec.relname, d);
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = rel_rec.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
          LOOP
            EXECUTE format('REVOKE INSERT (%I), REFERENCES (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, r.attname, rel_rec.relname, d);
          END LOOP;
          IF v_had_sel AND NOT has_table_privilege(v_cand_oid, rel_rec.oid, 'SELECT') THEN
            EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I GRANTED BY %I', rel_rec.relname, d, rel_rec.owner_name);
          END IF;
          IF v_had_upd AND NOT has_table_privilege(v_cand_oid, rel_rec.oid, 'UPDATE') THEN
            EXECUTE format('GRANT UPDATE ON TABLE public.%I TO %I GRANTED BY %I', rel_rec.relname, d, rel_rec.owner_name);
          END IF;
        ELSIF rel_rec.relname = 'model_authority_deploy_state' THEN
          EXECUTE format('REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE', rel_rec.relname, d);
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = rel_rec.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
          LOOP
            EXECUTE format('REVOKE REFERENCES (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, rel_rec.relname, d);
          END LOOP;
          IF v_had_sel AND NOT has_table_privilege(v_cand_oid, rel_rec.oid, 'SELECT') THEN
            EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I GRANTED BY %I', rel_rec.relname, d, rel_rec.owner_name);
          END IF;
          IF v_had_ins AND NOT has_table_privilege(v_cand_oid, rel_rec.oid, 'INSERT') THEN
            EXECUTE format('GRANT INSERT ON TABLE public.%I TO %I GRANTED BY %I', rel_rec.relname, d, rel_rec.owner_name);
          END IF;
          IF v_had_upd AND NOT has_table_privilege(v_cand_oid, rel_rec.oid, 'UPDATE') THEN
            EXECUTE format('GRANT UPDATE ON TABLE public.%I TO %I GRANTED BY %I', rel_rec.relname, d, rel_rec.owner_name);
          END IF;
        ELSIF rel_rec.relname IN ('model_pricing', 'model_visibility_grants') THEN
          EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE', rel_rec.relname, d);
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = rel_rec.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
          LOOP
            EXECUTE format('REVOKE REFERENCES (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, rel_rec.relname, d);
          END LOOP;
        ELSE
          EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE', rel_rec.relname, d);
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = rel_rec.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
          LOOP
            EXECUTE format('REVOKE INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, r.attname, r.attname, rel_rec.relname, d);
          END LOOP;
          IF v_had_sel AND NOT has_table_privilege(v_cand_oid, rel_rec.oid, 'SELECT') THEN
            EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I GRANTED BY %I', rel_rec.relname, d, rel_rec.owner_name);
          END IF;
        END IF;
      END IF;
    END LOOP;
  END LOOP;

  -- Step 8: reconcile separated model_admin/catalog_admin roles across ALL remaining public relations & sequences
  --         (non-selfhost model_admin roles have ZERO remote_agent_* exemptions; oc_v5_selfhost_catalog_admin rejects partial cutover leaks)
  FOREACH adm IN ARRAY v_admin_roles LOOP
    SELECT oid INTO v_cand_oid FROM pg_roles WHERE rolname = adm;
    FOR rel_rec IN
      SELECT c.oid, c.relname, c.relkind, c.relowner, pr.rolname AS owner_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_roles pr ON pr.oid = c.relowner
       WHERE n.nspname = 'public'
         AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
         AND c.relowner <> v_cand_oid
         AND NOT (c.relname = ANY (all_tbls))
         AND NOT (c.relname = ANY (all_seqs))
         AND NOT (c.relname = ANY (ext_protected_tbls))
         AND (
           EXISTS (
             SELECT 1
               FROM aclexplode(
                      CASE WHEN c.relacl IS NOT NULL THEN c.relacl
                           WHEN c.relkind = 'S' THEN acldefault('s', c.relowner)
                           ELSE acldefault('r', c.relowner) END
                    ) a
              WHERE a.grantee = v_cand_oid OR a.grantor = v_cand_oid
           )
           OR (
             c.relkind <> 'S'
             AND EXISTS (
               SELECT 1
                 FROM pg_attribute att,
                      LATERAL aclexplode(att.attacl) a
                WHERE att.attrelid = c.oid
                  AND att.attnum > 0
                  AND NOT att.attisdropped
                  AND att.attacl IS NOT NULL
                  AND (a.grantee = v_cand_oid OR a.grantor = v_cand_oid)
             )
           )
         )
    LOOP
      IF rel_rec.relkind = 'S' THEN
        EXECUTE format('REVOKE GRANT OPTION FOR ALL ON SEQUENCE public.%I FROM %I CASCADE', rel_rec.relname, adm);
        IF rel_rec.relname = 'admin_audit_id_seq'
           OR (
             adm = 'oc_v5_selfhost_catalog_admin'
             AND (rel_rec.relname LIKE 'remote_agent_%' OR rel_rec.relname LIKE 'remote_model_%')
           ) THEN
          v_had_ins := has_sequence_privilege(v_cand_oid, rel_rec.oid, 'USAGE');
          v_had_sel := has_sequence_privilege(v_cand_oid, rel_rec.oid, 'SELECT');
          EXECUTE format('REVOKE UPDATE ON SEQUENCE public.%I FROM %I CASCADE', rel_rec.relname, adm);
          IF v_had_ins AND NOT has_sequence_privilege(v_cand_oid, rel_rec.oid, 'USAGE') THEN
            EXECUTE format('GRANT USAGE ON SEQUENCE public.%I TO %I GRANTED BY %I', rel_rec.relname, adm, rel_rec.owner_name);
          END IF;
          IF v_had_sel AND NOT has_sequence_privilege(v_cand_oid, rel_rec.oid, 'SELECT') THEN
            EXECUTE format('GRANT SELECT ON SEQUENCE public.%I TO %I GRANTED BY %I', rel_rec.relname, adm, rel_rec.owner_name);
          END IF;
        ELSE
          EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM %I CASCADE', rel_rec.relname, adm);
        END IF;
      ELSE
        EXECUTE format('REVOKE GRANT OPTION FOR ALL ON TABLE public.%I FROM %I CASCADE', rel_rec.relname, adm);
        FOR r IN
          SELECT attname FROM pg_attribute
           WHERE attrelid = rel_rec.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
        LOOP
          EXECUTE format('REVOKE GRANT OPTION FOR ALL (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, rel_rec.relname, adm);
        END LOOP;

        IF adm = 'oc_v5_selfhost_catalog_admin'
           AND (rel_rec.relname = ANY (selfhost_admin_remote_tbls)) THEN
          -- Require exact 7-privilege selfhost GRANT ALL manifest; fail closed if a partial 4-privilege legacy cutover leak is present
          IF NOT (
            has_table_privilege(v_cand_oid, rel_rec.oid, 'SELECT')
            AND has_table_privilege(v_cand_oid, rel_rec.oid, 'INSERT')
            AND has_table_privilege(v_cand_oid, rel_rec.oid, 'UPDATE')
            AND has_table_privilege(v_cand_oid, rel_rec.oid, 'DELETE')
            AND has_table_privilege(v_cand_oid, rel_rec.oid, 'TRUNCATE')
            AND has_table_privilege(v_cand_oid, rel_rec.oid, 'REFERENCES')
            AND has_table_privilege(v_cand_oid, rel_rec.oid, 'TRIGGER')
          ) THEN
            RAISE EXCEPTION 'site_pay_tighten fail-loud: oc_v5_selfhost_catalog_admin holds non-manifest partial privileges on public.% (possible legacy cutover leak)', rel_rec.relname;
          END IF;
        ELSIF rel_rec.relname = 'admin_audit' THEN
          v_had_ins := has_table_privilege(v_cand_oid, rel_rec.oid, 'INSERT');
          v_had_sel := (
            EXISTS (
              SELECT 1 FROM pg_attribute
               WHERE attrelid = rel_rec.oid AND attname = 'id' AND attnum > 0 AND NOT attisdropped
            )
            AND has_column_privilege(v_cand_oid, rel_rec.oid, 'id', 'SELECT')
          );
          EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I CASCADE', rel_rec.relname, adm);
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = rel_rec.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
          LOOP
            EXECUTE format('REVOKE ALL (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, rel_rec.relname, adm);
          END LOOP;
          IF v_had_ins THEN
            EXECUTE format('GRANT INSERT ON TABLE public.%I TO %I GRANTED BY %I', rel_rec.relname, adm, rel_rec.owner_name);
          END IF;
          IF v_had_sel THEN
            EXECUTE format('GRANT SELECT (id) ON TABLE public.%I TO %I GRANTED BY %I', rel_rec.relname, adm, rel_rec.owner_name);
          END IF;
        ELSIF rel_rec.relname IN (
          'model_catalog',
          'model_aliases',
          'model_security_epoch',
          'model_runtime_requirements',
          'model_pricing',
          'model_authority_deploy_state'
        ) THEN
          v_had_sel := has_table_privilege(v_cand_oid, rel_rec.oid, 'SELECT');
          EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE', rel_rec.relname, adm);
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = rel_rec.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
          LOOP
            EXECUTE format('REVOKE INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, r.attname, r.attname, rel_rec.relname, adm);
          END LOOP;
          IF v_had_sel AND NOT has_table_privilege(v_cand_oid, rel_rec.oid, 'SELECT') THEN
            EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I GRANTED BY %I', rel_rec.relname, adm, rel_rec.owner_name);
          END IF;
        ELSE
          EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I CASCADE', rel_rec.relname, adm);
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = rel_rec.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
          LOOP
            EXECUTE format('REVOKE ALL (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, rel_rec.relname, adm);
          END LOOP;
        END IF;
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- compat: revokes PUBLIC EXECUTE on internal privilege tightening helper
REVOKE ALL ON FUNCTION fn_site_pay_tighten_runtime_privileges(TEXT) FROM PUBLIC;

-- compat: refreshes strictly site-pay-scoped atomic single-transaction app-role cutover helper requiring preexisting schema USAGE
CREATE OR REPLACE FUNCTION fn_site_pay_provision_or_cutover_app_role(
  p_role TEXT DEFAULT 'openclaude_app',
  p_enable_login BOOLEAN DEFAULT TRUE
) RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  v_role TEXT := btrim(COALESCE(p_role, ''));
  v_role_oid OID;
  v_public_nsp_oid OID := 'public'::regnamespace::oid;
  v_can_alter_role BOOLEAN := FALSE;
  v_raw_comment TEXT;
  v_comment_json JSONB;
  v_writers TEXT[] := ARRAY[]::TEXT[];
  v_pre_ext_acls TEXT[];
  v_pre_strict_acls TEXT[];
  v_post_ext_acls TEXT[];
  v_post_strict_acls TEXT[];
  eff RECORD;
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
  site_pay_seqs CONSTANT TEXT[] := ARRAY[
    'site_payment_orders_id_seq',
    'creator_earning_ledger_id_seq'
  ];
  ext_protected_tbls CONSTANT TEXT[] := ARRAY[
    'schema_migrations',
    'orders',
    'credit_ledger'
  ];
  model_no_write_tbls CONSTANT TEXT[] := ARRAY[
    'model_catalog',
    'model_aliases',
    'model_security_epoch',
    'model_runtime_requirements',
    'schema_migrations'
  ];
  helper_fn_names CONSTANT TEXT[] := ARRAY[
    'fn_site_pay_forbid_destructive_dml',
    'fn_site_pay_install_dml_guards',
    'fn_site_pay_tighten_runtime_privileges',
    'fn_site_pay_provision_or_cutover_app_role',
    'fn_model_authority_grant_app_role',
    'fn_model_authority_grant_admin_role',
    'fn_model_authority_grant_deploy_role'
  ];
  t TEXT;
  s TEXT;
BEGIN
  IF v_role = '' THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % does not exist', v_role
      USING ERRCODE = 'undefined_object';
  END IF;

  IF lower(v_role) = 'public' OR left(v_role, 3) = 'pg_' THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: system or PUBLIC role % is forbidden', v_role
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT oid INTO v_role_oid FROM pg_roles WHERE rolname = v_role;
  IF v_role_oid IS NULL THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % does not exist', v_role
      USING ERRCODE = 'undefined_object';
  END IF;

  -- Require explicit preexisting USAGE on schema public so cutover never modifies schema ACLs or activates dormant PUBLIC/role ACLs
  IF NOT has_schema_privilege(v_role_oid, v_public_nsp_oid, 'USAGE') THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % must already hold USAGE on schema public before cutover', v_role
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Admission check across full transitive MEMBER closure (including PUBLIC effective privileges) BEFORE any mutation
  FOR eff IN
    SELECT er.oid,
           er.rolname,
           er.rolsuper,
           er.rolcreaterole,
           er.rolcreatedb,
           er.rolbypassrls,
           er.rolreplication
      FROM pg_roles er
     WHERE pg_has_role(v_role_oid, er.oid, 'MEMBER')
  LOOP
    IF eff.rolsuper OR eff.rolcreaterole OR eff.rolcreatedb OR eff.rolbypassrls OR eff.rolreplication THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: privileged role % (via %) cannot be provisioned as a least-privilege site-pay writer', v_role, eff.rolname
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF left(eff.rolname, 3) = 'pg_' THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % holds built-in role membership %', v_role, eff.rolname
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF eff.rolname IN (
         'openclaude_model_admin',
         'openclaude_model_deploy',
         'oc_v5_selfhost_catalog_admin',
         'oc_v5_selfhost_model_deploy'
       ) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: separated model-authority role % (via %) cannot be provisioned as a site-pay writer', v_role, eff.rolname
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = eff.oid)
       OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public' AND nspowner = eff.oid)
       OR EXISTS (
         SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relowner = eff.oid
       )
       OR EXISTS (
         SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proowner = eff.oid
       ) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: object owner role % (via %) cannot be provisioned as a least-privilege runtime role', v_role, eff.rolname
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF to_regclass('public.model_authority_deploy_state') IS NOT NULL
       AND (
         has_table_privilege(eff.oid, to_regclass('public.model_authority_deploy_state'), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR has_any_column_privilege(eff.oid, to_regclass('public.model_authority_deploy_state'), 'SELECT,INSERT,UPDATE,REFERENCES')
       ) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: model-authority deploy/admin role % (via %) cannot be provisioned as a site-pay writer', v_role, eff.rolname
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF EXISTS (
         SELECT 1
           FROM pg_class mc
           JOIN pg_namespace mn ON mn.oid = mc.relnamespace
          WHERE mn.nspname = 'public'
            AND mc.relname = ANY (model_no_write_tbls)
            AND (
              has_table_privilege(eff.oid, mc.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
              OR has_any_column_privilege(eff.oid, mc.oid, 'INSERT,UPDATE,REFERENCES')
            )
       ) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % (via %) holds model-authority or migration write privilege and cannot be provisioned as a site-pay writer', v_role, eff.rolname
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF EXISTS (
         SELECT 1
           FROM pg_proc mp
           JOIN pg_namespace mn ON mn.oid = mp.pronamespace
          WHERE mn.nspname = 'public'
            AND (mp.proname LIKE 'fn_model_%' OR mp.proname LIKE 'fn_site_pay_%')
            AND has_function_privilege(eff.oid, mp.oid, 'EXECUTE')
       ) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % (via %) holds admin/helper EXECUTE privilege and cannot be provisioned as a site-pay writer', v_role, eff.rolname
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END LOOP;

  -- Full 4-surface pre-cutover snapshot (relations/sequences, columns, schemas, functions)
  SELECT COALESCE(array_agg(tok ORDER BY tok), ARRAY[]::TEXT[]),
         COALESCE(array_agg(tok ORDER BY tok) FILTER (WHERE strict_keep), ARRAY[]::TEXT[])
    INTO v_pre_ext_acls, v_pre_strict_acls
    FROM (
      SELECT DISTINCT
        format('rel:%s:%s:%s:%s', c.oid, a.grantee, a.privilege_type, a.is_grantable) AS tok,
        NOT (c.relname = ANY (ext_protected_tbls)) AS strict_keep
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL aclexplode(
        CASE
          WHEN c.relacl IS NOT NULL THEN c.relacl
          WHEN c.relkind = 'S' THEN acldefault('s', c.relowner)
          ELSE acldefault('r', c.relowner)
        END
      ) a
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
        AND NOT (c.relname = ANY (site_pay_all))
        AND NOT (c.relname = ANY (site_pay_seqs))
        AND (a.grantee = 0 OR pg_has_role(v_role_oid, a.grantee, 'MEMBER'))
      UNION
      SELECT DISTINCT
        format('col:%s:%s:%s:%s:%s', att.attrelid, att.attnum, a.grantee, a.privilege_type, a.is_grantable) AS tok,
        NOT (c.relname = ANY (ext_protected_tbls)) AS strict_keep
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute att ON att.attrelid = c.oid
      CROSS JOIN LATERAL aclexplode(att.attacl) a
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND NOT (c.relname = ANY (site_pay_all))
        AND att.attnum > 0
        AND NOT att.attisdropped
        AND att.attacl IS NOT NULL
        AND (a.grantee = 0 OR pg_has_role(v_role_oid, a.grantee, 'MEMBER'))
      UNION
      SELECT DISTINCT
        format('nsp:%s:%s:%s:%s', n.oid, a.grantee, a.privilege_type, a.is_grantable) AS tok,
        TRUE AS strict_keep
      FROM pg_namespace n
      CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
      WHERE (a.grantee = 0 OR pg_has_role(v_role_oid, a.grantee, 'MEMBER'))
      UNION
      SELECT DISTINCT
        format('pro:%s:%s:%s:%s', p.oid, a.grantee, a.privilege_type, a.is_grantable) AS tok,
        NOT (p.proname = ANY (helper_fn_names)) AS strict_keep
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      WHERE n.nspname = 'public'
        AND (a.grantee = 0 OR pg_has_role(v_role_oid, a.grantee, 'MEMBER'))
    ) pre_s;

  SELECT (rolsuper OR rolcreaterole)
    INTO v_can_alter_role
    FROM pg_roles
   WHERE rolname = current_user;

  IF v_can_alter_role THEN
    EXECUTE format('ALTER ROLE %I NOLOGIN', v_role);
  END IF;

  -- Persist custom writer identity ONLY in this dedicated site-pay provisioning helper
  IF v_role <> 'openclaude_app' THEN
    v_raw_comment := COALESCE(
      obj_description('public.fn_site_pay_tighten_runtime_privileges(text)'::regprocedure, 'pg_proc'),
      ''
    );
    IF left(btrim(v_raw_comment), 1) = '{' THEN
      BEGIN
        v_comment_json := v_raw_comment::jsonb;
        IF jsonb_typeof(v_comment_json -> 'site_pay_writers') = 'array' THEN
          SELECT COALESCE(array_agg(DISTINCT btrim(elem) ORDER BY btrim(elem)), ARRAY[]::TEXT[])
            INTO v_writers
            FROM jsonb_array_elements_text(v_comment_json -> 'site_pay_writers') AS elem
           WHERE btrim(elem) <> '' AND btrim(elem) <> 'openclaude_app';
        END IF;
      EXCEPTION WHEN others THEN
        v_writers := ARRAY[]::TEXT[];
      END;
    END IF;
    IF NOT (v_role = ANY (v_writers)) THEN
      SELECT array_agg(DISTINCT elem ORDER BY elem)
        INTO v_writers
        FROM unnest(array_append(v_writers, v_role)) AS elem;
      EXECUTE format(
        'COMMENT ON FUNCTION public.fn_site_pay_tighten_runtime_privileges(text) IS %L',
        jsonb_build_object('site_pay_writers', to_jsonb(v_writers))::text
      );
    END IF;
  END IF;

  FOREACH t IN ARRAY site_pay_mut LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I CASCADE', t, v_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO %I', t, v_role);
    END IF;
  END LOOP;

  FOREACH t IN ARRAY site_pay_app LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I CASCADE', t, v_role);
      EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO %I', t, v_role);
    END IF;
  END LOOP;

  FOREACH s IN ARRAY site_pay_seqs LOOP
    IF to_regclass('public.' || quote_ident(s)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM %I CASCADE', s, v_role);
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE public.%I TO %I', s, v_role);
    END IF;
  END LOOP;

  PERFORM fn_site_pay_tighten_runtime_privileges(v_role);

  -- Strict zero-addition 4-surface non_site_pay_acl_delta verification (and zero unexpected revocations)
  SELECT COALESCE(array_agg(tok ORDER BY tok), ARRAY[]::TEXT[]),
         COALESCE(array_agg(tok ORDER BY tok) FILTER (WHERE strict_keep), ARRAY[]::TEXT[])
    INTO v_post_ext_acls, v_post_strict_acls
    FROM (
      SELECT DISTINCT
        format('rel:%s:%s:%s:%s', c.oid, a.grantee, a.privilege_type, a.is_grantable) AS tok,
        NOT (c.relname = ANY (ext_protected_tbls)) AS strict_keep
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL aclexplode(
        CASE
          WHEN c.relacl IS NOT NULL THEN c.relacl
          WHEN c.relkind = 'S' THEN acldefault('s', c.relowner)
          ELSE acldefault('r', c.relowner)
        END
      ) a
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
        AND NOT (c.relname = ANY (site_pay_all))
        AND NOT (c.relname = ANY (site_pay_seqs))
        AND (a.grantee = 0 OR pg_has_role(v_role_oid, a.grantee, 'MEMBER'))
      UNION
      SELECT DISTINCT
        format('col:%s:%s:%s:%s:%s', att.attrelid, att.attnum, a.grantee, a.privilege_type, a.is_grantable) AS tok,
        NOT (c.relname = ANY (ext_protected_tbls)) AS strict_keep
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute att ON att.attrelid = c.oid
      CROSS JOIN LATERAL aclexplode(att.attacl) a
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND NOT (c.relname = ANY (site_pay_all))
        AND att.attnum > 0
        AND NOT att.attisdropped
        AND att.attacl IS NOT NULL
        AND (a.grantee = 0 OR pg_has_role(v_role_oid, a.grantee, 'MEMBER'))
      UNION
      SELECT DISTINCT
        format('nsp:%s:%s:%s:%s', n.oid, a.grantee, a.privilege_type, a.is_grantable) AS tok,
        TRUE AS strict_keep
      FROM pg_namespace n
      CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
      WHERE (a.grantee = 0 OR pg_has_role(v_role_oid, a.grantee, 'MEMBER'))
      UNION
      SELECT DISTINCT
        format('pro:%s:%s:%s:%s', p.oid, a.grantee, a.privilege_type, a.is_grantable) AS tok,
        NOT (p.proname = ANY (helper_fn_names)) AS strict_keep
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      WHERE n.nspname = 'public'
        AND (a.grantee = 0 OR pg_has_role(v_role_oid, a.grantee, 'MEMBER'))
    ) post_s;

  IF EXISTS (
       SELECT 1
         FROM unnest(v_post_ext_acls) AS tok
        WHERE NOT (tok = ANY (v_pre_ext_acls))
     )
     OR EXISTS (
       SELECT 1
         FROM unnest(v_pre_strict_acls) AS tok
        WHERE NOT (tok = ANY (v_post_strict_acls))
     ) THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role fail-loud: non_site_pay_acl_delta detected outside site-pay scope for role %', v_role;
  END IF;

  IF NOT has_schema_privilege(v_role_oid, v_public_nsp_oid, 'USAGE') THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role fail-loud: role % missing USAGE on schema public', v_role;
  END IF;
  FOREACH t IN ARRAY site_pay_mut LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL
       AND NOT (
         has_table_privilege(v_role_oid, to_regclass('public.' || quote_ident(t)), 'SELECT')
         AND has_table_privilege(v_role_oid, to_regclass('public.' || quote_ident(t)), 'INSERT')
         AND has_table_privilege(v_role_oid, to_regclass('public.' || quote_ident(t)), 'UPDATE')
       ) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role fail-loud: role % missing required DML on %', v_role, t;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY site_pay_app LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL
       AND NOT (
         has_table_privilege(v_role_oid, to_regclass('public.' || quote_ident(t)), 'SELECT')
         AND has_table_privilege(v_role_oid, to_regclass('public.' || quote_ident(t)), 'INSERT')
       ) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role fail-loud: role % missing required append-only DML on %', v_role, t;
    END IF;
  END LOOP;
  FOREACH s IN ARRAY site_pay_seqs LOOP
    IF to_regclass('public.' || quote_ident(s)) IS NOT NULL
       AND NOT (
         has_sequence_privilege(v_role_oid, to_regclass('public.' || quote_ident(s)), 'USAGE')
         AND has_sequence_privilege(v_role_oid, to_regclass('public.' || quote_ident(s)), 'SELECT')
       ) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role fail-loud: role % missing required USAGE/SELECT on %', v_role, s;
    END IF;
  END LOOP;

  IF p_enable_login AND v_can_alter_role THEN
    EXECUTE format('ALTER ROLE %I LOGIN', v_role);
  END IF;
END $$;

-- compat: revokes PUBLIC EXECUTE on admin-only cutover helper
REVOKE ALL ON FUNCTION fn_site_pay_provision_or_cutover_app_role(TEXT, BOOLEAN) FROM PUBLIC;

-- compat: hooks 0144 fn_model_authority_grant_app_role when present so model-authority grants run site-pay tightening without implicitly registering site-pay writers
DO $$
BEGIN
  IF to_regprocedure('public.fn_model_authority_grant_app_role(text)') IS NOT NULL THEN
    CREATE OR REPLACE FUNCTION fn_model_authority_grant_app_role(p_role TEXT) RETURNS VOID
      LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_role TEXT := btrim(COALESCE(p_role, ''));
    BEGIN
      IF v_role = '' OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
        RAISE EXCEPTION 'fn_model_authority_grant_app_role: role % does not exist', p_role
          USING ERRCODE = 'undefined_object';
      END IF;

      EXECUTE format(
        'REVOKE ALL ON TABLE model_catalog, model_aliases, model_security_epoch, model_runtime_requirements, model_authority_deploy_state FROM %I', v_role);
      EXECUTE format(
        'GRANT SELECT ON TABLE model_catalog, model_aliases, model_security_epoch, model_runtime_requirements TO %I', v_role);

      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_stage_version(TEXT, TEXT, TEXT, TEXT, INTEGER, JSONB, INTEGER, BIGINT) FROM %I', v_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_switch_version(TEXT, TEXT, TEXT, TEXT, INTEGER, JSONB, INTEGER, BIGINT, INTEGER) FROM %I', v_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_activate(TEXT, BIGINT) FROM %I', v_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_disable(TEXT, BIGINT) FROM %I', v_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_activate_entry(BIGINT, INTEGER, BIGINT) FROM %I', v_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_disable_entry(BIGINT, INTEGER, BIGINT) FROM %I', v_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_retire_entry(BIGINT, BIGINT) FROM %I', v_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_drop_staged(TEXT, BIGINT) FROM %I', v_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_alias_set(TEXT, TEXT, BIGINT) FROM %I', v_role);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION fn_model_alias_remove(TEXT) FROM %I', v_role);

      PERFORM fn_site_pay_tighten_runtime_privileges(NULL);
    END $fn$;

    REVOKE ALL ON FUNCTION fn_model_authority_grant_app_role(TEXT) FROM PUBLIC;
  END IF;
END $$;

-- compat: ensures openclaude_app holds least-privilege site-pay table & sequence grants when openclaude_app exists before terminal verification
DO $$
DECLARE
  t TEXT;
  s TEXT;
  mut_tbls CONSTANT TEXT[] := ARRAY[
    'site_payment_configs',
    'site_payment_applications',
    'site_pay_daily_usage',
    'site_payment_orders',
    'site_pay_refunds',
    'site_creator_accounts',
    'creator_payout_requests',
    'site_pay_patrol_alerts'
  ];
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    FOREACH t IN ARRAY mut_tbls LOOP
      IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO openclaude_app', t);
      END IF;
    END LOOP;
    FOREACH t IN ARRAY ARRAY['creator_earning_ledger', 'site_earnings_transfers'] LOOP
      IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO openclaude_app', t);
      END IF;
    END LOOP;
    FOREACH s IN ARRAY ARRAY['site_payment_orders_id_seq', 'creator_earning_ledger_id_seq'] LOOP
      IF to_regclass('public.' || quote_ident(s)) IS NOT NULL THEN
        EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE public.%I TO openclaude_app', s);
      END IF;
    END LOOP;
  END IF;
END $$;

SELECT fn_site_pay_install_dml_guards();
SELECT fn_site_pay_tighten_runtime_privileges(NULL);

-- compat: read-only terminal verification asserting helper SHA-256 integrity, all 10 site-pay tables & 2 sequences, triggers, positive runtime DML, schema_migrations/orders/credit_ledger boundaries, and full public schema role-manifest compliance
DO $$
DECLARE
  t TEXT;
  s TEXT;
  w TEXT;
  fn_sig TEXT;
  rl RECORD;
  eff RECORD;
  pub_rel RECORD;
  v_oid OID;
  v_owner_oid OID;
  v_raw_comment TEXT;
  v_comment_json JSONB;
  v_custom_writers TEXT[] := ARRAY[]::TEXT[];
  v_allowed_writers TEXT[] := ARRAY[]::TEXT[];
  v_deploy_roles TEXT[] := ARRAY[]::TEXT[];
  v_admin_roles TEXT[] := ARRAY[]::TEXT[];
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
  mut_tbls CONSTANT TEXT[] := ARRAY[
    'site_payment_configs',
    'site_payment_applications',
    'site_pay_daily_usage',
    'site_payment_orders',
    'site_pay_refunds',
    'site_creator_accounts',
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
  ext_protected_tbls CONSTANT TEXT[] := ARRAY[
    'schema_migrations',
    'orders',
    'credit_ledger'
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
  selfhost_admin_remote_tbls CONSTANT TEXT[] := ARRAY[
    'remote_agent_bindings',
    'remote_agent_nodes',
    'remote_agent_profiles',
    'remote_model_offers'
  ];
BEGIN
  IF v_fn_oid IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc
        WHERE oid = to_regprocedure('public.fn_site_pay_forbid_destructive_dml()')
          AND NOT prosecdef
          AND encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') = '7076752e9bbda17565ff6675c2f390f8fc1a90fd2957bafc6d0adbab3d16b267'
     )
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc
        WHERE oid = to_regprocedure('public.fn_site_pay_install_dml_guards()')
          AND NOT prosecdef
          AND encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') = '0f7f00187925e309a8052467446ca9ee98e04c0388b495b5ee881c73b85f8ba0'
     )
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc
        WHERE oid = to_regprocedure('public.fn_site_pay_tighten_runtime_privileges(text)')
          AND NOT prosecdef
          AND encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') = 'f0d18cdd5f13a7ed460ab0a168edb3a76db8adbf6b8819ce646bb3b73c50e745'
     )
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc
        WHERE oid = to_regprocedure('public.fn_site_pay_provision_or_cutover_app_role(text,boolean)')
          AND NOT prosecdef
          AND encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') = 'd7e1d1d059ac85703ae91bf580b93382b1dbbe74211dd30b2a3e4768d6a99625'
     ) THEN
    RAISE EXCEPTION '20261210084500 terminal check fail-loud: site-pay helper functions missing or prosrc SHA-256 mismatch';
  END IF;

  v_raw_comment := COALESCE(
    obj_description('public.fn_site_pay_tighten_runtime_privileges(text)'::regprocedure, 'pg_proc'),
    ''
  );
  IF left(btrim(v_raw_comment), 1) = '{' THEN
    BEGIN
      v_comment_json := v_raw_comment::jsonb;
      IF jsonb_typeof(v_comment_json -> 'site_pay_writers') = 'array' THEN
        SELECT COALESCE(array_agg(DISTINCT btrim(elem) ORDER BY btrim(elem)), ARRAY[]::TEXT[])
          INTO v_custom_writers
          FROM jsonb_array_elements_text(v_comment_json -> 'site_pay_writers') AS elem
         WHERE btrim(elem) <> '' AND btrim(elem) <> 'openclaude_app';
      END IF;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: corrupted site_pay_writers metadata on fn_site_pay_tighten_runtime_privileges';
    END;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    v_allowed_writers := array_append(v_allowed_writers, 'openclaude_app');
  END IF;
  FOREACH w IN ARRAY v_custom_writers LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = w) THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: registered site_pay_writer % does not exist', w;
    END IF;
    v_allowed_writers := array_append(v_allowed_writers, w);
  END LOOP;

  SELECT COALESCE(array_agg(pr.rolname ORDER BY pr.rolname), ARRAY[]::TEXT[])
    INTO v_deploy_roles
    FROM pg_roles pr
   WHERE NOT pr.rolsuper
     AND left(pr.rolname, 3) <> 'pg_'
     AND NOT (pr.rolname = ANY (v_allowed_writers))
     AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = pr.oid)
     AND NOT EXISTS (
       SELECT 1 FROM pg_class oc JOIN pg_namespace onsp ON onsp.oid = oc.relnamespace
        WHERE onsp.nspname = 'public' AND oc.relowner = pr.oid
     )
     AND (
       pr.rolname IN ('openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
       OR (
         to_regclass('public.model_authority_deploy_state') IS NOT NULL
         AND EXISTS (
           SELECT 1
             FROM pg_roles er,
                  pg_class mc,
                  LATERAL aclexplode(COALESCE(mc.relacl, acldefault('r', mc.relowner))) ma
            WHERE pg_has_role(pr.oid, er.oid, 'MEMBER')
              AND mc.oid = to_regclass('public.model_authority_deploy_state')
              AND ma.grantee = er.oid
              AND ma.grantee <> mc.relowner
              AND ma.privilege_type IN ('INSERT', 'UPDATE')
         )
       )
     );

  SELECT COALESCE(array_agg(pr.rolname ORDER BY pr.rolname), ARRAY[]::TEXT[])
    INTO v_admin_roles
    FROM pg_roles pr
   WHERE NOT pr.rolsuper
     AND left(pr.rolname, 3) <> 'pg_'
     AND NOT (pr.rolname = ANY (v_allowed_writers))
     AND NOT (pr.rolname = ANY (v_deploy_roles))
     AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = pr.oid)
     AND NOT EXISTS (
       SELECT 1 FROM pg_class oc JOIN pg_namespace onsp ON onsp.oid = oc.relnamespace
        WHERE onsp.nspname = 'public' AND oc.relowner = pr.oid
     )
     AND (
       pr.rolname IN ('openclaude_model_admin', 'oc_v5_selfhost_catalog_admin')
       OR (
         to_regprocedure('public.fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)') IS NOT NULL
         AND EXISTS (
           SELECT 1
             FROM pg_roles er,
                  pg_proc mp,
                  LATERAL aclexplode(COALESCE(mp.proacl, acldefault('f', mp.proowner))) ma
            WHERE pg_has_role(pr.oid, er.oid, 'MEMBER')
              AND mp.oid = to_regprocedure('public.fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)')
              AND ma.grantee = er.oid
              AND ma.grantee <> mp.proowner
              AND ma.privilege_type = 'EXECUTE'
         )
       )
     );

  -- 1) All 10 site-pay tables must exist and pass PUBLIC, grant-option, negative & positive DML assertions
  FOREACH t IN ARRAY all_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NULL THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: expected site-pay table % is missing', t;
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
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: PUBLIC or grant-option/sub-grant remains on %', t;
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
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % has MEMBER/SET ROLE path to superuser or owner % on %', rl.rolname, eff.rolname, t;
        END IF;
        IF NOT (rl.rolname = ANY (v_allowed_writers))
           AND (has_table_privilege(eff.oid, v_oid, 'INSERT')
                OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
                OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
                OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE')) THEN
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds effective INSERT/UPDATE on %', rl.rolname, eff.rolname, t;
        END IF;
        IF NOT (rl.rolname = ANY (v_allowed_writers))
           AND NOT (rl.rolname = ANY (v_deploy_roles))
           AND (has_table_privilege(eff.oid, v_oid, 'SELECT')
                OR has_any_column_privilege(eff.oid, v_oid, 'SELECT')) THEN
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds effective SELECT on %', rl.rolname, eff.rolname, t;
        END IF;
        IF has_table_privilege(eff.oid, v_oid, 'DELETE')
           OR has_table_privilege(eff.oid, v_oid, 'TRUNCATE')
           OR has_table_privilege(eff.oid, v_oid, 'REFERENCES')
           OR has_table_privilege(eff.oid, v_oid, 'TRIGGER')
           OR has_any_column_privilege(eff.oid, v_oid, 'REFERENCES')
           OR (t = ANY (app_tbls)
               AND (has_table_privilege(eff.oid, v_oid, 'UPDATE')
                    OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE'))) THEN
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds effective destructive privilege on %', rl.rolname, eff.rolname, t;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- 2) Exact BEFORE DELETE / BEFORE UPDATE triggers on site-pay financial tables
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
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: exact BEFORE DELETE ROW trigger missing or misconfigured on %', t;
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
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: exact BEFORE UPDATE ROW trigger missing or misconfigured on %', t;
    END IF;
  END LOOP;

  -- 3) Both site-pay sequences must exist and pass PUBLIC, grant-option, negative & positive assertions
  FOREACH s IN ARRAY all_seqs LOOP
    v_oid := to_regclass('public.' || quote_ident(s));
    IF v_oid IS NULL THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: expected site-pay sequence % is missing', s;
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
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: sequence ACL or grant-option violation on %', s;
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
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds sequence owner/UPDATE path on %', rl.rolname, eff.rolname, s;
        END IF;
        IF NOT (rl.rolname = ANY (v_allowed_writers))
           AND NOT (rl.rolname = ANY (v_deploy_roles))
           AND (has_sequence_privilege(eff.oid, v_oid, 'USAGE')
                OR has_sequence_privilege(eff.oid, v_oid, 'SELECT')) THEN
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds sequence USAGE/SELECT on %', rl.rolname, eff.rolname, s;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- 4) Helper functions must be owner-EXECUTE only
  FOREACH fn_sig IN ARRAY guard_fns LOOP
    v_oid := to_regprocedure(fn_sig);
    IF v_oid IS NULL THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: expected helper function % is missing', fn_sig;
    END IF;
    SELECT proowner INTO v_owner_oid FROM pg_proc WHERE oid = v_oid;
    IF EXISTS (
      SELECT 1
        FROM pg_proc p,
             LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
       WHERE p.oid = v_oid
         AND a.grantee <> v_owner_oid
    ) THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: non-owner EXECUTE remains on %', fn_sig;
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
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: non-owner role % (via %) holds effective EXECUTE on %', rl.rolname, eff.rolname, fn_sig;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- 5) schema_migrations, orders, and credit_ledger MUST ALL exist and satisfy negative & positive boundaries
  FOREACH t IN ARRAY ext_protected_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NULL THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: required core table public.% is missing', t;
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
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: PUBLIC or grant-option/sub-grant remains on %', t;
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
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % has MEMBER/SET ROLE path to superuser or owner % on %', rl.rolname, eff.rolname, t;
        END IF;
        IF has_table_privilege(eff.oid, v_oid, 'DELETE')
           OR has_table_privilege(eff.oid, v_oid, 'TRUNCATE')
           OR has_table_privilege(eff.oid, v_oid, 'REFERENCES')
           OR has_table_privilege(eff.oid, v_oid, 'TRIGGER')
           OR has_any_column_privilege(eff.oid, v_oid, 'REFERENCES') THEN
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds effective destructive privilege on %', rl.rolname, eff.rolname, t;
        END IF;
        IF t = 'schema_migrations' THEN
          IF has_table_privilege(eff.oid, v_oid, 'INSERT')
             OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
             OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
             OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds effective write privilege on schema_migrations', rl.rolname, eff.rolname;
          END IF;
        ELSE
          IF t = 'credit_ledger'
             AND (has_table_privilege(eff.oid, v_oid, 'UPDATE')
                  OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE')) THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds effective UPDATE on credit_ledger', rl.rolname, eff.rolname;
          END IF;
          IF NOT (rl.rolname = ANY (v_allowed_writers))
             AND (has_table_privilege(eff.oid, v_oid, 'INSERT')
                  OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
                  OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
                  OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE')) THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds effective INSERT/UPDATE on %', rl.rolname, eff.rolname, t;
          END IF;
          IF NOT (rl.rolname = ANY (v_allowed_writers))
             AND NOT (rl.rolname = ANY (v_deploy_roles))
             AND (has_table_privilege(eff.oid, v_oid, 'SELECT')
                  OR has_any_column_privilege(eff.oid, v_oid, 'SELECT')) THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds effective SELECT on %', rl.rolname, eff.rolname, t;
          END IF;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- 6) Positive business writability assertions for openclaude_app and registered writers
  FOREACH w IN ARRAY v_allowed_writers LOOP
    IF NOT has_schema_privilege(w, 'public', 'USAGE') THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: writer role % is missing USAGE on schema public', w;
    END IF;
    FOREACH t IN ARRAY mut_tbls LOOP
      v_oid := to_regclass('public.' || quote_ident(t));
      IF NOT (
        has_table_privilege(w, v_oid, 'SELECT')
        AND has_table_privilege(w, v_oid, 'INSERT')
        AND has_table_privilege(w, v_oid, 'UPDATE')
      ) THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: writer role % is missing SELECT/INSERT/UPDATE on %', w, t;
      END IF;
    END LOOP;
    FOREACH t IN ARRAY app_tbls LOOP
      v_oid := to_regclass('public.' || quote_ident(t));
      IF NOT (
        has_table_privilege(w, v_oid, 'SELECT')
        AND has_table_privilege(w, v_oid, 'INSERT')
      ) THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: writer role % is missing SELECT/INSERT on %', w, t;
      END IF;
    END LOOP;
    FOREACH s IN ARRAY all_seqs LOOP
      v_oid := to_regclass('public.' || quote_ident(s));
      IF NOT (
        has_sequence_privilege(w, v_oid, 'USAGE')
        AND has_sequence_privilege(w, v_oid, 'SELECT')
      ) THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: writer role % is missing USAGE/SELECT on %', w, s;
      END IF;
    END LOOP;

    IF w = 'openclaude_app' THEN
      IF NOT (
        has_table_privilege('openclaude_app', 'public.orders', 'SELECT')
        AND has_table_privilege('openclaude_app', 'public.orders', 'INSERT')
        AND has_table_privilege('openclaude_app', 'public.orders', 'UPDATE')
      ) THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: openclaude_app is missing required SELECT/INSERT/UPDATE on public.orders';
      END IF;
      IF NOT (
        has_table_privilege('openclaude_app', 'public.credit_ledger', 'SELECT')
        AND has_table_privilege('openclaude_app', 'public.credit_ledger', 'INSERT')
      ) THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: openclaude_app is missing required SELECT/INSERT on public.credit_ledger';
      END IF;
    END IF;
  END LOOP;

  -- 7) Full public schema audit: verify separated deploy/admin manifests and fail-closed on any unknown-provenance non-owner ACLs
  FOR pub_rel IN
    SELECT c.oid, c.relname, c.relkind, c.relowner
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  LOOP
    IF pub_rel.relkind = 'S' THEN
      IF EXISTS (
        SELECT 1
          FROM aclexplode(COALESCE((SELECT relacl FROM pg_class WHERE oid = pub_rel.oid), acldefault('s', pub_rel.relowner))) a
         WHERE a.grantee = 0 AND a.privilege_type = 'UPDATE'
      ) THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: PUBLIC holds sequence UPDATE on public.%', pub_rel.relname;
      END IF;
    ELSE
      IF EXISTS (
        SELECT 1
          FROM aclexplode(COALESCE((SELECT relacl FROM pg_class WHERE oid = pub_rel.oid), acldefault('r', pub_rel.relowner))) a
         WHERE a.grantee = 0
           AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
      ) OR EXISTS (
        SELECT 1
          FROM pg_attribute att,
               LATERAL aclexplode(att.attacl) a
         WHERE att.attrelid = pub_rel.oid
           AND att.attnum > 0
           AND NOT att.attisdropped
           AND att.attacl IS NOT NULL
           AND a.grantee = 0
           AND a.privilege_type IN ('INSERT', 'UPDATE', 'REFERENCES')
      ) THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: PUBLIC holds write/destructive privilege on public.%', pub_rel.relname;
      END IF;
    END IF;

    FOR rl IN
      SELECT oid, rolname
        FROM pg_roles
       WHERE NOT rolsuper
         AND left(rolname, 3) <> 'pg_'
         AND oid <> pub_rel.relowner
    LOOP
      IF rl.rolname = ANY (v_deploy_roles) THEN
        IF pub_rel.relkind = 'S' THEN
          IF has_sequence_privilege(rl.oid, pub_rel.oid, 'UPDATE') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: deploy role % holds sequence UPDATE on public.%', rl.rolname, pub_rel.relname;
          END IF;
        ELSIF pub_rel.relname = 'model_security_epoch' THEN
          IF has_table_privilege(rl.oid, pub_rel.oid, 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER')
             OR has_any_column_privilege(rl.oid, pub_rel.oid, 'INSERT,REFERENCES') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: deploy role % holds out-of-manifest privilege on model_security_epoch', rl.rolname;
          END IF;
        ELSIF pub_rel.relname = 'model_authority_deploy_state' THEN
          IF has_table_privilege(rl.oid, pub_rel.oid, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
             OR has_any_column_privilege(rl.oid, pub_rel.oid, 'REFERENCES') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: deploy role % holds out-of-manifest privilege on model_authority_deploy_state', rl.rolname;
          END IF;
        ELSIF pub_rel.relname IN ('model_pricing', 'model_visibility_grants') THEN
          IF has_table_privilege(rl.oid, pub_rel.oid, 'TRUNCATE,REFERENCES,TRIGGER')
             OR has_any_column_privilege(rl.oid, pub_rel.oid, 'REFERENCES') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: deploy role % holds out-of-manifest privilege on public.%', rl.rolname, pub_rel.relname;
          END IF;
        ELSE
          IF has_table_privilege(rl.oid, pub_rel.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
             OR has_any_column_privilege(rl.oid, pub_rel.oid, 'INSERT,UPDATE,REFERENCES') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: deploy role % holds out-of-manifest write/delete privilege on public.%', rl.rolname, pub_rel.relname;
          END IF;
        END IF;
      ELSIF rl.rolname = ANY (v_admin_roles) THEN
        IF pub_rel.relkind = 'S' THEN
          IF pub_rel.relname = 'admin_audit_id_seq'
             OR (
               rl.rolname = 'oc_v5_selfhost_catalog_admin'
               AND (pub_rel.relname LIKE 'remote_agent_%' OR pub_rel.relname LIKE 'remote_model_%')
             ) THEN
            IF has_sequence_privilege(rl.oid, pub_rel.oid, 'UPDATE') THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % holds sequence UPDATE on public.%', rl.rolname, pub_rel.relname;
            END IF;
          ELSIF has_sequence_privilege(rl.oid, pub_rel.oid, 'USAGE,SELECT,UPDATE') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % holds out-of-manifest sequence privilege on public.%', rl.rolname, pub_rel.relname;
          END IF;
        ELSIF rl.rolname = 'oc_v5_selfhost_catalog_admin'
              AND (pub_rel.relname = ANY (selfhost_admin_remote_tbls)) THEN
          IF has_table_privilege(rl.oid, pub_rel.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
             AND NOT (
               has_table_privilege(rl.oid, pub_rel.oid, 'SELECT')
               AND has_table_privilege(rl.oid, pub_rel.oid, 'INSERT')
               AND has_table_privilege(rl.oid, pub_rel.oid, 'UPDATE')
               AND has_table_privilege(rl.oid, pub_rel.oid, 'DELETE')
               AND has_table_privilege(rl.oid, pub_rel.oid, 'TRUNCATE')
               AND has_table_privilege(rl.oid, pub_rel.oid, 'REFERENCES')
               AND has_table_privilege(rl.oid, pub_rel.oid, 'TRIGGER')
             ) THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: oc_v5_selfhost_catalog_admin holds partial non-manifest privileges on public.%', pub_rel.relname;
          END IF;
        ELSIF pub_rel.relname = 'admin_audit' THEN
          IF has_table_privilege(rl.oid, pub_rel.oid, 'SELECT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
             OR has_any_column_privilege(rl.oid, pub_rel.oid, 'UPDATE,REFERENCES') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % holds out-of-manifest privilege on admin_audit', rl.rolname;
          END IF;
        ELSIF pub_rel.relname IN (
          'model_catalog',
          'model_aliases',
          'model_security_epoch',
          'model_runtime_requirements',
          'model_pricing',
          'model_authority_deploy_state'
        ) THEN
          IF has_table_privilege(rl.oid, pub_rel.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
             OR has_any_column_privilege(rl.oid, pub_rel.oid, 'INSERT,UPDATE,REFERENCES') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % holds out-of-manifest write/delete on public.%', rl.rolname, pub_rel.relname;
          END IF;
        ELSE
          IF has_table_privilege(rl.oid, pub_rel.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
             OR has_any_column_privilege(rl.oid, pub_rel.oid, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % holds out-of-manifest privilege on public.%', rl.rolname, pub_rel.relname;
          END IF;
        END IF;
      ELSIF NOT (rl.rolname = ANY (v_allowed_writers)) THEN
        IF pub_rel.relkind = 'S' THEN
          IF has_sequence_privilege(rl.oid, pub_rel.oid, 'USAGE,SELECT,UPDATE') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: unclassified role % holds unknown-provenance sequence privilege on public.%', rl.rolname, pub_rel.relname;
          END IF;
        ELSE
          IF has_table_privilege(rl.oid, pub_rel.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
             OR has_any_column_privilege(rl.oid, pub_rel.oid, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: unclassified role % holds unknown-provenance privilege on public.%', rl.rolname, pub_rel.relname;
          END IF;
        END IF;
      END IF;
    END LOOP;
  END LOOP;
END $$;
