-- On the personal host: umask 077; psql -XqAt -d openclaude_v5_selfhost \
--   -f scripts/v5-commercial-remote-export.sql > "$manifest"
-- Transport metadata only. No source IDs, key IDs, keys, account hints, histories,
-- manifests, probe bodies, verification state, rates, policy or authorization.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog, public;
DO $$
BEGIN
  IF current_database() <> 'openclaude_v5_selfhost' THEN
    RAISE EXCEPTION 'expected the V5 personal database';
  END IF;
END $$;
WITH source AS (
  SELECT id, label, ssh_host, ssh_port, ssh_user, host_key_fp, controller_sha256
    FROM remote_agent_nodes n
   WHERE label = 'cc5-us' AND ssh_user = 'box' AND ssh_port = 22
     -- The commercial stage deliberately uses the default Linux layout. Support
     -- pre-platform source schemas, but never reinterpret a Darwin/custom node.
     AND coalesce(to_jsonb(n)->>'node_os','linux') = 'linux'
     AND coalesce(to_jsonb(n)->>'home_dir','/home/box') = '/home/box'
     AND coalesce(to_jsonb(n)->>'python_path','/usr/bin/python3') = '/usr/bin/python3'
     AND status = 'active' AND disabled_by IS NULL
     AND ssh_host ~ '^[0-9.]{7,15}$' AND host_key_fp ~ '^SHA256:[A-Za-z0-9+/]{43}=?$'
     AND controller_sha256 ~ '^[a-f0-9]{64}$'
), profiles AS (
  SELECT p.engine, p.account_fingerprint,
         jsonb_agg(jsonb_build_object('upstream', o.upstream_model_id, 'model', o.canonical_model_id)
                   ORDER BY o.canonical_model_id) AS offers
    FROM source n JOIN remote_agent_profiles p ON p.node_id = n.id
    JOIN remote_model_offers o ON o.profile_id = p.id AND o.enabled
    JOIN model_catalog c ON c.model_id = o.canonical_model_id AND c.engine = p.engine
         AND c.placement = 'remote_pool' AND c.state = 'active'
    JOIN model_pricing m ON m.model_id = c.model_id AND m.enabled
   WHERE p.engine IN ('codex','antigravity') AND p.driver_id = p.engine AND p.profile_name = 'default'
     AND p.status = 'active' AND p.disabled_by IS NULL AND p.execution_ready
     AND p.account_fingerprint ~ '^[0-9a-f]{64}$' AND p.verified_fingerprint IS NOT NULL
     AND p.execution_manifest->>'backendKind' = 'remote-driver-v4'
     AND o.upstream_model_id ~ '^[a-z0-9][a-z0-9._-]{0,119}$'
     AND o.canonical_model_id ~ '^[a-z0-9][a-z0-9._-]{0,56}-remote$'
   GROUP BY p.engine, p.account_fingerprint
)
SELECT jsonb_build_object('v', 1, 'node', to_jsonb(n) - 'id',
  'profiles', (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.engine) FROM profiles p))
  FROM source n WHERE (SELECT count(*) FROM profiles) = 2
\gset export_
\echo :export_jsonb_build_object
ROLLBACK;
