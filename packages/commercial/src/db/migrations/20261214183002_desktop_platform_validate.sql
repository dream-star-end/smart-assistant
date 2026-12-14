-- order-dependency: 20261214183001_desktop_platform_expand
-- Separate transaction: do not retain the metadata locks from expansion during the scans.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

-- compat: online validation permits concurrent reads and writes under the original CHECK.
ALTER TABLE desktop_enrollments VALIDATE CONSTRAINT desktop_enrollments_platform_check_v2;

-- compat: online validation permits concurrent reads and writes under the original CHECK.
ALTER TABLE desktop_devices VALIDATE CONSTRAINT desktop_devices_platform_check_v2;
