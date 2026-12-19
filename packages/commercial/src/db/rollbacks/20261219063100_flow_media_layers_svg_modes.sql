-- Rollback for 20261219063100_flow_media_layers_svg_modes.sql (OCV5-1398).
-- Refuses if any 'layers' or 'svg' jobs exist so historical rows are never orphaned.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE flow_media_jobs IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261219063100_flow_media_layers_svg_modes') THEN
    RAISE EXCEPTION '20261219063100_flow_media_layers_svg_modes is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261219063100_flow_media_layers_svg_modes') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
  IF EXISTS (SELECT 1 FROM flow_media_jobs WHERE mode IN ('layers', 'svg')) THEN
    RAISE EXCEPTION 'retained layers/svg Flow jobs prevent rollback';
  END IF;
END $$;

ALTER TABLE flow_media_jobs DROP CONSTRAINT IF EXISTS flow_media_jobs_mode_check;
ALTER TABLE flow_media_jobs ADD CONSTRAINT flow_media_jobs_mode_check CHECK (
  mode IS NULL OR mode IN ('t2i', 'i2i', 't2v', 'i2v', 'r2v')
);

DELETE FROM schema_migrations WHERE version = '20261219063100_flow_media_layers_svg_modes';
COMMIT;
