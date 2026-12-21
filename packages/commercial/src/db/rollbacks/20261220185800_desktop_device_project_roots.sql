-- Rollback for 20261220185800_desktop_device_project_roots.sql (OCV5-1484).
-- Desktop apps re-report their project folder bindings, so dropping the column loses no source of truth.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261220185800_desktop_device_project_roots') THEN
    RAISE EXCEPTION '20261220185800_desktop_device_project_roots is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261220185800_desktop_device_project_roots') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

ALTER TABLE desktop_devices DROP COLUMN IF EXISTS project_roots;

DELETE FROM schema_migrations WHERE version = '20261220185800_desktop_device_project_roots';
COMMIT;
