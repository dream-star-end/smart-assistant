-- order-dependency: 20261214183003_desktop_platform_switch
-- OCV5-1343: one optional personal Codex tier; no preference, session, schema
-- or existing price changes. Group lookup uses the base id (OAuth only).
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- compat: add a new staged catalog row and a matching price in one transaction; existing rows and the default model stay intact. Other databases skip this offer.
DO $$
DECLARE
  base CONSTANT TEXT := 'gpt-6.3-astra';
  tier CONSTANT TEXT := 'gpt-6.3-astra-400k';
  c model_catalog%ROWTYPE;
  p model_pricing%ROWTYPE;
  candidate model_catalog%ROWTYPE;
BEGIN
  IF current_database() <> 'openclaude_v5_selfhost' THEN RETURN; END IF;

  SELECT * INTO STRICT c FROM model_catalog
   WHERE model_id = base AND state = 'active' AND engine = 'codex'
     AND provider_id = 'codex' AND placement = 'local' FOR SHARE;
  SELECT * INTO STRICT p FROM model_pricing
   WHERE model_id = base AND enabled AND visibility IN ('admin', 'public') FOR SHARE;

  IF NOT EXISTS (
    SELECT 1 FROM account_group_models gm JOIN account_groups g ON g.id = gm.group_id
     WHERE gm.model_id = base AND g.provider = 'codex' AND g.kind = 'official_oauth' AND g.enabled
  ) THEN
    RAISE EXCEPTION 'Astra 400K requires an enabled ChatGPT OAuth route';
  END IF;

  SELECT * INTO candidate FROM model_catalog
   WHERE model_id = tier AND state <> 'retired' FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO model_catalog (model_id, engine, provider_id, placement, upstream_model_id,
                               context_window, capability_profile, capability_schema_version, state)
    VALUES (tier, c.engine, c.provider_id, c.placement, base,
            400000, c.capability_profile, c.capability_schema_version, 'staged')
    RETURNING * INTO candidate;

    INSERT INTO model_pricing (model_id, display_name, input_per_mtok, output_per_mtok,
      cache_read_per_mtok, cache_write_per_mtok, multiplier, enabled, sort_order, visibility,
      extra_system_prompt, default_effort, lock_version, min_plan_code)
    VALUES (tier, 'GPT-6.3-Astra 400K', p.input_per_mtok, p.output_per_mtok,
      p.cache_read_per_mtok, p.cache_write_per_mtok, p.multiplier, FALSE, p.sort_order, p.visibility,
      p.extra_system_prompt, p.default_effort, 0, p.min_plan_code);
  END IF;

  IF candidate.state IN ('staged', 'disabled') THEN
    PERFORM fn_model_activate_entry(candidate.entry_id, candidate.lock_version, NULL);
    UPDATE model_pricing SET enabled = TRUE, visibility = p.visibility,
           updated_at = clock_timestamp(), lock_version = lock_version + 1 WHERE model_id = tier;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM model_catalog mc JOIN model_pricing mp USING (model_id)
     WHERE mc.model_id = tier AND mc.state = 'active' AND mc.upstream_model_id = base
       AND mc.engine = c.engine AND mc.provider_id = c.provider_id AND mc.placement = c.placement
       AND mc.context_window = 400000 AND mc.capability_profile = c.capability_profile
       AND mc.capability_schema_version = c.capability_schema_version
       AND mp.enabled AND mp.visibility = p.visibility AND mp.multiplier = p.multiplier
       AND mp.min_plan_code IS NOT DISTINCT FROM p.min_plan_code
       AND mp.default_effort IS NOT DISTINCT FROM p.default_effort
       AND mp.extra_system_prompt IS NOT DISTINCT FROM p.extra_system_prompt
       AND mp.input_per_mtok = p.input_per_mtok AND mp.output_per_mtok = p.output_per_mtok
       AND mp.cache_read_per_mtok = p.cache_read_per_mtok AND mp.cache_write_per_mtok = p.cache_write_per_mtok
  ) THEN
    RAISE EXCEPTION 'Astra 400K catalog or pricing drift';
  END IF;
END $$;
