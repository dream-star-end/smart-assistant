-- OCV5-1453: one read-only snapshot. $1 is the exact ordered ledger from the
-- pinned source (including all frozen historical migrations, not just the floor).
WITH expected(idx, tbl, keys, pred) AS (VALUES
  ('uniq_ac_user_channel_kind_active', 'agent_containers', 'user_id,runtime_channel,runtime_kind',
   '(state = ''active''::text)'),
  ('desktop_devices_one_live_per_user', 'desktop_devices', 'user_id', '(revoked_at IS NULL)'),
  ('uniq_ac_docker_channel_active', 'agent_containers', 'user_id,runtime_channel,runtime_kind',
   '((state = ''active''::text) AND (runtime_kind = ''docker''::text))'),
  ('uniq_desktop_live_container', 'desktop_devices', 'container_id', '(revoked_at IS NULL)'),
  ('uniq_desktop_live_cert', 'desktop_devices', 'tls_client_fp', '(revoked_at IS NULL)'),
  ('uniq_desktop_live_credential', 'desktop_devices', 'credential_hash', '(revoked_at IS NULL)')
)
SELECT (SELECT string_agg(version, ',' ORDER BY version COLLATE "C") FROM public.schema_migrations) = $1
   AND NOT EXISTS (SELECT FROM public.schema_migrations WHERE version = '20261215095530_desktop_fleet_contract')
   AND EXISTS (SELECT FROM public.schema_migrations WHERE version = '20261215070000_desktop_fleet_expand')
   AND count(*) = 6 AS compatible
  FROM expected e
  JOIN pg_catalog.pg_index i ON i.indexrelid = to_regclass('public.' || e.idx)
   AND i.indrelid = to_regclass('public.' || e.tbl)
   AND i.indisvalid AND i.indisready AND i.indislive AND i.indisunique AND i.indimmediate
   AND i.indexprs IS NULL AND pg_get_expr(i.indpred, i.indrelid) = e.pred
   AND (SELECT string_agg(pg_get_indexdef(i.indexrelid,k,true), ',' ORDER BY k)
          FROM generate_series(1,i.indnkeyatts) k) = e.keys;
