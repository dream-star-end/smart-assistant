-- order-dependency: 20261211120000_studio_director_messages
-- app-grant-table: session_shares
-- 20261211120100_session_shares.sql
-- Read-only session share links with frozen sanitized message snapshots.
-- Only SHA-256 hex digest of the 32-byte random token is persisted; plaintext token is returned once on creation.
-- Rollback: db/rollbacks/20261211120100_session_shares.sql.

-- compat: purely additive new table and indexes on that new table
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS session_shares (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 1 AND 160),
  title TEXT NOT NULL DEFAULT '' CHECK (length(title) <= 200),
  snapshot_json JSONB NOT NULL,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_session_shares_token_hash
  ON session_shares (token_hash);

CREATE INDEX IF NOT EXISTS idx_session_shares_user_session
  ON session_shares (user_id, session_id, created_at DESC)
  WHERE revoked_at IS NULL;
