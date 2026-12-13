-- order-dependency: 0264_desktop_virtual_container
-- 20261213193000_desktop_routing_mode.sql — OCV5-1274: per-device desktop vs cloud routing mode.
-- Safe additive DDL only: metadata-only ADD COLUMN with constant DEFAULT + NOT VALID CHECK + VALIDATE CONSTRAINT.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE desktop_devices
  ADD COLUMN IF NOT EXISTS routing_mode TEXT NOT NULL DEFAULT 'desktop';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'desktop_devices_routing_mode_check'
  ) THEN
    ALTER TABLE desktop_devices
      ADD CONSTRAINT desktop_devices_routing_mode_check
      CHECK (routing_mode IN ('desktop', 'cloud')) NOT VALID;
  END IF;
END $$;

ALTER TABLE desktop_devices VALIDATE CONSTRAINT desktop_devices_routing_mode_check;
