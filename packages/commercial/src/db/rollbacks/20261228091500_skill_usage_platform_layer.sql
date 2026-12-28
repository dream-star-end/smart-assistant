-- Rollback for 20261228091500_skill_usage_platform_layer.sql (OCV5-1712).
-- Refuses if any 'platform' skill usage events exist so historical rows are never orphaned.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE marketplace_skill_usage_events IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261228091500_skill_usage_platform_layer') THEN
    RAISE EXCEPTION '20261228091500_skill_usage_platform_layer is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261228091500_skill_usage_platform_layer') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM marketplace_skill_usage_events WHERE layer = 'platform') THEN
    RAISE EXCEPTION 'retained platform skill usage events prevent rollback';
  END IF;
END $$;

ALTER TABLE marketplace_skill_usage_events DROP CONSTRAINT IF EXISTS marketplace_skill_usage_events_layer_check;
ALTER TABLE marketplace_skill_usage_events ADD CONSTRAINT marketplace_skill_usage_events_layer_check CHECK (layer IN ('hub', 'user'));

COMMENT ON COLUMN marketplace_skill_usage_events.layer IS
  'Skill namespace layer: hub = marketplace slug (feeds catalog signals); user = user-authored skill dir name (private to the user, drives skill training only, NEVER enters marketplace aggregates).';

DELETE FROM schema_migrations WHERE version = '20261228091500_skill_usage_platform_layer';
COMMIT;
