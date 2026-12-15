-- no-transaction
-- order-dependency: 20261215070000_desktop_fleet_expand
-- Contract only after the Expand master is live. The previous master and rollback
-- target both target the Docker-only arbiter; they refuse new second enrollments.
-- Do not rebuild singleton indexes over live fleets. Roll back the application only.
-- compat: read-only catalog preflight, no dynamic statements or row changes. Abort on any unexpected replacement arbiter.
DO $$
DECLARE
  wanted RECORD;
BEGIN
  FOR wanted IN SELECT * FROM (VALUES
    ('agent_containers','uniq_ac_docker_channel_active','user_id,runtime_channel,runtime_kind','((state = ''active''::text) AND (runtime_kind = ''docker''::text))'),
    ('desktop_devices','uniq_desktop_live_container','container_id','(revoked_at IS NULL)'),
    ('desktop_devices','uniq_desktop_live_cert','tls_client_fp','(revoked_at IS NULL)'),
    ('desktop_devices','uniq_desktop_live_credential','credential_hash','(revoked_at IS NULL)')
  ) AS checks(tbl, idx, keys, predicate)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i
      WHERE i.indrelid = wanted.tbl::regclass AND i.indexrelid = wanted.idx::regclass
        AND i.indisvalid AND i.indisready AND i.indislive AND i.indisunique
        AND i.indimmediate AND i.indexprs IS NULL
        AND (SELECT string_agg(pg_get_indexdef(i.indexrelid, k, true), ',' ORDER BY k)
             FROM generate_series(1,i.indnkeyatts) k) = wanted.keys
        AND pg_get_expr(i.indpred, i.indrelid) = wanted.predicate
    ) THEN
      RAISE EXCEPTION 'desktop fleet: invalid or unexpected replacement index %', wanted.idx;
    END IF;
  END LOOP;
END $$;

-- compat: the active and rollback Expand master both use the proven Docker-only arbiter. No rows, identities or cloud uniqueness change.
DROP INDEX CONCURRENTLY IF EXISTS uniq_ac_user_channel_kind_active;
-- compat: active and rollback clients use UUID targeting and decline ambiguous writes. Existing live identities and independent credential uniqueness remain.
DROP INDEX CONCURRENTLY IF EXISTS desktop_devices_one_live_per_user;
