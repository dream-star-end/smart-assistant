-- no-transaction
-- order-dependency: 20261215053000_selfhost_astra_400k
-- Expand only. Both original single-device arbiters stay until every active
-- master can infer the narrower Docker arbiter. No row is rewritten.
-- compat: Existing active user/channel/kind uniqueness implies this Docker subset. Both old and new UPSERTs retain their original row.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uniq_ac_docker_channel_active
  ON agent_containers (user_id, runtime_channel, runtime_kind)
  WHERE state = 'active' AND runtime_kind = 'docker';

-- compat: Both versions insert a fresh container per enrollment; only live bindings participate. Existing aliasing aborts the build without changing rows.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uniq_desktop_live_container
  ON desktop_devices (container_id) WHERE revoked_at IS NULL;

-- compat: Old and new CA paths issue a fresh key and device-specific certificate per enrollment. Revoked fingerprints remain readable; live reuse must fail closed.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uniq_desktop_live_cert
  ON desktop_devices (tls_client_fp) WHERE revoked_at IS NULL;

-- compat: Both versions hash a fresh random secret per enrollment. Only a duplicate live credential fails; no credential or history is rewritten.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uniq_desktop_live_credential
  ON desktop_devices (credential_hash) WHERE revoked_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_desktop_live_user_recent
  ON desktop_devices (user_id, last_enrolled_at DESC) WHERE revoked_at IS NULL;

-- An interrupted concurrent build can leave an invalid index behind.
-- compat: Catalog reads only. Stop on incomplete concurrent builds before recording success; the previous indexes and application remain intact.
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_index i
      WHERE i.indisvalid AND i.indisready AND i.indislive AND
        ((i.indrelid = 'agent_containers'::regclass AND i.indisunique AND
          i.indexrelid = 'uniq_ac_docker_channel_active'::regclass) OR
         (i.indrelid = 'desktop_devices'::regclass AND i.indisunique AND
          i.indexrelid IN ('uniq_desktop_live_container'::regclass,
             'uniq_desktop_live_cert'::regclass, 'uniq_desktop_live_credential'::regclass)) OR
         (i.indrelid = 'desktop_devices'::regclass AND
          i.indexrelid = 'idx_desktop_live_user_recent'::regclass))) <> 5 THEN
    RAISE EXCEPTION 'desktop fleet expand: invalid or incomplete indexes';
  END IF;
END $$;
