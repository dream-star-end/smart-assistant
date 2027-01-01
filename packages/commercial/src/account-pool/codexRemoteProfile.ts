import { REMOTE_PROFILE_POLICIES, remoteProfilePolicy } from './remoteBrainPoolModels.js'
import { createHash } from 'node:crypto'
import { isRecord } from '@openclaude/kernel'
import {
  PLATFORM_REASONING_EFFORTS, isCodexLocalPersistentModel, isCodexLocalUltraModel,
  remoteCodexBaseId, remoteCodexNativeAvailable, turnLanePolicy, remoteCodexServiceTiers, validateRemoteProbeSnapshot,
  REMOTE_DRIVER_BACKEND, type RemoteCodexOptions, type RemoteExecutionBackend, type RemoteProbeSnapshot,
} from '@openclaude/protocol'
import type { Pool } from 'pg'
import { rootLogger } from '../logging/logger.js'
import { loadRemoteDriverRegistry, type RemoteDriverRegistryEntry } from './remotePool/registry.js'
import type { ModelExecutionDescriptor } from '../billing/modelCatalog.js'
import { verifyProfileReadyForV4 } from './remotePool/driftCoordinator.js'
import { matchesCodexDriverRoute } from '../providers/engineRouting.js'

const log = rootLogger.child({ subsys: 'codex-remote-profile' })

export interface CodexExecutionSnapshot {
  version: 1
  modelList: Array<Record<string, any>>
  modelCatalog: { models: Array<Record<string, any>> }
  cliSha256: string; nativeSha256: string; controllerSha256: string
}
export function parseCodexExecutionSnapshot(raw: unknown): CodexExecutionSnapshot {
  const s = raw as CodexExecutionSnapshot
  if (!s || s.version !== 1 || !Array.isArray(s.modelList) || !s.modelList.length || !Array.isArray(s.modelCatalog?.models) ||
    ![s.cliSha256, s.nativeSha256, s.controllerSha256].every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)))
    throw new Error('CODEX_EXECUTION_SNAPSHOT_INVALID')
  const ids = s.modelList.map(m => m.model ?? m.id)
  if (ids.some(x => typeof x !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,56}$/.test(x)) ||
    new Set(ids).size !== ids.length || s.modelCatalog.models.length !== ids.length ||
    new Set(s.modelCatalog.models.map(m => m.slug)).size !== ids.length ||
    s.modelCatalog.models.some(m => !ids.includes(m.slug))) throw new Error('CODEX_EXECUTION_SNAPSHOT_INVALID')
  return structuredClone(s)
}
// Commissioning and live readiness must agree on this exact legacy runner.
// Admission, freshness and observed-model checks remain specific to each path.
export function matchesCodexAppServer(profile: Record<string, unknown>): boolean {
  const policy = remoteProfilePolicy(profile.engine)
  return policy === REMOTE_PROFILE_POLICIES.codex && profile.runner_mode === policy.runner
}

export function codexExecutionReady(profile: Record<string, any>): boolean {
  const p = profile.probe_snapshot, m = profile.execution_manifest
  try {
    const s = parseCodexExecutionSnapshot(p?.execution_snapshot)
    return matchesCodexAppServer(profile) && profile.execution_ready === true &&
      p.probe_schema_version === REMOTE_PROFILE_POLICIES.codex.schemaVersion && p.source === REMOTE_PROFILE_POLICIES.codex.source && p.freshness === 'cli-observed' &&
      p.auth_present === true && p.account_observed === true && p.models_observed === true && !p.error_code &&
      m?.version === 1 && m.backendKind === REMOTE_PROFILE_POLICIES.codex.backend && m.authEpoch === profile.auth_epoch &&
      m.snapshotSha256 === p.snapshot_sha256 && m.controllerSha256 === s.controllerSha256 &&
      m.gatewayRevision === 'codex-remote-adapter-v1' && /^[a-f0-9]{64}$/.test(m.e2eReceiptSha256) &&
      m.installed === true && m.text === true
  } catch { return false }
}
export function projectCodexRemoteCapabilities(profile: Record<string, any>, upstream: string) {
  const snapshot = parseCodexExecutionSnapshot(profile.probe_snapshot?.execution_snapshot)
  const model = snapshot.modelList.find(m => (m.model ?? m.id) === upstream)
  if (!model || model.hidden === true) throw new Error('CODEX_MODEL_NOT_OBSERVED')
  const observed = Array.isArray(model.supportedReasoningEfforts)
    ? model.supportedReasoningEfforts.map((e: any) => e.reasoningEffort) : []
  // Turn-only levels must never enter a default, delegated or preheat effort list.
  const supported = observed.filter((e: any) => e !== 'ultra' && e !== 'persistent')
  if (supported.some((e: any) => !PLATFORM_REASONING_EFFORTS.includes(e)) || new Set(observed).size !== observed.length)
    throw new Error('CODEX_REASONING_PROFILE_INVALID')
  const def = model.defaultReasoningEffort ?? null
  // Never invent a remote default or let an omitted effort fall back to native ultra.
  if (def !== null && !supported.includes(def)) throw new Error('CODEX_REASONING_PROFILE_INVALID')
  const tiers = Array.isArray(model.serviceTiers) && model.serviceTiers.every((t: unknown) => typeof t === 'string') ? model.serviceTiers : []
  const image = Array.isArray(model.inputModalities) && model.inputModalities.includes('image')
  return {
    // The segment-1 controller deliberately only accepts text input. Never advertise unreachable vision/Fast.
    supports_vision: false,
    reasoning: { supported, codex_model_default: def },
    ccb: { capability_zero: false, supports_thinking: false },
    remote: { source: 'codex-app-server:model/list', observed_service_tiers: tiers, observed_vision: image,
      service_tiers: [], supports_fast: false },
  }
}
export function codexManifestHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** A V4 offer may use only the current verified snapshot. Pending additions
 * from a newer probe are intentionally not part of this model set. */
export function verifiedCodexOfferProbe(profile: Record<string, any>): RemoteProbeSnapshot {
  const probe = checkedCodexProbe(profile, loadRemoteDriverRegistry().get('codex'))
  if (!probe) throw new Error('CODEX_EXECUTION_NOT_READY')
  return probe
}

function checkedCodexProbe(profile: Record<string, unknown>, reg: RemoteDriverRegistryEntry | undefined): RemoteProbeSnapshot | undefined {
  const manifest = profile.execution_manifest
  if (!reg || !matchesCodexDriverRoute(profile, reg) ||
      !isRecord(manifest) || manifest.backendKind !== REMOTE_DRIVER_BACKEND ||
      manifest.driverDigest !== reg.driverDigest || manifest.coreDigest !== reg.coreDigest) {
    return undefined
  }
  const check = verifyProfileReadyForV4(profile, reg.driverDigest, reg.coreDigest)
  if (!check.ready || check.snapshot.driverId !== reg.driverId || check.snapshot.engineId !== reg.engineId ||
      check.snapshot.driverVersion !== reg.driverVersion || check.snapshot.source !== REMOTE_PROFILE_POLICIES.codex.source) {
    return undefined
  }
  return check.snapshot
}

export function projectCodexV4OfferCapabilities(probe: RemoteProbeSnapshot, upstream: string) {
  const model = probe.models.find(m => m.upstreamModelId === upstream)
  if (!model) throw new Error('CODEX_MODEL_NOT_OBSERVED')
  // Ultra/Persistent stay turn-only, advertised independently via remoteCodexOptionsForProbe.
  const supported = model.supportedEfforts.filter(e => e !== 'ultra' && e !== 'persistent')
  const def = model.defaultEffort
  if (new Set(supported).size !== supported.length ||
      supported.some(e => !PLATFORM_REASONING_EFFORTS.some(level => level === e)) ||
      (def !== null && !supported.includes(def))) throw new Error('CODEX_REASONING_PROFILE_INVALID')
  return {
    supports_vision: model.supportsVision,
    reasoning: { supported, codex_model_default: def },
    ccb: { capability_zero: false, supports_thinking: false },
  }
}

/** V4 operates independently of the legacy segment-1 capability profile above.
 * A saved selection can outlive a deployment; verify it again before signing. */
export function remoteCodexOptionsForProbe(id: string, raw: unknown): RemoteCodexOptions | undefined {
  const base = remoteCodexBaseId(id)
  if (!base) return
  const probe = validateRemoteProbeSnapshot(raw)
  if (probe.driverId !== 'codex' || !turnLanePolicy(probe.engineId).remoteCodexOptions || !probe.authPresent || !probe.accountObserved) return
  const model = probe.models.find(m => m.upstreamModelId === base)
  if (!model) return
  const native = remoteCodexNativeAvailable(probe.cliVersion)
  return {
    ultra: native && isCodexLocalUltraModel(base) && model.supportedEfforts.includes('ultra'),
    persistent: native && isCodexLocalPersistentModel(base) && model.supportedEfforts.includes('persistent'),
    service_tiers: remoteCodexServiceTiers(id, probe, model),
  }
}

// Legacy app-server offers separated what the CLI observed from what its text-only
// controller could carry. Only exact twins on a verified V4 transport may lift that
// old transport ceiling. A plain catalog false with no observation is not eligible.
export function isLegacyCodexVisionTwin(d: ModelExecutionDescriptor | null): boolean {
  if (!d || d.placement !== 'remote_pool' || !turnLanePolicy(d.engine).remoteCodexOptions ||
      d.capabilityProfile.supportsVision || d.capabilityProfile.remote?.observed_vision !== true) return false
  const base = remoteCodexBaseId(d.canonicalModel)
  return !!base && base === d.upstreamModelId
}

/** The receipt is request-scoped and must belong to this exact admitted object.
 * Neither a cached picker hint nor another generation can authorize an image. */
export function hasSelectedCodexVision(
  backend: RemoteExecutionBackend | undefined,
  verified: RemoteExecutionBackend | undefined,
): boolean {
  return !!backend && backend === verified && backend.kind === REMOTE_DRIVER_BACKEND &&
    backend.driverId === 'codex' && backend.engineId === backend.driverId &&
    backend.authorityEngine === backend.engineId
}

let codexDriver: RemoteDriverRegistryEntry | undefined

function intersectRemoteCodexOptions(
  prev: RemoteCodexOptions | undefined,
  next: RemoteCodexOptions,
): RemoteCodexOptions {
  if (!prev) return next
  return {
    ultra: prev.ultra && next.ultra,
    persistent: prev.persistent && next.persistent,
    service_tiers: prev.service_tiers.filter(t => next.service_tiers.includes(t)),
  }
}

/** One read for all visible twins. Prefer the intersection of healthy active
 * current-driver profiles so a single degraded, rolling-upgrade, or malformed
 * probe row cannot wipe out the healthy pool's advertised capabilities. */
export async function readRemoteCodexOptions(pool: Pool, ids: readonly string[], onVerifiedVision?: (id: string) => void) {
  const options = new Map<string, RemoteCodexOptions>()
  const twins = ids.filter(id => remoteCodexBaseId(id))
  if (!twins.length) return options
  codexDriver ??= loadRemoteDriverRegistry().get('codex')
  if (!codexDriver) return options
  const { rows } = await pool.query<{
    id: string; upstream: string; current_driver: boolean; healthy_active: boolean; probe: unknown
  }>(`SELECT o.canonical_model_id AS id, o.upstream_model_id AS upstream,
            p.execution_manifest->>'driverDigest' = $2 AS current_driver,
            (p.status = 'active' AND n.status = 'active') AS healthy_active,
            p.probe_snapshot AS probe, p.engine, p.engine_id, p.driver_id, p.execution_ready,
            p.verified_fingerprint, p.last_probe_ok_at,
            jsonb_build_object('backendKind',p.execution_manifest->>'backendKind',
              'coreDigest',p.execution_manifest->>'coreDigest', 'driverDigest',p.execution_manifest->>'driverDigest',
              'policySha256',p.execution_manifest->>'policySha256') AS execution_manifest
       FROM remote_model_offers o
       JOIN remote_agent_profiles p ON p.id=o.profile_id
       JOIN remote_agent_nodes n ON n.id=p.node_id
      WHERE o.canonical_model_id=ANY($1::text[]) AND o.enabled
        AND p.engine='codex' AND p.driver_id='codex' AND p.execution_ready
        AND p.execution_manifest->>'backendKind'='remote-driver-v4' AND p.verified_fingerprint IS NOT NULL
        AND p.status IN ('active','degraded') AND p.disabled_by IS DISTINCT FROM 'admin'
        AND n.status IN ('active','degraded') AND n.disabled_by IS DISTINCT FROM 'admin'`, [twins, codexDriver.driverDigest])
  const healthyOptions = new Map<string, RemoteCodexOptions>()
  const degradedOptions = new Map<string, RemoteCodexOptions>()
  for (const row of rows) {
    if (!row.current_driver || row.upstream !== remoteCodexBaseId(row.id)) continue
    let next: RemoteCodexOptions | undefined
    try {
      next = remoteCodexOptionsForProbe(row.id, row.probe)
    } catch (err) {
      log.warn('codex_remote_probe_snapshot_invalid', {
        canonicalModelId: row.id,
        healthyActive: Boolean(row.healthy_active),
        err: err instanceof Error ? err.message : String(err),
      })
      continue
    }
    if (!next) continue
    if (onVerifiedVision) {
      // Unlike saved picker defaults, images are a required capability. A single
      // eligible offer is sufficient; the actual selected lane is rechecked at sign.
      const probe = checkedCodexProbe({ ...row, probe_snapshot: row.probe }, codexDriver)
      if (probe?.models.some(m => m.upstreamModelId === row.upstream && m.supportsVision)) onVerifiedVision(row.id)
    }
    const bucket = row.healthy_active ? healthyOptions : degradedOptions
    bucket.set(row.id, intersectRemoteCodexOptions(bucket.get(row.id), next))
  }
  for (const id of new Set(twins)) {
    const resolved = healthyOptions.get(id) ?? degradedOptions.get(id)
    if (resolved) options.set(id, resolved)
  }
  return options
}
