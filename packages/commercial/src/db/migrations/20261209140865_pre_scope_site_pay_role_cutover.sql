-- order-dependency: 20261209140860_site_pay_install_dml_guards
-- lock-timeout: 5s
-- statement-timeout: 60s
-- skip-auto-app-grant
-- 20261209140865_pre_scope_site_pay_role_cutover.sql (commercial; OCV5-1185)
-- Pre-table role-cutover scoping & historical over-grant remediation sorting AFTER 20261209140860
-- (so still-pending 140850/140855/140860 never overwrite it) and BEFORE 20261209140900..150004:
--   1) Leaves all 9 historical baseline migration files byte-identical (B1) and sets standalone
--      top-level lock_timeout/statement_timeout before procedural blocks without holding DDL locks (B10).
--   2) Binds runtime app role explicitly by current_database() & openclaude.migration_profile so a
--      cluster-global openclaude_app serving another database never receives site-pay grants on selfhost (B9).
--   3) Separately records trusted site-pay writers vs core orders/wallet writers, migrating verified
--      legacy baseline-cutover custom roles before first revocation and failing closed before any ACL
--      change when role identity or admin/deploy classification is unconfirmed or conflicting (B2, B3, B4).
--   4) Scopes single-role fn_site_pay_provision_or_cutover_app_role strictly to the target role and
--      the 10 site-pay tables + 2 site-pay sequences (requiring full readiness before registering or
--      toggling LOGIN, and leaving sibling roles' column-level orders grants untouched) (B8, B11).
--   5) Executes all GRANT/REVOKE repairs as each object's actual owner via SET LOCAL ROLE (never
--      GRANTED BY <non-current_user>), preserving table/column/sequence grants across CASCADE and
--      supporting postgres superuser invoking 0154 fn_model_authority_grant_admin_role (B7).
--   6) Audits 0144/0154 SECURITY DEFINER model mutation EXECUTE, SET ROLE paths, and per-column
--      admin_audit SELECT so admin roles can only read admin_audit.id (B5, B6).
-- Rollback: db/rollbacks/20261209140865_pre_scope_site_pay_role_cutover.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: refreshes row-level DML guard trigger function blocking runtime DELETE on financial tables and UPDATE on append-only ledgers
CREATE OR REPLACE FUNCTION fn_site_pay_forbid_destructive_dml() RETURNS TRIGGER
  LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'site_pay table %.% forbids % (append-only / non-deletable financial record)',
    TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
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
  v_rel OID;
  v_fn_oid OID := to_regprocedure('public.fn_site_pay_forbid_destructive_dml()');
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
BEGIN
  IF v_fn_oid IS NULL THEN
    RAISE EXCEPTION 'fn_site_pay_install_dml_guards: fn_site_pay_forbid_destructive_dml() missing';
  END IF;

  FOREACH t IN ARRAY no_del_tbls LOOP
    v_rel := to_regclass('public.' || quote_ident(t));
    IF v_rel IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1
          FROM pg_trigger
         WHERE tgrelid = v_rel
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
           WHERE tgrelid = v_rel AND tgname = 'trg_site_pay_no_delete_row' AND NOT tgisinternal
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

  FOREACH t IN ARRAY app_tbls LOOP
    v_rel := to_regclass('public.' || quote_ident(t));
    IF v_rel IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1
          FROM pg_trigger
         WHERE tgrelid = v_rel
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
           WHERE tgrelid = v_rel AND tgname = 'trg_site_pay_no_update_row' AND NOT tgisinternal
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

-- compat: owner-impersonating DDL/DCL executor compliant with PostgreSQL 16 GRANT grantor rules (never uses GRANTED BY non-current_user)
CREATE OR REPLACE FUNCTION fn_site_pay_exec_as_owner(
  p_owner_oid OID,
  p_sql TEXT
) RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  v_owner_name TEXT;
  v_prev_user TEXT := current_user;
  v_saved_role_setting TEXT;
  v_switched BOOLEAN := FALSE;
BEGIN
  SELECT rolname INTO v_owner_name FROM pg_roles WHERE oid = p_owner_oid;
  IF v_owner_name IS NULL THEN
    RAISE EXCEPTION 'fn_site_pay_exec_as_owner: owner oid % does not exist', p_owner_oid
      USING ERRCODE = 'undefined_object';
  END IF;

  IF current_user <> v_owner_name THEN
    IF NOT pg_has_role(current_user, p_owner_oid, 'MEMBER') THEN
      RAISE EXCEPTION 'fn_site_pay_exec_as_owner: caller % cannot assume object owner %',
        current_user, v_owner_name
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_saved_role_setting := COALESCE(current_setting('role', true), 'none');
    EXECUTE format('SET LOCAL ROLE %I', v_owner_name);
    v_switched := TRUE;
  END IF;

  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    IF v_switched THEN
      IF v_saved_role_setting = 'none' AND session_user = v_prev_user THEN
        RESET ROLE;
      ELSE
        EXECUTE format('SET LOCAL ROLE %I', v_prev_user);
      END IF;
    END IF;
    RAISE;
  END;

  IF v_switched THEN
    IF v_saved_role_setting = 'none' AND session_user = v_prev_user THEN
      RESET ROLE;
    ELSE
      EXECUTE format('SET LOCAL ROLE %I', v_prev_user);
    END IF;
  END IF;
END $$;

-- compat: revokes PUBLIC EXECUTE on owner-impersonating helper
REVOKE ALL ON FUNCTION fn_site_pay_exec_as_owner(OID, TEXT) FROM PUBLIC;

-- compat: initializes durable database-local role binding manifest function in pg_proc when absent without adding base tables
DO $$
DECLARE
  v_fn_oid OID := to_regprocedure('public.fn_site_pay_role_binding_manifest()');
  v_owner_oid OID;
  g RECORD;
BEGIN
  IF v_fn_oid IS NULL THEN
    CREATE FUNCTION fn_site_pay_role_binding_manifest() RETURNS JSONB
      LANGUAGE sql
      IMMUTABLE
    AS $manifest$
      SELECT '{"db_name":"","runtime_profile":"","bound_runtime_app_role":null,"site_pay_writers":[],"core_billing_writers":[],"model_admins":[],"model_deploys":[]}'::jsonb
    $manifest$;
    v_fn_oid := to_regprocedure('public.fn_site_pay_role_binding_manifest()');
  END IF;

  SELECT proowner INTO v_owner_oid FROM pg_proc WHERE oid = v_fn_oid;
  PERFORM fn_site_pay_exec_as_owner(
    v_owner_oid,
    'REVOKE ALL ON FUNCTION public.fn_site_pay_role_binding_manifest() FROM PUBLIC CASCADE'
  );
  FOR g IN
    SELECT DISTINCT pr.rolname
      FROM pg_proc p,
           LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
      JOIN pg_roles pr ON pr.oid = a.grantee
     WHERE p.oid = v_fn_oid
       AND a.grantee <> v_owner_oid
  LOOP
    PERFORM fn_site_pay_exec_as_owner(
      v_owner_oid,
      format('REVOKE ALL ON FUNCTION public.fn_site_pay_role_binding_manifest() FROM %I CASCADE', g.rolname)
    );
  END LOOP;
END $$;

-- compat: updates durable database-local role binding manifest as function owner and strips all non-owner EXECUTE
CREATE OR REPLACE FUNCTION fn_site_pay_set_role_bindings(p_doc JSONB) RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  v_fn_oid OID := to_regprocedure('public.fn_site_pay_role_binding_manifest()');
  v_owner_oid OID;
  g RECORD;
BEGIN
  IF v_fn_oid IS NULL THEN
    v_owner_oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  ELSE
    SELECT proowner INTO v_owner_oid FROM pg_proc WHERE oid = v_fn_oid;
  END IF;

  PERFORM fn_site_pay_exec_as_owner(
    v_owner_oid,
    format(
      'CREATE OR REPLACE FUNCTION public.fn_site_pay_role_binding_manifest() RETURNS JSONB LANGUAGE sql IMMUTABLE AS $m$ SELECT %L::jsonb $m$',
      COALESCE(p_doc, '{}'::jsonb)::text
    )
  );
  v_fn_oid := to_regprocedure('public.fn_site_pay_role_binding_manifest()');
  SELECT proowner INTO v_owner_oid FROM pg_proc WHERE oid = v_fn_oid;

  PERFORM fn_site_pay_exec_as_owner(
    v_owner_oid,
    'REVOKE ALL ON FUNCTION public.fn_site_pay_role_binding_manifest() FROM PUBLIC CASCADE'
  );
  FOR g IN
    SELECT DISTINCT pr.rolname
      FROM pg_proc p,
           LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
      JOIN pg_roles pr ON pr.oid = a.grantee
     WHERE p.oid = v_fn_oid
       AND a.grantee <> v_owner_oid
  LOOP
    PERFORM fn_site_pay_exec_as_owner(
      v_owner_oid,
      format('REVOKE ALL ON FUNCTION public.fn_site_pay_role_binding_manifest() FROM %I CASCADE', g.rolname)
    );
  END LOOP;
END $$;

-- compat: revokes PUBLIC EXECUTE on role binding manifest setter
REVOKE ALL ON FUNCTION fn_site_pay_set_role_bindings(JSONB) FROM PUBLIC;

-- compat: pure read-only preflight resolving DB/profile runtime binding, separate site-pay vs core-billing writers, trusted admin/deploy roles, and failing closed before any ACL change on unconfirmed or conflicting roles
CREATE OR REPLACE FUNCTION fn_site_pay_resolve_and_validate_bindings(
  p_strict_preflight BOOLEAN DEFAULT TRUE
) RETURNS JSONB
  LANGUAGE plpgsql
AS $$
DECLARE
  v_prev JSONB := COALESCE(public.fn_site_pay_role_binding_manifest(), '{}'::jsonb);
  v_prev_same_db BOOLEAN := ((v_prev->>'db_name') = current_database());
  v_guc_profile TEXT := btrim(COALESCE(current_setting('openclaude.migration_profile', true), ''));
  v_guc_runtime_app TEXT := btrim(COALESCE(current_setting('openclaude.runtime_app_role', true), ''));
  v_is_selfhost BOOLEAN := (
    btrim(COALESCE(current_setting('openclaude.migration_profile', true), '')) = 'v5-selfhost'
    OR current_database() = 'openclaude_v5_selfhost'
  );
  v_schema_owner_oid OID;
  v_runtime_profile TEXT;
  v_bound_app TEXT := NULL;
  v_bound_oid OID := NULL;
  v_oa_oid OID;
  v_guc_admins TEXT[] := ARRAY[]::TEXT[];
  v_guc_deploys TEXT[] := ARRAY[]::TEXT[];
  v_guc_sp TEXT[] := ARRAY[]::TEXT[];
  v_guc_cb TEXT[] := ARRAY[]::TEXT[];
  v_admins TEXT[] := ARRAY[]::TEXT[];
  v_deploys TEXT[] := ARRAY[]::TEXT[];
  v_sp_writers TEXT[] := ARRAY[]::TEXT[];
  v_cb_writers TEXT[] := ARRAY[]::TEXT[];
  v_unconfirmed TEXT[] := ARRAY[]::TEXT[];
  v_approved_oids OID[] := ARRAY[]::OID[];
  v_tok TEXT;
  v_role_oid OID;
  v_sp_tbl_count INT := 0;
  v_sp_seq_count INT := 0;
  v_has_0144 BOOLEAN := (to_regclass('public.model_authority_deploy_state') IS NOT NULL);
  v_matches_legacy BOOLEAN;
  v_is_interm_grantor BOOLEAN;
  v_priv_csv TEXT;
  r RECORD;
  rl RECORD;
  eff RECORD;
  t TEXT;
  s TEXT;
  fn_sig TEXT;
  fixed_admins CONSTANT TEXT[] := ARRAY['openclaude_model_admin', 'oc_v5_selfhost_catalog_admin'];
  fixed_deploys CONSTANT TEXT[] := ARRAY['openclaude_model_deploy', 'oc_v5_selfhost_model_deploy'];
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
  site_pay_seqs CONSTANT TEXT[] := ARRAY[
    'site_payment_orders_id_seq',
    'creator_earning_ledger_id_seq'
  ];
  model_mut_fns CONSTANT TEXT[] := ARRAY[
    'public.fn_model_stage_version(text,text,text,text,integer,jsonb,integer,bigint)',
    'public.fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)',
    'public.fn_model_activate(text,bigint)',
    'public.fn_model_disable(text,bigint)',
    'public.fn_model_activate_entry(bigint,integer,bigint)',
    'public.fn_model_disable_entry(bigint,integer,bigint)',
    'public.fn_model_retire_entry(bigint,bigint)',
    'public.fn_model_drop_staged(text,bigint)',
    'public.fn_model_alias_set(text,text,bigint)',
    'public.fn_model_alias_remove(text)'
  ];
BEGIN
  v_schema_owner_oid := COALESCE(
    (SELECT relowner FROM pg_class WHERE oid = to_regclass('public.orders')),
    (SELECT relowner FROM pg_class WHERE oid = to_regclass('public.schema_migrations')),
    (SELECT nspowner FROM pg_namespace WHERE nspname = 'public')
  );

  -- 1. Parse and validate explicit operator GUCs (fail closed before touching any ACL if missing/invalid)
  FOR v_tok IN
    SELECT btrim(x) FROM regexp_split_to_table(COALESCE(current_setting('openclaude.model_admin_roles', true), ''), ',') AS x
     WHERE btrim(x) <> ''
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: openclaude.model_admin_roles entry % does not exist', v_tok
        USING ERRCODE = '22023';
    END IF;
    IF NOT (v_tok = ANY (v_guc_admins)) THEN
      v_guc_admins := array_append(v_guc_admins, v_tok);
    END IF;
  END LOOP;

  FOR v_tok IN
    SELECT btrim(x) FROM regexp_split_to_table(COALESCE(current_setting('openclaude.model_deploy_roles', true), ''), ',') AS x
     WHERE btrim(x) <> ''
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: openclaude.model_deploy_roles entry % does not exist', v_tok
        USING ERRCODE = '22023';
    END IF;
    IF NOT (v_tok = ANY (v_guc_deploys)) THEN
      v_guc_deploys := array_append(v_guc_deploys, v_tok);
    END IF;
  END LOOP;

  FOR v_tok IN
    SELECT btrim(x) FROM regexp_split_to_table(COALESCE(current_setting('openclaude.trusted_site_pay_roles', true), ''), ',') AS x
     WHERE btrim(x) <> ''
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: openclaude.trusted_site_pay_roles entry % does not exist', v_tok
        USING ERRCODE = '22023';
    END IF;
    IF NOT (v_tok = ANY (v_guc_sp)) THEN
      v_guc_sp := array_append(v_guc_sp, v_tok);
    END IF;
  END LOOP;

  FOR v_tok IN
    SELECT btrim(x) FROM regexp_split_to_table(COALESCE(current_setting('openclaude.trusted_core_billing_roles', true), ''), ',') AS x
     WHERE btrim(x) <> ''
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: openclaude.trusted_core_billing_roles entry % does not exist', v_tok
        USING ERRCODE = '22023';
    END IF;
    IF NOT (v_tok = ANY (v_guc_cb)) THEN
      v_guc_cb := array_append(v_guc_cb, v_tok);
    END IF;
  END LOOP;

  -- 2. Resolve model_admins & model_deploys exclusively from fixed identities + trusted manifest/GUCs (B4)
  FOREACH v_tok IN ARRAY fixed_admins LOOP
    IF v_tok = ANY (v_guc_deploys)
       OR (v_prev_same_db AND COALESCE(v_prev->'model_deploys', '[]'::jsonb) ? v_tok) THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: fixed model_admin role % cannot be classified as model_deploy', v_tok
        USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_admins)) THEN
      v_admins := array_append(v_admins, v_tok);
    END IF;
  END LOOP;

  IF v_prev_same_db THEN
    FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_prev->'model_admins', '[]'::jsonb)) LOOP
      IF v_tok = ANY (fixed_deploys) THEN
        RAISE EXCEPTION 'site_pay preflight fail-closed: fixed model_deploy role % cannot be classified as model_admin', v_tok
          USING ERRCODE = '22023';
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_admins)) THEN
        v_admins := array_append(v_admins, v_tok);
      END IF;
    END LOOP;
  END IF;

  FOREACH v_tok IN ARRAY v_guc_admins LOOP
    IF v_tok = ANY (fixed_deploys) THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: fixed model_deploy role % cannot be classified as model_admin', v_tok
        USING ERRCODE = '22023';
    END IF;
    IF NOT (v_tok = ANY (v_admins)) THEN
      v_admins := array_append(v_admins, v_tok);
    END IF;
  END LOOP;

  FOREACH v_tok IN ARRAY fixed_deploys LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_deploys)) THEN
      v_deploys := array_append(v_deploys, v_tok);
    END IF;
  END LOOP;

  IF v_prev_same_db THEN
    FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_prev->'model_deploys', '[]'::jsonb)) LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_deploys)) THEN
        v_deploys := array_append(v_deploys, v_tok);
      END IF;
    END LOOP;
  END IF;

  FOREACH v_tok IN ARRAY v_guc_deploys LOOP
    IF NOT (v_tok = ANY (v_deploys)) THEN
      v_deploys := array_append(v_deploys, v_tok);
    END IF;
  END LOOP;

  FOREACH v_tok IN ARRAY v_admins LOOP
    IF v_tok = ANY (v_deploys) THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: role % has conflicting model_admin and model_deploy bindings', v_tok
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- 3. Bind runtime app role explicitly by current_database() and deployment profile (B9)
  IF v_guc_runtime_app <> '' THEN
    IF lower(v_guc_runtime_app) IN ('none', 'owner') THEN
      v_bound_app := NULL;
      v_runtime_profile := CASE WHEN v_is_selfhost THEN 'selfhost_owner' ELSE 'owner_direct' END;
    ELSE
      SELECT oid INTO v_bound_oid FROM pg_roles WHERE rolname = v_guc_runtime_app;
      IF v_bound_oid IS NULL THEN
        RAISE EXCEPTION 'site_pay preflight fail-closed: openclaude.runtime_app_role % does not exist', v_guc_runtime_app
          USING ERRCODE = '22023';
      END IF;
      IF v_bound_oid = v_schema_owner_oid THEN
        v_bound_app := NULL;
        v_runtime_profile := CASE WHEN v_is_selfhost THEN 'selfhost_owner' ELSE 'owner_direct' END;
      ELSE
        v_bound_app := v_guc_runtime_app;
        v_runtime_profile := 'bound_app_role';
      END IF;
    END IF;
  ELSIF v_is_selfhost THEN
    v_bound_app := NULL;
    v_runtime_profile := 'selfhost_owner';
  ELSIF v_prev_same_db
        AND (v_prev->>'runtime_profile') = 'bound_app_role'
        AND COALESCE(v_prev->>'bound_runtime_app_role', '') <> ''
        AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = (v_prev->>'bound_runtime_app_role')) THEN
    v_bound_app := v_prev->>'bound_runtime_app_role';
    v_runtime_profile := 'bound_app_role';
  ELSE
    SELECT oid INTO v_oa_oid FROM pg_roles WHERE rolname = 'openclaude_app';
    IF v_oa_oid IS NOT NULL AND v_oa_oid <> v_schema_owner_oid AND EXISTS (
      SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
       WHERE n.nspname = 'public'
         AND c.relname IN ('orders', 'credit_ledger', 'users', 'schema_migrations', 'admin_audit', 'model_catalog', 'model_pricing')
         AND a.grantee = v_oa_oid
      UNION ALL
      SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
        CROSS JOIN LATERAL aclexplode(att.attacl) a
       WHERE n.nspname = 'public'
         AND c.relname IN ('orders', 'credit_ledger', 'users', 'admin_audit')
         AND att.attacl IS NOT NULL
         AND a.grantee = v_oa_oid
    ) THEN
      v_bound_app := 'openclaude_app';
      v_runtime_profile := 'bound_app_role';
    ELSE
      v_bound_app := NULL;
      v_runtime_profile := 'pre_cutover_owner';
    END IF;
  END IF;

  IF v_bound_app IS NOT NULL THEN
    SELECT oid INTO v_bound_oid FROM pg_roles WHERE rolname = v_bound_app;
    IF v_bound_app = ANY (v_admins) OR v_bound_app = ANY (v_deploys) THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: bound runtime role % conflicts with model_admin/model_deploy', v_bound_app
        USING ERRCODE = '22023';
    END IF;
    IF NOT has_database_privilege(v_bound_oid, current_database(), 'CONNECT')
       OR NOT has_schema_privilege(v_bound_oid, 'public', 'USAGE') THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: bound runtime role % lacks CONNECT on % or USAGE on schema public',
        v_bound_app, current_database()
        USING ERRCODE = '22023';
    END IF;
    IF to_regclass('public.orders') IS NOT NULL THEN
      IF NOT (
        EXISTS (
          SELECT 1 FROM pg_class c, LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
           WHERE c.oid = to_regclass('public.orders') AND a.grantee = v_bound_oid AND a.privilege_type = 'SELECT'
        )
        AND EXISTS (
          SELECT 1 FROM pg_class c, LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
           WHERE c.oid = to_regclass('public.orders') AND a.grantee = v_bound_oid AND a.privilege_type = 'INSERT'
        )
        AND EXISTS (
          SELECT 1 FROM pg_class c, LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
           WHERE c.oid = to_regclass('public.orders') AND a.grantee = v_bound_oid AND a.privilege_type = 'UPDATE'
        )
      ) THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: % is missing required SELECT/INSERT/UPDATE on public.orders',
          v_bound_app
          USING ERRCODE = '22023';
      END IF;
    END IF;
    IF to_regclass('public.credit_ledger') IS NOT NULL THEN
      IF NOT (
        EXISTS (
          SELECT 1 FROM pg_class c, LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
           WHERE c.oid = to_regclass('public.credit_ledger') AND a.grantee = v_bound_oid AND a.privilege_type = 'SELECT'
        )
        AND EXISTS (
          SELECT 1 FROM pg_class c, LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
           WHERE c.oid = to_regclass('public.credit_ledger') AND a.grantee = v_bound_oid AND a.privilege_type = 'INSERT'
        )
      ) THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: % is missing required SELECT/INSERT on public.credit_ledger',
          v_bound_app
          USING ERRCODE = '22023';
      END IF;
    END IF;
    v_cb_writers := array_append(v_cb_writers, v_bound_app);
    v_sp_writers := array_append(v_sp_writers, v_bound_app);
  END IF;

  -- 4. Populate separate core_billing_writers and site_pay_writers registries (B3)
  IF v_prev_same_db THEN
    FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_prev->'core_billing_writers', '[]'::jsonb)) LOOP
      IF v_tok = 'openclaude_app' AND v_bound_app IS DISTINCT FROM 'openclaude_app' THEN
        CONTINUE;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_cb_writers)) THEN
        v_cb_writers := array_append(v_cb_writers, v_tok);
      END IF;
    END LOOP;
    FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_prev->'site_pay_writers', '[]'::jsonb)) LOOP
      IF v_tok = 'openclaude_app' AND v_bound_app IS DISTINCT FROM 'openclaude_app' THEN
        CONTINUE;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_sp_writers)) THEN
        v_sp_writers := array_append(v_sp_writers, v_tok);
      END IF;
    END LOOP;
  END IF;

  FOREACH v_tok IN ARRAY v_guc_cb LOOP
    IF NOT (v_tok = ANY (v_cb_writers)) THEN
      v_cb_writers := array_append(v_cb_writers, v_tok);
    END IF;
  END LOOP;

  FOREACH v_tok IN ARRAY v_guc_sp LOOP
    IF NOT (v_tok = ANY (v_sp_writers)) THEN
      v_sp_writers := array_append(v_sp_writers, v_tok);
    END IF;
  END LOOP;

  FOREACH v_tok IN ARRAY v_cb_writers || v_sp_writers LOOP
    IF v_tok = ANY (v_admins) OR v_tok = ANY (v_deploys) THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: writer role % conflicts with model_admin/model_deploy', v_tok
        USING ERRCODE = '22023';
    END IF;
    SELECT oid INTO v_role_oid FROM pg_roles WHERE rolname = v_tok;
    IF EXISTS (
      SELECT 1 FROM pg_roles
       WHERE oid = v_role_oid AND (rolsuper OR rolreplication OR rolbypassrls)
    ) OR v_role_oid = v_schema_owner_oid
      OR EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relowner = v_role_oid
      ) THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: writer role % is superuser, privileged, or owns public objects', v_tok
        USING ERRCODE = '22023';
    END IF;
    IF NOT has_schema_privilege(v_role_oid, 'public', 'USAGE') THEN
      RAISE EXCEPTION 'site_pay preflight fail-closed: writer role % lacks preexisting USAGE on schema public', v_tok
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- Count currently existing site-pay tables and sequences
  FOREACH t IN ARRAY site_pay_all LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
      v_sp_tbl_count := v_sp_tbl_count + 1;
    END IF;
  END LOOP;
  FOREACH s IN ARRAY site_pay_seqs LOOP
    IF to_regclass('public.' || quote_ident(s)) IS NOT NULL THEN
      v_sp_seq_count := v_sp_seq_count + 1;
    END IF;
  END LOOP;

  SELECT COALESCE(array_agg(oid), ARRAY[]::OID[])
    INTO v_approved_oids
    FROM pg_roles
   WHERE rolname = ANY (v_admins || v_deploys || v_sp_writers || v_cb_writers);

  -- 5. Verify provenance of all other roles holding direct public/model privileges (B2, B3, B4, B5)
  FOR r IN
    SELECT oid, rolname, rolreplication, rolbypassrls
      FROM pg_roles
     WHERE NOT rolsuper
       AND left(rolname, 3) <> 'pg_'
       AND oid <> v_schema_owner_oid
       AND NOT (rolname = ANY (v_admins || v_deploys || v_sp_writers || v_cb_writers))
     ORDER BY rolname
  LOOP
    -- Skip roles that hold zero direct privileges on public relations, columns, sequences, and restricted functions
    IF NOT EXISTS (
      SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a
       WHERE n.nspname = 'public'
         AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
         AND a.grantee = r.oid
      UNION ALL
      SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
        CROSS JOIN LATERAL aclexplode(att.attacl) a
       WHERE n.nspname = 'public'
         AND att.attacl IS NOT NULL
         AND a.grantee = r.oid
      UNION ALL
      SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
       WHERE n.nspname = 'public'
         AND (p.proname LIKE 'fn_model_%' OR p.proname LIKE 'fn_site_pay_%' OR p.prosecdef)
         AND a.grantee = r.oid
    ) THEN
      CONTINUE;
    END IF;

    -- Special case (B9): unbound cluster-global openclaude_app that only received accidental site-pay grants from 140900..141000
    IF r.rolname = 'openclaude_app' AND v_bound_app IS NULL THEN
      IF NOT EXISTS (
        SELECT 1
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a
         WHERE n.nspname = 'public'
           AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
           AND a.grantee = r.oid
           AND NOT (c.relname = ANY (site_pay_all || site_pay_seqs))
        UNION ALL
        SELECT 1
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
         WHERE n.nspname = 'public'
           AND (p.proname LIKE 'fn_model_%' OR p.proname LIKE 'fn_site_pay_%' OR p.prosecdef)
           AND a.grantee = r.oid
      ) THEN
        CONTINUE;
      END IF;
    END IF;

    -- Case A (B7): pure intermediate WITH GRANT OPTION grantor that sub-granted exclusively to approved roles
    v_is_interm_grantor := (
      NOT EXISTS (
        SELECT 1
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
         WHERE n.nspname = 'public'
           AND (p.proname LIKE 'fn_model_%' OR p.proname LIKE 'fn_site_pay_%' OR p.prosecdef)
           AND a.grantee = r.oid
           AND (
             NOT a.is_grantable
             OR NOT EXISTS (
               SELECT 1
                 FROM LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a2
                WHERE a2.grantor = r.oid AND a2.grantee = ANY (v_approved_oids)
             )
           )
      )
      AND NOT EXISTS (
        SELECT 1
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a
         WHERE n.nspname = 'public'
           AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
           AND a.grantee = r.oid
           AND (
             NOT a.is_grantable
             OR NOT EXISTS (
               SELECT 1
                 FROM LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a2
                WHERE a2.grantor = r.oid AND a2.grantee = ANY (v_approved_oids)
             )
           )
      )
      AND NOT EXISTS (
        SELECT 1
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
          CROSS JOIN LATERAL aclexplode(att.attacl) a
         WHERE n.nspname = 'public'
           AND att.attacl IS NOT NULL
           AND a.grantee = r.oid
           AND (
             NOT a.is_grantable
             OR NOT EXISTS (
               SELECT 1
                 FROM LATERAL aclexplode(att.attacl) a2
                WHERE a2.grantor = r.oid AND a2.grantee = ANY (v_approved_oids)
             )
           )
      )
    );
    IF v_is_interm_grantor THEN
      CONTINUE;
    END IF;

    -- Case B (B2): check exact baseline fn_site_pay_provision_or_cutover_app_role provenance signature
    v_matches_legacy := (
      NOT r.rolreplication
      AND NOT r.rolbypassrls
      AND NOT EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relowner = r.oid
      )
      AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proowner = r.oid)
      AND EXISTS (
        SELECT 1
          FROM pg_namespace n,
               LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n'::"char", n.nspowner))) a
         WHERE n.nspname = 'public'
           AND a.grantee = r.oid
           AND a.privilege_type = 'USAGE'
           AND NOT a.is_grantable
      )
      AND NOT EXISTS (
        SELECT 1
          FROM pg_roles er
         WHERE pg_has_role(r.oid, er.oid, 'MEMBER')
           AND (
             er.rolsuper
             OR er.oid = v_schema_owner_oid
             OR er.rolname = ANY (v_admins || v_deploys)
             OR pg_has_role(er.oid, 'pg_read_all_data', 'MEMBER')
             OR pg_has_role(er.oid, 'pg_write_all_data', 'MEMBER')
             OR pg_has_role(er.oid, 'pg_execute_server_program', 'MEMBER')
           )
      )
      AND NOT EXISTS (
        SELECT 1
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
         WHERE n.nspname = 'public'
           AND (p.proname LIKE 'fn_model_%' OR p.proname LIKE 'fn_site_pay_%' OR p.prosecdef)
           AND a.grantee = r.oid
      )
      AND NOT EXISTS (
        SELECT 1
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a
         WHERE n.nspname = 'public'
           AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
           AND a.grantee = r.oid
           AND (a.is_grantable OR a.grantor <> c.relowner)
      )
      AND NOT EXISTS (
        SELECT 1
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
          CROSS JOIN LATERAL aclexplode(att.attacl) a
         WHERE n.nspname = 'public'
           AND att.attacl IS NOT NULL
           AND a.grantee = r.oid
      )
    );

    IF v_matches_legacy AND v_has_0144 THEN
      IF EXISTS (
        SELECT 1
          FROM pg_class c,
               LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
         WHERE c.oid = to_regclass('public.model_authority_deploy_state')
           AND a.grantee = r.oid
      ) THEN
        v_matches_legacy := FALSE;
      END IF;
      FOREACH t IN ARRAY ARRAY['model_catalog', 'model_aliases', 'model_security_epoch', 'model_runtime_requirements'] LOOP
        IF v_matches_legacy AND to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
          SELECT COALESCE(string_agg(a.privilege_type, ',' ORDER BY a.privilege_type), '')
            INTO v_priv_csv
            FROM pg_class c,
                 LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
           WHERE c.oid = to_regclass('public.' || quote_ident(t))
             AND a.grantee = r.oid;
          IF v_priv_csv <> 'SELECT' THEN
            v_matches_legacy := FALSE;
          END IF;
        END IF;
      END LOOP;
    END IF;

    IF v_matches_legacy THEN
      IF v_sp_tbl_count > 0 THEN
        FOREACH t IN ARRAY site_pay_mut LOOP
          IF v_matches_legacy AND to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
            SELECT COALESCE(string_agg(a.privilege_type, ',' ORDER BY a.privilege_type), '')
              INTO v_priv_csv
              FROM pg_class c,
                   LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
             WHERE c.oid = to_regclass('public.' || quote_ident(t))
               AND a.grantee = r.oid;
            IF v_priv_csv <> 'INSERT,SELECT,UPDATE' THEN
              v_matches_legacy := FALSE;
            END IF;
          END IF;
        END LOOP;
        FOREACH t IN ARRAY site_pay_app LOOP
          IF v_matches_legacy AND to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
            SELECT COALESCE(string_agg(a.privilege_type, ',' ORDER BY a.privilege_type), '')
              INTO v_priv_csv
              FROM pg_class c,
                   LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
             WHERE c.oid = to_regclass('public.' || quote_ident(t))
               AND a.grantee = r.oid;
            IF v_priv_csv <> 'INSERT,SELECT' THEN
              v_matches_legacy := FALSE;
            END IF;
          END IF;
        END LOOP;
        FOREACH s IN ARRAY site_pay_seqs LOOP
          IF v_matches_legacy AND to_regclass('public.' || quote_ident(s)) IS NOT NULL THEN
            SELECT COALESCE(string_agg(a.privilege_type, ',' ORDER BY a.privilege_type), '')
              INTO v_priv_csv
              FROM pg_class c,
                   LATERAL aclexplode(COALESCE(c.relacl, acldefault('s'::"char", c.relowner))) a
             WHERE c.oid = to_regclass('public.' || quote_ident(s))
               AND a.grantee = r.oid;
            IF v_priv_csv <> 'SELECT,USAGE' THEN
              v_matches_legacy := FALSE;
            END IF;
          END IF;
        END LOOP;
        -- On non-site-pay, non-0144 tables, every direct grant held by r must be the exact 4-privilege baseline wide-cutover stamp
        IF v_matches_legacy AND EXISTS (
          SELECT 1
            FROM (
              SELECT c.oid, string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) AS pcsv
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
               WHERE n.nspname = 'public'
                 AND c.relkind IN ('r', 'p')
                 AND NOT (c.relname = ANY (site_pay_all))
                 AND c.relname NOT IN (
                   'model_catalog', 'model_aliases', 'model_security_epoch',
                   'model_runtime_requirements', 'model_authority_deploy_state'
                 )
                 AND a.grantee = r.oid
               GROUP BY c.oid
            ) sub
           WHERE sub.pcsv <> 'DELETE,INSERT,SELECT,UPDATE'
        ) THEN
          v_matches_legacy := FALSE;
        END IF;
      ELSE
        -- Pre-140900 database (0 site-pay tables yet): baseline 140850 cutover stamped DELETE,INSERT,SELECT,UPDATE on all ordinary public tables
        IF to_regclass('public.orders') IS NULL OR to_regclass('public.schema_migrations') IS NULL THEN
          v_matches_legacy := FALSE;
        ELSE
          FOREACH t IN ARRAY ARRAY['schema_migrations', 'orders'] LOOP
            SELECT COALESCE(string_agg(a.privilege_type, ',' ORDER BY a.privilege_type), '')
              INTO v_priv_csv
              FROM pg_class c,
                   LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
             WHERE c.oid = to_regclass('public.' || quote_ident(t))
               AND a.grantee = r.oid;
            IF v_priv_csv <> 'DELETE,INSERT,SELECT,UPDATE' THEN
              v_matches_legacy := FALSE;
            END IF;
          END LOOP;
          IF v_matches_legacy AND to_regclass('public.users') IS NOT NULL THEN
            SELECT COALESCE(string_agg(a.privilege_type, ',' ORDER BY a.privilege_type), '')
              INTO v_priv_csv
              FROM pg_class c,
                   LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
             WHERE c.oid = to_regclass('public.users')
               AND a.grantee = r.oid;
            IF v_priv_csv <> 'DELETE,INSERT,SELECT,UPDATE' THEN
              v_matches_legacy := FALSE;
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;

    IF v_matches_legacy THEN
      v_sp_writers := array_append(v_sp_writers, r.rolname);
    ELSE
      v_unconfirmed := array_append(v_unconfirmed, r.rolname);
    END IF;
  END LOOP;

  IF p_strict_preflight AND COALESCE(array_length(v_unconfirmed, 1), 0) > 0 THEN
    RAISE EXCEPTION 'site_pay preflight fail-closed: unconfirmed role(s) [%] hold direct public/model privileges; verify and declare trusted roles before modifying any ACL',
      array_to_string(v_unconfirmed, ', ')
      USING ERRCODE = '22023';
  END IF;

  -- 6. Preflight MEMBER / SET ROLE privilege-escalation check across all non-superuser roles (B5, B6)
  IF p_strict_preflight THEN
    FOR rl IN
      SELECT oid, rolname
        FROM pg_roles
       WHERE NOT rolsuper
         AND left(rolname, 3) <> 'pg_'
         AND oid <> v_schema_owner_oid
    LOOP
      FOR eff IN
        SELECT er.oid, er.rolname, er.rolsuper
          FROM pg_roles er
         WHERE pg_has_role(rl.oid, er.oid, 'MEMBER')
      LOOP
        IF eff.rolsuper
           OR eff.oid = v_schema_owner_oid
           OR pg_has_role(eff.oid, 'pg_read_all_data', 'MEMBER')
           OR pg_has_role(eff.oid, 'pg_write_all_data', 'MEMBER')
           OR pg_has_role(eff.oid, 'pg_execute_server_program', 'MEMBER')
           OR EXISTS (
             SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relowner = eff.oid
           ) THEN
          RAISE EXCEPTION 'site_pay preflight fail-closed: role % has MEMBER/SET ROLE path to owner/superuser/predefined privileged role via %',
            rl.rolname, eff.rolname
            USING ERRCODE = '22023';
        END IF;

        IF eff.oid <> rl.oid THEN
          IF (eff.rolname = ANY (v_admins) AND NOT (rl.rolname = ANY (v_admins)))
             OR (eff.rolname = ANY (v_deploys) AND NOT (rl.rolname = ANY (v_deploys)))
             OR (eff.rolname = ANY (v_sp_writers) AND NOT (rl.rolname = ANY (v_sp_writers)))
             OR (eff.rolname = ANY (v_cb_writers) AND NOT (rl.rolname = ANY (v_cb_writers)))
             OR (eff.rolname = v_bound_app AND rl.rolname IS DISTINCT FROM v_bound_app) THEN
            RAISE EXCEPTION 'site_pay preflight fail-closed: role % can assume classified role % via MEMBER/SET ROLE',
              rl.rolname, eff.rolname
              USING ERRCODE = '22023';
          END IF;
        END IF;

        IF NOT (rl.rolname = ANY (v_admins || v_deploys)) THEN
          FOREACH fn_sig IN ARRAY model_mut_fns LOOP
            IF to_regprocedure(fn_sig) IS NOT NULL THEN
              -- Check direct/member non-PUBLIC execute before PUBLIC is stripped
              IF EXISTS (
                SELECT 1
                  FROM pg_proc p,
                       LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
                 WHERE p.oid = to_regprocedure(fn_sig)
                   AND a.grantee = eff.oid
              ) THEN
                RAISE EXCEPTION 'site_pay preflight fail-closed: unapproved role % (via %) holds EXECUTE on 0144 model mutation function %',
                  rl.rolname, eff.rolname, fn_sig
                  USING ERRCODE = '22023';
              END IF;
            END IF;
          END LOOP;
        END IF;
      END LOOP;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'db_name', current_database(),
    'runtime_profile', v_runtime_profile,
    'bound_runtime_app_role', to_jsonb(v_bound_app),
    'site_pay_writers', COALESCE(to_jsonb(v_sp_writers), '[]'::jsonb),
    'core_billing_writers', COALESCE(to_jsonb(v_cb_writers), '[]'::jsonb),
    'model_admins', COALESCE(to_jsonb(v_admins), '[]'::jsonb),
    'model_deploys', COALESCE(to_jsonb(v_deploys), '[]'::jsonb)
  );
END $$;

-- compat: revokes PUBLIC EXECUTE on preflight binding resolver
REVOKE ALL ON FUNCTION fn_site_pay_resolve_and_validate_bindings(BOOLEAN) FROM PUBLIC;

-- compat: scopes site-pay runtime tightening strictly to the 10 site-pay tables, 2 site-pay sequences, and site-pay helpers (zero full-DB scan)
CREATE OR REPLACE FUNCTION fn_site_pay_tighten_runtime_privileges(p_role TEXT DEFAULT NULL) RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  v_doc JSONB := COALESCE(public.fn_site_pay_role_binding_manifest(), '{}'::jsonb);
  v_same_db BOOLEAN := ((v_doc->>'db_name') = current_database());
  v_sp_writers TEXT[] := ARRAY[]::TEXT[];
  v_deploys TEXT[] := ARRAY['openclaude_model_deploy', 'oc_v5_selfhost_model_deploy'];
  v_tok TEXT;
  v_role TEXT;
  t TEXT;
  s TEXT;
  fn_sig TEXT;
  v_oid OID;
  v_owner_oid OID;
  r RECORD;
  g RECORD;
  rl RECORD;
  eff RECORD;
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
    'public.fn_site_pay_exec_as_owner(oid,text)',
    'public.fn_site_pay_role_binding_manifest()',
    'public.fn_site_pay_set_role_bindings(jsonb)',
    'public.fn_site_pay_resolve_and_validate_bindings(boolean)',
    'public.fn_site_pay_tighten_runtime_privileges(text)',
    'public.fn_site_pay_provision_or_cutover_app_role(text,boolean)',
    'public.fn_site_pay_remediate_historical_cutover_leaks()',
    'public.fn_site_pay_assert_terminal_privileges(boolean)'
  ];
BEGIN
  IF p_role IS NOT NULL AND btrim(p_role) <> '' THEN
    v_role := btrim(p_role);
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      RAISE EXCEPTION 'fn_site_pay_tighten_runtime_privileges: role % does not exist', v_role
        USING ERRCODE = 'undefined_object';
    END IF;
  END IF;

  IF v_same_db THEN
    FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_doc->'site_pay_writers', '[]'::jsonb)) LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_sp_writers)) THEN
        v_sp_writers := array_append(v_sp_writers, v_tok);
      END IF;
    END LOOP;
    FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_doc->'model_deploys', '[]'::jsonb)) LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_deploys)) THEN
        v_deploys := array_append(v_deploys, v_tok);
      END IF;
    END LOOP;
  END IF;

  -- 1. Site-pay tables: strip PUBLIC, cascade GRANT OPTION, strip unauthorized grants, and backfill registered site_pay_writers (B9, B10, B11)
  FOREACH t IN ARRAY all_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      SELECT relowner INTO v_owner_oid FROM pg_class WHERE oid = v_oid;

      PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL ON TABLE public.%I FROM PUBLIC CASCADE', t));
      FOR r IN
        SELECT attname FROM pg_attribute
         WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
      LOOP
        PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL (%I) ON TABLE public.%I FROM PUBLIC CASCADE', r.attname, t));
      END LOOP;

      FOR g IN
        SELECT DISTINCT pr.rolname
          FROM pg_roles pr
         WHERE pr.oid IN (
                 SELECT a.grantee
                   FROM pg_class c,
                        LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
                  WHERE c.oid = v_oid AND a.grantee <> 0 AND a.grantee <> v_owner_oid
                 UNION
                 SELECT a.grantor
                   FROM pg_class c,
                        LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
                  WHERE c.oid = v_oid AND a.grantor <> 0 AND a.grantor <> v_owner_oid
                 UNION
                 SELECT a.grantee
                   FROM pg_attribute att,
                        LATERAL aclexplode(att.attacl) a
                  WHERE att.attrelid = v_oid AND att.attnum > 0 AND NOT att.attisdropped
                    AND att.attacl IS NOT NULL AND a.grantee <> 0 AND a.grantee <> v_owner_oid
                 UNION
                 SELECT a.grantor
                   FROM pg_attribute att,
                        LATERAL aclexplode(att.attacl) a
                  WHERE att.attrelid = v_oid AND att.attnum > 0 AND NOT att.attisdropped
                    AND att.attacl IS NOT NULL AND a.grantor <> 0 AND a.grantor <> v_owner_oid
               )
      LOOP
        PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE GRANT OPTION FOR ALL ON TABLE public.%I FROM %I CASCADE', t, g.rolname));
        FOR r IN
          SELECT attname FROM pg_attribute
           WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
        LOOP
          PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL (%I) ON TABLE public.%I FROM %I CASCADE', r.attname, t, g.rolname));
        END LOOP;

        IF g.rolname = ANY (v_sp_writers) THEN
          PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE', t, g.rolname));
          IF t = ANY (app_tbls) THEN
            PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE UPDATE ON TABLE public.%I FROM %I CASCADE', t, g.rolname));
          END IF;
        ELSIF g.rolname = ANY (v_deploys) THEN
          PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I CASCADE', t, g.rolname));
        ELSE
          PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL ON TABLE public.%I FROM %I CASCADE', t, g.rolname));
        END IF;
      END LOOP;

      FOREACH v_tok IN ARRAY v_sp_writers LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok AND oid <> v_owner_oid) THEN
          IF t = ANY (mut_tbls) THEN
            PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO %I', t, v_tok));
          ELSE
            PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('GRANT SELECT, INSERT ON TABLE public.%I TO %I', t, v_tok));
          END IF;
        END IF;
      END LOOP;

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
            RAISE EXCEPTION 'site_pay_tighten fail-loud: non-superuser role % has MEMBER/SET ROLE path to superuser or owner % on %', rl.rolname, eff.rolname, t;
          END IF;
          IF has_table_privilege(eff.oid, v_oid, 'DELETE')
             OR has_table_privilege(eff.oid, v_oid, 'TRUNCATE')
             OR has_table_privilege(eff.oid, v_oid, 'REFERENCES')
             OR has_table_privilege(eff.oid, v_oid, 'TRIGGER')
             OR has_any_column_privilege(eff.oid, v_oid, 'REFERENCES')
             OR (t = ANY (app_tbls) AND (has_table_privilege(eff.oid, v_oid, 'UPDATE') OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE'))) THEN
            RAISE EXCEPTION 'site_pay_tighten fail-loud: role % (via %) holds destructive privilege on %', rl.rolname, eff.rolname, t;
          END IF;
          IF NOT (rl.rolname = ANY (v_sp_writers))
             AND (has_table_privilege(eff.oid, v_oid, 'INSERT')
                  OR has_table_privilege(eff.oid, v_oid, 'UPDATE')
                  OR has_any_column_privilege(eff.oid, v_oid, 'INSERT')
                  OR has_any_column_privilege(eff.oid, v_oid, 'UPDATE')) THEN
            RAISE EXCEPTION 'site_pay_tighten fail-loud: unauthorized role % (via %) holds INSERT/UPDATE on %', rl.rolname, eff.rolname, t;
          END IF;
          IF NOT (rl.rolname = ANY (v_sp_writers || v_deploys))
             AND (has_table_privilege(eff.oid, v_oid, 'SELECT') OR has_any_column_privilege(eff.oid, v_oid, 'SELECT')) THEN
            RAISE EXCEPTION 'site_pay_tighten fail-loud: unauthorized role % (via %) holds SELECT on %', rl.rolname, eff.rolname, t;
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;

  -- 2. Site-pay sequences: strip PUBLIC/UPDATE/grant-option and backfill registered site_pay_writers
  FOREACH s IN ARRAY all_seqs LOOP
    v_oid := to_regclass('public.' || quote_ident(s));
    IF v_oid IS NOT NULL THEN
      SELECT relowner INTO v_owner_oid FROM pg_class WHERE oid = v_oid;
      PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL ON SEQUENCE public.%I FROM PUBLIC CASCADE', s));

      FOR g IN
        SELECT DISTINCT pr.rolname
          FROM pg_roles pr
         WHERE pr.oid IN (
                 SELECT a.grantee
                   FROM pg_class c,
                        LATERAL aclexplode(COALESCE(c.relacl, acldefault('s'::"char", c.relowner))) a
                  WHERE c.oid = v_oid AND a.grantee <> 0 AND a.grantee <> v_owner_oid
                 UNION
                 SELECT a.grantor
                   FROM pg_class c,
                        LATERAL aclexplode(COALESCE(c.relacl, acldefault('s'::"char", c.relowner))) a
                  WHERE c.oid = v_oid AND a.grantor <> 0 AND a.grantor <> v_owner_oid
               )
      LOOP
        PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE GRANT OPTION FOR ALL ON SEQUENCE public.%I FROM %I CASCADE', s, g.rolname));
        IF g.rolname = ANY (v_sp_writers || v_deploys) THEN
          PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE UPDATE ON SEQUENCE public.%I FROM %I CASCADE', s, g.rolname));
        ELSE
          PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL ON SEQUENCE public.%I FROM %I CASCADE', s, g.rolname));
        END IF;
      END LOOP;

      FOREACH v_tok IN ARRAY v_sp_writers LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok AND oid <> v_owner_oid) THEN
          PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('GRANT USAGE, SELECT ON SEQUENCE public.%I TO %I', s, v_tok));
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  -- 3. Site-pay helper functions: owner-only EXECUTE
  FOREACH fn_sig IN ARRAY helper_fns LOOP
    v_oid := to_regprocedure(fn_sig);
    IF v_oid IS NOT NULL THEN
      SELECT proowner INTO v_owner_oid FROM pg_proc WHERE oid = v_oid;
      PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL ON FUNCTION %s FROM PUBLIC CASCADE', v_oid::regprocedure));
      FOR g IN
        SELECT DISTINCT pr.rolname
          FROM pg_proc p,
               LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
          JOIN pg_roles pr ON pr.oid = a.grantee
         WHERE p.oid = v_oid AND a.grantee <> v_owner_oid
      LOOP
        PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL ON FUNCTION %s FROM %I CASCADE', v_oid::regprocedure, g.rolname));
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- compat: revokes PUBLIC EXECUTE on scoped site-pay privilege tightening helper
REVOKE ALL ON FUNCTION fn_site_pay_tighten_runtime_privileges(TEXT) FROM PUBLIC;

-- compat: strictly single-role, site-pay-only cutover helper (zero non-site-pay grants, zero full-DB sweep, full 10-table/2-sequence readiness precondition)
CREATE OR REPLACE FUNCTION fn_site_pay_provision_or_cutover_app_role(
  p_role TEXT DEFAULT 'openclaude_app',
  p_enable_login BOOLEAN DEFAULT TRUE
) RETURNS VOID
  LANGUAGE plpgsql
AS $$
  -- site_pay_cutover_v4_scoped_only
DECLARE
  v_role TEXT := btrim(COALESCE(p_role, ''));
  v_role_oid OID;
  v_can_alter_role BOOLEAN := FALSE;
  v_was_login BOOLEAN := FALSE;
  v_doc JSONB := COALESCE(public.fn_site_pay_role_binding_manifest(), '{}'::jsonb);
  v_same_db BOOLEAN := ((v_doc->>'db_name') = current_database());
  v_sp_writers TEXT[] := ARRAY[]::TEXT[];
  v_cb_writers TEXT[] := ARRAY[]::TEXT[];
  v_admins TEXT[] := ARRAY['openclaude_model_admin', 'oc_v5_selfhost_catalog_admin'];
  v_deploys TEXT[] := ARRAY['openclaude_model_deploy', 'oc_v5_selfhost_model_deploy'];
  v_tok TEXT;
  v_oid OID;
  v_owner_oid OID;
  v_pre_non_sp_hash TEXT;
  v_post_non_sp_hash TEXT;
  eff RECORD;
  t TEXT;
  s TEXT;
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
BEGIN
  IF v_role = '' OR lower(v_role) = 'public' OR left(v_role, 3) = 'pg_' THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % is forbidden for site-pay cutover', v_role
      USING ERRCODE = '22023';
  END IF;

  SELECT oid, rolcanlogin INTO v_role_oid, v_was_login
    FROM pg_roles
   WHERE rolname = v_role;
  IF v_role_oid IS NULL THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % does not exist', v_role
      USING ERRCODE = 'undefined_object';
  END IF;

  -- B11: Verify all 10 site-pay tables and both site-pay sequences exist BEFORE registering writer or altering LOGIN
  FOREACH t IN ARRAY site_pay_all LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NULL THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: site-pay table public.% is not ready; complete table migrations before role cutover', t
        USING ERRCODE = '22023';
    END IF;
  END LOOP;
  FOREACH s IN ARRAY site_pay_seqs LOOP
    IF to_regclass('public.' || quote_ident(s)) IS NULL THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: site-pay sequence public.% is not ready; complete table migrations before role cutover', s
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  IF v_same_db THEN
    FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_doc->'site_pay_writers', '[]'::jsonb)) LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_sp_writers)) THEN
        v_sp_writers := array_append(v_sp_writers, v_tok);
      END IF;
    END LOOP;
    FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_doc->'core_billing_writers', '[]'::jsonb)) LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_cb_writers)) THEN
        v_cb_writers := array_append(v_cb_writers, v_tok);
      END IF;
    END LOOP;
    FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_doc->'model_admins', '[]'::jsonb)) LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_admins)) THEN
        v_admins := array_append(v_admins, v_tok);
      END IF;
    END LOOP;
    FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_doc->'model_deploys', '[]'::jsonb)) LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_deploys)) THEN
        v_deploys := array_append(v_deploys, v_tok);
      END IF;
    END LOOP;
  END IF;

  IF v_role IN (current_user, session_user)
     OR v_role = ANY (v_admins || v_deploys)
     OR EXISTS (
       SELECT 1 FROM pg_roles
        WHERE oid = v_role_oid AND (rolsuper OR rolreplication OR rolbypassrls)
     )
     OR EXISTS (SELECT 1 FROM pg_database WHERE datdba = v_role_oid)
     OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = v_role_oid)
     OR EXISTS (
       SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relowner = v_role_oid
     )
     OR EXISTS (
       SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proowner = v_role_oid
     ) THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % is owner, superuser, admin, or deploy role and cannot be cut over as site-pay app role', v_role
      USING ERRCODE = '22023';
  END IF;

  IF NOT has_database_privilege(v_role_oid, current_database(), 'CONNECT')
     OR NOT has_schema_privilege(v_role_oid, 'public', 'USAGE') THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % must already hold CONNECT on % and USAGE on schema public',
      v_role, current_database()
      USING ERRCODE = '22023';
  END IF;

  -- Admission check across direct + MEMBER/SET ROLE paths (B3, B4, B5, B6)
  FOR eff IN
    SELECT er.oid, er.rolname, er.rolsuper
      FROM pg_roles er
     WHERE pg_has_role(v_role_oid, er.oid, 'MEMBER')
  LOOP
    IF eff.rolsuper
       OR eff.rolname = ANY (v_admins || v_deploys)
       OR pg_has_role(eff.oid, 'pg_read_all_data', 'MEMBER')
       OR pg_has_role(eff.oid, 'pg_write_all_data', 'MEMBER')
       OR pg_has_role(eff.oid, 'pg_execute_server_program', 'MEMBER')
       OR EXISTS (
         SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relowner = eff.oid
       ) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % (via %) reaches privileged/owner/admin/deploy role',
        v_role, eff.rolname
        USING ERRCODE = '22023';
    END IF;

    IF to_regclass('public.model_authority_deploy_state') IS NOT NULL
       AND (has_table_privilege(eff.oid, 'public.model_authority_deploy_state', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_any_column_privilege(eff.oid, 'public.model_authority_deploy_state', 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % (via %) holds model_authority_deploy_state privilege',
        v_role, eff.rolname
        USING ERRCODE = '22023';
    END IF;

    FOREACH t IN ARRAY ARRAY['model_catalog', 'model_aliases', 'model_security_epoch', 'model_runtime_requirements'] LOOP
      IF to_regclass('public.' || quote_ident(t)) IS NOT NULL
         AND (has_table_privilege(eff.oid, 'public.' || quote_ident(t), 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
              OR has_any_column_privilege(eff.oid, 'public.' || quote_ident(t), 'INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % (via %) holds 0144 restricted model write privilege on %',
          v_role, eff.rolname, t
          USING ERRCODE = '22023';
      END IF;
    END LOOP;

    IF to_regclass('public.schema_migrations') IS NOT NULL
       AND (has_table_privilege(eff.oid, 'public.schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_any_column_privilege(eff.oid, 'public.schema_migrations', 'INSERT,UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % (via %) holds write privilege on public.schema_migrations',
        v_role, eff.rolname
        USING ERRCODE = '22023';
    END IF;

    IF to_regclass('public.orders') IS NOT NULL
       AND has_table_privilege(eff.oid, 'public.orders', 'DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % (via %) holds destructive privilege on public.orders',
        v_role, eff.rolname
        USING ERRCODE = '22023';
    END IF;

    IF to_regclass('public.credit_ledger') IS NOT NULL
       AND (has_table_privilege(eff.oid, 'public.credit_ledger', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_any_column_privilege(eff.oid, 'public.credit_ledger', 'UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % (via %) holds UPDATE/DELETE privilege on public.credit_ledger',
        v_role, eff.rolname
        USING ERRCODE = '22023';
    END IF;

    IF NOT (v_role = ANY (v_cb_writers)) THEN
      FOREACH t IN ARRAY ARRAY['users', 'orders', 'credit_ledger', 'admin_audit'] LOOP
        IF to_regclass('public.' || quote_ident(t)) IS NOT NULL
           AND (has_table_privilege(eff.oid, 'public.' || quote_ident(t), 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_any_column_privilege(eff.oid, 'public.' || quote_ident(t), 'INSERT,UPDATE,REFERENCES')) THEN
          RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: non-core-billing role % (via %) holds unapproved write privilege on public.%',
            v_role, eff.rolname, t
            USING ERRCODE = '22023';
        END IF;
      END LOOP;
    END IF;

    IF EXISTS (
      SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND (
           p.proname LIKE 'fn_site_pay_%'
           OR p.proname IN (
             'fn_model_stage_version', 'fn_model_switch_version', 'fn_model_activate',
             'fn_model_disable', 'fn_model_activate_entry', 'fn_model_disable_entry',
             'fn_model_retire_entry', 'fn_model_drop_staged', 'fn_model_alias_set',
             'fn_model_alias_remove', 'fn_model_authority_grant_app_role',
             'fn_model_authority_grant_admin_role', 'fn_model_authority_grant_deploy_role'
           )
           OR (p.prosecdef AND p.prorettype <> 'trigger'::regtype)
         )
         AND has_function_privilege(eff.oid, p.oid, 'EXECUTE')
    ) THEN
      RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: role % (via %) holds restricted function EXECUTE privilege',
        v_role, eff.rolname
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- B8: Snapshot all non-site-pay schema/table/column/sequence ACLs across public to guarantee zero side effects on other objects or roles
  SELECT encode(
           sha256(
             convert_to(
               COALESCE((SELECT nspacl::text FROM pg_namespace WHERE nspname = 'public'), '')
               || '|'
               || COALESCE((
                    SELECT string_agg(c.oid::text || ':' || COALESCE(c.relacl::text, ''), ';' ORDER BY c.oid)
                      FROM pg_class c
                      JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public'
                       AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
                       AND NOT (c.relname = ANY (site_pay_all || site_pay_seqs))
                  ), '')
               || '|'
               || COALESCE((
                    SELECT string_agg(att.attrelid::text || '.' || att.attnum::text || ':' || COALESCE(att.attacl::text, ''), ';' ORDER BY att.attrelid, att.attnum)
                      FROM pg_attribute att
                      JOIN pg_class c ON c.oid = att.attrelid
                      JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public'
                       AND att.attnum > 0
                       AND NOT att.attisdropped
                       AND NOT (c.relname = ANY (site_pay_all))
                  ), ''),
               'UTF8'
             )
           ),
           'hex'
         )
    INTO v_pre_non_sp_hash;

  SELECT (rolsuper OR rolcreaterole)
    INTO v_can_alter_role
    FROM pg_roles
   WHERE rolname = current_user;

  IF v_can_alter_role AND (v_was_login OR NOT p_enable_login) THEN
    EXECUTE format('ALTER ROLE %I NOLOGIN', v_role);
  END IF;

  -- Register v_role strictly in site_pay_writers ONLY (never in core_billing_writers!)
  IF NOT (v_role = ANY (v_sp_writers)) THEN
    v_sp_writers := array_append(v_sp_writers, v_role);
  END IF;
  PERFORM fn_site_pay_set_role_bindings(
    jsonb_build_object(
      'db_name', current_database(),
      'runtime_profile', CASE WHEN v_same_db AND COALESCE(v_doc->>'runtime_profile', '') <> '' THEN v_doc->>'runtime_profile' ELSE 'scoped_site_pay' END,
      'bound_runtime_app_role', CASE WHEN v_same_db THEN COALESCE(v_doc->'bound_runtime_app_role', 'null'::jsonb) ELSE 'null'::jsonb END,
      'site_pay_writers', COALESCE(to_jsonb(v_sp_writers), '[]'::jsonb),
      'core_billing_writers', COALESCE(to_jsonb(v_cb_writers), '[]'::jsonb),
      'model_admins', COALESCE(to_jsonb(v_admins), '[]'::jsonb),
      'model_deploys', COALESCE(to_jsonb(v_deploys), '[]'::jsonb)
    )
  );

  -- Grant strictly on the 10 site-pay tables and 2 site-pay sequences to v_role ONLY (zero non-site-pay tables, zero other roles touched!)
  FOREACH t IN ARRAY site_pay_mut LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    SELECT relowner INTO v_owner_oid FROM pg_class WHERE oid = v_oid;
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL ON TABLE public.%I FROM %I', t, v_role));
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO %I', t, v_role));
  END LOOP;

  FOREACH t IN ARRAY site_pay_app LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    SELECT relowner INTO v_owner_oid FROM pg_class WHERE oid = v_oid;
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL ON TABLE public.%I FROM %I', t, v_role));
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('GRANT SELECT, INSERT ON TABLE public.%I TO %I', t, v_role));
  END LOOP;

  FOREACH s IN ARRAY site_pay_seqs LOOP
    v_oid := to_regclass('public.' || quote_ident(s));
    SELECT relowner INTO v_owner_oid FROM pg_class WHERE oid = v_oid;
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('REVOKE ALL ON SEQUENCE public.%I FROM %I', s, v_role));
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, format('GRANT USAGE, SELECT ON SEQUENCE public.%I TO %I', s, v_role));
  END LOOP;

  SELECT encode(
           sha256(
             convert_to(
               COALESCE((SELECT nspacl::text FROM pg_namespace WHERE nspname = 'public'), '')
               || '|'
               || COALESCE((
                    SELECT string_agg(c.oid::text || ':' || COALESCE(c.relacl::text, ''), ';' ORDER BY c.oid)
                      FROM pg_class c
                      JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public'
                       AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
                       AND NOT (c.relname = ANY (site_pay_all || site_pay_seqs))
                  ), '')
               || '|'
               || COALESCE((
                    SELECT string_agg(att.attrelid::text || '.' || att.attnum::text || ':' || COALESCE(att.attacl::text, ''), ';' ORDER BY att.attrelid, att.attnum)
                      FROM pg_attribute att
                      JOIN pg_class c ON c.oid = att.attrelid
                      JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = 'public'
                       AND att.attnum > 0
                       AND NOT att.attisdropped
                       AND NOT (c.relname = ANY (site_pay_all))
                  ), ''),
               'UTF8'
             )
           ),
           'hex'
         )
    INTO v_post_non_sp_hash;

  IF v_pre_non_sp_hash IS DISTINCT FROM v_post_non_sp_hash THEN
    RAISE EXCEPTION 'fn_site_pay_provision_or_cutover_app_role: non-site-pay ACL delta detected (expected zero non-site-pay changes)';
  END IF;

  IF p_enable_login AND v_can_alter_role THEN
    EXECUTE format('ALTER ROLE %I LOGIN', v_role);
  END IF;
END $$;

-- compat: revokes PUBLIC EXECUTE on admin-only scoped cutover helper
REVOKE ALL ON FUNCTION fn_site_pay_provision_or_cutover_app_role(TEXT, BOOLEAN) FROM PUBLIC;

-- compat: upgrades 0144/0154 model authority grant helpers to use PG16 owner-safe GRANT execution, enforce admin/deploy/writer separation, and avoid implicit site-pay writer registration
DO $$
DECLARE
  v_fn_oid OID;
  v_owner_oid OID;
BEGIN
  v_fn_oid := to_regprocedure('public.fn_model_authority_grant_app_role(text)');
  IF v_fn_oid IS NOT NULL THEN
    SELECT proowner INTO v_owner_oid FROM pg_proc WHERE oid = v_fn_oid;
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, $ddl$
      CREATE OR REPLACE FUNCTION fn_model_authority_grant_app_role(p_role TEXT) RETURNS VOID
        LANGUAGE plpgsql
      AS $fn$
      DECLARE
        v_role TEXT := btrim(COALESCE(p_role, ''));
        v_tbl TEXT;
        v_fn TEXT;
        v_oid OID;
        v_own OID;
        model_all CONSTANT TEXT[] := ARRAY[
          'model_catalog', 'model_aliases', 'model_security_epoch',
          'model_runtime_requirements', 'model_authority_deploy_state'
        ];
        model_ro CONSTANT TEXT[] := ARRAY[
          'model_catalog', 'model_aliases', 'model_security_epoch', 'model_runtime_requirements'
        ];
        mut_fns CONSTANT TEXT[] := ARRAY[
          'public.fn_model_stage_version(text,text,text,text,integer,jsonb,integer,bigint)',
          'public.fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)',
          'public.fn_model_activate(text,bigint)',
          'public.fn_model_disable(text,bigint)',
          'public.fn_model_activate_entry(bigint,integer,bigint)',
          'public.fn_model_disable_entry(bigint,integer,bigint)',
          'public.fn_model_retire_entry(bigint,bigint)',
          'public.fn_model_drop_staged(text,bigint)',
          'public.fn_model_alias_set(text,text,bigint)',
          'public.fn_model_alias_remove(text)'
        ];
        sp_all CONSTANT TEXT[] := ARRAY[
          'site_payment_configs', 'site_payment_applications', 'site_pay_daily_usage',
          'site_payment_orders', 'site_pay_refunds', 'site_creator_accounts',
          'creator_earning_ledger', 'site_earnings_transfers', 'creator_payout_requests',
          'site_pay_patrol_alerts'
        ];
      BEGIN
        IF v_role = '' OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
          RAISE EXCEPTION 'fn_model_authority_grant_app_role: role % does not exist', p_role
            USING ERRCODE = 'undefined_object';
        END IF;

        FOREACH v_tbl IN ARRAY model_all LOOP
          v_oid := to_regclass('public.' || quote_ident(v_tbl));
          IF v_oid IS NOT NULL THEN
            SELECT relowner INTO v_own FROM pg_class WHERE oid = v_oid;
            PERFORM fn_site_pay_exec_as_owner(v_own, format('REVOKE ALL ON TABLE public.%I FROM %I', v_tbl, v_role));
          END IF;
        END LOOP;

        FOREACH v_tbl IN ARRAY model_ro LOOP
          v_oid := to_regclass('public.' || quote_ident(v_tbl));
          IF v_oid IS NOT NULL THEN
            SELECT relowner INTO v_own FROM pg_class WHERE oid = v_oid;
            PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT SELECT ON TABLE public.%I TO %I', v_tbl, v_role));
          END IF;
        END LOOP;

        FOREACH v_fn IN ARRAY mut_fns LOOP
          v_oid := to_regprocedure(v_fn);
          IF v_oid IS NOT NULL THEN
            SELECT proowner INTO v_own FROM pg_proc WHERE oid = v_oid;
            PERFORM fn_site_pay_exec_as_owner(v_own, format('REVOKE EXECUTE ON FUNCTION %s FROM %I', v_oid::regprocedure, v_role));
          END IF;
        END LOOP;

        -- Strip only destructive site-pay grants on v_role without registering v_role as a site-pay writer or sweeping other roles
        FOREACH v_tbl IN ARRAY sp_all LOOP
          v_oid := to_regclass('public.' || quote_ident(v_tbl));
          IF v_oid IS NOT NULL THEN
            SELECT relowner INTO v_own FROM pg_class WHERE oid = v_oid;
            PERFORM fn_site_pay_exec_as_owner(v_own, format('REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM %I', v_tbl, v_role));
            IF v_tbl IN ('creator_earning_ledger', 'site_earnings_transfers') THEN
              PERFORM fn_site_pay_exec_as_owner(v_own, format('REVOKE UPDATE ON TABLE public.%I FROM %I', v_tbl, v_role));
            END IF;
          END IF;
        END LOOP;
      END $fn$;
    $ddl$);
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, 'REVOKE ALL ON FUNCTION public.fn_model_authority_grant_app_role(TEXT) FROM PUBLIC');
  END IF;

  v_fn_oid := to_regprocedure('public.fn_model_authority_grant_admin_role(text)');
  IF v_fn_oid IS NOT NULL THEN
    SELECT proowner INTO v_owner_oid FROM pg_proc WHERE oid = v_fn_oid;
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, $ddl$
      CREATE OR REPLACE FUNCTION fn_model_authority_grant_admin_role(p_role TEXT) RETURNS VOID
        LANGUAGE plpgsql
      AS $fn$
      DECLARE
        v_role TEXT := btrim(COALESCE(p_role, ''));
        v_doc JSONB := COALESCE(public.fn_site_pay_role_binding_manifest(), '{}'::jsonb);
        v_same_db BOOLEAN := ((v_doc->>'db_name') = current_database());
        v_admins TEXT[] := ARRAY[]::TEXT[];
        v_tok TEXT;
        v_tbl TEXT;
        v_fn TEXT;
        v_oid OID;
        v_own OID;
        r RECORD;
        mut_fns CONSTANT TEXT[] := ARRAY[
          'public.fn_model_stage_version(text,text,text,text,integer,jsonb,integer,bigint)',
          'public.fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)',
          'public.fn_model_activate(text,bigint)',
          'public.fn_model_disable(text,bigint)',
          'public.fn_model_activate_entry(bigint,integer,bigint)',
          'public.fn_model_disable_entry(bigint,integer,bigint)',
          'public.fn_model_retire_entry(bigint,bigint)',
          'public.fn_model_drop_staged(text,bigint)',
          'public.fn_model_alias_set(text,text,bigint)',
          'public.fn_model_alias_remove(text)'
        ];
      BEGIN
        IF v_role = '' OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
          RAISE EXCEPTION 'fn_model_authority_grant_admin_role: role % does not exist', p_role
            USING ERRCODE = 'undefined_object';
        END IF;

        IF v_role IN ('openclaude_model_deploy', 'oc_v5_selfhost_model_deploy')
           OR (v_same_db AND (
             COALESCE(v_doc->'model_deploys', '[]'::jsonb) ? v_role
             OR COALESCE(v_doc->'site_pay_writers', '[]'::jsonb) ? v_role
             OR COALESCE(v_doc->'core_billing_writers', '[]'::jsonb) ? v_role
           )) THEN
          RAISE EXCEPTION 'fn_model_authority_grant_admin_role: role % conflicts with deploy or writer role identity', v_role
            USING ERRCODE = '22023';
        END IF;

        PERFORM fn_model_authority_grant_app_role(v_role);

        FOREACH v_tbl IN ARRAY ARRAY['model_pricing', 'model_authority_deploy_state'] LOOP
          v_oid := to_regclass('public.' || quote_ident(v_tbl));
          IF v_oid IS NOT NULL THEN
            SELECT relowner INTO v_own FROM pg_class WHERE oid = v_oid;
            PERFORM fn_site_pay_exec_as_owner(v_own, format('REVOKE ALL ON TABLE public.%I FROM %I', v_tbl, v_role));
            PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT SELECT ON TABLE public.%I TO %I', v_tbl, v_role));
          END IF;
        END LOOP;

        v_oid := to_regclass('public.admin_audit');
        IF v_oid IS NOT NULL THEN
          SELECT relowner INTO v_own FROM pg_class WHERE oid = v_oid;
          PERFORM fn_site_pay_exec_as_owner(v_own, format('REVOKE ALL ON TABLE public.admin_audit FROM %I', v_role));
          FOR r IN
            SELECT attname FROM pg_attribute
             WHERE attrelid = v_oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
          LOOP
            PERFORM fn_site_pay_exec_as_owner(v_own, format('REVOKE ALL (%I) ON TABLE public.admin_audit FROM %I', r.attname, v_role));
          END LOOP;
          PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT INSERT ON TABLE public.admin_audit TO %I', v_role));
          PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT SELECT (id) ON TABLE public.admin_audit TO %I', v_role));
        END IF;

        v_oid := to_regclass('public.admin_audit_id_seq');
        IF v_oid IS NOT NULL THEN
          SELECT relowner INTO v_own FROM pg_class WHERE oid = v_oid;
          PERFORM fn_site_pay_exec_as_owner(v_own, format('REVOKE ALL ON SEQUENCE public.admin_audit_id_seq FROM %I', v_role));
          PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT USAGE, SELECT ON SEQUENCE public.admin_audit_id_seq TO %I', v_role));
        END IF;

        FOREACH v_fn IN ARRAY mut_fns LOOP
          v_oid := to_regprocedure(v_fn);
          IF v_oid IS NOT NULL THEN
            SELECT proowner INTO v_own FROM pg_proc WHERE oid = v_oid;
            PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT EXECUTE ON FUNCTION %s TO %I', v_oid::regprocedure, v_role));
          END IF;
        END LOOP;

        IF v_same_db THEN
          FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_doc->'model_admins', '[]'::jsonb)) LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_admins)) THEN
              v_admins := array_append(v_admins, v_tok);
            END IF;
          END LOOP;
          IF NOT (v_role = ANY (v_admins)) THEN
            v_admins := array_append(v_admins, v_role);
          END IF;
          PERFORM fn_site_pay_set_role_bindings(jsonb_set(v_doc, '{model_admins}', COALESCE(to_jsonb(v_admins), '[]'::jsonb)));
        END IF;
      END $fn$;
    $ddl$);
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, 'REVOKE ALL ON FUNCTION public.fn_model_authority_grant_admin_role(TEXT) FROM PUBLIC');
  END IF;

  v_fn_oid := to_regprocedure('public.fn_model_authority_grant_deploy_role(text)');
  IF v_fn_oid IS NOT NULL THEN
    SELECT proowner INTO v_owner_oid FROM pg_proc WHERE oid = v_fn_oid;
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, $ddl$
      CREATE OR REPLACE FUNCTION fn_model_authority_grant_deploy_role(p_role TEXT) RETURNS VOID
        LANGUAGE plpgsql
      AS $fn$
      DECLARE
        v_role TEXT := btrim(COALESCE(p_role, ''));
        v_doc JSONB := COALESCE(public.fn_site_pay_role_binding_manifest(), '{}'::jsonb);
        v_same_db BOOLEAN := ((v_doc->>'db_name') = current_database());
        v_deploys TEXT[] := ARRAY[]::TEXT[];
        v_tok TEXT;
        v_tbl TEXT;
        v_fn TEXT;
        v_oid OID;
        v_own OID;
        r RECORD;
        mut_fns CONSTANT TEXT[] := ARRAY[
          'public.fn_model_stage_version(text,text,text,text,integer,jsonb,integer,bigint)',
          'public.fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)',
          'public.fn_model_activate(text,bigint)',
          'public.fn_model_disable(text,bigint)',
          'public.fn_model_activate_entry(bigint,integer,bigint)',
          'public.fn_model_disable_entry(bigint,integer,bigint)',
          'public.fn_model_retire_entry(bigint,bigint)',
          'public.fn_model_drop_staged(text,bigint)',
          'public.fn_model_alias_set(text,text,bigint)',
          'public.fn_model_alias_remove(text)'
        ];
      BEGIN
        IF v_role = '' OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
          RAISE EXCEPTION 'fn_model_authority_grant_deploy_role: role % does not exist', p_role
            USING ERRCODE = 'undefined_object';
        END IF;

        IF v_role IN ('openclaude_model_admin', 'oc_v5_selfhost_catalog_admin')
           OR (v_same_db AND (
             COALESCE(v_doc->'model_admins', '[]'::jsonb) ? v_role
             OR COALESCE(v_doc->'site_pay_writers', '[]'::jsonb) ? v_role
             OR COALESCE(v_doc->'core_billing_writers', '[]'::jsonb) ? v_role
           )) THEN
          RAISE EXCEPTION 'fn_model_authority_grant_deploy_role: role % conflicts with admin or writer role identity', v_role
            USING ERRCODE = '22023';
        END IF;

        SELECT nspowner INTO v_own FROM pg_namespace WHERE nspname = 'public';
        PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT USAGE ON SCHEMA public TO %I', v_role));

        FOR r IN
          SELECT c.oid, c.relkind, c.relname, c.relowner
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
        LOOP
          IF r.relkind = 'S' THEN
            PERFORM fn_site_pay_exec_as_owner(r.relowner, format('REVOKE ALL ON SEQUENCE public.%I FROM %I', r.relname, v_role));
            PERFORM fn_site_pay_exec_as_owner(r.relowner, format('GRANT USAGE, SELECT ON SEQUENCE public.%I TO %I', r.relname, v_role));
          ELSE
            PERFORM fn_site_pay_exec_as_owner(r.relowner, format('REVOKE ALL ON TABLE public.%I FROM %I', r.relname, v_role));
            IF r.relname <> 'model_authority_deploy_state' THEN
              PERFORM fn_site_pay_exec_as_owner(r.relowner, format('GRANT SELECT ON TABLE public.%I TO %I', r.relname, v_role));
            END IF;
          END IF;
        END LOOP;

        v_oid := to_regclass('public.model_security_epoch');
        IF v_oid IS NOT NULL THEN
          SELECT relowner INTO v_own FROM pg_class WHERE oid = v_oid;
          PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT SELECT, UPDATE ON TABLE public.model_security_epoch TO %I', v_role));
        END IF;

        v_oid := to_regclass('public.model_authority_deploy_state');
        IF v_oid IS NOT NULL THEN
          SELECT relowner INTO v_own FROM pg_class WHERE oid = v_oid;
          PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT SELECT, INSERT, UPDATE ON TABLE public.model_authority_deploy_state TO %I', v_role));
        END IF;

        FOREACH v_tbl IN ARRAY ARRAY['model_pricing', 'model_visibility_grants'] LOOP
          v_oid := to_regclass('public.' || quote_ident(v_tbl));
          IF v_oid IS NOT NULL THEN
            SELECT relowner INTO v_own FROM pg_class WHERE oid = v_oid;
            PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I', v_tbl, v_role));
          END IF;
        END LOOP;

        FOREACH v_fn IN ARRAY mut_fns LOOP
          v_oid := to_regprocedure(v_fn);
          IF v_oid IS NOT NULL THEN
            SELECT proowner INTO v_own FROM pg_proc WHERE oid = v_oid;
            PERFORM fn_site_pay_exec_as_owner(v_own, format('GRANT EXECUTE ON FUNCTION %s TO %I', v_oid::regprocedure, v_role));
          END IF;
        END LOOP;

        IF v_same_db THEN
          FOR v_tok IN SELECT jsonb_array_elements_text(COALESCE(v_doc->'model_deploys', '[]'::jsonb)) LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) AND NOT (v_tok = ANY (v_deploys)) THEN
              v_deploys := array_append(v_deploys, v_tok);
            END IF;
          END LOOP;
          IF NOT (v_role = ANY (v_deploys)) THEN
            v_deploys := array_append(v_deploys, v_role);
          END IF;
          PERFORM fn_site_pay_set_role_bindings(jsonb_set(v_doc, '{model_deploys}', COALESCE(to_jsonb(v_deploys), '[]'::jsonb)));
        END IF;
      END $fn$;
    $ddl$);
    PERFORM fn_site_pay_exec_as_owner(v_owner_oid, 'REVOKE ALL ON FUNCTION public.fn_model_authority_grant_deploy_role(TEXT) FROM PUBLIC');
  END IF;
END $$;

-- compat: migration-only historical leak cleanup preserving approved table, column, and sequence grants before CASCADE revocation (never invoked by single-role cutover)
CREATE OR REPLACE FUNCTION fn_site_pay_remediate_historical_cutover_leaks() RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  v_doc JSONB;
  v_bound_app TEXT;
  v_sp_writers TEXT[] := ARRAY[]::TEXT[];
  v_cb_writers TEXT[] := ARRAY[]::TEXT[];
  v_admins TEXT[] := ARRAY[]::TEXT[];
  v_deploys TEXT[] := ARRAY[]::TEXT[];
  v_selfhost_remote_7priv TEXT[] := ARRAY[]::TEXT[];
  v_tok TEXT;
  v_priv_csv TEXT;
  rel RECORD;
  col RECORD;
  g RECORD;
  sv RECORD;
  fn_rec RECORD;
  site_pay_all CONSTANT TEXT[] := ARRAY[
    'site_payment_configs', 'site_payment_applications', 'site_pay_daily_usage',
    'site_payment_orders', 'site_pay_refunds', 'site_creator_accounts',
    'creator_earning_ledger', 'site_earnings_transfers', 'creator_payout_requests',
    'site_pay_patrol_alerts'
  ];
  site_pay_seqs CONSTANT TEXT[] := ARRAY[
    'site_payment_orders_id_seq', 'creator_earning_ledger_id_seq'
  ];
  model_ro_4 CONSTANT TEXT[] := ARRAY[
    'model_catalog', 'model_aliases', 'model_security_epoch', 'model_runtime_requirements'
  ];
  selfhost_remote_4 CONSTANT TEXT[] := ARRAY[
    'remote_agent_bindings', 'remote_agent_nodes', 'remote_agent_profiles', 'remote_model_offers'
  ];
  model_mut_fns CONSTANT TEXT[] := ARRAY[
    'public.fn_model_stage_version(text,text,text,text,integer,jsonb,integer,bigint)',
    'public.fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)',
    'public.fn_model_activate(text,bigint)',
    'public.fn_model_disable(text,bigint)',
    'public.fn_model_activate_entry(bigint,integer,bigint)',
    'public.fn_model_disable_entry(bigint,integer,bigint)',
    'public.fn_model_retire_entry(bigint,bigint)',
    'public.fn_model_drop_staged(text,bigint)',
    'public.fn_model_alias_set(text,text,bigint)',
    'public.fn_model_alias_remove(text)'
  ];
BEGIN
  -- 1. Pure read-only preflight validation FIRST (fails closed before modifying any ACL!)
  v_doc := fn_site_pay_resolve_and_validate_bindings(TRUE);
  PERFORM fn_site_pay_set_role_bindings(v_doc);

  v_bound_app := NULLIF(COALESCE(v_doc->>'bound_runtime_app_role', ''), '');
  SELECT COALESCE(array_agg(x), ARRAY[]::TEXT[]) INTO v_sp_writers
    FROM jsonb_array_elements_text(COALESCE(v_doc->'site_pay_writers', '[]'::jsonb)) AS x;
  SELECT COALESCE(array_agg(x), ARRAY[]::TEXT[]) INTO v_cb_writers
    FROM jsonb_array_elements_text(COALESCE(v_doc->'core_billing_writers', '[]'::jsonb)) AS x;
  SELECT COALESCE(array_agg(x), ARRAY[]::TEXT[]) INTO v_admins
    FROM jsonb_array_elements_text(COALESCE(v_doc->'model_admins', '[]'::jsonb)) AS x;
  SELECT COALESCE(array_agg(x), ARRAY[]::TEXT[]) INTO v_deploys
    FROM jsonb_array_elements_text(COALESCE(v_doc->'model_deploys', '[]'::jsonb)) AS x;

  -- Check if oc_v5_selfhost_catalog_admin already holds genuine 7-privilege GRANT ALL on selfhost remote_* tables
  IF 'oc_v5_selfhost_catalog_admin' = ANY (v_admins) THEN
    FOREACH v_tok IN ARRAY selfhost_remote_4 LOOP
      IF to_regclass('public.' || quote_ident(v_tok)) IS NOT NULL THEN
        SELECT COALESCE(string_agg(a.privilege_type, ',' ORDER BY a.privilege_type), '')
          INTO v_priv_csv
          FROM pg_class c,
               LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
          JOIN pg_roles pr ON pr.oid = a.grantee
         WHERE c.oid = to_regclass('public.' || quote_ident(v_tok))
           AND pr.rolname = 'oc_v5_selfhost_catalog_admin';
        IF v_priv_csv = 'DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE' THEN
          v_selfhost_remote_7priv := array_append(v_selfhost_remote_7priv, v_tok);
        END IF;
      END IF;
    END LOOP;
  END IF;

  -- 2. Snapshot approved core_billing_writers table, column, and sequence grants BEFORE any CASCADE revocation (B8)
  CREATE TEMP TABLE IF NOT EXISTS _sp_saved_cb_grants (
    obj_kind TEXT NOT NULL,
    owner_oid OID NOT NULL,
    rel_name TEXT NOT NULL,
    col_name TEXT NOT NULL,
    grantee_name TEXT NOT NULL,
    priv_type TEXT NOT NULL
  ) ON COMMIT DROP;
  DELETE FROM _sp_saved_cb_grants;

  INSERT INTO _sp_saved_cb_grants (obj_kind, owner_oid, rel_name, col_name, grantee_name, priv_type)
  SELECT DISTINCT
         CASE WHEN c.relkind = 'S' THEN 'seq' ELSE 'tbl' END,
         c.relowner,
         c.relname,
         '',
         pr.rolname,
         a.privilege_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a
    JOIN pg_roles pr ON pr.oid = a.grantee
   WHERE n.nspname = 'public'
     AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
     AND NOT (c.relname = ANY (site_pay_all || site_pay_seqs))
     AND pr.rolname = ANY (v_cb_writers)
     AND a.grantee <> c.relowner
     AND (
       (c.relkind = 'S' AND a.privilege_type IN ('USAGE', 'SELECT'))
       OR (
         c.relkind <> 'S'
         AND c.relname <> 'model_authority_deploy_state'
         AND (
           (c.relname = ANY (model_ro_4) AND a.privilege_type = 'SELECT')
           OR (c.relname = 'schema_migrations' AND a.privilege_type = 'SELECT')
           OR (c.relname = 'orders' AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE'))
           OR (c.relname = 'credit_ledger' AND a.privilege_type IN ('SELECT', 'INSERT'))
           OR (
             c.relname NOT IN ('schema_migrations', 'orders', 'credit_ledger')
             AND NOT (c.relname = ANY (model_ro_4))
             AND pr.rolname = v_bound_app
             AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
           )
         )
       )
     );

  INSERT INTO _sp_saved_cb_grants (obj_kind, owner_oid, rel_name, col_name, grantee_name, priv_type)
  SELECT DISTINCT
         'col',
         c.relowner,
         c.relname,
         att.attname,
         pr.rolname,
         a.privilege_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
    CROSS JOIN LATERAL aclexplode(att.attacl) a
    JOIN pg_roles pr ON pr.oid = a.grantee
   WHERE n.nspname = 'public'
     AND att.attacl IS NOT NULL
     AND NOT (c.relname = ANY (site_pay_all))
     AND pr.rolname = ANY (v_cb_writers)
     AND a.grantee <> c.relowner
     AND (
       (c.relname = 'orders' AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE'))
       OR (c.relname = 'credit_ledger' AND a.privilege_type IN ('SELECT', 'INSERT'))
       OR (
         c.relname NOT IN ('schema_migrations', 'orders', 'credit_ledger', 'model_authority_deploy_state')
         AND NOT (c.relname = ANY (model_ro_4))
         AND pr.rolname = v_bound_app
         AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE')
       )
     );

  -- 3. Reconcile all non-site-pay public relations, columns, and sequences to exact approved per-role manifests
  FOR rel IN
    SELECT c.oid, c.relkind, c.relname, c.relowner
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
       AND NOT (c.relname = ANY (site_pay_all || site_pay_seqs))
     ORDER BY c.relname
  LOOP
    -- Strip PUBLIC relation/sequence and column grants
    IF EXISTS (
      SELECT 1
        FROM pg_class c,
             LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a
       WHERE c.oid = rel.oid AND a.grantee = 0
    ) THEN
      IF rel.relkind = 'S' THEN
        PERFORM fn_site_pay_exec_as_owner(rel.relowner, format('REVOKE ALL ON SEQUENCE public.%I FROM PUBLIC CASCADE', rel.relname));
      ELSE
        PERFORM fn_site_pay_exec_as_owner(rel.relowner, format('REVOKE ALL ON TABLE public.%I FROM PUBLIC CASCADE', rel.relname));
      END IF;
    END IF;

    IF rel.relkind <> 'S' THEN
      FOR col IN
        SELECT attname
          FROM pg_attribute
         WHERE attrelid = rel.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
      LOOP
        IF EXISTS (
          SELECT 1 FROM pg_attribute att, LATERAL aclexplode(att.attacl) a
           WHERE att.attrelid = rel.oid AND att.attname = col.attname AND a.grantee = 0
        ) THEN
          PERFORM fn_site_pay_exec_as_owner(rel.relowner, format('REVOKE ALL (%I) ON TABLE public.%I FROM PUBLIC CASCADE', col.attname, rel.relname));
        END IF;
      END LOOP;
    END IF;

    -- Revoke all non-owner direct ACLs and GRANT OPTION chains on this relation/columns, then restore exact manifest grants
    FOR g IN
      SELECT DISTINCT pr.rolname
        FROM pg_roles pr
       WHERE pr.oid IN (
               SELECT a.grantee
                 FROM pg_class c,
                      LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a
                WHERE c.oid = rel.oid AND a.grantee <> 0 AND a.grantee <> rel.relowner
               UNION
               SELECT a.grantor
                 FROM pg_class c,
                      LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a
                WHERE c.oid = rel.oid AND a.grantor <> 0 AND a.grantor <> rel.relowner
               UNION
               SELECT a.grantee
                 FROM pg_attribute att,
                      LATERAL aclexplode(att.attacl) a
                WHERE att.attrelid = rel.oid AND att.attnum > 0 AND NOT att.attisdropped
                  AND att.attacl IS NOT NULL AND a.grantee <> 0 AND a.grantee <> rel.relowner
               UNION
               SELECT a.grantor
                 FROM pg_attribute att,
                      LATERAL aclexplode(att.attacl) a
                WHERE att.attrelid = rel.oid AND att.attnum > 0 AND NOT att.attisdropped
                  AND att.attacl IS NOT NULL AND a.grantor <> 0 AND a.grantor <> rel.relowner
             )
    LOOP
      IF rel.relkind = 'S' THEN
        PERFORM fn_site_pay_exec_as_owner(rel.relowner, format('REVOKE ALL ON SEQUENCE public.%I FROM %I CASCADE', rel.relname, g.rolname));
      ELSE
        PERFORM fn_site_pay_exec_as_owner(rel.relowner, format('REVOKE ALL ON TABLE public.%I FROM %I CASCADE', rel.relname, g.rolname));
        FOR col IN
          SELECT attname FROM pg_attribute
           WHERE attrelid = rel.oid AND attnum > 0 AND NOT attisdropped AND attacl IS NOT NULL
        LOOP
          PERFORM fn_site_pay_exec_as_owner(rel.relowner, format('REVOKE ALL (%I) ON TABLE public.%I FROM %I CASCADE', col.attname, rel.relname, g.rolname));
        END LOOP;
      END IF;
    END LOOP;
  END LOOP;

  -- Restore saved core_billing_writers table, column, and sequence grants as object owner (B7, B8)
  FOR sv IN
    SELECT obj_kind, owner_oid, rel_name, col_name, grantee_name, priv_type
      FROM _sp_saved_cb_grants
     ORDER BY rel_name, col_name, grantee_name, priv_type
  LOOP
    IF sv.obj_kind = 'seq' THEN
      PERFORM fn_site_pay_exec_as_owner(sv.owner_oid, format('GRANT %s ON SEQUENCE public.%I TO %I', sv.priv_type, sv.rel_name, sv.grantee_name));
    ELSIF sv.obj_kind = 'tbl' THEN
      PERFORM fn_site_pay_exec_as_owner(sv.owner_oid, format('GRANT %s ON TABLE public.%I TO %I', sv.priv_type, sv.rel_name, sv.grantee_name));
    ELSE
      PERFORM fn_site_pay_exec_as_owner(sv.owner_oid, format('GRANT %s (%I) ON TABLE public.%I TO %I', sv.priv_type, sv.col_name, sv.rel_name, sv.grantee_name));
    END IF;
  END LOOP;

  -- Re-apply canonical 0144 model_deploy manifest for registered deploy roles (only when 0144 is installed)
  IF to_regprocedure('public.fn_model_authority_grant_deploy_role(text)') IS NOT NULL THEN
    FOREACH v_tok IN ARRAY v_deploys LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) THEN
        PERFORM fn_model_authority_grant_deploy_role(v_tok);
      END IF;
    END LOOP;
  END IF;

  -- Re-apply canonical 0154 model_admin manifest for registered admin roles (plus genuine selfhost remote_* 7-priv)
  IF to_regprocedure('public.fn_model_authority_grant_admin_role(text)') IS NOT NULL THEN
    FOREACH v_tok IN ARRAY v_admins LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok) THEN
        PERFORM fn_model_authority_grant_admin_role(v_tok);
      END IF;
    END LOOP;
    FOREACH v_tok IN ARRAY v_selfhost_remote_7priv LOOP
      SELECT oid, relkind, relname, relowner INTO rel
        FROM pg_class WHERE oid = to_regclass('public.' || quote_ident(v_tok));
      IF rel.oid IS NOT NULL THEN
        PERFORM fn_site_pay_exec_as_owner(rel.relowner, format('GRANT ALL ON TABLE public.%I TO oc_v5_selfhost_catalog_admin', v_tok));
      END IF;
    END LOOP;
  END IF;

  -- 4. Reconcile 0144/0154 restricted fn_model_* and fn_site_pay_* function ACLs (B5, B7)
  FOR fn_rec IN
    SELECT p.oid,
           p.proname,
           p.proowner,
           EXISTS (SELECT 1 FROM unnest(model_mut_fns) AS mf WHERE to_regprocedure(mf) = p.oid) AS is_model_mut
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND (
         p.proname LIKE 'fn_site_pay_%'
         OR EXISTS (SELECT 1 FROM unnest(model_mut_fns) AS mf WHERE to_regprocedure(mf) = p.oid)
         OR p.proname IN (
           'fn_model_authority_grant_app_role',
           'fn_model_authority_grant_admin_role',
           'fn_model_authority_grant_deploy_role'
         )
         OR (p.prosecdef AND p.prorettype <> 'trigger'::regtype)
       )
  LOOP
    PERFORM fn_site_pay_exec_as_owner(fn_rec.proowner, format('REVOKE ALL ON FUNCTION %s FROM PUBLIC CASCADE', fn_rec.oid::regprocedure));
    FOR g IN
      SELECT DISTINCT pr.rolname
        FROM pg_roles pr
       WHERE pr.oid IN (
               SELECT a.grantee
                 FROM pg_proc p,
                      LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
                WHERE p.oid = fn_rec.oid AND a.grantee <> 0 AND a.grantee <> fn_rec.proowner
               UNION
               SELECT a.grantor
                 FROM pg_proc p,
                      LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
                WHERE p.oid = fn_rec.oid AND a.grantor <> 0 AND a.grantor <> fn_rec.proowner
             )
    LOOP
      PERFORM fn_site_pay_exec_as_owner(fn_rec.proowner, format('REVOKE ALL ON FUNCTION %s FROM %I CASCADE', fn_rec.oid::regprocedure, g.rolname));
    END LOOP;

    IF fn_rec.is_model_mut THEN
      FOREACH v_tok IN ARRAY v_admins || v_deploys LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tok AND oid <> fn_rec.proowner) THEN
          PERFORM fn_site_pay_exec_as_owner(fn_rec.proowner, format('GRANT EXECUTE ON FUNCTION %s TO %I', fn_rec.oid::regprocedure, v_tok));
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- compat: revokes PUBLIC EXECUTE on migration-only historical leak remediation helper
REVOKE ALL ON FUNCTION fn_site_pay_remediate_historical_cutover_leaks() FROM PUBLIC;

-- compat: read-only terminal verification asserting helper integrity, per-role/per-object/per-column manifests, 0144 SECURITY DEFINER EXECUTE, and SET ROLE bounds
CREATE OR REPLACE FUNCTION fn_site_pay_assert_terminal_privileges(
  p_require_all_site_pay_objects BOOLEAN DEFAULT TRUE
) RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  v_doc JSONB := COALESCE(public.fn_site_pay_role_binding_manifest(), '{}'::jsonb);
  v_bound_app TEXT := NULLIF(COALESCE(v_doc->>'bound_runtime_app_role', ''), '');
  v_sp_writers TEXT[] := ARRAY[]::TEXT[];
  v_cb_writers TEXT[] := ARRAY[]::TEXT[];
  v_admins TEXT[] := ARRAY[]::TEXT[];
  v_deploys TEXT[] := ARRAY[]::TEXT[];
  v_tok TEXT;
  v_oid OID;
  v_owner_oid OID;
  v_fn_oid OID := to_regprocedure('public.fn_site_pay_forbid_destructive_dml()');
  v_priv_csv TEXT;
  t TEXT;
  s TEXT;
  rel RECORD;
  col RECORD;
  fn_rec RECORD;
  rl RECORD;
  eff RECORD;
  site_pay_all CONSTANT TEXT[] := ARRAY[
    'site_payment_configs', 'site_payment_applications', 'site_pay_daily_usage',
    'site_payment_orders', 'site_pay_refunds', 'site_creator_accounts',
    'creator_earning_ledger', 'site_earnings_transfers', 'creator_payout_requests',
    'site_pay_patrol_alerts'
  ];
  site_pay_mut CONSTANT TEXT[] := ARRAY[
    'site_payment_configs', 'site_payment_applications', 'site_pay_daily_usage',
    'site_payment_orders', 'site_pay_refunds', 'site_creator_accounts',
    'creator_payout_requests', 'site_pay_patrol_alerts'
  ];
  site_pay_app CONSTANT TEXT[] := ARRAY[
    'creator_earning_ledger', 'site_earnings_transfers'
  ];
  no_del_tbls CONSTANT TEXT[] := ARRAY[
    'site_pay_daily_usage', 'site_payment_orders', 'site_pay_refunds',
    'site_creator_accounts', 'creator_earning_ledger', 'site_earnings_transfers',
    'creator_payout_requests'
  ];
  site_pay_seqs CONSTANT TEXT[] := ARRAY[
    'site_payment_orders_id_seq', 'creator_earning_ledger_id_seq'
  ];
  model_ro_4 CONSTANT TEXT[] := ARRAY[
    'model_catalog', 'model_aliases', 'model_security_epoch', 'model_runtime_requirements'
  ];
  selfhost_remote_4 CONSTANT TEXT[] := ARRAY[
    'remote_agent_bindings', 'remote_agent_nodes', 'remote_agent_profiles', 'remote_model_offers'
  ];
  model_mut_fns CONSTANT TEXT[] := ARRAY[
    'public.fn_model_stage_version(text,text,text,text,integer,jsonb,integer,bigint)',
    'public.fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)',
    'public.fn_model_activate(text,bigint)',
    'public.fn_model_disable(text,bigint)',
    'public.fn_model_activate_entry(bigint,integer,bigint)',
    'public.fn_model_disable_entry(bigint,integer,bigint)',
    'public.fn_model_retire_entry(bigint,bigint)',
    'public.fn_model_drop_staged(text,bigint)',
    'public.fn_model_alias_set(text,text,bigint)',
    'public.fn_model_alias_remove(text)'
  ];
BEGIN
  IF (v_doc->>'db_name') IS DISTINCT FROM current_database() THEN
    RAISE EXCEPTION '20261210084500 terminal check fail-loud: role binding manifest db_name (%) does not match current_database (%)',
      v_doc->>'db_name', current_database();
  END IF;

  IF v_fn_oid IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc
        WHERE oid = to_regprocedure('public.fn_site_pay_provision_or_cutover_app_role(text,boolean)')
          AND prosrc LIKE '%site_pay_cutover_v4_scoped_only%'
          AND prosrc NOT LIKE '%FROM pg_tables%'
     ) THEN
    RAISE EXCEPTION '20261210084500 terminal check fail-loud: scoped site-pay cutover helper missing or overwritten by legacy wide-grant helper';
  END IF;

  SELECT COALESCE(array_agg(x), ARRAY[]::TEXT[]) INTO v_sp_writers
    FROM jsonb_array_elements_text(COALESCE(v_doc->'site_pay_writers', '[]'::jsonb)) AS x
   WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = x);
  SELECT COALESCE(array_agg(x), ARRAY[]::TEXT[]) INTO v_cb_writers
    FROM jsonb_array_elements_text(COALESCE(v_doc->'core_billing_writers', '[]'::jsonb)) AS x
   WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = x);
  SELECT COALESCE(array_agg(x), ARRAY[]::TEXT[]) INTO v_admins
    FROM jsonb_array_elements_text(COALESCE(v_doc->'model_admins', '[]'::jsonb)) AS x
   WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = x);
  SELECT COALESCE(array_agg(x), ARRAY[]::TEXT[]) INTO v_deploys
    FROM jsonb_array_elements_text(COALESCE(v_doc->'model_deploys', '[]'::jsonb)) AS x
   WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = x);

  -- 1. Verify site-pay object completeness, triggers, and positive writer DML (B2, B11)
  FOREACH t IN ARRAY site_pay_all LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NULL THEN
      IF p_require_all_site_pay_objects THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: expected site-pay table public.% is missing', t;
      END IF;
    ELSE
      FOREACH v_tok IN ARRAY v_sp_writers LOOP
        IF t = ANY (site_pay_mut) THEN
          IF NOT (
            has_table_privilege(v_tok, v_oid, 'SELECT')
            AND has_table_privilege(v_tok, v_oid, 'INSERT')
            AND has_table_privilege(v_tok, v_oid, 'UPDATE')
          ) THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: registered site-pay writer % lacks SELECT/INSERT/UPDATE on public.%', v_tok, t;
          END IF;
        ELSE
          IF NOT (
            has_table_privilege(v_tok, v_oid, 'SELECT')
            AND has_table_privilege(v_tok, v_oid, 'INSERT')
          ) THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: registered site-pay writer % lacks SELECT/INSERT on public.%', v_tok, t;
          END IF;
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  FOREACH s IN ARRAY site_pay_seqs LOOP
    v_oid := to_regclass('public.' || quote_ident(s));
    IF v_oid IS NULL THEN
      IF p_require_all_site_pay_objects THEN
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: expected site-pay sequence public.% is missing', s;
      END IF;
    ELSE
      FOREACH v_tok IN ARRAY v_sp_writers LOOP
        IF NOT (
          has_sequence_privilege(v_tok, v_oid, 'USAGE')
          AND has_sequence_privilege(v_tok, v_oid, 'SELECT')
        ) THEN
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: registered site-pay writer % lacks USAGE/SELECT on public.%', v_tok, s;
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  IF p_require_all_site_pay_objects THEN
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
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: exact BEFORE DELETE ROW trigger missing on public.%', t;
      END IF;
    END LOOP;

    FOREACH t IN ARRAY site_pay_app LOOP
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
        RAISE EXCEPTION '20261210084500 terminal check fail-loud: exact BEFORE UPDATE ROW trigger missing on public.%', t;
      END IF;
    END LOOP;
  END IF;

  -- 2. Verify bound runtime app role positive core orders/credit_ledger writability, or foreign openclaude_app zero site-pay access (B9)
  IF v_bound_app IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_bound_app) THEN
    IF to_regclass('public.orders') IS NOT NULL
       AND NOT (
         has_table_privilege(v_bound_app, 'public.orders', 'SELECT')
         AND has_table_privilege(v_bound_app, 'public.orders', 'INSERT')
         AND has_table_privilege(v_bound_app, 'public.orders', 'UPDATE')
       ) THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: % is missing required SELECT/INSERT/UPDATE on public.orders', v_bound_app;
    END IF;
    IF to_regclass('public.credit_ledger') IS NOT NULL
       AND NOT (
         has_table_privilege(v_bound_app, 'public.credit_ledger', 'SELECT')
         AND has_table_privilege(v_bound_app, 'public.credit_ledger', 'INSERT')
       ) THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: % is missing required SELECT/INSERT on public.credit_ledger', v_bound_app;
    END IF;
  END IF;

  -- 3. Verify 0144/0154 model mutation functions and internal/site-pay functions across direct, grant-option, grantor, and SET ROLE paths (B5, B6, B7)
  FOR fn_rec IN
    SELECT p.oid,
           p.oid::regprocedure::text AS sig,
           p.proowner,
           EXISTS (SELECT 1 FROM unnest(model_mut_fns) AS mf WHERE to_regprocedure(mf) = p.oid) AS is_model_mut
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND (
         p.proname LIKE 'fn_site_pay_%'
         OR EXISTS (SELECT 1 FROM unnest(model_mut_fns) AS mf WHERE to_regprocedure(mf) = p.oid)
         OR p.proname IN (
           'fn_model_authority_grant_app_role',
           'fn_model_authority_grant_admin_role',
           'fn_model_authority_grant_deploy_role'
         )
         OR (p.prosecdef AND p.prorettype <> 'trigger'::regtype)
       )
  LOOP
    IF EXISTS (
      SELECT 1
        FROM pg_proc p,
             LATERAL aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) a
       WHERE p.oid = fn_rec.oid
         AND (
           a.grantee = 0
           OR (a.grantee <> fn_rec.proowner AND (a.is_grantable OR a.grantor <> fn_rec.proowner))
         )
    ) THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: PUBLIC, grant-option, or non-owner grantor remains on function %', fn_rec.sig;
    END IF;

    FOR rl IN
      SELECT oid, rolname
        FROM pg_roles
       WHERE NOT rolsuper
         AND left(rolname, 3) <> 'pg_'
         AND oid <> fn_rec.proowner
    LOOP
      IF fn_rec.is_model_mut AND (rl.rolname = ANY (v_admins || v_deploys)) THEN
        IF NOT has_function_privilege(rl.oid, fn_rec.oid, 'EXECUTE') THEN
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: approved admin/deploy role % lost EXECUTE on %', rl.rolname, fn_rec.sig;
        END IF;
      END IF;

      FOR eff IN
        SELECT er.oid, er.rolname, er.rolsuper
          FROM pg_roles er
         WHERE pg_has_role(rl.oid, er.oid, 'MEMBER')
      LOOP
        IF eff.rolsuper OR eff.oid = fn_rec.proowner THEN
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % reaches superuser/owner % on function %', rl.rolname, eff.rolname, fn_rec.sig;
        END IF;
        IF fn_rec.is_model_mut THEN
          IF NOT (rl.rolname = ANY (v_admins || v_deploys))
             AND has_function_privilege(eff.oid, fn_rec.oid, 'EXECUTE') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds EXECUTE on 0144 model mutation function %',
              rl.rolname, eff.rolname, fn_rec.sig;
          END IF;
        ELSE
          IF has_function_privilege(eff.oid, fn_rec.oid, 'EXECUTE') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: non-owner role % (via %) holds EXECUTE on internal function %',
              rl.rolname, eff.rolname, fn_rec.sig;
          END IF;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- 4. Verify EVERY public relation, column (including per-column admin_audit), and sequence across PUBLIC, grantor, and direct + SET ROLE paths (B3, B4, B6, B7)
  FOR rel IN
    SELECT c.oid, c.relkind, c.relname, c.relowner
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
     ORDER BY c.relname
  LOOP
    IF EXISTS (
      SELECT 1
        FROM pg_class c,
             LATERAL aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a
       WHERE c.oid = rel.oid
         AND (
           a.grantee = 0
           OR (a.grantee <> rel.relowner AND (a.is_grantable OR a.grantor <> rel.relowner))
         )
    ) OR (
      rel.relkind <> 'S'
      AND EXISTS (
        SELECT 1
          FROM pg_attribute att,
               LATERAL aclexplode(att.attacl) a
         WHERE att.attrelid = rel.oid
           AND att.attnum > 0
           AND NOT att.attisdropped
           AND att.attacl IS NOT NULL
           AND (
             a.grantee = 0
             OR (a.grantee <> rel.relowner AND (a.is_grantable OR a.grantor <> rel.relowner))
           )
      )
    ) THEN
      RAISE EXCEPTION '20261210084500 terminal check fail-loud: PUBLIC, grant-option, or non-owner grantor ACL remains on public.%', rel.relname;
    END IF;

    FOR rl IN
      SELECT oid, rolname
        FROM pg_roles
       WHERE NOT rolsuper
         AND left(rolname, 3) <> 'pg_'
         AND oid <> rel.relowner
    LOOP
      FOR eff IN
        SELECT er.oid, er.rolname, er.rolsuper
          FROM pg_roles er
         WHERE pg_has_role(rl.oid, er.oid, 'MEMBER')
      LOOP
        IF eff.rolsuper
           OR eff.oid = rel.relowner
           OR pg_has_role(eff.oid, 'pg_read_all_data', 'MEMBER')
           OR pg_has_role(eff.oid, 'pg_write_all_data', 'MEMBER')
           OR pg_has_role(eff.oid, 'pg_execute_server_program', 'MEMBER') THEN
          RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) reaches owner/superuser/predefined role on public.%',
            rl.rolname, eff.rolname, rel.relname;
        END IF;

        IF rel.relkind = 'S' THEN
          IF has_sequence_privilege(eff.oid, rel.oid, 'UPDATE') THEN
            RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds sequence UPDATE on public.%',
              rl.rolname, eff.rolname, rel.relname;
          END IF;

          IF rel.relname = ANY (site_pay_seqs) THEN
            IF NOT (rl.rolname = ANY (v_sp_writers || v_deploys))
               AND has_sequence_privilege(eff.oid, rel.oid, 'USAGE,SELECT') THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds USAGE/SELECT on site-pay sequence public.%',
                rl.rolname, eff.rolname, rel.relname;
            END IF;
          ELSIF rel.relname = 'admin_audit_id_seq' THEN
            IF NOT (rl.rolname = ANY (v_admins || v_deploys) OR rl.rolname = v_bound_app)
               AND has_sequence_privilege(eff.oid, rel.oid, 'USAGE,SELECT') THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds USAGE/SELECT on admin_audit_id_seq',
                rl.rolname, eff.rolname;
            END IF;
          ELSE
            IF NOT (rl.rolname = ANY (v_deploys || v_cb_writers))
               AND has_sequence_privilege(eff.oid, rel.oid, 'USAGE,SELECT') THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds USAGE/SELECT on sequence public.%',
                rl.rolname, eff.rolname, rel.relname;
            END IF;
          END IF;
        ELSE
          -- Relations (tables, partitioned tables, views, materialized views, foreign tables)
          IF rel.relname = ANY (site_pay_all) THEN
            IF has_table_privilege(eff.oid, rel.oid, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
               OR has_any_column_privilege(eff.oid, rel.oid, 'REFERENCES')
               OR (rel.relname = ANY (site_pay_app)
                   AND (has_table_privilege(eff.oid, rel.oid, 'UPDATE') OR has_any_column_privilege(eff.oid, rel.oid, 'UPDATE'))) THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds destructive privilege on public.%',
                rl.rolname, eff.rolname, rel.relname;
            END IF;
            IF NOT (rl.rolname = ANY (v_sp_writers))
               AND (has_table_privilege(eff.oid, rel.oid, 'INSERT,UPDATE')
                    OR has_any_column_privilege(eff.oid, rel.oid, 'INSERT,UPDATE')) THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds INSERT/UPDATE on public.%',
                rl.rolname, eff.rolname, rel.relname;
            END IF;
            IF NOT (rl.rolname = ANY (v_sp_writers || v_deploys))
               AND (has_table_privilege(eff.oid, rel.oid, 'SELECT')
                    OR has_any_column_privilege(eff.oid, rel.oid, 'SELECT')) THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds SELECT on public.%',
                rl.rolname, eff.rolname, rel.relname;
            END IF;

          ELSIF rel.relname = 'schema_migrations' THEN
            IF has_table_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
               OR has_any_column_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,REFERENCES') THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds write/delete privilege on public.schema_migrations',
                rl.rolname, eff.rolname;
            END IF;
            IF NOT (rl.rolname = ANY (v_deploys) OR rl.rolname = v_bound_app)
               AND (has_table_privilege(eff.oid, rel.oid, 'SELECT')
                    OR has_any_column_privilege(eff.oid, rel.oid, 'SELECT')) THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds SELECT on public.schema_migrations',
                rl.rolname, eff.rolname;
            END IF;

          ELSIF rel.relname = 'orders' THEN
            IF has_table_privilege(eff.oid, rel.oid, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
               OR has_any_column_privilege(eff.oid, rel.oid, 'REFERENCES') THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds destructive privilege on public.orders',
                rl.rolname, eff.rolname;
            END IF;
            IF NOT (rl.rolname = ANY (v_cb_writers))
               AND (has_table_privilege(eff.oid, rel.oid, 'INSERT,UPDATE')
                    OR has_any_column_privilege(eff.oid, rel.oid, 'INSERT,UPDATE')) THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: unapproved role % (via %) holds write privilege on public.orders',
                rl.rolname, eff.rolname;
            END IF;
            IF NOT (rl.rolname = ANY (v_cb_writers || v_deploys))
               AND (has_table_privilege(eff.oid, rel.oid, 'SELECT')
                    OR has_any_column_privilege(eff.oid, rel.oid, 'SELECT')) THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds SELECT on public.orders',
                rl.rolname, eff.rolname;
            END IF;
            IF eff.oid <> rl.oid AND (rl.rolname = ANY (v_cb_writers)) AND rl.rolname IS DISTINCT FROM v_bound_app THEN
              IF (has_table_privilege(eff.oid, rel.oid, 'SELECT') AND NOT has_table_privilege(rl.oid, rel.oid, 'SELECT'))
                 OR (has_table_privilege(eff.oid, rel.oid, 'INSERT') AND NOT has_table_privilege(rl.oid, rel.oid, 'INSERT'))
                 OR (has_table_privilege(eff.oid, rel.oid, 'UPDATE') AND NOT has_table_privilege(rl.oid, rel.oid, 'UPDATE')) THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: core-billing role % gains broader table privilege on public.orders via SET ROLE %',
                  rl.rolname, eff.rolname;
              END IF;
              FOR col IN
                SELECT attnum, attname FROM pg_attribute WHERE attrelid = rel.oid AND attnum > 0 AND NOT attisdropped
              LOOP
                IF (has_column_privilege(eff.oid, rel.oid, col.attnum, 'SELECT') AND NOT has_column_privilege(rl.oid, rel.oid, col.attnum, 'SELECT'))
                   OR (has_column_privilege(eff.oid, rel.oid, col.attnum, 'INSERT') AND NOT has_column_privilege(rl.oid, rel.oid, col.attnum, 'INSERT'))
                   OR (has_column_privilege(eff.oid, rel.oid, col.attnum, 'UPDATE') AND NOT has_column_privilege(rl.oid, rel.oid, col.attnum, 'UPDATE')) THEN
                  RAISE EXCEPTION '20261210084500 terminal check fail-loud: core-billing role % gains broader column privilege on public.orders.% via SET ROLE %',
                    rl.rolname, col.attname, eff.rolname;
                END IF;
              END LOOP;
            END IF;

          ELSIF rel.relname = 'credit_ledger' THEN
            IF has_table_privilege(eff.oid, rel.oid, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
               OR has_any_column_privilege(eff.oid, rel.oid, 'UPDATE,REFERENCES') THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds UPDATE/DELETE privilege on public.credit_ledger',
                rl.rolname, eff.rolname;
            END IF;
            IF NOT (rl.rolname = ANY (v_cb_writers))
               AND (has_table_privilege(eff.oid, rel.oid, 'INSERT')
                    OR has_any_column_privilege(eff.oid, rel.oid, 'INSERT')) THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: unapproved role % (via %) holds INSERT on public.credit_ledger',
                rl.rolname, eff.rolname;
            END IF;
            IF NOT (rl.rolname = ANY (v_cb_writers || v_deploys))
               AND (has_table_privilege(eff.oid, rel.oid, 'SELECT')
                    OR has_any_column_privilege(eff.oid, rel.oid, 'SELECT')) THEN
              RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds SELECT on public.credit_ledger',
                rl.rolname, eff.rolname;
            END IF;

          ELSIF rel.relname = 'admin_audit' THEN
            IF rl.rolname = ANY (v_admins) THEN
              IF has_table_privilege(eff.oid, rel.oid, 'SELECT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % (via %) holds table-level SELECT or destructive privilege on admin_audit',
                  rl.rolname, eff.rolname;
              END IF;
              IF NOT has_table_privilege(rl.oid, rel.oid, 'INSERT')
                 OR NOT has_column_privilege(rl.oid, rel.oid, 'id', 'SELECT') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % lacks required INSERT or SELECT(id) on admin_audit',
                  rl.rolname;
              END IF;
              FOR col IN
                SELECT attnum, attname
                  FROM pg_attribute
                 WHERE attrelid = rel.oid AND attnum > 0 AND NOT attisdropped
              LOOP
                IF col.attname = 'id' THEN
                  IF has_column_privilege(eff.oid, rel.oid, col.attnum, 'UPDATE,REFERENCES') THEN
                    RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % (via %) holds UPDATE/REFERENCES on admin_audit.id',
                      rl.rolname, eff.rolname;
                  END IF;
                ELSE
                  IF has_column_privilege(eff.oid, rel.oid, col.attnum, 'SELECT,UPDATE,REFERENCES') THEN
                    RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % (via %) holds SELECT/UPDATE/REFERENCES on non-id column admin_audit.%',
                      rl.rolname, eff.rolname, col.attname;
                  END IF;
                END IF;
              END LOOP;
            ELSIF rl.rolname = ANY (v_deploys) THEN
              IF has_table_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: deploy role % (via %) holds write privilege on admin_audit',
                  rl.rolname, eff.rolname;
              END IF;
            ELSIF rl.rolname = v_bound_app THEN
              IF has_table_privilege(eff.oid, rel.oid, 'TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: bound app role % (via %) holds DDL-adjacent privilege on admin_audit',
                  rl.rolname, eff.rolname;
              END IF;
            ELSE
              IF has_table_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds privilege on admin_audit',
                  rl.rolname, eff.rolname;
              END IF;
            END IF;

          ELSIF rel.relname = 'model_authority_deploy_state' THEN
            IF rl.rolname = ANY (v_deploys) THEN
              IF has_table_privilege(eff.oid, rel.oid, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: deploy role % (via %) holds DELETE/TRUNCATE on model_authority_deploy_state',
                  rl.rolname, eff.rolname;
              END IF;
            ELSIF rl.rolname = ANY (v_admins) THEN
              IF has_table_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % (via %) holds deploy write privilege on model_authority_deploy_state',
                  rl.rolname, eff.rolname;
              END IF;
            ELSE
              IF has_table_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds privilege on model_authority_deploy_state',
                  rl.rolname, eff.rolname;
              END IF;
            END IF;

          ELSIF rel.relname = ANY (model_ro_4) THEN
            IF rel.relname = 'model_security_epoch' AND (rl.rolname = ANY (v_deploys)) THEN
              IF has_table_privilege(eff.oid, rel.oid, 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'INSERT,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: deploy role % (via %) holds out-of-manifest privilege on model_security_epoch',
                  rl.rolname, eff.rolname;
              END IF;
            ELSIF rl.rolname = ANY (v_admins || v_deploys) OR rl.rolname = v_bound_app THEN
              IF has_table_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds write privilege on 0144 restricted table %',
                  rl.rolname, eff.rolname, rel.relname;
              END IF;
            ELSE
              IF has_table_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds privilege on 0144 table %',
                  rl.rolname, eff.rolname, rel.relname;
              END IF;
            END IF;

          ELSIF rel.relname = 'model_pricing' THEN
            IF rl.rolname = ANY (v_deploys) OR rl.rolname = v_bound_app THEN
              IF has_table_privilege(eff.oid, rel.oid, 'TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds out-of-manifest privilege on model_pricing',
                  rl.rolname, eff.rolname;
              END IF;
            ELSIF rl.rolname = ANY (v_admins) THEN
              IF has_table_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: admin role % (via %) holds write privilege on model_pricing',
                  rl.rolname, eff.rolname;
              END IF;
            ELSE
              IF has_table_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds privilege on model_pricing',
                  rl.rolname, eff.rolname;
              END IF;
            END IF;

          ELSIF rel.relname = 'model_visibility_grants' THEN
            IF rl.rolname = ANY (v_deploys) OR rl.rolname = v_bound_app THEN
              IF has_table_privilege(eff.oid, rel.oid, 'TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds out-of-manifest privilege on model_visibility_grants',
                  rl.rolname, eff.rolname;
              END IF;
            ELSE
              IF has_table_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: unauthorized role % (via %) holds privilege on model_visibility_grants',
                  rl.rolname, eff.rolname;
              END IF;
            END IF;

          ELSE
            -- Ordinary public tables (including users / users.credits, remote_agent_*, etc.)
            IF rl.rolname = v_bound_app THEN
              IF has_table_privilege(eff.oid, rel.oid, 'TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: bound app role % (via %) holds out-of-manifest privilege on public.%',
                  rl.rolname, eff.rolname, rel.relname;
              END IF;
            ELSIF rl.rolname = ANY (v_deploys) THEN
              IF has_table_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: deploy role % (via %) holds write/delete privilege on public.%',
                  rl.rolname, eff.rolname, rel.relname;
              END IF;
            ELSIF rl.rolname = 'oc_v5_selfhost_catalog_admin'
                  AND (rl.rolname = ANY (v_admins))
                  AND (rel.relname = ANY (selfhost_remote_4)) THEN
              SELECT COALESCE(string_agg(a.privilege_type, ',' ORDER BY a.privilege_type), '')
                INTO v_priv_csv
                FROM pg_class c,
                     LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
               WHERE c.oid = rel.oid AND a.grantee = eff.oid;
              IF v_priv_csv NOT IN ('', 'DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: oc_v5_selfhost_catalog_admin holds partial non-manifest privileges on public.%',
                  rel.relname;
              END IF;
            ELSE
              -- Pure site_pay_writers, non-bound core_billing_writers, model_admins, and unclassified roles MUST hold ZERO privileges on ordinary public tables (including users.credits!)
              IF has_table_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                 OR has_any_column_privilege(eff.oid, rel.oid, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '20261210084500 terminal check fail-loud: role % (via %) holds unapproved privilege on public.%',
                  rl.rolname, eff.rolname, rel.relname;
              END IF;
            END IF;
          END IF;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;

-- compat: revokes PUBLIC EXECUTE on read-only terminal privilege verifier
REVOKE ALL ON FUNCTION fn_site_pay_assert_terminal_privileges(BOOLEAN) FROM PUBLIC;

SELECT fn_site_pay_remediate_historical_cutover_leaks();
SELECT fn_site_pay_tighten_runtime_privileges(NULL);
SELECT fn_site_pay_assert_terminal_privileges(FALSE);
