-- 自用版双池发布后取证（只读，一致快照，不发起请求）。只在自用版宿主的工作树执行：
-- runuser -u postgres -- psql -XqAt -v ON_ERROR_STOP=1 -d openclaude_v5_selfhost < scripts/v5-selfhost-pool-evidence.sql
-- 发布后验收应在 -d 前加 -v since='2026-12-31T12:34:56+08:00'（替换为真实切流时间）；
-- 不传默认近 7 天存量。每行 JSON；仅输出产品型号、时间和聚合计数，不输出用户/请求/节点/指纹。
-- 口径：active 目录 + 有价格行 + 实际启用的逻辑绑定；不猜 -remote 后缀，也不以历史
-- supports_vision 判可用性。此处不模拟用户权限、实时槽位、运行时开关或宿主二进制验证。
-- 样本按派发受理时间（缺派发则按回执/账单时间）入窗，含未完成和缺证；普通=非已知验证，
-- 不保证是真人输入。rdv-/验证专用会话/发版赞助隔离；profile 验证成功不计作每个型号成功。
-- V4 证据逐层收紧：同请求终态账单+回执 → 同代实体绑定 → 当前供给已验证指纹 + 派发完成。
-- 同 operation 可重绑定，不能用新一代补证旧回合。只比已持久化的证明字段，不重算签名或指纹。
-- 即使有样本也不代表新容器生效或功能通过；空结果、缺证、只有验证请求均不能当普通流量通过。
\set ON_ERROR_STOP on
\if :{?since}
\else
  \set since ''
\endif
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '1s';
SET LOCAL search_path = pg_catalog, public;
SET LOCAL timezone = 'UTC';
-- Fail before reading any business table if run in another database.
SELECT 1 / (current_database() = 'openclaude_v5_selfhost')::int AS selfhost_only \gset

WITH window_start AS (
  SELECT coalesce(nullif(:'since','')::timestamptz, now() - interval '7 days') AS ts
), enabled AS (
  SELECT b.logical_model_id AS logical, b.canonical_model_id AS model, b.pool_kind, b.driver_id,
         c.engine, coalesce(c.upstream_model_id, c.model_id) AS upstream
  FROM model_logical_pool_bindings b
  JOIN model_catalog c ON c.model_id = b.canonical_model_id AND c.state = 'active'
  JOIN model_pricing mp ON mp.model_id = c.model_id
  WHERE b.enabled AND NOT b.admin_disabled AND c.capability_schema_version <= 1
    AND ((b.pool_kind = 'local_pool' AND c.placement = 'local')
      OR (b.pool_kind = 'remote_pool' AND c.placement = 'remote_pool'))
), pairs AS (
  SELECT r.logical, r.model, r.driver_id, r.engine, r.upstream,
         array_agg(DISTINCT l.model ORDER BY l.model) FILTER (WHERE l.model IS NOT NULL) AS local_models
  FROM enabled r LEFT JOIN enabled l ON l.pool_kind = 'local_pool'
    AND l.logical = r.logical AND l.engine = r.engine
  WHERE r.pool_kind = 'remote_pool'
  GROUP BY r.logical, r.model, r.driver_id, r.engine, r.upstream
), offers AS (
  SELECT o.canonical_model_id AS model, o.upstream_model_id AS upstream, p.driver_id, p.engine_id,
         p.id AS profile_id, p.node_id, p.auth_epoch, p.verified_fingerprint,
         p.execution_manifest->>'driverDigest' AS driver_digest,
         p.execution_manifest->>'coreDigest' AS core_digest,
         p.last_probe_ok_at BETWEEN now() - interval '30 minutes' AND now() AS fresh,
         p.status IN ('active','degraded') AND n.status IN ('active','degraded')
           AND p.disabled_by IS DISTINCT FROM 'admin' AND n.disabled_by IS DISTINCT FROM 'admin'
           AND p.execution_ready AND p.execution_manifest->>'backendKind' = 'remote-driver-v4'
           AND p.probe_snapshot->>'authPresent' = 'true' AND p.probe_snapshot->>'accountObserved' = 'true'
           AND p.verified_fingerprint = coalesce(p.probe_snapshot->>'probeFingerprint', p.execution_manifest->>'latestFingerprint')
           AND EXISTS (
             SELECT FROM remote_driver_verification_runs v
             WHERE v.profile_id = p.id AND v.node_id = p.node_id AND v.driver_id = p.driver_id
               AND v.engine_id = p.engine_id AND v.target_fingerprint = p.verified_fingerprint
               AND v.ready_generation = p.ready_generation AND v.auth_epoch = p.auth_epoch
               AND v.driver_digest = p.execution_manifest->>'driverDigest'
               AND v.core_digest = p.execution_manifest->>'coreDigest'
               AND v.state = 'passed' AND v.evidence_digest IS NOT NULL
           ) AS verified
  FROM remote_model_offers o
  JOIN remote_agent_profiles p ON p.id = o.profile_id
  JOIN remote_agent_nodes n ON n.id = p.node_id
  WHERE o.enabled
), requests AS (
  -- Include missing receipts, missing usage and not-accepted dispatches, not only settled successes.
  SELECT d.model, d.user_id AS uid, d.billing_request_id AS req
  FROM turn_dispatches d, window_start w WHERE d.admitted_at >= w.ts AND d.model IN (SELECT model FROM pairs)
  UNION
  SELECT u.model, u.user_id, u.request_id
  FROM usage_records u, window_start w WHERE u.created_at >= w.ts AND u.model IN (SELECT model FROM pairs)
  UNION
  SELECT t.receipt->>'canonicalModel', t.uid, t.request_id
  FROM remote_native_turns t, window_start w
  WHERE t.created_at >= w.ts AND t.receipt->>'canonicalModel' IN (SELECT model FROM pairs)
), evidence AS (
  SELECT k.model, k.req, t.driver_id, t.engine_id,
    CASE WHEN k.req LIKE 'rdv-%' OR u.verification_run_id IS NOT NULL OR s.request_id IS NOT NULL
       OR starts_with(t.receipt->>'sessionKey','agent:v4verify:webchat:dm:rv_')
       OR starts_with(t.receipt->>'sessionKey','remote-driver-verify:')
       OR b.recovery_spec->>'verificationRunId' IS NOT NULL
      THEN 'verification' ELSE 'ordinary' END AS traffic,
    d.status = 'terminal' AND d.outcome = 'completed' AND d.dispatch_id = u.dispatch_id
      AND d.model = k.model AND d.attempt_no = u.attempt_no AS dispatched,
    u.status = 'success' AND u.model = k.model AS billed,
    t.receipt->>'version' = '4' AND t.receipt->>'backendKind' = 'remote-driver-v4'
      AND t.receipt->>'status' = 'success' AND t.receipt->>'nativeStatus' = 'success'
      AND t.receipt->>'canonicalModel' = k.model AND t.receipt->>'uid' = k.uid::text
      AND t.receipt->>'requestId' = k.req AND t.receipt->>'operationId' = t.operation_id::text
      AND t.receipt->>'engineId' = t.engine_id AND t.receipt->>'driverId' = t.driver_id
      AND t.receipt->>'terminalId' = t.native_turn_id AND t.receipt->>'nativeSessionId' = t.native_thread_id
      AND t.receipt->>'turnKey' = u.turn_key AND t.receipt->>'receiptDigest' = t.receipt_sha256
      AND t.receipt->>'semanticDigest' = t.semantic_digest AND t.receipt->>'rawEvidenceDigest' = t.raw_evidence_digest
      AND u.price_snapshot#>>'{remote_native,receiptDigest}' = t.receipt_sha256
      AND u.price_snapshot#>'{remote_native,provenance}' = t.receipt->'provenance' AS receipt_ok,
    b.backend_kind = 'remote-driver-v4' AND b.remote_protocol_version = 4
      AND b.canonical_model_id = k.model AND b.driver_id = t.driver_id AND b.engine_id = t.engine_id
      AND b.run_id::text = t.receipt->>'runId' AND b.session_key = t.receipt->>'sessionKey'
      AND b.container_db_id::text = t.receipt->>'containerDbId' AND b.docker_id = t.receipt->>'dockerId'
      AND p.profile_name = t.receipt->>'profileId' AND b.auth_epoch = t.receipt->>'authEpoch'
      AND b.driver_digest = t.receipt->>'driverDigest' AND b.driver_version = t.receipt->>'driverVersion'
      AND b.generation::text = t.receipt#>>'{provenance,generation}'
      AND b.manifest_sha256 = t.receipt#>>'{provenance,manifestHash}'
      AND b.core_digest = t.receipt#>>'{provenance,coreDigest}'
      AND b.probe_fingerprint = t.receipt#>>'{provenance,probeFingerprint}' AS bound,
    EXISTS (
      SELECT FROM offers o WHERE o.model = k.model AND o.profile_id = b.profile_id
        AND o.node_id = b.node_id AND o.driver_id = b.driver_id AND o.engine_id = b.engine_id
        AND o.verified AND o.verified_fingerprint = b.probe_fingerprint AND o.auth_epoch = b.auth_epoch
        AND o.driver_digest = b.driver_digest AND o.core_digest = b.core_digest
        AND o.upstream = t.receipt->>'upstreamModel'
    ) AS current_fp
  FROM requests k CROSS JOIN window_start w
  LEFT JOIN usage_records u ON u.user_id = k.uid AND u.request_id = k.req
  LEFT JOIN turn_dispatches d ON d.user_id = k.uid AND d.billing_request_id = k.req
  LEFT JOIN remote_native_turns t ON t.uid = k.uid AND t.request_id = k.req
  LEFT JOIN remote_agent_bindings b ON b.uid = t.uid AND b.operation_id = t.operation_id
  LEFT JOIN remote_agent_profiles p ON p.id = b.profile_id AND p.node_id = b.node_id
  LEFT JOIN verification_sponsored_requests s ON s.user_id = k.uid AND s.request_id = k.req
  WHERE coalesce(d.admitted_at, t.created_at, u.created_at) BETWEEN w.ts AND now()
), totals AS (
  SELECT a.logical, a.local_models, a.model, a.engine, a.driver_id, x.traffic,
    count(e.req) AS samples,
    count(*) FILTER (WHERE e.billed) AS usage_ok,
    count(*) FILTER (WHERE e.billed AND e.receipt_ok AND e.driver_id = a.driver_id AND e.engine_id = a.engine) AS receipt_ok,
    count(*) FILTER (WHERE e.billed AND e.receipt_ok AND e.driver_id = a.driver_id AND e.engine_id = a.engine AND e.bound) AS bound_v4_ok,
    count(*) FILTER (WHERE e.billed AND e.receipt_ok AND e.driver_id = a.driver_id AND e.engine_id = a.engine
      AND e.bound AND e.current_fp AND e.dispatched) AS completed_current_fp
  FROM pairs a CROSS JOIN (VALUES ('ordinary'), ('verification')) x(traffic)
  LEFT JOIN evidence e ON e.model = a.model AND e.traffic = x.traffic
  GROUP BY a.logical, a.local_models, a.model, a.engine, a.driver_id, x.traffic
)
SELECT json_build_object(
  'since', w.ts, 'as_of', now(), 'model', t.logical, 'local', t.local_models, 'remote', t.model,
  'verified_offers', f.verified, 'fresh_verified_offers', f.fresh,
  'traffic', t.traffic, 'samples', t.samples, 'usage_ok', t.usage_ok, 'receipt_ok', t.receipt_ok,
  'bound_v4_ok', t.bound_v4_ok, 'completed_current_fp', t.completed_current_fp,
  'missing_or_not_completed', t.samples - t.completed_current_fp,
  'evidence', CASE
    WHEN t.local_models IS NULL THEN 'missing_local_pair'
    WHEN t.samples = 0 THEN 'no_sample'
    WHEN t.receipt_ok = 0 THEN 'no_settled_v4_success'
    WHEN t.bound_v4_ok = 0 THEN 'no_same_generation_binding'
    WHEN f.verified = 0 THEN 'no_verified_offer'
    WHEN t.completed_current_fp = 0 THEN 'no_current_fp_completion'
    WHEN t.traffic = 'verification' THEN 'verification_only'
    ELSE 'ordinary_sample_observed' END)
FROM totals t CROSS JOIN window_start w
CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE o.verified) AS verified,
         count(*) FILTER (WHERE o.verified AND o.fresh) AS fresh
  FROM offers o WHERE o.model = t.model AND o.driver_id = t.driver_id AND o.engine_id = t.engine
) f
ORDER BY t.logical, t.model, t.traffic;
ROLLBACK;
