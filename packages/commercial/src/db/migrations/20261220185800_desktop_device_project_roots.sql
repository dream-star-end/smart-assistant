-- order-dependency: 0264_desktop_virtual_container
-- 20261220185800_desktop_device_project_roots.sql — OCV5-1484: per-device local project folder bindings
-- reported by the desktop app (POST /api/desktop/project-roots) and returned by GET /api/desktop/devices.
-- Rollback: db/rollbacks/20261220185800_desktop_device_project_roots.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- compat: metadata-only ADD COLUMN with constant DEFAULT; old binaries never select or write project_roots
ALTER TABLE desktop_devices
  ADD COLUMN IF NOT EXISTS project_roots JSONB NOT NULL DEFAULT '[]'::jsonb;
