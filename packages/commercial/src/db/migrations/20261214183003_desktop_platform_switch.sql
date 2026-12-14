-- order-dependency: 20261214183002_desktop_platform_validate
-- One transactional switch. On application rollback keep the widened checks and macOS rows.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

-- compat: read-only catalog preflight; refuse to retire either legacy check on schema drift.
DO $$
DECLARE
  expected CONSTANT text := $def$CHECK ((platform = ANY (ARRAY['windows'::text, 'macos'::text, 'sim'::text])))$def$;
BEGIN
  IF (SELECT count(*) FROM pg_constraint
       WHERE (conrelid, conname) IN (
         ('desktop_enrollments'::regclass, 'desktop_enrollments_platform_check_v2'),
         ('desktop_devices'::regclass, 'desktop_devices_platform_check_v2')
       ) AND contype = 'c' AND convalidated AND pg_get_constraintdef(oid) = expected) <> 2 THEN
    RAISE EXCEPTION 'Both validated desktop platform v2 checks are required';
  END IF;
END $$;

-- compat: only retire the superseded 0264 CHECK; the validated superset remains enforced.
ALTER TABLE desktop_enrollments DROP CONSTRAINT desktop_enrollments_platform_check;

-- compat: same metadata-only switch for devices in this transaction; no row or column changes.
ALTER TABLE desktop_devices DROP CONSTRAINT desktop_devices_platform_check;
