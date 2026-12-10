-- 20261210190000_pi_engine.sql: Official Pi Coding Agent CLI engine (`engine = 'pi'`).
--
-- compat: purely additive engine CHECK widening (NOT VALID + VALIDATE) plus staged
-- model_catalog rows and disabled admin-visibility model_pricing rows for the initial
-- 4 Pi Gemini models; pre-migration binaries ignore staged/disabled entries.
-- Rollback: db/rollbacks/20261210190000_pi_engine.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE model_catalog DROP CONSTRAINT IF EXISTS model_catalog_engine_check;
ALTER TABLE model_catalog
  ADD CONSTRAINT model_catalog_engine_check
  CHECK (engine IN ('ccb','codex','grok','cursor','zcode','antigravity','pi')) NOT VALID;
ALTER TABLE model_catalog VALIDATE CONSTRAINT model_catalog_engine_check;

INSERT INTO model_catalog (
  model_id, engine, provider_id, upstream_model_id, context_window,
  capability_profile, capability_schema_version, state
)
SELECT
  v.model_id, 'pi', 'pi', v.upstream_model_id, 1048576,
  v.capability_profile, 1, 'staged'
FROM (VALUES
  (
    'pi-gemini-4-neon',
    'gemini-4-neon',
    '{"supports_vision":true,"reasoning":{"supported":["low","medium","high","xhigh"],"codex_model_default":null},"ccb":{"capability_zero":false,"supports_thinking":false}}'::jsonb
  ),
  (
    'pi-gemini-4-carbon',
    'gemini-4-carbon',
    '{"supports_vision":true,"reasoning":{"supported":["low","medium","high"],"codex_model_default":null},"ccb":{"capability_zero":false,"supports_thinking":false}}'::jsonb
  ),
  (
    'pi-gemini-4-hydrogen',
    'gemini-4-hydrogen',
    '{"supports_vision":true,"reasoning":{"supported":["low","medium","high","xhigh"],"codex_model_default":null},"ccb":{"capability_zero":false,"supports_thinking":false}}'::jsonb
  ),
  (
    'pi-gemini-3.5-flash-lite',
    'gemini-3.5-flash-lite',
    '{"supports_vision":true,"reasoning":{"supported":["low","medium","high"],"codex_model_default":null},"ccb":{"capability_zero":false,"supports_thinking":false}}'::jsonb
  )
) AS v(model_id, upstream_model_id, capability_profile)
WHERE NOT EXISTS (
  SELECT 1 FROM model_catalog c
   WHERE c.model_id = v.model_id AND c.state IN ('staged', 'active', 'disabled')
);

INSERT INTO model_pricing (
  model_id, display_name,
  input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok,
  multiplier, enabled, sort_order, visibility, extra_system_prompt, default_effort, lock_version
) VALUES
  (
    'pi-gemini-4-neon', 'Gemini 4 Neon (Pi)',
    0, 0, 0, 0, '1', FALSE,
    (SELECT COALESCE(MAX(sort_order), 100) + 1 FROM model_pricing),
    'admin', NULL, 'high', 0
  ),
  (
    'pi-gemini-4-carbon', 'Gemini 4 Carbon (Pi)',
    0, 0, 0, 0, '1', FALSE,
    (SELECT COALESCE(MAX(sort_order), 100) + 2 FROM model_pricing),
    'admin', NULL, 'high', 0
  ),
  (
    'pi-gemini-4-hydrogen', 'Gemini 4 Hydrogen (Pi)',
    0, 0, 0, 0, '1', FALSE,
    (SELECT COALESCE(MAX(sort_order), 100) + 3 FROM model_pricing),
    'admin', NULL, 'medium', 0
  ),
  (
    'pi-gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite (Pi)',
    0, 0, 0, 0, '1', FALSE,
    (SELECT COALESCE(MAX(sort_order), 100) + 4 FROM model_pricing),
    'admin', NULL, 'medium', 0
  )
ON CONFLICT (model_id) DO NOTHING;
