-- order-dependency: 20261218172705_selfhost_antigravity_helium
-- compat: selfhost only; promotes Helium local and remote pricing visibility from admin to
-- public. Commercial databases and non-Helium rows are untouched; idempotent on replay.
-- OCV5-1397: expose antigravity-gemini-helium and antigravity-gemini-helium-remote to
-- all personal selfhost users while preserving any operator 'hidden' override.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

DO $$
BEGIN
  IF current_database() <> 'openclaude_v5_selfhost' THEN RETURN; END IF;

  UPDATE model_pricing
     SET visibility   = 'public',
         lock_version = lock_version + 1,
         updated_at   = clock_timestamp()
   WHERE model_id IN ('antigravity-gemini-helium', 'antigravity-gemini-helium-remote')
     AND visibility = 'admin';
END $$;
