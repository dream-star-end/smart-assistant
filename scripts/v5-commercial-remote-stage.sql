-- One-shot V4 bootstrap, only via v5-commercial-remote-stage.sh. No COMMIT here:
-- a lost pipe or standalone psql disconnect rolls back even after the last check.
-- No migrations, trigger suppression, imported grants, budgets, ready bits or evidence.
\set ON_ERROR_STOP on
\if :{?apply}
\else
  \set apply dry-run
\endif
SELECT :'apply' = 'STAGE' AS applying \gset
BEGIN;
SET LOCAL search_path = pg_catalog, public, pg_temp;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';
SET LOCAL idle_in_transaction_session_timeout = '15s';
SELECT pg_advisory_xact_lock(hashtextextended('openclaude:v5:production-mutation-admission:v1',0));

CREATE TEMP TABLE stage_input ON COMMIT DROP AS
  SELECT :'manifest'::jsonb AS doc, :'host_fp' AS pin, :'key_id' AS key_id, :'cluster_id' AS cluster;
DO $$
DECLARE
  i stage_input%ROWTYPE;
  n jsonb;
BEGIN
  SELECT * INTO STRICT i FROM stage_input;
  IF current_database() <> 'openclaude_commercial' OR pg_is_in_recovery()
     OR i.cluster IS DISTINCT FROM (SELECT system_identifier::text FROM pg_control_system())
     OR NOT EXISTS (SELECT FROM deploy_state WHERE singleton AND phase = 'stable'
                     AND candidate_slot IS NULL AND candidate_release IS NULL FOR SHARE)
     OR NOT EXISTS (SELECT FROM users WHERE id = 1 AND role = 'admin' AND status = 'active'
                     AND deleted_at IS NULL FOR SHARE) THEN
    RAISE EXCEPTION 'wrong cluster, unstable deployment or inactive commercial owner';
  END IF;
  n := i.doc->'node';
  IF (i.doc->'v' = '1'::jsonb AND i.doc - ARRAY['v','node','profiles'] = '{}'
      AND n - ARRAY['label','ssh_host','ssh_port','ssh_user','host_key_fp','controller_sha256'] = '{}'
      AND n @> '{"label":"cc5-us","ssh_user":"box","ssh_port":22}'
      AND n->>'host_key_fp' = i.pin AND i.pin ~ '^SHA256:[A-Za-z0-9+/]{43}=?$'
      AND n->>'controller_sha256' ~ '^[a-f0-9]{64}$'
      AND n->>'ssh_host' ~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'
      AND host((n->>'ssh_host')::inet) = n->>'ssh_host'
      AND i.key_id ~ '^oc-rpool-prod-[a-z0-9-]{1,32}$'
      AND jsonb_array_length(i.doc->'profiles') = 2) IS NOT TRUE THEN
    RAISE EXCEPTION 'invalid personal node metadata, host pin or dedicated commercial key id';
  END IF;
END $$;

-- Take the same catalog/pricing lock order as commercial migration 0343, only
-- for the short apply transaction. Plan-only runs allocate no permanent IDs.
\if :applying
  LOCK TABLE remote_agent_nodes, remote_agent_profiles, remote_model_offers,
    model_catalog, model_pricing, model_aliases, model_logical_pool_bindings
    IN SHARE ROW EXCLUSIVE MODE;
\endif
DO $$
BEGIN
  IF EXISTS (SELECT FROM remote_agent_nodes) OR EXISTS (SELECT FROM remote_agent_profiles)
     OR EXISTS (SELECT FROM remote_model_offers) OR EXISTS (SELECT FROM remote_agent_bindings)
     OR EXISTS (SELECT FROM remote_driver_verification_runs)
     OR EXISTS (SELECT FROM model_catalog WHERE placement = 'remote_pool' OR model_id LIKE '%-remote')
     OR EXISTS (SELECT FROM model_pricing WHERE model_id LIKE '%-remote')
     OR EXISTS (SELECT FROM model_aliases WHERE alias LIKE '%-remote')
     OR EXISTS (SELECT FROM model_logical_pool_bindings WHERE pool_kind = 'remote_pool')
     OR EXISTS (SELECT FROM model_visibility_grants WHERE model_id LIKE '%-remote') THEN
    RAISE EXCEPTION 'remote pool not pristine; inspect instead of overwriting';
  END IF;
  IF EXISTS (SELECT FROM stage_input, jsonb_array_elements(doc->'profiles') p
             WHERE (p - ARRAY['engine','account_fingerprint','offers'] = '{}'
                    AND p->>'engine' IN ('codex','antigravity')
                    AND p->>'account_fingerprint' ~ '^[a-f0-9]{64}$'
                    AND jsonb_array_length(p->'offers') BETWEEN 1 AND 64) IS NOT TRUE)
     OR (SELECT count(DISTINCT p->>'engine') FROM stage_input,
              jsonb_array_elements(doc->'profiles') p) <> 2 THEN
    RAISE EXCEPTION 'expected exactly two distinct default V4 profiles';
  END IF;
END $$;

CREATE TEMP TABLE stage_offers (
  engine text NOT NULL, fingerprint text NOT NULL, model text PRIMARY KEY,
  upstream text NOT NULL CHECK (upstream ~ '^[a-z0-9][a-z0-9._-]{0,119}$'),
  UNIQUE (engine, upstream),
  CHECK (model ~ '^[a-z0-9][a-z0-9._-]{0,56}-remote$'),
  -- Same exact alias/variant pairing as defaultRemoteCanonicalModelId.
  CHECK (model = (CASE
    WHEN engine = 'codex' THEN upstream
    WHEN upstream = 'gemini-pro-orchestrator' THEN 'antigravity-orchestrator-carbon'
    WHEN upstream = 'gemini-pro-orchestrator-neon' THEN 'antigravity-orchestrator-neon'
    ELSE 'antigravity-' || regexp_replace(regexp_replace(
      regexp_replace(upstream, '^antigravity-', ''), '-(low|medium|high|xhigh|max)$', ''), '5-5$', '5.5')
  END) || '-remote')
) ON COMMIT DROP;
INSERT INTO stage_offers
SELECT p->>'engine', p->>'account_fingerprint',
       CASE WHEN o - ARRAY['model','upstream'] = '{}' THEN o->>'model' END, o->>'upstream'
  FROM stage_input, jsonb_array_elements(doc->'profiles') p, jsonb_array_elements(p->'offers') o;

CREATE TEMP TABLE stage_plan ON COMMIT DROP AS
SELECT o.*, c.model_id AS base,
       COALESCE(c.context_window, CASE o.engine WHEN 'codex' THEN 200000 ELSE 1048576 END) AS context_window,
       c.capability_profile,
       m.display_name, m.input_per_mtok, m.output_per_mtok, m.cache_read_per_mtok,
       m.cache_write_per_mtok, m.multiplier, m.sort_order, m.default_effort,
       m.min_plan_code, m.extra_system_prompt, m.promo_label
  FROM stage_offers o
  JOIN model_catalog c ON c.model_id || '-remote' = o.model AND c.engine = o.engine
   AND c.placement = 'local' AND c.state = 'active' AND c.capability_schema_version = 1
  JOIN model_pricing m ON m.model_id = c.model_id AND m.enabled AND m.visibility IN ('public','admin')
   AND m.input_per_mtok > 0 AND m.output_per_mtok > 0 AND m.multiplier > 0
   AND m.multiplier <> 'NaN'::numeric;
SELECT o.engine, o.model, p.min_plan_code,
       CASE WHEN p.model IS NULL THEN 'SKIP: inactive/hidden base or missing/nonpositive commercial price'
            ELSE 'staged / admin / price disabled' END AS result
  FROM stage_offers o LEFT JOIN stage_plan p USING (model) ORDER BY 1,2;
DO $$
BEGIN
  IF (SELECT count(DISTINCT engine) FROM stage_plan) <> 2 THEN
    RAISE EXCEPTION 'each profile needs a priced commercial verification model';
  END IF;
END $$;

\if :applying
  INSERT INTO remote_agent_nodes (label,ssh_host,ssh_port,ssh_user,host_key_fp,key_id,controller_sha256,status)
  SELECT doc#>>'{node,label}', doc#>>'{node,ssh_host}', 22, 'box', pin, key_id,
         doc#>>'{node,controller_sha256}', 'active' FROM stage_input;
  INSERT INTO remote_agent_profiles
    (node_id, engine, profile_name, account_fingerprint, runner_mode, max_concurrent_lanes, execution_ready)
  SELECT DISTINCT n.id, p.engine, 'default', p.fingerprint,
         CASE p.engine WHEN 'codex' THEN 'app-server' ELSE 'interactive' END, 3, FALSE
    FROM stage_plan p CROSS JOIN remote_agent_nodes n;
  -- Verification needs an enabled offer, but neither ordinary placement nor
  -- drift jobs can use the uncommissioned profile. No logical fallback is added.
  INSERT INTO remote_model_offers
    (profile_id, upstream_model_id, canonical_model_id, base_display_name, enabled, created_by_uid)
  SELECT r.id, p.upstream, p.model, p.display_name, TRUE, 1
    FROM stage_plan p JOIN remote_agent_profiles r USING (engine);
  -- Catalog FIRST. The 0144 pricing trigger then sees this staged row and
  -- enabled=false preserves it. Verification alone can read the enabled base.
  INSERT INTO model_catalog
    (model_id, engine, provider_id, upstream_model_id, context_window, capability_profile,
     capability_schema_version, state, placement, pool_auto_disabled, updated_by)
  SELECT model, engine, engine, upstream, context_window, capability_profile,
         1, 'staged', 'remote_pool', FALSE, 1 FROM stage_plan;
  INSERT INTO model_pricing
    (model_id, display_name, input_per_mtok, output_per_mtok, cache_read_per_mtok,
     cache_write_per_mtok, multiplier, enabled, visibility, sort_order, default_effort,
     min_plan_code, extra_system_prompt, promo_label, updated_by)
  SELECT model, display_name || ' 远端', input_per_mtok, output_per_mtok, cache_read_per_mtok,
         cache_write_per_mtok, multiplier, FALSE, 'admin', sort_order, default_effort,
         min_plan_code, extra_system_prompt, promo_label, 1 FROM stage_plan;

  SET CONSTRAINTS ALL IMMEDIATE;
  DO $$
  BEGIN
    IF (SELECT count(*) FROM stage_plan) <> (
      SELECT count(*) FROM stage_plan s
        JOIN remote_model_offers o ON o.canonical_model_id = s.model AND o.enabled
        JOIN remote_agent_profiles r ON r.id = o.profile_id AND NOT r.execution_ready
          AND r.driver_id IS NULL AND r.execution_manifest IS NULL AND r.verified_fingerprint IS NULL
        JOIN model_catalog c ON c.model_id = s.model AND c.state = 'staged' AND c.placement = 'remote_pool'
        JOIN model_pricing m ON m.model_id = s.model AND NOT m.enabled AND m.visibility = 'admin'
          AND m.min_plan_code IS NOT DISTINCT FROM s.min_plan_code
    ) THEN RAISE EXCEPTION 'unexpected remote staging postcondition'; END IF;
  END $$;
  INSERT INTO admin_audit(admin_id, action, target, before, after)
    SELECT 1, 'remote_pool.stage', 'remote_agent_node:' || n.id, NULL,
           jsonb_build_object('models', (SELECT jsonb_agg(model ORDER BY model) FROM stage_plan),
                              'state', 'staged', 'visibility', 'admin')
      FROM remote_agent_nodes n;
  SELECT engine, id AS profile_id, execution_ready FROM remote_agent_profiles ORDER BY 1;
  \echo STAGED_PENDING_LEASE_RECHECK
\else
  ROLLBACK;
  \echo DRY_RUN_ROLLED_BACK
\endif
