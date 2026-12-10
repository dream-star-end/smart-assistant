-- order-dependency: 20261209140850_pre_revoke_site_pay_runtime_delete
-- 20261209140855_pre_revoke_site_pay_public_privileges.sql (commercial; OCV5-1172/OCV5-1183/OCV5-1185)
-- Dedicated forward-only low-lock ACL version sorting BEFORE 20261209140860 (CREATE TRIGGER) and
-- 20261209150004 (orders unique index validation), guaranteeing that even a partially-upgraded
-- database that already recorded an earlier revision of 20261209140850 refreshes
-- fn_site_pay_tighten_runtime_privileges, strips ALL PUBLIC privileges, cascades GRANT OPTION
-- revocations, strips non-owner helper function EXECUTE, and verifies inheritance- & SET-ROLE-aware
-- effective privileges across pg_roles in an independent low-lock transaction before 140860/150004.
-- Rollback: db/rollbacks/20261209140855_pre_revoke_site_pay_public_privileges.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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
        RAISE EXCEPTION '20261209140855 fail-loud: direct ACL or grant-option violation on %', t;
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
            RAISE EXCEPTION '20261209140855 fail-loud: non-superuser role % has MEMBER/SET ROLE path to superuser or owner % on %', rl.rolname, eff.rolname, t;
          END IF;

          IF NOT v_is_allowed_writer THEN
            IF has_table_privilege(eff.oid, v_oid, 'INSERT')
               OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
               OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
               OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE') THEN
              RAISE EXCEPTION '20261209140855 fail-loud: unauthorized role % (via %) holds effective INSERT/UPDATE on %', rl.rolname, eff.rolname, t;
            END IF;
            IF rl.rolname NOT IN ('openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
               AND (has_table_privilege(eff.oid, v_oid, 'SELECT')
                    OR has_any_column_privilege(eff.oid, v_oid, 'SELECT')) THEN
              RAISE EXCEPTION '20261209140855 fail-loud: unauthorized role % (via %) holds effective SELECT on %', rl.rolname, eff.rolname, t;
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
            RAISE EXCEPTION '20261209140855 fail-loud: role % (via %) holds effective destructive privilege on %', rl.rolname, eff.rolname, t;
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
        RAISE EXCEPTION '20261209140855 fail-loud: sequence ACL or grant-option violation on %', s;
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
            RAISE EXCEPTION '20261209140855 fail-loud: role % has MEMBER/SET ROLE path to superuser or sequence owner % on %', rl.rolname, eff.rolname, s;
          END IF;
          IF has_sequence_privilege(eff.oid, v_oid, 'UPDATE') THEN
            RAISE EXCEPTION '20261209140855 fail-loud: role % (via %) holds effective sequence UPDATE on %', rl.rolname, eff.rolname, s;
          END IF;
          IF rl.rolname NOT IN ('openclaude_app', 'openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
             AND NOT (v_role_is_writer AND rl.rolname = v_role)
             AND (has_sequence_privilege(eff.oid, v_oid, 'USAGE')
                  OR has_sequence_privilege(eff.oid, v_oid, 'SELECT')) THEN
            RAISE EXCEPTION '20261209140855 fail-loud: unauthorized role % (via %) holds effective sequence USAGE/SELECT on %', rl.rolname, eff.rolname, s;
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
        RAISE EXCEPTION '20261209140855 fail-loud: non-owner EXECUTE remains on %', fn_sig;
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
            RAISE EXCEPTION '20261209140855 fail-loud: non-owner role % (via %) holds effective EXECUTE or owner path on %', rl.rolname, eff.rolname, fn_sig;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- compat: revokes PUBLIC EXECUTE on internal privilege tightening helper
REVOKE ALL ON FUNCTION fn_site_pay_tighten_runtime_privileges(TEXT) FROM PUBLIC;

SELECT fn_site_pay_tighten_runtime_privileges(NULL);
