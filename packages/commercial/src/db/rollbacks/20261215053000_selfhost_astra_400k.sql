-- Operator rollback: preserve history, return only 400K pointers to standard Astra.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DO $$
DECLARE
  tier CONSTANT TEXT := 'gpt-6.3-astra-400k';
  base CONSTANT TEXT := 'gpt-6.3-astra';
  candidate model_catalog%ROWTYPE;
BEGIN
  IF current_database() <> 'openclaude_v5_selfhost' THEN RETURN; END IF;
  SELECT * INTO candidate FROM model_catalog
   WHERE model_id = tier AND state = 'active' AND upstream_model_id = base AND context_window = 400000
   FOR UPDATE;
  IF FOUND THEN
    IF NOT EXISTS (SELECT 1 FROM model_catalog JOIN model_pricing USING (model_id)
                    WHERE model_id = base AND state = 'active' AND enabled) THEN
      RAISE EXCEPTION 'Astra standard must be available before rolling back 400K';
    END IF;
    UPDATE client_sessions SET model_id = base WHERE model_id = tier;
    UPDATE user_preferences SET prefs = jsonb_set(prefs, '{default_model}', to_jsonb(base)),
           updated_at = clock_timestamp() WHERE prefs->>'default_model' = tier;
    PERFORM fn_model_disable_entry(candidate.entry_id, candidate.lock_version, NULL);
    UPDATE model_pricing SET enabled = FALSE, visibility = 'hidden',
           updated_at = clock_timestamp(), lock_version = lock_version + 1 WHERE model_id = tier;
  END IF;
  DELETE FROM schema_migrations WHERE version = '20261215053000_selfhost_astra_400k';
END $$;
COMMIT;
