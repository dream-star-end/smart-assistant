-- 20261228091500_skill_usage_platform_layer.sql (OCV5-1712)
-- Widen marketplace_skill_usage_events.layer CHECK constraint to allow platform-level skills ('platform').
-- Rollback: db/rollbacks/20261228091500_skill_usage_platform_layer.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: additive CHECK widening on marketplace_skill_usage_events.layer using NOT VALID + VALIDATE; old binaries never write 'platform'
ALTER TABLE marketplace_skill_usage_events DROP CONSTRAINT IF EXISTS marketplace_skill_usage_events_layer_check;
-- compat: NOT VALID avoids full-table ACCESS EXCLUSIVE scan while enforcing allowed layers for new rows
ALTER TABLE marketplace_skill_usage_events ADD CONSTRAINT marketplace_skill_usage_events_layer_check CHECK (layer IN ('hub', 'user', 'platform')) NOT VALID;
-- compat: VALIDATE CONSTRAINT acquires SHARE UPDATE EXCLUSIVE only, does not block reads/writes
ALTER TABLE marketplace_skill_usage_events VALIDATE CONSTRAINT marketplace_skill_usage_events_layer_check;

COMMENT ON COLUMN marketplace_skill_usage_events.layer IS
  'Skill namespace layer: hub = marketplace slug (feeds catalog signals); user = user-authored skill dir name (private to the user, drives skill training only, NEVER enters marketplace aggregates); platform = platform baseline skill dir name (usage observability only, NEVER enters marketplace aggregates or user skill-training negative feedback).';
