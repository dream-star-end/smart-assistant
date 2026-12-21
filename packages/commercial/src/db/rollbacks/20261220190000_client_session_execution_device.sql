-- Rollback for 20261220190000_client_session_execution_device.sql (OCV5-1484).
-- Re-release code older than 20261220190000 first. Dropping the column returns every
-- session to the cloud environment; users can re-pick the desktop device in the composer.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261220190000_client_session_execution_device') THEN
    RAISE EXCEPTION '20261220190000_client_session_execution_device is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261220190000_client_session_execution_device') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
ALTER TABLE client_sessions DROP COLUMN IF EXISTS execution_device_id;

DELETE FROM schema_migrations WHERE version = '20261220190000_client_session_execution_device';
COMMIT;
