import {
  type InferencePoolKind,
  type AuthorityEngineKind,
  AUTHORITY_ENGINE_KINDS,
  INFERENCE_SERVICE_TIERS,
  PLATFORM_REASONING_EFFORTS,
  type InferenceEngineFamily,
  type PlatformReasoningEffort,
  type InferenceServiceTier,
  type LogicalModelCapability,
  type LogicalModelPoolBinding,
  resolveLogicalModelId,
  supportedServiceTiers,
  turnLanePolicy,
} from '@openclaude/protocol'
import type {
  ModelCapabilityProfile,
  ModelCatalogState,
  ModelPlacement,
} from '../../billing/modelCatalog.js'

export const DEFAULT_LOCAL_POOL_PRIORITY = 50
export const DEFAULT_REMOTE_POOL_PRIORITY = 100

export type ExecutableInferencePoolKind = 'local_pool' | 'remote_pool'

export type BindingTupleValidationFailureCode =
  | 'MODEL_POOL_KIND_UNSUPPORTED'
  | 'MODEL_POOL_ENGINE_UNSUPPORTED'
  | 'MODEL_POOL_PLACEMENT_MISMATCH'
  | 'MODEL_POOL_DRIVER_MISMATCH'

export interface ValidateExecutableBindingTupleInput {
  readonly poolKind: InferencePoolKind
  readonly driverId: string
  readonly catalogEntry: {
    readonly engine: string
    readonly placement?: string | null
  }
}

export type ValidateExecutableBindingTupleResult =
  | {
      readonly ok: true
      readonly poolKind: ExecutableInferencePoolKind
      readonly authEngine: AuthorityEngineKind
      readonly expectedDriverId: string
    }
  | {
      readonly ok: false
      readonly code: BindingTupleValidationFailureCode
      readonly message: string
    }

export interface PoolTransitionRequirement {
  readonly fromPoolKind: ExecutableInferencePoolKind
  readonly toPoolKind: ExecutableInferencePoolKind
}

const AUTHORITY_ENGINE_SET: ReadonlySet<string> = new Set<string>(AUTHORITY_ENGINE_KINDS)
const VALID_SERVICE_TIER_SET: ReadonlySet<string> = new Set<string>(INFERENCE_SERVICE_TIERS)
const VALID_EFFORT_SET: ReadonlySet<string> = new Set<string>(PLATFORM_REASONING_EFFORTS)

/**
 * Authoritative mapping from `AuthorityEngineKind` to `InferenceEngineFamily`.
 * Matches `selfhostCrossPoolSelector.ts` (`cc`/`local-cc`, `codex`/`local-codex`, etc.).
 */
export const ENGINE_FAMILY_BY_AUTHORITY: Readonly<
  Record<AuthorityEngineKind, InferenceEngineFamily>
> = Object.freeze({
  ccb: 'cc',
  codex: 'codex',
  antigravity: 'antigravity',
  grok: 'grok',
  cursor: 'cursor',
  zcode: 'zcode',
  pi: 'pi',
})

const READ_ONLY_SUPPORT_BY_ENGINE: Readonly<Record<AuthorityEngineKind, boolean>> = Object.freeze({
  ccb: true,
  codex: true,
  antigravity: true,
  grok: false,
  cursor: false,
  zcode: false,
  pi: false,
})

const SWARM_SUPPORT_BY_ENGINE: Readonly<Record<AuthorityEngineKind, boolean>> = Object.freeze({
  ccb: true,
  codex: false,
  antigravity: true,
  grok: false,
  cursor: false,
  zcode: false,
  pi: false,
})

export interface CatalogBindingSourceEntry {
  readonly modelId: string
  readonly engine: string
  readonly upstreamModelId?: string | null
  readonly contextWindow?: number | null
  readonly capabilityProfile: ModelCapabilityProfile
  readonly state: ModelCatalogState | string
  readonly placement?: ModelPlacement | null
  readonly defaultEffort?: PlatformReasoningEffort | string | null
}

export interface DeriveLogicalModelBindingsOptions {
  readonly defaultRemotePriority?: number
  readonly defaultLocalPriority?: number
}

export interface SyncLogicalModelBindingsOptions extends DeriveLogicalModelBindingsOptions {
  readonly overwriteAdminOverrides?: boolean
}

export interface SyncLogicalModelBindingsResult {
  readonly synced: number
  readonly enabled: number
  readonly disabled: number
  readonly skipped: number
}

export type CatalogBindingSourceInput =
  | readonly CatalogBindingSourceEntry[]
  | { readonly entries: readonly CatalogBindingSourceEntry[] }
  | (() => Promise<
      | readonly CatalogBindingSourceEntry[]
      | { readonly entries: readonly CatalogBindingSourceEntry[] }
    >)

function isAuthorityEngine(value: string): value is AuthorityEngineKind {
  return AUTHORITY_ENGINE_SET.has(value)
}

function resolvePriority(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value
  }
  return fallback
}

function normalizeEffort(value: unknown): PlatformReasoningEffort | null {
  if (typeof value === 'string' && VALID_EFFORT_SET.has(value)) {
    return value as PlatformReasoningEffort
  }
  return null
}

function extractSupportedServiceTiers(entry: CatalogBindingSourceEntry): InferenceServiceTier[] {
  // A binding is the catalog ceiling, not a grant to a specific lane. V4
  // intersects this with the selected model's verified CLI/plan at admission.
  // The legacy remote metadata describes the retired v1 transport only.
  if (turnLanePolicy(entry.engine).remoteCodexOptions && entry.placement === 'remote_pool' &&
      entry.modelId === `${entry.upstreamModelId}-remote`) {
    return ['standard', ...supportedServiceTiers(entry.modelId)]
  }
  const tiers = new Set<InferenceServiceTier>(['standard'])
  const remoteCap = entry.capabilityProfile.remote
  if (remoteCap?.supports_fast === true) {
    tiers.add('fast')
  }
  for (const rawTier of remoteCap?.service_tiers ?? []) {
    if (VALID_SERVICE_TIER_SET.has(rawTier)) {
      tiers.add(rawTier as InferenceServiceTier)
    }
  }
  return [...tiers]
}

export function deriveLogicalModelCapabilityFromCatalogEntry(
  logicalModel: string,
  entry: CatalogBindingSourceEntry,
  authEngine: AuthorityEngineKind,
): LogicalModelCapability {
  const supportedEfforts = entry.capabilityProfile.reasoning.supported.filter((e) =>
    VALID_EFFORT_SET.has(e),
  )
  const defaultEffort =
    normalizeEffort(entry.defaultEffort) ??
    normalizeEffort(entry.capabilityProfile.reasoning.codexModelDefault)
  const readOnly = READ_ONLY_SUPPORT_BY_ENGINE[authEngine]
  const supportsVision =
    entry.capabilityProfile.supportsVision === true ||
    (entry.placement === 'remote_pool' &&
      entry.capabilityProfile.remote?.observed_vision === true)
  return Object.freeze({
    logicalModel,
    upstreamModelId: entry.upstreamModelId ?? entry.modelId,
    supportsVision,
    supportedEfforts: Object.freeze([...supportedEfforts]),
    defaultEffort,
    supportedServiceTiers: Object.freeze(extractSupportedServiceTiers(entry)),
    supportsReadOnly: readOnly,
    supportsConsultTurn: readOnly,
    // V4 supports an advisor *parent* via the container MCP. The isolated
    // no-tools child must be admitted separately on an eligible local path.
    supportsHermeticNoTools: readOnly && entry.placement !== 'remote_pool',
    supportsSwarm: SWARM_SUPPORT_BY_ENGINE[authEngine],
    supportsAdaptiveThinking: entry.capabilityProfile.ccb.supportsThinking === true,
    contextWindow: entry.contextWindow ?? null,
  })
}

export function resolveBindingDriverIdForEngine(
  authEngine: AuthorityEngineKind,
  poolKind: 'remote_pool' | 'local_pool',
): string {
  const family = ENGINE_FAMILY_BY_AUTHORITY[authEngine]
  return poolKind === 'remote_pool' ? family : `local-${family}`
}

/**
 * Single authoritative physical tuple validator for `(pool_kind, driver_id, canonical_model_id)`.
 *
 * Enforces Wave 1 executability invariants on both control-plane PUT and data-plane resolution:
 * - Rejects unsupported pools (including `box_pool`) with `MODEL_POOL_KIND_UNSUPPORTED`.
 * - Rejects non-authority engines with `MODEL_POOL_ENGINE_UNSUPPORTED`.
 * - Enforces exact placement match (`remote_pool` <-> `placement === 'remote_pool'`,
 *   `local_pool` <-> `placement !== 'remote_pool'`) with `MODEL_POOL_PLACEMENT_MISMATCH`.
 * - Enforces exact driver id (`resolveBindingDriverIdForEngine`) with `MODEL_POOL_DRIVER_MISMATCH`.
 */
export function validateExecutableBindingTuple(
  input: ValidateExecutableBindingTupleInput,
): ValidateExecutableBindingTupleResult {
  if (input.poolKind !== 'local_pool' && input.poolKind !== 'remote_pool') {
    return Object.freeze({
      ok: false as const,
      code: 'MODEL_POOL_KIND_UNSUPPORTED' as const,
      message: `pool_kind '${String(input.poolKind)}' is not supported in Wave 1`,
    })
  }
  const engine = input.catalogEntry.engine
  if (!isAuthorityEngine(engine)) {
    return Object.freeze({
      ok: false as const,
      code: 'MODEL_POOL_ENGINE_UNSUPPORTED' as const,
      message: `catalog engine '${String(engine)}' is not supported for pool bindings`,
    })
  }
  const isRemotePlacement = input.catalogEntry.placement === 'remote_pool'
  if (
    (input.poolKind === 'remote_pool' && !isRemotePlacement) ||
    (input.poolKind === 'local_pool' && isRemotePlacement)
  ) {
    return Object.freeze({
      ok: false as const,
      code: 'MODEL_POOL_PLACEMENT_MISMATCH' as const,
      message: `pool_kind '${input.poolKind}' does not match catalog placement '${input.catalogEntry.placement ?? 'local'}'`,
    })
  }
  const expectedDriverId = resolveBindingDriverIdForEngine(engine, input.poolKind)
  if (input.driverId !== expectedDriverId) {
    return Object.freeze({
      ok: false as const,
      code: 'MODEL_POOL_DRIVER_MISMATCH' as const,
      message: `driver_id '${input.driverId}' does not match expected driver '${expectedDriverId}' for engine '${engine}' and pool_kind '${input.poolKind}'`,
    })
  }
  return Object.freeze({
    ok: true as const,
    poolKind: input.poolKind,
    authEngine: engine,
    expectedDriverId,
  })
}

/**
 * Pure derivation of `LogicalModelPoolBinding` rows from `model_catalog` entries.
 *
 * - Processes ONLY `state === 'active' || state === 'disabled'` with `engine` in `AUTHORITY_ENGINE_KINDS`.
 * - Skips `staged`, `retired`, unknown engines, and malformed model ids.
 * - Deduplicates on `(logicalModelId, poolKind, driverId)` preferring `active` over `disabled`.
 */
export function deriveLogicalModelBindingsFromCatalog(
  entries: readonly CatalogBindingSourceEntry[],
  opts?: DeriveLogicalModelBindingsOptions,
): readonly LogicalModelPoolBinding[] {
  const remotePriority = resolvePriority(opts?.defaultRemotePriority, DEFAULT_REMOTE_POOL_PRIORITY)
  const localPriority = resolvePriority(opts?.defaultLocalPriority, DEFAULT_LOCAL_POOL_PRIORITY)
  const deduped = new Map<string, LogicalModelPoolBinding>()

  for (const entry of entries) {
    if (entry.state !== 'active' && entry.state !== 'disabled') {
      continue
    }
    if (!isAuthorityEngine(entry.engine)) {
      continue
    }
    let logicalModelId: string
    try {
      logicalModelId = resolveLogicalModelId(entry.modelId).logicalModel
    } catch {
      continue
    }
    const poolKind: 'remote_pool' | 'local_pool' =
      entry.placement === 'remote_pool' ? 'remote_pool' : 'local_pool'
    const driverId = resolveBindingDriverIdForEngine(entry.engine, poolKind)
    const priority = poolKind === 'remote_pool' ? remotePriority : localPriority
    const enabled = entry.state === 'active'
    const capabilities = deriveLogicalModelCapabilityFromCatalogEntry(
      logicalModelId,
      entry,
      entry.engine,
    )
    const candidate: LogicalModelPoolBinding = Object.freeze({
      logicalModelId,
      poolKind,
      driverId,
      canonicalModelId: entry.modelId.trim(),
      priority,
      capabilities,
      enabled,
    })

    const key = `${logicalModelId}\u0000${poolKind}\u0000${driverId}`
    const existing = deduped.get(key)
    if (!existing) {
      deduped.set(key, candidate)
    } else if (!existing.enabled && candidate.enabled) {
      // Active entry always supersedes disabled entry for the same binding key.
      deduped.set(key, candidate)
    }
  }

  return Object.freeze(
    [...deduped.values()].sort(
      (a, b) =>
        a.logicalModelId.localeCompare(b.logicalModelId) ||
        a.priority - b.priority ||
        a.driverId.localeCompare(b.driverId),
    ),
  )
}
