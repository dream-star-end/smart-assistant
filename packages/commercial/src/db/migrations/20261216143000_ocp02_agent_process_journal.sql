-- app-grant-table: ocp_agent_processes
-- app-grant-table: ocp_step_journal
-- app-grant-table: ocp_effect_intents
-- OCP-02 expand only: old binaries ignore these tables, including on rollback.

-- compat: All constraints and indexes are local to new OCP tables.
CREATE TABLE IF NOT EXISTS ocp_agent_processes (
  process_id TEXT PRIMARY KEY,
  root_task_id UUID NOT NULL,
  parent_process_id TEXT REFERENCES ocp_agent_processes(process_id),
  deadline_at TIMESTAMPTZ,
  state TEXT NOT NULL CHECK (state IN (
    'CREATED', 'RUNNING', 'SUSPENDED', 'WAITING_HUMAN', 'COMPLETED', 'FAILED', 'CANCELLED'
  )),
  lease_epoch BIGINT NOT NULL CHECK (lease_epoch > 0),
  step_seq BIGINT NOT NULL CHECK (step_seq >= 0),
  event_seq BIGINT NOT NULL CHECK (event_seq >= 0)
);

CREATE INDEX IF NOT EXISTS ocp_agent_processes_parent_idx
  ON ocp_agent_processes (parent_process_id);

-- compat: No existing process data or journal is rewritten.
CREATE TABLE IF NOT EXISTS ocp_step_journal (
  process_id TEXT NOT NULL REFERENCES ocp_agent_processes(process_id),
  root_task_id UUID NOT NULL,
  step_seq BIGINT NOT NULL,
  event_seq BIGINT NOT NULL,
  lease_epoch BIGINT NOT NULL,
  state TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (process_id, step_seq),
  UNIQUE (process_id, event_seq)
);

-- compat: A logical effect belongs to one durable step, independent of delivery attempts.
CREATE TABLE IF NOT EXISTS ocp_effect_intents (
  effect_id UUID PRIMARY KEY,
  process_id TEXT NOT NULL,
  root_task_id UUID NOT NULL,
  step_seq BIGINT NOT NULL,
  lease_epoch BIGINT NOT NULL,
  capability_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('INTENT', 'COMMITTED', 'FAILED', 'UNKNOWN')),
  FOREIGN KEY (process_id, step_seq) REFERENCES ocp_step_journal(process_id, step_seq)
);

CREATE INDEX IF NOT EXISTS ocp_effect_intents_pending_idx
  ON ocp_effect_intents (process_id) WHERE status = 'INTENT';
