-- order-dependency: 20261207095947_agent_audit_privacy_guard_sentinels
-- compat: purely additive staged model_catalog and disabled admin-visibility model_pricing row for MiniMax-M4; pre-migration binaries ignore staged/disabled entries.
-- Official MiniMax CN API pricing (1M context): input 5.00 CNY, output 20.00 CNY, cache read 0.30 CNY per MTok.
-- Stored fen/MTok (multiplier=1): 500 / 2000 / 30 / 0.
INSERT INTO model_catalog (
  model_id, engine, provider_id, upstream_model_id, context_window,
  capability_profile, capability_schema_version, state
)
SELECT
  'MiniMax-M4',
  'ccb',
  'minimax',
  'MiniMax-M4',
  1000000,
  '{"supports_vision":true,"reasoning":{"supported":["low","medium","high","xhigh","max"],"codex_model_default":null},"ccb":{"capability_zero":true,"supports_thinking":true}}'::jsonb,
  1,
  'staged'
WHERE NOT EXISTS (
  SELECT 1 FROM model_catalog
   WHERE model_id = 'MiniMax-M4' AND state IN ('staged', 'active', 'disabled')
);

INSERT INTO model_pricing (
  model_id, display_name, input_per_mtok, output_per_mtok, cache_read_per_mtok,
  cache_write_per_mtok, multiplier, enabled, sort_order, visibility,
  extra_system_prompt, default_effort, lock_version
)
VALUES (
  'MiniMax-M4', 'MiniMax M4', 500, 2000, 30, 0, '1', FALSE,
  125, 'admin', NULL, 'high', 0
)
ON CONFLICT (model_id) DO NOTHING;
