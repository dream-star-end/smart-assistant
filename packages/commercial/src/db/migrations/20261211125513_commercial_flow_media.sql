-- 20261211125513_commercial_flow_media.sql (OCV5-1206)
-- Google Flow media bridge: credentials, jobs table with dynamic credit billing
-- (1 Flow credit = 10 platform credits; Nano Banana / Imagen images = 10 credits/image),
-- and widened credit_ledger.reason CHECK adding 'flow_media'.
-- Rollback: db/rollbacks/20261211125513_commercial_flow_media.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: purely additive tables for Google Flow bridge credentials and jobs; pre-migration binaries ignore them
CREATE TABLE IF NOT EXISTS flow_bridge_credentials (
  id                  TEXT PRIMARY KEY,
  token_sha256        BYTEA UNIQUE NOT NULL,
  label               TEXT NOT NULL DEFAULT '',
  created_by          TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at          TIMESTAMPTZ,
  last_seen_at        TIMESTAMPTZ,
  last_bridge_version TEXT,
  last_hostname_hash  TEXT
);

-- compat: purely additive jobs table for Google Flow bridge; pre-migration binaries ignore it
CREATE TABLE IF NOT EXISTS flow_media_jobs (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL,
  container_id         TEXT,
  session_key          TEXT,
  credential_id        TEXT REFERENCES flow_bridge_credentials(id) ON DELETE SET NULL,
  kind                 TEXT NOT NULL CHECK (kind IN ('image', 'video')),
  mode                 TEXT CHECK (mode IS NULL OR mode IN ('t2i', 'i2i', 't2v', 'i2v', 'r2v')),
  model                TEXT,
  aspect               TEXT,
  duration_sec         INT CHECK (duration_sec IS NULL OR (duration_sec >= 1 AND duration_sec <= 60)),
  prompt_sha256        TEXT NOT NULL,
  source_count         INT NOT NULL DEFAULT 0 CHECK (source_count >= 0),
  status               TEXT NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued', 'dispatched', 'running', 'succeeded', 'failed', 'cancelled')),
  error_code           TEXT,
  upstream_error_code  TEXT,
  files                JSONB,
  flow_media_ids       TEXT[],
  flow_project_id      TEXT,
  flow_credits         INT CHECK (flow_credits IS NULL OR flow_credits >= 0),
  price_credits        BIGINT CHECK (price_credits IS NULL OR price_credits >= 0),
  cost_credits         BIGINT CHECK (cost_credits IS NULL OR cost_credits >= 0),
  debited_credits      BIGINT CHECK (debited_credits IS NULL OR debited_credits >= 0),
  price_snapshot       JSONB,
  ledger_id            BIGINT REFERENCES credit_ledger(id) ON DELETE SET NULL,
  queued_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at           TIMESTAMPTZ,
  finished_at          TIMESTAMPTZ,
  CONSTRAINT flow_media_jobs_charge_only_succeeded CHECK (cost_credits IS NULL OR status = 'succeeded')
);

CREATE INDEX IF NOT EXISTS flow_media_jobs_user_queued_idx
  ON flow_media_jobs (user_id, queued_at DESC);

CREATE INDEX IF NOT EXISTS flow_media_jobs_kind_queued_idx
  ON flow_media_jobs (kind, queued_at DESC);

CREATE INDEX IF NOT EXISTS flow_media_jobs_open_idx
  ON flow_media_jobs (status, queued_at)
  WHERE status IN ('queued', 'dispatched', 'running');

-- compat: additive CHECK widening on credit_ledger.reason using NOT VALID + VALIDATE; old binaries never write 'flow_media'
ALTER TABLE credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_reason_check;
-- compat: NOT VALID + VALIDATE avoids full-table ACCESS EXCLUSIVE lock while enforcing new reason values
ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_reason_check CHECK (reason IN (
  'topup','chat','agent_chat','agent_subscription','refund','admin_adjust','promotion',
  'minimax_media','image_generation','subscription','subscription_expire','pack',
  'muse_media','media_studio','site_earnings_transfer','flow_media'
)) NOT VALID;
-- compat: VALIDATE CONSTRAINT acquires SHARE UPDATE EXCLUSIVE only, does not block reads/writes on credit_ledger
ALTER TABLE credit_ledger VALIDATE CONSTRAINT credit_ledger_reason_check;

-- compat: idempotent least-privilege grant for runtime application role on newly created tables
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    GRANT SELECT, INSERT, UPDATE ON flow_bridge_credentials, flow_media_jobs TO openclaude_app;
  END IF;
END $$;
