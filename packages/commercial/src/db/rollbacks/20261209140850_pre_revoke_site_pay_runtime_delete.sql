-- Rollback for 20261209140850_pre_revoke_site_pay_runtime_delete.sql (OCV5-1172/OCV5-1183/OCV5-1185).
-- Prerequisite: roll back 20261209140860..20261210041500 site-pay migrations first.
-- Deliberately never re-grants DELETE/UPDATE/TRUNCATE on any table; restores 0144
-- fn_model_authority_grant_app_role body and removes helper functions & version marker.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261209140850_pre_revoke_site_pay_runtime_delete') THEN
    RAISE EXCEPTION '20261209140850_pre_revoke_site_pay_runtime_delete is not applied';
  END IF;
  IF EXISTS (
    SELECT 1 FROM schema_migrations
     WHERE version > '20261209140850_pre_revoke_site_pay_runtime_delete'
       AND (version LIKE '%site_pay%' OR version LIKE '%site_earnings%' OR version LIKE '2026120915000%')
  ) THEN
    RAISE EXCEPTION 'a later site-pay migration is applied; roll that back first';
  END IF;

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
    END $fn$;
    REVOKE ALL ON FUNCTION fn_model_authority_grant_app_role(TEXT) FROM PUBLIC;
  END IF;
END $$;

DROP FUNCTION IF EXISTS fn_site_pay_provision_or_cutover_app_role(TEXT, BOOLEAN);
DROP FUNCTION IF EXISTS fn_site_pay_tighten_runtime_privileges(TEXT);

DELETE FROM schema_migrations WHERE version = '20261209140850_pre_revoke_site_pay_runtime_delete';
COMMIT;
