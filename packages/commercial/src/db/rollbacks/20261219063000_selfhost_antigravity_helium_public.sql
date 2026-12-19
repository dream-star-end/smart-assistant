-- OCV5-1397: revert Helium local and remote pricing visibility from public back to admin
-- on the personal selfhost database. Commercial databases are untouched; idempotent on replay.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DO $$
BEGIN
  IF current_database() <> 'openclaude_v5_selfhost' THEN RETURN; END IF;

  UPDATE model_pricing
     SET visibility   = 'admin',
         lock_version = lock_version + 1,
         updated_at   = clock_timestamp()
   WHERE model_id IN ('antigravity-gemini-helium', 'antigravity-gemini-helium-remote')
     AND visibility = 'public';
END $$;
DELETE FROM schema_migrations WHERE version = '20261219063000_selfhost_antigravity_helium_public';
COMMIT;
