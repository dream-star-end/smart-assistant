-- Rollback for 20261212003000_gpt63_astra_onboard_retire_62_astra.sql.
-- Re-activates gpt-6.2-astra (+1m), restores group bindings, runtime requirements,
-- and live pointers back from gpt-6.3-astra (+1m), then disables and hides
-- gpt-6.3-astra (+1m) while preserving append-only catalog history.
BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

LOCK TABLE schema_migrations, model_catalog, model_pricing, account_group_models, model_runtime_requirements IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  rec RECORD;
  restore_visibility TEXT;
  codex_groups INTEGER;
BEGIN
  SELECT visibility INTO restore_visibility
    FROM model_pricing
   WHERE model_id = 'gpt-6.3-astra'
     AND visibility IN ('public', 'admin');
  restore_visibility := COALESCE(restore_visibility, 'public');

  -- 1. Re-activate gpt-6.2-astra and gpt-6.2-astra-1m if disabled
  FOR rec IN
    SELECT DISTINCT ON (model_id) entry_id, lock_version, model_id
      FROM model_catalog
     WHERE model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m')
       AND state = 'disabled'
       AND NOT EXISTS (
         SELECT 1 FROM model_catalog active_c
          WHERE active_c.model_id = model_catalog.model_id
            AND active_c.state = 'active'
       )
     ORDER BY model_id, entry_id DESC
  LOOP
    PERFORM fn_model_activate_entry(rec.entry_id, rec.lock_version, NULL);
  END LOOP;

  UPDATE model_pricing
     SET enabled = TRUE,
         visibility = restore_visibility,
         lock_version = lock_version + 1,
         updated_at = clock_timestamp()
   WHERE model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m')
     AND (enabled IS NOT TRUE OR visibility <> restore_visibility);

  -- 2. Restore codex account group bindings for gpt-6.2-astra
  SELECT count(DISTINCT gm.group_id) INTO codex_groups
    FROM account_group_models gm
    JOIN account_groups g ON g.id = gm.group_id
   WHERE g.provider = 'codex'
     AND gm.model_id IN ('gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra');

  IF codex_groups >= 1 THEN
    INSERT INTO account_group_models (group_id, model_id)
    SELECT DISTINCT gm.group_id, 'gpt-6.2-astra'
      FROM account_group_models gm
      JOIN account_groups g ON g.id = gm.group_id
     WHERE g.provider = 'codex'
       AND gm.model_id IN ('gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra')
    ON CONFLICT DO NOTHING;
  END IF;

  -- 3. Move default_codex_engine requirement back to gpt-6.2-astra
  DELETE FROM model_runtime_requirements
   WHERE requirement = 'default_codex_engine'
     AND model_id IS DISTINCT FROM 'gpt-6.2-astra';
  INSERT INTO model_runtime_requirements (model_id, requirement)
  VALUES ('gpt-6.2-astra', 'default_codex_engine')
  ON CONFLICT DO NOTHING;

  -- 4. Remap live sessions, route contexts, and user preferences back
  UPDATE client_sessions
     SET model_id = CASE model_id
          WHEN 'gpt-6.3-astra'    THEN 'gpt-6.2-astra'
          WHEN 'gpt-6.3-astra-1m' THEN 'gpt-6.2-astra-1m'
        END
   WHERE deleted_at IS NULL
     AND model_id IN ('gpt-6.3-astra', 'gpt-6.3-astra-1m');

  UPDATE codex_route_contexts
     SET model_id = CASE model_id
          WHEN 'gpt-6.3-astra'    THEN 'gpt-6.2-astra'
          WHEN 'gpt-6.3-astra-1m' THEN 'gpt-6.2-astra-1m'
        END
   WHERE model_id IN ('gpt-6.3-astra', 'gpt-6.3-astra-1m');

  UPDATE user_preferences
     SET prefs = jsonb_set(
           prefs,
           '{default_model}',
           to_jsonb(
             CASE prefs->>'default_model'
               WHEN 'gpt-6.3-astra'    THEN 'gpt-6.2-astra'
               WHEN 'gpt-6.3-astra-1m' THEN 'gpt-6.2-astra-1m'
             END
           ),
           true
         ),
         updated_at = clock_timestamp()
   WHERE prefs->>'default_model' IN ('gpt-6.3-astra', 'gpt-6.3-astra-1m');

  -- 5. Remove gpt-6.3-astra group bindings and disable/hide gpt-6.3-astra (+1m)
  DELETE FROM account_group_models
   WHERE model_id IN ('gpt-6.3-astra', 'gpt-6.3-astra-1m');

  FOR rec IN
    SELECT entry_id, lock_version FROM model_catalog
     WHERE state = 'active'
       AND model_id IN ('gpt-6.3-astra', 'gpt-6.3-astra-1m')
     ORDER BY model_id, entry_id
  LOOP
    PERFORM fn_model_disable_entry(rec.entry_id, rec.lock_version, NULL);
  END LOOP;

  UPDATE model_pricing
     SET enabled = FALSE,
         visibility = 'hidden',
         promo_label = NULL,
         lock_version = lock_version + 1,
         updated_at = clock_timestamp()
   WHERE model_id IN ('gpt-6.3-astra', 'gpt-6.3-astra-1m')
     AND (enabled IS TRUE OR visibility <> 'hidden');
END $$;

DELETE FROM schema_migrations WHERE version = '20261212003000_gpt63_astra_onboard_retire_62_astra';

SELECT fn_model_security_epoch_bump();

COMMIT;
