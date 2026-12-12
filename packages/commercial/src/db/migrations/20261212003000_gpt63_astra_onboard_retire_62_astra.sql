-- order-dependency: 20261211160000_site_db_pool
-- 20261212003000_gpt63_astra_onboard_retire_62_astra.sql
--
-- Single-trunk (selfhost + commercial) onboarding of GPT-6.3 Astra
-- (`gpt-6.3-astra`, `gpt-6.3-astra-1m`) at the exact prices and reasoning
-- defaults of `gpt-6.2-astra*`, remapping live pointers, and taking
-- `gpt-6.2-astra`, `gpt-6.2-astra-1m`, and `gpt-6.2-astra-remote` offline
-- while preserving `gpt-6.2-sol*` and `gpt-6-luna*` active.
-- Rollback: db/rollbacks/20261212003000_gpt63_astra_onboard_retire_62_astra.sql
--
-- Pricing (unchanged from gpt-6.2-astra; stored in fen/MTok, multiplier=1):
--   gpt-6.3-astra    : 598 / 3598 / 60 / 0, default_effort=xhigh
--   gpt-6.3-astra-1m : 897 / 5397 / 90 / 0, default_effort=xhigh, ctx=1000000
--
-- 1M twin stays a billing-only tier (`upstream_model_id` -> `gpt-6.3-astra`)
-- and is never bound into `account_group_models`.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: serialize catalog, pricing, group bindings, and runtime requirements inside the migration transaction without schema DDL.
LOCK TABLE model_catalog, model_pricing, account_group_models, model_runtime_requirements IN SHARE ROW EXCLUSIVE MODE;

-- compat: additive onboarding of GPT-6.3 Astra (+1m) inheriting donor visibility for single-trunk (selfhost + commercial) parity, remapping live session/route/preference/requirement pointers before disabling retired GPT-6.2 Astra (+1m, +remote) rows while keeping GPT-6.2 Sol and GPT-6 Luna untouched; no schema DDL or billing rate changes.
DO $$
DECLARE
  rec RECORD;
  codex_groups INTEGER;
  astra_prompt TEXT;
  astra_plan TEXT;
  donor_visibility TEXT;
  existing_visibility TEXT;
  target_visibility TEXT;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM model_catalog c JOIN model_pricing p USING (model_id)
     WHERE c.model_id = 'gpt-6.2-astra' AND c.engine = 'codex' AND c.provider_id = 'codex'
       AND c.state IN ('staged', 'active', 'disabled') AND p.multiplier = 1
  ) THEN
    RAISE EXCEPTION '20261212003000 requires the gpt-6.2-astra catalog/pricing row as the donor';
  END IF;

  SELECT extra_system_prompt, min_plan_code, visibility
    INTO astra_prompt, astra_plan, donor_visibility
    FROM model_pricing
   WHERE model_id = 'gpt-6.2-astra';

  IF donor_visibility IN ('public', 'admin') THEN
    target_visibility := donor_visibility;
  ELSE
    SELECT visibility INTO existing_visibility
      FROM model_pricing
     WHERE model_id = 'gpt-6.3-astra'
       AND visibility IN ('public', 'admin');
    target_visibility := COALESCE(existing_visibility, 'public');
  END IF;

  -- ── 1. Onboard GPT-6.3 Astra (+1m twin) ──────────────────────────────────
  FOR rec IN
    SELECT * FROM (VALUES
      ('gpt-6.3-astra',    NULL::TEXT,      NULL::INTEGER, 'GPT-6.3-Astra', 598::BIGINT, 3598::BIGINT, 60::BIGINT, 0::BIGINT, 109, 'xhigh', astra_prompt, astra_plan),
      ('gpt-6.3-astra-1m', 'gpt-6.3-astra', 1000000,       'GPT-6.3-Astra', 897::BIGINT, 5397::BIGINT, 90::BIGINT, 0::BIGINT, 109, 'xhigh', astra_prompt, astra_plan)
    ) AS t(
      model_id, upstream_model_id, context_window, display_name,
      input_fen, output_fen, cache_read_fen, cache_write_fen,
      sort_order, default_effort, extra_prompt, min_plan
    )
  LOOP
    IF EXISTS (SELECT 1 FROM model_pricing WHERE model_id = rec.model_id)
       OR EXISTS (
         SELECT 1 FROM model_catalog
          WHERE model_id = rec.model_id AND state IN ('staged', 'active', 'disabled')
       )
    THEN
      IF EXISTS (
        SELECT 1 FROM model_catalog c JOIN model_pricing p USING (model_id)
         WHERE c.model_id = rec.model_id AND c.engine = 'codex' AND c.provider_id = 'codex'
           AND c.state = 'active'
           AND c.upstream_model_id IS NOT DISTINCT FROM rec.upstream_model_id
           AND c.context_window IS NOT DISTINCT FROM rec.context_window
           AND p.enabled IS TRUE AND p.multiplier = 1 AND p.visibility IN ('public', 'admin')
           AND p.display_name = rec.display_name AND p.default_effort = rec.default_effort
           AND p.sort_order = rec.sort_order
           AND p.input_per_mtok = rec.input_fen AND p.output_per_mtok = rec.output_fen
           AND p.cache_read_per_mtok = rec.cache_read_fen
           AND p.cache_write_per_mtok = rec.cache_write_fen
           AND p.extra_system_prompt IS NOT DISTINCT FROM rec.extra_prompt
           AND p.min_plan_code IS NOT DISTINCT FROM rec.min_plan
           AND c.capability_schema_version = 1
           AND c.capability_profile -> 'ccb' = '{"capability_zero":false,"supports_thinking":false}'::jsonb
           AND c.capability_profile -> 'reasoning' -> 'supported' = '["low","medium","high","xhigh","max"]'::jsonb
           AND c.capability_profile #>> '{reasoning,codex_model_default}' = rec.default_effort
           AND COALESCE((c.capability_profile ->> 'supports_vision')::boolean, FALSE) IS TRUE
      ) THEN
        NULL; -- idempotent replay
      ELSIF EXISTS (
        SELECT 1 FROM model_catalog c JOIN model_pricing p USING (model_id)
         WHERE c.model_id = rec.model_id AND c.engine = 'codex' AND c.provider_id = 'codex'
           AND c.state = 'disabled'
           AND NOT EXISTS (
             SELECT 1 FROM model_catalog live_c
              WHERE live_c.model_id = rec.model_id AND live_c.state IN ('staged', 'active')
           )
           AND c.upstream_model_id IS NOT DISTINCT FROM rec.upstream_model_id
           AND c.context_window IS NOT DISTINCT FROM rec.context_window
           AND p.enabled IS FALSE AND p.multiplier = 1 AND p.visibility = 'hidden'
           AND p.display_name = rec.display_name AND p.default_effort = rec.default_effort
           AND p.sort_order = rec.sort_order
           AND p.input_per_mtok = rec.input_fen AND p.output_per_mtok = rec.output_fen
           AND p.cache_read_per_mtok = rec.cache_read_fen
           AND p.cache_write_per_mtok = rec.cache_write_fen
           AND p.extra_system_prompt IS NOT DISTINCT FROM rec.extra_prompt
           AND p.min_plan_code IS NOT DISTINCT FROM rec.min_plan
           AND c.capability_schema_version = 1
           AND c.capability_profile -> 'ccb' = '{"capability_zero":false,"supports_thinking":false}'::jsonb
           AND c.capability_profile -> 'reasoning' -> 'supported' = '["low","medium","high","xhigh","max"]'::jsonb
           AND c.capability_profile #>> '{reasoning,codex_model_default}' = rec.default_effort
           AND COALESCE((c.capability_profile ->> 'supports_vision')::boolean, FALSE) IS TRUE
      ) THEN
        -- Re-applying after a prior rollback: re-activate the exact matching disabled entry.
        PERFORM fn_model_activate_entry(c.entry_id, c.lock_version, NULL)
          FROM (
            SELECT entry_id, lock_version
              FROM model_catalog
             WHERE model_id = rec.model_id AND state = 'disabled'
             ORDER BY entry_id DESC
             LIMIT 1
          ) c;
        UPDATE model_pricing
           SET enabled = TRUE,
               visibility = target_visibility,
               lock_version = lock_version + 1,
               updated_at = clock_timestamp()
         WHERE model_id = rec.model_id;
      ELSE
        RAISE EXCEPTION '20261212003000 refuses drifted % row', rec.model_id;
      END IF;
    ELSE
      INSERT INTO model_catalog (
        model_id, engine, provider_id, upstream_model_id, context_window,
        capability_profile, capability_schema_version, state
      )
      SELECT
        rec.model_id,
        'codex',
        'codex',
        rec.upstream_model_id,
        rec.context_window,
        jsonb_build_object(
          'ccb', jsonb_build_object('capability_zero', false, 'supports_thinking', false),
          'reasoning', jsonb_build_object(
            'supported', jsonb_build_array('low', 'medium', 'high', 'xhigh', 'max'),
            'codex_model_default', rec.default_effort
          ),
          'supports_vision', true
        ),
        1,
        'staged';

      INSERT INTO model_pricing (
        model_id, display_name,
        input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok,
        multiplier, enabled, sort_order, visibility, extra_system_prompt,
        default_effort, lock_version, min_plan_code
      ) VALUES (
        rec.model_id, rec.display_name,
        rec.input_fen, rec.output_fen, rec.cache_read_fen, rec.cache_write_fen,
        1, FALSE, rec.sort_order, target_visibility, rec.extra_prompt,
        rec.default_effort, 0, rec.min_plan
      );

      UPDATE model_catalog SET state = 'active'
       WHERE model_id = rec.model_id AND state = 'staged';
      IF NOT FOUND THEN
        RAISE EXCEPTION '20261212003000 failed to activate %', rec.model_id;
      END IF;
      UPDATE model_pricing
         SET enabled = TRUE, lock_version = lock_version + 1
       WHERE model_id = rec.model_id;
    END IF;
  END LOOP;

  -- ── 2. Bind standard gpt-6.3-astra into existing codex account groups ────
  SELECT count(DISTINCT gm.group_id) INTO codex_groups
    FROM account_group_models gm
    JOIN account_groups g ON g.id = gm.group_id
   WHERE g.provider = 'codex'
     AND gm.model_id IN ('gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra');

  IF codex_groups >= 1 THEN
    INSERT INTO account_group_models (group_id, model_id)
    SELECT DISTINCT gm.group_id, 'gpt-6.3-astra'
      FROM account_group_models gm
      JOIN account_groups g ON g.id = gm.group_id
     WHERE g.provider = 'codex'
       AND gm.model_id IN ('gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra')
    ON CONFLICT DO NOTHING;
  END IF;

  -- ── 3. Move default_codex_engine requirement before disabling gpt-6.2-astra
  DELETE FROM model_runtime_requirements
   WHERE requirement = 'default_codex_engine'
     AND model_id IS DISTINCT FROM 'gpt-6.3-astra';
  INSERT INTO model_runtime_requirements (model_id, requirement)
  VALUES ('gpt-6.3-astra', 'default_codex_engine')
  ON CONFLICT DO NOTHING;

  -- ── 4. Remap live sessions, route contexts, and user preferences ─────────
  UPDATE client_sessions
     SET model_id = CASE model_id
          WHEN 'gpt-6.2-astra'        THEN 'gpt-6.3-astra'
          WHEN 'gpt-6.2-astra-1m'     THEN 'gpt-6.3-astra-1m'
          WHEN 'gpt-6.2-astra-remote' THEN 'gpt-6.3-astra'
        END
   WHERE deleted_at IS NULL
     AND model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote');

  UPDATE codex_route_contexts
     SET model_id = CASE model_id
          WHEN 'gpt-6.2-astra'        THEN 'gpt-6.3-astra'
          WHEN 'gpt-6.2-astra-1m'     THEN 'gpt-6.3-astra-1m'
          WHEN 'gpt-6.2-astra-remote' THEN 'gpt-6.3-astra'
        END
   WHERE model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote');

  UPDATE user_preferences
     SET prefs = jsonb_set(
           prefs,
           '{default_model}',
           to_jsonb(
             CASE prefs->>'default_model'
               WHEN 'gpt-6.2-astra'        THEN 'gpt-6.3-astra'
               WHEN 'gpt-6.2-astra-1m'     THEN 'gpt-6.3-astra-1m'
               WHEN 'gpt-6.2-astra-remote' THEN 'gpt-6.3-astra'
             END
           ),
           true
         ),
         updated_at = clock_timestamp()
   WHERE prefs->>'default_model' IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote');

  -- ── 5. Disable retired remote-pool offer/rows for gpt-6.2-astra-remote ───
  IF to_regclass('public.remote_model_offers') IS NOT NULL THEN
    UPDATE remote_model_offers
       SET enabled = FALSE,
           updated_at = clock_timestamp()
     WHERE canonical_model_id = 'gpt-6.2-astra-remote'
       AND enabled IS TRUE;
  END IF;

  FOR rec IN
    SELECT entry_id, lock_version FROM model_catalog
     WHERE state = 'active'
       AND model_id = 'gpt-6.2-astra-remote'
     ORDER BY entry_id
  LOOP
    PERFORM fn_model_disable_entry(rec.entry_id, rec.lock_version, NULL);
  END LOOP;

  UPDATE model_catalog
     SET pool_auto_disabled = FALSE
   WHERE state <> 'retired'
     AND pool_auto_disabled IS TRUE
     AND model_id = 'gpt-6.2-astra-remote';

  UPDATE model_pricing
     SET enabled = FALSE, visibility = 'hidden', promo_label = NULL,
         lock_version = lock_version + 1, updated_at = clock_timestamp()
   WHERE model_id = 'gpt-6.2-astra-remote'
     AND (enabled IS TRUE OR visibility <> 'hidden');

  -- ── 6. Remove retired group bindings & disable local gpt-6.2-astra rows ──
  DELETE FROM account_group_models
   WHERE model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m');

  FOR rec IN
    SELECT entry_id, lock_version FROM model_catalog
     WHERE state = 'active'
       AND model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m')
     ORDER BY model_id, entry_id
  LOOP
    PERFORM fn_model_disable_entry(rec.entry_id, rec.lock_version, NULL);
  END LOOP;

  UPDATE model_catalog
     SET pool_auto_disabled = FALSE
   WHERE state <> 'retired'
     AND pool_auto_disabled IS TRUE
     AND model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m');

  UPDATE model_pricing
     SET enabled = FALSE, visibility = 'hidden', promo_label = NULL,
         lock_version = lock_version + 1, updated_at = clock_timestamp()
   WHERE model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m')
     AND (enabled IS TRUE OR visibility <> 'hidden');

  -- ── 7. Postconditions ────────────────────────────────────────────────────
  IF (SELECT count(*) FROM model_catalog c JOIN model_pricing p USING (model_id)
       WHERE c.model_id IN ('gpt-6.3-astra', 'gpt-6.3-astra-1m')
         AND c.state = 'active' AND p.enabled IS TRUE AND p.visibility IN ('public', 'admin')
         AND (
           (c.model_id = 'gpt-6.3-astra'    AND p.default_effort = 'xhigh' AND p.input_per_mtok = 598 AND p.output_per_mtok = 3598 AND p.cache_read_per_mtok = 60 AND p.cache_write_per_mtok = 0)
           OR (c.model_id = 'gpt-6.3-astra-1m' AND p.default_effort = 'xhigh' AND p.input_per_mtok = 897 AND p.output_per_mtok = 5397 AND p.cache_read_per_mtok = 90 AND p.cache_write_per_mtok = 0)
         )) <> 2 THEN
    RAISE EXCEPTION '20261212003000 expected 2 active GPT-6.3 Astra rows with exact pricing';
  END IF;

  IF EXISTS (
       SELECT 1 FROM model_catalog
        WHERE state = 'active'
          AND model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote')
     )
     OR EXISTS (
       SELECT 1 FROM model_pricing
        WHERE model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote')
          AND (enabled OR visibility <> 'hidden')
     )
     OR EXISTS (
       SELECT 1 FROM client_sessions
        WHERE deleted_at IS NULL
          AND model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote')
     )
     OR EXISTS (
       SELECT 1 FROM codex_route_contexts
        WHERE model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote')
     )
     OR EXISTS (
       SELECT 1 FROM user_preferences
        WHERE prefs->>'default_model' IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote')
     )
     OR EXISTS (
       SELECT 1 FROM account_group_models
        WHERE model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.3-astra-1m')
     )
     OR (SELECT count(*) FROM account_group_models WHERE model_id = 'gpt-6.3-astra') <> codex_groups
     OR NOT EXISTS (
       SELECT 1 FROM model_runtime_requirements
        WHERE model_id = 'gpt-6.3-astra' AND requirement = 'default_codex_engine'
     )
     OR EXISTS (
       SELECT 1 FROM model_runtime_requirements
        WHERE requirement = 'default_codex_engine' AND model_id <> 'gpt-6.3-astra'
     )
     OR EXISTS (
       SELECT 1 FROM model_catalog
        WHERE model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote')
          AND state <> 'retired'
          AND pool_auto_disabled IS TRUE
     )
     OR (
       to_regclass('public.remote_model_offers') IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM remote_model_offers
          WHERE canonical_model_id = 'gpt-6.2-astra-remote'
            AND enabled IS TRUE
       )
     )
  THEN
    RAISE EXCEPTION '20261212003000 GPT-6.3 Astra onboard / GPT-6.2 Astra retirement postcondition failed';
  END IF;
END $$;

-- compat: bump model_security_epoch so running masters/egress invalidate cached catalog snapshots.
SELECT fn_model_security_epoch_bump();
