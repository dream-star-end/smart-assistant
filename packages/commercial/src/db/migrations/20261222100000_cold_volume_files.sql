-- order-dependency: 0001_init_users_auth
-- app-grant-table: cold_volume_files
-- Cold user volume files archival & on-demand 404 rehydration ledger.
-- Expand only: new additive table and index; old binaries ignore them
-- both during rollout and after rollback.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- compat: Only this new additive cold-file ledger table and its index are created; existing tables and binaries are unaffected.
CREATE TABLE IF NOT EXISTS cold_volume_files (
  user_id        BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rel_path       TEXT        NOT NULL,
  sha256         TEXT        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes     BIGINT      NOT NULL CHECK (size_bytes >= 0),
  orig_mtime_ms  BIGINT      NOT NULL CHECK (orig_mtime_ms >= 0),
  cold_blob_ref  TEXT        NOT NULL,
  state          TEXT        NOT NULL DEFAULT 'archived'
                   CHECK (state IN ('backed_up', 'archived', 'rehydrated')),
  archived_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  rehydrated_at  TIMESTAMPTZ,
  PRIMARY KEY (user_id, rel_path)
);

-- compat: Index on the newly created cold_volume_files table only; no existing tables or writers are locked.
CREATE INDEX IF NOT EXISTS idx_cold_volume_files_state_archived
  ON cold_volume_files (state, archived_at DESC);
