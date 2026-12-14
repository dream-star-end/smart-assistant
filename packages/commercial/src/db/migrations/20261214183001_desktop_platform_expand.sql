-- order-dependency: 20261213193000_desktop_routing_mode
-- OCV5-1334: retain both 0264 checks until both wider checks are validated.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

-- compat: parallel superset CHECK, no table scan; windows/sim writes still satisfy both checks.
ALTER TABLE desktop_enrollments ADD CONSTRAINT desktop_enrollments_platform_check_v2
  CHECK (platform IN ('windows', 'macos', 'sim')) NOT VALID;

-- compat: same expansion on devices; no change to defaults, identity, or existing rows.
ALTER TABLE desktop_devices ADD CONSTRAINT desktop_devices_platform_check_v2
  CHECK (platform IN ('windows', 'macos', 'sim')) NOT VALID;
