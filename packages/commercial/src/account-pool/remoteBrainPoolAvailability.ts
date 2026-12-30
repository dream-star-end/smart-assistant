import { isCommercialDeployment } from '../configRegistry/modelAvailability.js'
import { type RemoteDriverRegistryEntry, loadRemoteDriverRegistry } from './remotePool/registry.js'
import { verifyProfileReadyForV4, DEFAULT_MAX_PROBE_AGE_MS } from './remotePool/driftCoordinator.js'
import { type QueryRunner, query } from '../db/queries.js'
import { resolveProbedUpstreamModel } from './remotePool/modelResolution.js'

export function safeLoadRemoteDriverRegistry(): ReadonlyMap<string, RemoteDriverRegistryEntry> | null {
  try {
    return loadRemoteDriverRegistry()
  } catch {
    return null
  }
}

export function evaluateV4ProfileReadiness(
  r: Record<string, any>,
  regMap?: ReadonlyMap<string, RemoteDriverRegistryEntry> | null,
  nowMs?: number,
):
  | { isV4: false }
  | { isV4: true; ready: true }
  | { isV4: true; ready: false; reason: 'reverify' | 'stale' } {
  const driverId = typeof r.driver_id === 'string' ? r.driver_id.trim() : ''
  if (!driverId) return { isV4: false }
  const resolvedRegMap = regMap instanceof Map ? regMap : safeLoadRemoteDriverRegistry()
  const reg = resolvedRegMap?.get(driverId)
  if (!reg) {
    return r.execution_ready === true
      ? { isV4: true, ready: true }
      : { isV4: true, ready: false, reason: 'reverify' }
  }
  const check = verifyProfileReadyForV4(
    r,
    reg.driverDigest,
    reg.coreDigest,
    nowMs ?? Date.now(),
    DEFAULT_MAX_PROBE_AGE_MS,
  )
  if (check.ready) {
    return { isV4: true, ready: true }
  }
  return { isV4: true, ready: false, reason: check.reason }
}

export async function countEligibleEnabledRemoteOffers(
  canonicalModelId: string,
  runner?: QueryRunner,
): Promise<number> {
  const legacyRes = isCommercialDeployment() ? null : await query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
       FROM remote_model_offers o
       JOIN remote_agent_profiles p ON p.id = o.profile_id
       JOIN remote_agent_nodes n ON n.id = p.node_id
      WHERE o.canonical_model_id = $1
        AND o.enabled = TRUE
        AND p.driver_id IS NULL
        AND (p.engine NOT IN ('codex', 'antigravity') OR (p.engine = 'codex' AND p.execution_ready=TRUE AND p.runner_mode='app-server'
          AND p.execution_manifest->>'backendKind'='codex-app-server-v1'
          AND p.execution_manifest->>'authEpoch'=p.auth_epoch
          AND p.execution_manifest->>'snapshotSha256'=p.probe_snapshot->>'snapshot_sha256'
          AND p.execution_manifest->>'controllerSha256'=p.probe_snapshot#>>'{execution_snapshot,controllerSha256}'
          AND p.execution_manifest->>'gatewayRevision'='codex-remote-adapter-v1'
          AND p.execution_manifest->>'installed'='true' AND p.execution_manifest->>'text'='true'
          AND p.execution_manifest->>'e2eReceiptSha256' ~ '^[a-f0-9]{64}$'
          AND p.probe_snapshot->>'auth_present'='true' AND p.probe_snapshot->>'account_observed'='true'
          AND p.probe_snapshot->>'models_observed'='true' AND p.probe_snapshot->>'error_code' IS NULL))
        AND p.status IN ('active', 'degraded')
        AND (p.disabled_by IS NULL OR p.disabled_by <> 'admin')
        AND n.status IN ('active', 'degraded')
        AND (n.disabled_by IS NULL OR n.disabled_by <> 'admin')`,
    [canonicalModelId],
    runner,
  )
  let total = Number(legacyRes?.rows[0]?.cnt ?? 0)

  const v4Rows = (
    await query<Record<string, any>>(
      `SELECT p.*, o.upstream_model_id
         FROM remote_model_offers o
         JOIN remote_agent_profiles p ON p.id = o.profile_id
         JOIN remote_agent_nodes n ON n.id = p.node_id
        WHERE o.canonical_model_id = $1
          AND o.enabled = TRUE
          AND p.driver_id IS NOT NULL
          AND p.status IN ('active', 'degraded')
          AND (p.disabled_by IS NULL OR p.disabled_by <> 'admin')
          AND n.status IN ('active', 'degraded')
          AND (n.disabled_by IS NULL OR n.disabled_by <> 'admin')`,
      [canonicalModelId],
      runner,
    )
  ).rows
  if (v4Rows.length > 0) {
    const regMap = loadRemoteDriverRegistry()
    const nowMs = Date.now()
    for (const row of v4Rows) {
      const reg = regMap.get(String(row.driver_id))
      if (!reg) continue
      if (row.engine_id && String(row.engine_id) !== reg.engineId) continue
      const check = verifyProfileReadyForV4(
        row,
        reg.driverDigest,
        reg.coreDigest,
        nowMs,
        DEFAULT_MAX_PROBE_AGE_MS,
      )
      if (!check.ready) continue
      if (resolveProbedUpstreamModel(String(row.driver_id), String(row.upstream_model_id), check.snapshot) !== null) {
        total += 1
      }
    }
  }
  return total
}

/**
 * Pure aggregation rule for a shared `<base>-remote` catalog entry across multiple nodes/profiles (B7 & B9):
 * - Member offers are profile-scoped; the catalog entry stays available as long as `nextActiveOfferCount > 0`.
 * - If a global catalog admin disabled the model while active pool offers already existed (`existingCatalogState === 'disabled' && prevActiveOfferCount > 0`),
 *   a profile-level offer update never overrides that global admin disable.
 * - Unless the multi-node remote execution backend is enabled (`executionEnabled === true`), new remote pool models
 *   stay `staged` (and `pricingEnabled = false`) so unrouted models are never falsely advertised as active/public.
 */
export function computeAggregatedRemoteCatalogState(input: {
  prevActiveOfferCount: number
  nextActiveOfferCount: number
  existingCatalogState: 'staged' | 'active' | 'disabled' | null
  executionEnabled: boolean
  poolAutoDisabled?: boolean
}): {
  catalogState: 'staged' | 'active' | 'disabled'
  pricingEnabled: boolean
  globalAdminDisabled: boolean
} {
  const globalAdminDisabled =
    input.existingCatalogState === 'disabled' && input.poolAutoDisabled !== true
  if (globalAdminDisabled) {
    return {
      catalogState: 'disabled',
      pricingEnabled: false,
      globalAdminDisabled: true,
    }
  }
  const hasPoolAvailability = input.nextActiveOfferCount > 0
  if (hasPoolAvailability && input.executionEnabled) {
    return {
      catalogState: 'active',
      pricingEnabled: true,
      globalAdminDisabled: false,
    }
  }
  if (
    input.existingCatalogState === 'active' ||
    input.existingCatalogState === 'disabled'
  ) {
    return {
      catalogState: 'disabled',
      pricingEnabled: false,
      globalAdminDisabled: false,
    }
  }
  return {
    catalogState: 'staged',
    pricingEnabled: false,
    globalAdminDisabled: false,
  }
}

/**
 * OCV5-961: Pure remote-pool auto-recovery (`disabled` with `pool_auto_disabled = true`
 * transitioning back to `active` without execution-field drift) is a non-tightening
 * availability restoration that must NOT bump global `model_security_epoch`.
 */
export function isPureRemoteAutoRecoveryTransition(input: {
  readonly prevState: 'staged' | 'active' | 'disabled' | null
  readonly nextState: 'staged' | 'active' | 'disabled'
  readonly poolAutoDisabled: boolean
  readonly executionDrift?: boolean
  readonly needsFreshCatalogEntry?: boolean
}): boolean {
  return (
    input.prevState === 'disabled' &&
    input.poolAutoDisabled === true &&
    input.nextState === 'active' &&
    input.executionDrift !== true &&
    input.needsFreshCatalogEntry !== true
  )
}
