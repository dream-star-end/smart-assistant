-- Rollback for 20261230125500_remote_node_macos_support.sql.
-- Re-release code older than 20261230125500 first.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261230125500_remote_node_macos_support') THEN
    RAISE EXCEPTION '20261230125500_remote_node_macos_support is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261230125500_remote_node_macos_support') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE remote_agent_nodes DROP CONSTRAINT IF EXISTS remote_agent_nodes_node_os_check;
ALTER TABLE remote_agent_nodes
  DROP COLUMN IF EXISTS python_path,
  DROP COLUMN IF EXISTS home_dir,
  DROP COLUMN IF EXISTS node_os;

DELETE FROM schema_migrations WHERE version = '20261230125500_remote_node_macos_support';
COMMIT;
