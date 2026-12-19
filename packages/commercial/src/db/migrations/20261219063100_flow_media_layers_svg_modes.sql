-- 20261219063100_flow_media_layers_svg_modes.sql (OCV5-1398)
-- Widen flow_media_jobs.mode CHECK constraint to allow Nano Banana 3 native RGBA layer
-- decomposition ('layers') and layered SVG export ('svg').
-- Rollback: db/rollbacks/20261219063100_flow_media_layers_svg_modes.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: additive CHECK widening on flow_media_jobs.mode using NOT VALID + VALIDATE; old binaries never write 'layers' or 'svg'
ALTER TABLE flow_media_jobs DROP CONSTRAINT IF EXISTS flow_media_jobs_mode_check;
-- compat: NOT VALID avoids full-table ACCESS EXCLUSIVE scan while enforcing allowed modes for new rows
ALTER TABLE flow_media_jobs ADD CONSTRAINT flow_media_jobs_mode_check CHECK (
  mode IS NULL OR mode IN ('t2i', 'i2i', 'layers', 'svg', 't2v', 'i2v', 'r2v')
) NOT VALID;
-- compat: VALIDATE CONSTRAINT acquires SHARE UPDATE EXCLUSIVE only, does not block reads/writes
ALTER TABLE flow_media_jobs VALIDATE CONSTRAINT flow_media_jobs_mode_check;
