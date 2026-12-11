-- OCV5-1207: Site DB Pool Phase 2 — multi-node PostgreSQL host registry & per-site DB routing table.
-- Additive-only migration (safe for zero-downtime rollout).

CREATE TABLE IF NOT EXISTS site_db_hosts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  region TEXT NOT NULL DEFAULT 'default',
  agent_url TEXT NOT NULL,
  agent_secret_enc TEXT NOT NULL,
  tls_cert_pem TEXT,
  ssh_host TEXT,
  ssh_port INTEGER NOT NULL DEFAULT 22,
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('bootstrapping', 'ready', 'draining', 'offline')),
  max_databases INTEGER NOT NULL DEFAULT 100,
  disk_total_bytes BIGINT,
  disk_used_bytes BIGINT,
  disk_avail_bytes BIGINT,
  pg_version TEXT,
  pg_ok BOOLEAN NOT NULL DEFAULT FALSE,
  pgbouncer_ok BOOLEAN NOT NULL DEFAULT FALSE,
  last_health_at TIMESTAMPTZ,
  last_health_error TEXT,
  last_backup_at TIMESTAMPTZ,
  last_backup_ok BOOLEAN,
  backup_remote_configured BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_site_db_hosts_status
  ON site_db_hosts (status, region);

CREATE TABLE IF NOT EXISTS site_databases (
  site_id UUID PRIMARY KEY REFERENCES user_sites(id) ON DELETE CASCADE,
  host_id UUID NOT NULL REFERENCES site_db_hosts(id) ON DELETE RESTRICT,
  site_key TEXT NOT NULL UNIQUE,
  db_name TEXT NOT NULL,
  role_name TEXT NOT NULL,
  max_bytes BIGINT NOT NULL DEFAULT 1073741824,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'migrating', 'readonly')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_site_databases_host_id
  ON site_databases (host_id);
