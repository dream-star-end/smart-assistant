-- Rollback for 20261218101000_studio_workflow_graph.sql (OCV5-1378).
-- Re-release code older than 20261218101000_studio_workflow_graph first.
BEGIN;
LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261218101000_studio_workflow_graph') THEN
    RAISE EXCEPTION '20261218101000_studio_workflow_graph is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version > '20261218101000_studio_workflow_graph') THEN
    RAISE EXCEPTION 'a later migration is applied; roll that back first';
  END IF;
END $$;

DROP TABLE IF EXISTS
  studio_director_turns,
  studio_workflow_templates,
  studio_workflow_edges,
  studio_workflow_nodes;

DELETE FROM schema_migrations WHERE version = '20261218101000_studio_workflow_graph';
COMMIT;
