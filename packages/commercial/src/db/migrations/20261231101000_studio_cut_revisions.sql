-- order-dependency: 20261218101000_studio_workflow_graph
-- app-grant-table: studio_cut_revisions
-- app-grant-table: studio_run_receipts
-- compat: additive, keep workflowTimeline as the live pointer for existing readers.
-- Rollback: db/rollbacks/20261231101000_studio_cut_revisions.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS studio_cut_revisions (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  compose_node_id UUID,
  parent_id UUID,
  restored_from UUID,
  timeline JSONB NOT NULL,
  take_ids UUID[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS studio_cut_revisions_history_idx
  ON studio_cut_revisions (project_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS studio_cut_revisions_branch_idx
  ON studio_cut_revisions (project_id, compose_node_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS studio_cut_revisions_takes_idx
  ON studio_cut_revisions USING GIN (take_ids);

CREATE TABLE IF NOT EXISTS studio_run_receipts (
  project_id UUID NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  request_key TEXT NOT NULL,
  receipt JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, operation_id)
);
