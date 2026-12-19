-- order-dependency: 20261218185127_selfhost_inert_catalog_price
-- OCV5-1390. Additive selfhost evidence; no change to the global epoch, notifications
-- or signature format. Other installations and older readers keep their strict fence.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
-- compat: selfhost only; additive scope evidence, preserves existing trigger signatures, epoch increments, ACLs and old-version writers.
DO $install$
DECLARE
  installed TEXT[];
BEGIN
  IF current_database() <> 'openclaude_v5_selfhost' THEN RETURN; END IF;
  installed := ARRAY[
    (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = 'public.fn_model_security_epoch_bump()'::regprocedure),
    (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = 'public.fn_model_catalog_after()'::regprocedure),
    (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = 'public.fn_model_pricing_security_after()'::regprocedure)
  ];
  IF installed = ARRAY['4ed98620bd800133f649f1c7229d7dd2', 'f23acb830cfe132d079946480a15ccb9', '00f325b1c051d15fca843da2f58a30dd'] THEN RETURN; END IF;
  IF installed IS DISTINCT FROM ARRAY['8470785e1b31756975f3689db2550d84', '537e5a8d127e1595c9a0a319f13b95be', 'e1dc7b0e0d80a0ccd292b81f1ed8a11d'] THEN
    RAISE EXCEPTION 'Unexpected model fencing revision; inspect before installing scoped evidence';
  END IF;

  -- One record per actual epoch advance. NULL scope is a global revocation.
  -- A transaction can coalesce many changes into ONE epoch: union all model
  -- touches, with a global change permanently dominating, in either order.
  CREATE TABLE IF NOT EXISTS public.remote_lease_epoch_scope (
    epoch BIGINT PRIMARY KEY,
    writer_xid xid8 NOT NULL,
    models TEXT[]
  );
  REVOKE ALL ON public.remote_lease_epoch_scope FROM PUBLIC;

  CREATE OR REPLACE FUNCTION public.fn_remote_lease_epoch_advance(touched TEXT[]) RETURNS BIGINT
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $advance$
DECLARE v_epoch BIGINT;
BEGIN
  IF current_setting('openclaude.epoch_bumped', true) IS NOT DISTINCT FROM '1' THEN
    SELECT epoch INTO STRICT v_epoch FROM model_security_epoch WHERE id;
    UPDATE remote_lease_epoch_scope
       SET models = CASE WHEN models IS NULL OR touched IS NULL THEN NULL
                    ELSE ARRAY(SELECT DISTINCT m FROM unnest(models || touched) m) END
     WHERE epoch = v_epoch AND writer_xid = pg_current_xact_id();
    RETURN v_epoch;
  END IF;

  UPDATE model_security_epoch SET epoch = epoch + 1, updated_at = NOW()
    WHERE id RETURNING epoch INTO STRICT v_epoch;
  INSERT INTO remote_lease_epoch_scope(epoch, writer_xid, models)
    VALUES (v_epoch, pg_current_xact_id(),
            CASE WHEN touched IS NULL THEN NULL ELSE ARRAY(SELECT DISTINCT m FROM unnest(touched) m) END);
  PERFORM set_config('openclaude.epoch_bumped', '1', true);
  PERFORM pg_notify('model_security_epoch', v_epoch::text);
  PERFORM pg_notify('model_catalog_changed', '');
  PERFORM pg_notify('pricing_changed', '');
  RETURN v_epoch;
END $advance$;
  REVOKE ALL ON FUNCTION public.fn_remote_lease_epoch_advance(TEXT[]) FROM PUBLIC;

  CREATE OR REPLACE FUNCTION public.fn_model_security_epoch_bump() RETURNS BIGINT
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $impl$
BEGIN
  RETURN fn_remote_lease_epoch_advance(NULL);
END $impl$;

  CREATE OR REPLACE FUNCTION public.fn_model_catalog_after() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $impl$
DECLARE v_sensitive BOOLEAN := FALSE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- 现行 guard 下恒为 staged(=false);保留判定形式,未来若放开出生态不至于漏 bump。
    v_sensitive := (NEW.state <> 'staged');
  ELSIF TG_OP = 'DELETE' THEN
    -- 现行 guard 下只可能删 staged 行 → 同样不是安全事件;保留 TRUE 做防御
    -- (删行是不可逆动作,宁可多一次 fence)。
    v_sensitive := TRUE;
  ELSE
    v_sensitive :=
         (NEW.state                     IS DISTINCT FROM OLD.state)
      OR (NEW.model_id                  IS DISTINCT FROM OLD.model_id)
      OR (NEW.engine                    IS DISTINCT FROM OLD.engine)
      OR (NEW.provider_id               IS DISTINCT FROM OLD.provider_id)
      OR (NEW.upstream_model_id         IS DISTINCT FROM OLD.upstream_model_id)
      OR (NEW.context_window            IS DISTINCT FROM OLD.context_window)
      OR (NEW.capability_profile        IS DISTINCT FROM OLD.capability_profile)
      OR (NEW.capability_schema_version IS DISTINCT FROM OLD.capability_schema_version);
    -- staged 行的 execution 编辑不影响任何消费侧投影 → 不 bump(state 变化仍 bump)。
    IF OLD.state = 'staged' AND NEW.state = 'staged' THEN
      v_sensitive := FALSE;
    END IF;
  END IF;

  IF v_sensitive THEN
    PERFORM fn_remote_lease_epoch_advance(
      CASE TG_OP WHEN 'INSERT' THEN ARRAY[NEW.model_id::text]
                 WHEN 'DELETE' THEN ARRAY[OLD.model_id::text]
                 ELSE ARRAY[OLD.model_id::text, NEW.model_id::text] END);
  END IF;

  IF current_setting('openclaude.pricing_route', true) IS DISTINCT FROM '1' THEN
    IF TG_OP = 'DELETE' THEN
      PERFORM fn_model_pricing_sync_enabled(OLD.model_id);
    ELSE
      PERFORM fn_model_pricing_sync_enabled(NEW.model_id);
      IF TG_OP = 'UPDATE' AND NEW.model_id IS DISTINCT FROM OLD.model_id THEN
        PERFORM fn_model_pricing_sync_enabled(OLD.model_id);
      END IF;
    END IF;
  END IF;

  RETURN NULL;
END $impl$;

  CREATE OR REPLACE FUNCTION public.fn_model_pricing_security_after() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $impl$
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
    PERFORM fn_remote_lease_epoch_advance(
      CASE TG_OP WHEN 'INSERT' THEN ARRAY[NEW.model_id::text]
                 WHEN 'DELETE' THEN ARRAY[OLD.model_id::text]
                 ELSE ARRAY[OLD.model_id::text, NEW.model_id::text] END);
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
    PERFORM fn_remote_lease_epoch_advance(
      CASE TG_OP WHEN 'INSERT' THEN ARRAY[NEW.model_id::text]
                 WHEN 'DELETE' THEN ARRAY[OLD.model_id::text]
                 ELSE ARRAY[OLD.model_id::text, NEW.model_id::text] END);
  END IF;
  RETURN NULL;
END $impl$;
END $install$;
