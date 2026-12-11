-- Rollback for 20261211120100_session_shares.sql.
-- Re-release code older than 20261211120100_session_shares first.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261211120100_session_shares') THEN
    RAISE EXCEPTION '20261211120100_session_shares is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261211120100_session_shares') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

DROP TABLE IF EXISTS session_shares;

DELETE FROM schema_migrations WHERE version = '20261211120100_session_shares';
COMMIT;
