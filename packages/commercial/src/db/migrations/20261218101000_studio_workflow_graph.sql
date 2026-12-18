-- order-dependency: 20261216143000_ocp02_agent_process_journal
-- app-grant-table: studio_workflow_nodes
-- app-grant-table: studio_workflow_edges
-- app-grant-table: studio_workflow_templates
-- app-grant-table: studio_director_turns
-- 20261218101000_studio_workflow_graph.sql (OCV5-1378)
-- Media Studio DAG workflow graph tables, reusable workflow templates, and live director turns.
-- Pure expand-only additive migration: old binaries ignore these tables, including on rollback.
-- Rollback: db/rollbacks/20261218101000_studio_workflow_graph.sql.

-- compat: additive tables only; zero modifications to existing studio tables
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS studio_workflow_nodes (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN (
    'source_prompt','source_asset','source_music',
    'gen_image','gen_video','gen_tts','gen_music','gen_sfx',
    'proc_upscale','proc_stt','qa_inspect','compare_select','compose_cut'
  )),
  label TEXT NOT NULL DEFAULT '' CHECK (length(label) <= 120),
  pos_x DOUBLE PRECISION NOT NULL DEFAULT 0,
  pos_y DOUBLE PRECISION NOT NULL DEFAULT 0,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN (
    'idle','queued','running','succeeded','failed','canceled'
  )),
  stale BOOLEAN NOT NULL DEFAULT FALSE,
  active_take_id UUID,
  output_data JSONB,
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 500),
  progress INT NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  progress_label TEXT NOT NULL DEFAULT '' CHECK (length(progress_label) <= 160),
  group_id TEXT CHECK (group_id IS NULL OR length(group_id) <= 64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS studio_workflow_nodes_project_idx
  ON studio_workflow_nodes (project_id, created_at);

CREATE TABLE IF NOT EXISTS studio_workflow_edges (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  source_node_id UUID NOT NULL REFERENCES studio_workflow_nodes(id) ON DELETE CASCADE,
  source_port TEXT NOT NULL CHECK (length(source_port) BETWEEN 1 AND 32),
  target_node_id UUID NOT NULL REFERENCES studio_workflow_nodes(id) ON DELETE CASCADE,
  target_port TEXT NOT NULL CHECK (length(target_port) BETWEEN 1 AND 32),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (source_node_id <> target_node_id),
  UNIQUE (project_id, source_node_id, source_port, target_node_id, target_port)
);

CREATE INDEX IF NOT EXISTS studio_workflow_edges_project_idx
  ON studio_workflow_edges (project_id);

CREATE TABLE IF NOT EXISTS studio_workflow_templates (
  id UUID PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  category TEXT NOT NULL DEFAULT 'custom' CHECK (length(category) <= 40),
  graph JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS studio_workflow_templates_user_idx
  ON studio_workflow_templates (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS studio_director_turns (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  text TEXT NOT NULL DEFAULT '' CHECK (length(text) <= 24000),
  references_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('streaming','done','failed','canceled')),
  model TEXT NOT NULL DEFAULT '' CHECK (length(model) <= 80),
  cost_credits BIGINT NOT NULL DEFAULT 0 CHECK (cost_credits >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS studio_director_turns_project_idx
  ON studio_director_turns (project_id, created_at);
