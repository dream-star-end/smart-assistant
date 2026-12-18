-- order-dependency: 0344_commercial_antigravity_gemini_4_neon
-- compat: optional selfhost-only staged descriptor and disabled price. Older clients
-- do not see Helium; existing routes, pricing, defaults and bindings are untouched.
-- OCV5-1385: expose only after the CLI/relay mapping is deployed. Publish the
-- remote twin through remote-pool/offers against a verified profile, never by SQL.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

DO $$
DECLARE
  target CONSTANT TEXT := 'antigravity-gemini-helium';
  base_price model_pricing%ROWTYPE;
BEGIN
  IF current_database() <> 'openclaude_v5_selfhost' THEN RETURN; END IF;

  -- Never undo an operator decision (retirement, disablement or overrides).
  IF EXISTS (SELECT 1 FROM model_catalog WHERE model_id = target)
     OR EXISTS (SELECT 1 FROM model_pricing WHERE model_id = target) THEN
    RETURN;
  END IF;

  -- Same internal units as the personal Neon route, not a vendor price quote.
  SELECT * INTO STRICT base_price FROM model_pricing
    WHERE model_id = 'antigravity-gemini-4-neon' FOR SHARE;

  INSERT INTO model_catalog(model_id, engine, provider_id, upstream_model_id, placement,
                            context_window, capability_profile, capability_schema_version, state)
  VALUES (target, 'antigravity', 'antigravity', 'gemini-helium-high', 'local', 1048576,
    '{"supports_vision":true,"reasoning":{"supported":["low","medium","high","xhigh"],"codex_model_default":null},"ccb":{"capability_zero":false,"supports_thinking":false}}'::jsonb,
    1, 'staged');

  INSERT INTO model_pricing(model_id, display_name, input_per_mtok, output_per_mtok,
    cache_read_per_mtok, cache_write_per_mtok, multiplier, enabled, sort_order, visibility,
    default_effort, lock_version, min_plan_code)
  VALUES (target, 'Gemini Helium (Antigravity)', base_price.input_per_mtok,
    base_price.output_per_mtok, base_price.cache_read_per_mtok, base_price.cache_write_per_mtok,
    base_price.multiplier, FALSE, base_price.sort_order + 1, 'admin', 'high', 0,
    base_price.min_plan_code);
END $$;
