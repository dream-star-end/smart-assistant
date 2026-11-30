-- order-dependency: 0345_commercial_user_site_collaborators
-- compat: purely additive columns on user_sites and new tables user_site_cron_jobs / user_site_referrals / user_site_sso_codes with openclaude_app DML/sequence grants; pre-0352 binaries ignore them and rollback leaves them inert.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema IN ('public', current_schema())
      AND table_name = 'user_sites'
      AND column_name = 'allow_indexing'
  ) THEN
    ALTER TABLE user_sites ADD COLUMN IF NOT EXISTS allow_indexing BOOLEAN NOT NULL DEFAULT TRUE;
  END IF;
END $$;

-- compat: purely additive nullable column source_dir on user_sites; pre-0352 binaries ignore it and rollback leaves it inert.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema IN ('public', current_schema())
      AND table_name = 'user_sites'
      AND column_name = 'source_dir'
  ) THEN
    ALTER TABLE user_sites ADD COLUMN IF NOT EXISTS source_dir TEXT NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS user_site_cron_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES user_sites(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  path TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  last_status INTEGER,
  last_duration_ms INTEGER,
  last_error TEXT,
  next_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_site_cron_jobs_site_created
  ON user_site_cron_jobs (site_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_user_site_cron_jobs_due
  ON user_site_cron_jobs (next_run_at ASC)
  WHERE enabled = TRUE AND next_run_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS user_site_referrals (
  id BIGSERIAL PRIMARY KEY,
  site_id UUID NOT NULL REFERENCES user_sites(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  slot TEXT NOT NULL DEFAULT 'default',
  event_type TEXT NOT NULL CHECK (event_type IN ('click', 'signup', 'active')),
  visitor_key TEXT,
  referred_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_site_referrals_site_created
  ON user_site_referrals (site_id, created_at DESC);

-- compat: unique partial index on newly created table user_site_referrals; pre-0352 binaries never access this table.
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_site_referrals_user_dedup
  ON user_site_referrals (site_id, event_type, referred_user_id)
  WHERE referred_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS user_site_sso_codes (
  code_hash TEXT PRIMARY KEY,
  site_id UUID NOT NULL REFERENCES user_sites(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_origin TEXT NOT NULL,
  code_challenge TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_site_sso_codes_expires
  ON user_site_sso_codes (expires_at ASC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON TABLE user_site_cron_jobs, user_site_referrals, user_site_sso_codes
      TO openclaude_app;
    GRANT USAGE, SELECT
      ON SEQUENCE user_site_referrals_id_seq
      TO openclaude_app;
  END IF;
END $$;
