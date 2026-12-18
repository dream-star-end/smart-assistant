-- Restore the exact 0246 policy without rewinding any issued security epoch.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DO $install$
DECLARE
  installed TEXT;
BEGIN
  IF current_database() <> 'openclaude_v5_selfhost' THEN RETURN; END IF;
  -- Do not overwrite a different or newer version of the authorization trigger.
  SELECT md5(prosrc) INTO STRICT installed FROM pg_catalog.pg_proc
   WHERE oid = 'public.fn_model_pricing_security_after()'::regprocedure;
  IF installed = 'dd71343c7a89da93340795d500c22429' THEN RETURN; END IF;
  IF installed <> 'e1dc7b0e0d80a0ccd292b81f1ed8a11d' THEN
    RAISE EXCEPTION 'Unexpected model pricing security trigger revision';
  END IF;
  CREATE OR REPLACE FUNCTION public.fn_model_pricing_security_after() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $pricing$
BEGIN
  IF current_setting('openclaude.catalog_sync', true) IS NOT DISTINCT FROM '1' THEN
    RETURN NULL;
  END IF;

  IF TG_OP IN ('INSERT', 'DELETE') THEN
    PERFORM fn_model_security_epoch_bump();
    RETURN NULL;
  END IF;

  IF NEW.input_per_mtok       IS DISTINCT FROM OLD.input_per_mtok
  OR NEW.output_per_mtok      IS DISTINCT FROM OLD.output_per_mtok
  OR NEW.cache_read_per_mtok  IS DISTINCT FROM OLD.cache_read_per_mtok
  OR NEW.cache_write_per_mtok IS DISTINCT FROM OLD.cache_write_per_mtok
  OR NEW.multiplier           IS DISTINCT FROM OLD.multiplier
  OR NEW.visibility           IS DISTINCT FROM OLD.visibility
  OR NEW.default_effort       IS DISTINCT FROM OLD.default_effort
  OR NEW.min_plan_code        IS DISTINCT FROM OLD.min_plan_code THEN
    PERFORM fn_model_security_epoch_bump();
  END IF;
  RETURN NULL;
END $pricing$;
END $install$;
DELETE FROM schema_migrations WHERE version = '20261218185127_selfhost_inert_catalog_price';
COMMIT;
