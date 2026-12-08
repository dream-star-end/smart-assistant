-- order-dependency: none (0366 is next after base 0365 on origin/feat/v5-selfhost; parallel wt-ocv5-1145 has not landed yet and will renumber on rebase)
-- 0366_config_sync_bus.sql
-- Safe additive DDL only (oc-governor SAFE_SQL_RES compliant; no functions/triggers/DML).

CREATE TABLE IF NOT EXISTS config_sync_epoch (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_key TEXT
);

CREATE TABLE IF NOT EXISTS system_settings_history (
  id BIGSERIAL PRIMARY KEY,
  key TEXT NOT NULL,
  version BIGINT NOT NULL,
  value JSONB,
  previous_value JSONB,
  action TEXT NOT NULL CHECK (action IN ('set', 'rollback_previous', 'rollback_default')),
  description TEXT,
  changed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_system_settings_history_key_version
  ON system_settings_history (key, version DESC);

CREATE INDEX IF NOT EXISTS idx_system_settings_history_changed_at
  ON system_settings_history (changed_at DESC);

COMMENT ON TABLE config_sync_epoch IS 'Monotonic global epoch for L1/L2 runtime config synchronization (incremented in-tx by application writer).';
COMMENT ON TABLE system_settings_history IS 'Immutable version history for system_settings rollback and diff preview.';
