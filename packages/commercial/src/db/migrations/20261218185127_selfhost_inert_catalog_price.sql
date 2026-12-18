-- order-dependency: 20261218172705_selfhost_antigravity_helium
-- compat: selfhost only. Same trigger signature, privileges, cache notifications
-- and active-model authorization semantics; no data or schema layout changes.
-- OCV5-1385: align the first disabled admin price with the inert staged catalog insert.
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
  IF installed = 'e1dc7b0e0d80a0ccd292b81f1ed8a11d' THEN RETURN; END IF;
  IF installed <> 'dd71343c7a89da93340795d500c22429' THEN
    RAISE EXCEPTION 'Unexpected model pricing security trigger revision';
  END IF;
  CREATE OR REPLACE FUNCTION public.fn_model_pricing_security_after() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $pricing$
BEGIN
  IF current_setting('openclaude.catalog_sync', true) IS NOT DISTINCT FROM '1' THEN
    RETURN NULL;
  END IF;

  -- An admin-only price for a never-routable staged id cannot alter any
  -- existing execution grant. Refresh both caches but do not invalidate
  -- unrelated leases. Activation is fenced by fn_model_catalog_after.
  IF TG_OP = 'INSERT' AND NEW.enabled IS FALSE AND NEW.visibility = 'admin'
     AND EXISTS (SELECT 1 FROM model_catalog
                  WHERE model_id = NEW.model_id AND state = 'staged' AND lock_version = 0)
     AND NOT EXISTS (SELECT 1 FROM model_catalog
                      WHERE model_id = NEW.model_id AND state <> 'staged')
     AND NOT EXISTS (SELECT 1 FROM model_aliases a JOIN model_catalog c ON c.entry_id = a.entry_id
                      WHERE a.alias = NEW.model_id OR c.model_id = NEW.model_id)
     AND NOT EXISTS (SELECT 1 FROM model_logical_pool_bindings
                      WHERE logical_model_id = NEW.model_id OR canonical_model_id = NEW.model_id)
     AND NOT EXISTS (SELECT 1 FROM model_visibility_grants WHERE model_id = NEW.model_id)
  THEN
    PERFORM pg_notify('model_catalog_changed', '');
    PERFORM pg_notify('pricing_changed', '');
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
