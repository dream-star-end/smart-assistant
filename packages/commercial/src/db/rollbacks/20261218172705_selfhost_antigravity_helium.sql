-- OCV5-1385: preserve all history and keep the personal-only descriptor inert.
-- First unpublish any separately commissioned Helium remote offers via the admin API.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DO $$
DECLARE
  candidate model_catalog%ROWTYPE;
BEGIN
  IF current_database() <> 'openclaude_v5_selfhost' THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM remote_model_offers
             WHERE canonical_model_id = 'antigravity-gemini-helium-remote' AND enabled) THEN
    RAISE EXCEPTION 'Unpublish the Helium remote offer before rolling back the local route';
  END IF;
  SELECT * INTO candidate FROM model_catalog
    WHERE model_id = 'antigravity-gemini-helium' AND state = 'active'
      AND placement = 'local' AND engine = 'antigravity' AND upstream_model_id = 'gemini-helium-high'
    FOR UPDATE;
  IF FOUND THEN
    PERFORM fn_model_disable_entry(candidate.entry_id, candidate.lock_version, NULL);
  END IF;
END $$;
DELETE FROM schema_migrations WHERE version = '20261218172705_selfhost_antigravity_helium';
COMMIT;
