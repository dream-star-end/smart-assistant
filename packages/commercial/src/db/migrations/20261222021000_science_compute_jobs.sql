-- order-dependency: 0001_init_users_auth
-- app-grant-table: science_compute_jobs
-- OCV5-1532. Expand only. New queue and indexes; old binaries ignore them
-- both during rollout and after rollback. Never rewind jobs on rollback.
-- The FK to users needs only a bounded metadata lock on the existing parent.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- compat: Only this new queue and its indexes are created; existing applications continue unchanged.
CREATE TABLE science_compute_jobs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  runtime_channel  TEXT NOT NULL CHECK (runtime_channel IN ('v3','v5')),
  request_id       TEXT NOT NULL,
  session_key      TEXT,
  parent_id        UUID, -- provenance; the source can expire independently
  spec             JSONB NOT NULL,
  status           TEXT NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued','running','completed','failed','cancelled','timed_out')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  admitted_at      TIMESTAMPTZ,
  launch_requested_at TIMESTAMPTZ, -- write-once handoff, not an execution timestamp
  started_at       TIMESTAMPTZ, -- real sandbox start, never queue/lease time
  finished_at      TIMESTAMPTZ,
  removed_at       TIMESTAMPTZ,
  cancel_requested BOOLEAN NOT NULL DEFAULT false,
  progress         SMALLINT NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  result_csv       TEXT,
  error            TEXT,
  lease_token      TEXT,
  lease_until      TIMESTAMPTZ,
  notice_token     TEXT,
  notice_after     TIMESTAMPTZ NOT NULL DEFAULT now(),
  notice_attempts  INTEGER NOT NULL DEFAULT 0,
  notified_at      TIMESTAMPTZ,
  UNIQUE (runtime_channel, user_id, request_id),
  CHECK ((finished_at IS NULL) = (status IN ('queued','running'))),
  CHECK ((status = 'completed') = (result_csv IS NOT NULL)),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CHECK (lease_token IS NULL OR status = 'running')
);

-- One global execution slot, including while a replacement master reconnects.
-- compat: Single execution slot on the new, empty jobs table only; no existing rows, writers or indexes change.
CREATE UNIQUE INDEX science_compute_slot ON science_compute_jobs ((1)) WHERE status = 'running';
CREATE INDEX science_compute_waiting ON science_compute_jobs (runtime_channel, user_id, created_at)
  WHERE status = 'queued';
CREATE INDEX science_compute_history ON science_compute_jobs (runtime_channel, user_id, created_at DESC);
CREATE INDEX science_compute_service ON science_compute_jobs (runtime_channel, user_id, admitted_at DESC)
  WHERE admitted_at IS NOT NULL;
CREATE INDEX science_compute_notice ON science_compute_jobs (runtime_channel, notice_after)
  WHERE session_key IS NOT NULL AND finished_at IS NOT NULL AND notified_at IS NULL;
CREATE INDEX science_compute_cleanup ON science_compute_jobs (runtime_channel, finished_at)
  WHERE launch_requested_at IS NOT NULL AND finished_at IS NOT NULL AND removed_at IS NULL;
