/**
 * OCV5-1149 P1-1a — Shared Inference Pool Driver Primitives & Validation Helpers.
 *
 * Pure value/type primitives shared by `PoolTurnRunner`, `LocalPoolDriver`, and
 * `RemotePoolV5Driver` (`CreditBudgetGuard`, `InferencePoolDriverError`, capability
 * manifest builders, admission validation, receipt builder, and tool-host reaping).
 *
 * Architecture invariants:
 * - Zero `node:sqlite`, `process.env`, network APIs, forbidden crypto primitives, or engine special cases.
 */
import {
  type JobLifecycleClass,
  type ModelAuthorityEngine,
  remoteCanonicalSha256,
} from '@openclaude/protocol'
import {
  type DriverCapabilityManifest,
  type InferenceEngineFamily,
  type InferencePoolKind,
  type InferenceServiceTier,
  type LogicalModelCapability,
  type NormalizedUsageCounters,
  type PlatformReasoningEffort,
  type RequiredTurnCapabilities,
  type TurnReceiptV5,
  type TurnReceiptV5Body,
  type UnifiedTurnInputBlock,
  type UnifiedTurnRequest,
  checkCapabilitySuperset,
  computeEffectiveModelCapabilities,
  computeTurnReceiptV5Digests,
  validateDriverCapabilityManifest,
  validateTurnReceiptV5,
  validateUnifiedTurnRequest,
} from '@openclaude/protocol/inference-pool'
import type {
  ExecEnvJobRegistry,
  ExecEnvReapStopProof,
  ToolBrokerServer,
} from '../execEnv/index.js'

const IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SHA256_RE = /^[a-f0-9]{64}$/

const DRIVER_EXTENSION_KEYS: ReadonlySet<string> = new Set([
  'requiredCapabilities',
  'retryContext',
  'creditBudgetFen',
  'frozenPlatformPrompt',
  'stickyHomeKey',
  'leaseId',
  'operationId',
  'laneGeneration',
  'consultTurnConfig',
])

const SERVICE_TIER_MULTIPLIER_BPS: Readonly<Record<InferenceServiceTier, bigint>> = Object.freeze({
  standard: 100n,
  fast: 150n,
  ultrafast: 200n,
})

export const DEFAULT_UNIFIED_USAGE_SEMANTICS = 'unified_pool_v5'

export const ZERO_USAGE_COUNTERS: NormalizedUsageCounters = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
})

export class InferencePoolDriverError extends Error {
  readonly code: string
  readonly details?: readonly string[]

  constructor(code: string, message?: string, details?: readonly string[]) {
    super(message ?? code)
    this.name = 'InferencePoolDriverError'
    this.code = code
    if (details !== undefined) this.details = Object.freeze([...details])
  }
}

export interface DriverTurnRetryContext {
  readonly priorDispatched?: boolean
  readonly attempt?: number
  readonly reason?: string
}

export interface DriverTurnRequest extends UnifiedTurnRequest {
  readonly requiredCapabilities?: RequiredTurnCapabilities
  readonly retryContext?: DriverTurnRetryContext
  readonly creditBudgetFen?: bigint
  readonly frozenPlatformPrompt?: string
  readonly stickyHomeKey?: string
  readonly leaseId?: string
  readonly operationId?: string
  readonly laneGeneration?: number
  readonly consultTurnConfig?: {
    readonly configVersion: string
    readonly turnIndex: number
  }
}

export interface DriverAdmission {
  readonly admissionId: string
  readonly operationId: string
  readonly laneGeneration: number
}

export interface AbandonResult {
  readonly abandoned: true
  readonly zeroSettled: true
}

export interface StopLaneResult {
  readonly driverStopped: boolean
  readonly toolHostStopped: boolean
  readonly reapProof?: ExecEnvReapStopProof
}

export type CreditEstimatorFn = (
  usage: NormalizedUsageCounters,
  serviceTier: InferenceServiceTier,
) => bigint

export interface DriverModelCapabilityTriplet {
  readonly probed: LogicalModelCapability
  readonly transport: LogicalModelCapability
  readonly catalog: LogicalModelCapability
}

export interface BuildDriverCapabilityManifestOptions {
  readonly poolKind?: InferencePoolKind
  readonly engineFamily: InferenceEngineFamily
  readonly authorityEngine: ModelAuthorityEngine
  readonly driverId: string
  readonly driverVersion: string
  readonly observedAt?: string
  readonly models: readonly DriverModelCapabilityTriplet[]
}

export function defaultEstimateCreditsFen(
  usage: NormalizedUsageCounters,
  serviceTier: InferenceServiceTier,
): bigint {
  const mult = SERVICE_TIER_MULTIPLIER_BPS[serviceTier]
  const weightedTokens =
    BigInt(usage.inputTokens) +
    BigInt(usage.outputTokens) * 4n +
    BigInt(usage.cacheWriteTokens) +
    BigInt(usage.cacheReadTokens) / 10n +
    BigInt(usage.reasoningTokens ?? 0) * 4n
  if (weightedTokens <= 0n) return 0n
  const raw = (weightedTokens * mult + 999n) / 1000n
  return raw > 0n ? raw : 1n
}

export function safeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
}

export function sanitizeIdentifier(raw: string | undefined, fallback: string): string {
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/[^A-Za-z0-9._:-]/g, '_')
    if (cleaned.length > 0 && IDENT_RE.test(cleaned)) return cleaned.slice(0, 128)
  }
  return fallback
}

export function sanitizeModelId(raw: string | undefined, fallback: string): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase()
    if (MODEL_ID_RE.test(trimmed)) return trimmed
  }
  return fallback
}

export function isSha256Hex(raw: unknown): raw is string {
  return typeof raw === 'string' && SHA256_RE.test(raw)
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function hasVisionInputBlocks(input: readonly UnifiedTurnInputBlock[]): boolean {
  for (const block of input) {
    if (block.type === 'image_ref') return true
    if (block.type === 'blob_ref' && block.mimeType.startsWith('image/')) return true
  }
  return false
}

export function extractCoreUnifiedTurnRequest(req: DriverTurnRequest): Record<string, unknown> {
  const core: Record<string, unknown> = {}
  const raw = req as unknown as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (DRIVER_EXTENSION_KEYS.has(key)) continue
    if (raw[key] !== undefined) core[key] = raw[key]
  }
  return core
}

export function deriveRequiredCapabilities(
  validated: UnifiedTurnRequest,
  explicit?: RequiredTurnCapabilities,
): RequiredTurnCapabilities {
  const needsVision = Boolean(explicit?.needsVision) || hasVisionInputBlocks(validated.input)
  const reasoningEffort: PlatformReasoningEffort | undefined =
    explicit?.reasoningEffort ?? validated.reasoningEffort
  const serviceTier: InferenceServiceTier | undefined =
    explicit?.serviceTier ?? validated.serviceTier
  const readOnly = Boolean(explicit?.readOnly) || Boolean(validated.readOnly)
  const consultTurn = Boolean(explicit?.consultTurn) || Boolean(validated.consultTurn)
  const hermeticNoTools = Boolean(explicit?.hermeticNoTools) || Boolean(validated.hermeticNoTools)
  const needsSwarm = Boolean(explicit?.needsSwarm) || Boolean(validated.needsSwarm)

  return Object.freeze({
    ...(needsVision ? { needsVision: true } : {}),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(serviceTier === undefined ? {} : { serviceTier }),
    ...(readOnly ? { readOnly: true } : {}),
    ...(consultTurn ? { consultTurn: true } : {}),
    ...(hermeticNoTools ? { hermeticNoTools: true } : {}),
    ...(needsSwarm ? { needsSwarm: true } : {}),
  })
}

export function assertAdmitEligibility(
  manifest: DriverCapabilityManifest,
  req: DriverTurnRequest,
): {
  readonly validated: UnifiedTurnRequest
  readonly requiredCapabilities: RequiredTurnCapabilities
  readonly matchedModel: LogicalModelCapability
} {
  if (req.retryContext?.priorDispatched === true) {
    throw new InferencePoolDriverError(
      'POST_DISPATCH_CROSS_POOL_REPLAY_FORBIDDEN',
      'POST_DISPATCH_CROSS_POOL_REPLAY_FORBIDDEN',
    )
  }
  const validated = validateUnifiedTurnRequest(extractCoreUnifiedTurnRequest(req))
  const requiredCapabilities = deriveRequiredCapabilities(validated, req.requiredCapabilities)
  const check = checkCapabilitySuperset(manifest, validated.logicalModel, requiredCapabilities)
  if (!check.satisfied || !check.matchedModel) {
    const reasons = check.unsatisfiedReasons.join(',')
    throw new InferencePoolDriverError(
      'CAPABILITY_UNSATISFIED',
      `CAPABILITY_UNSATISFIED:${reasons}`,
      check.unsatisfiedReasons,
    )
  }
  return { validated, requiredCapabilities, matchedModel: check.matchedModel }
}

export function buildDriverCapabilityManifest(
  opts: BuildDriverCapabilityManifestOptions,
  defaultPoolKind: InferencePoolKind,
): DriverCapabilityManifest {
  const models: LogicalModelCapability[] = opts.models.map((entry) =>
    computeEffectiveModelCapabilities(entry.probed, entry.transport, entry.catalog),
  )
  return validateDriverCapabilityManifest({
    schemaVersion: 5,
    poolKind: opts.poolKind ?? defaultPoolKind,
    engineFamily: opts.engineFamily,
    authorityEngine: opts.authorityEngine,
    driverId: opts.driverId,
    driverVersion: opts.driverVersion,
    observedAt: opts.observedAt ?? new Date().toISOString(),
    models,
  })
}

export function mergeUsageCountersMax(
  a: NormalizedUsageCounters,
  b: NormalizedUsageCounters,
): NormalizedUsageCounters {
  const reasoning =
    a.reasoningTokens === undefined && b.reasoningTokens === undefined
      ? undefined
      : Math.max(a.reasoningTokens ?? 0, b.reasoningTokens ?? 0)
  return Object.freeze({
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: Math.max(a.cacheWriteTokens, b.cacheWriteTokens),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  })
}

export function mapStopReasonToExecEnvReason(
  reason: string,
): 'completed' | 'revoked' | 'timeout' | 'host_evicted' | 'error' {
  const lower = reason.toLowerCase()
  if (lower.includes('timeout')) return 'timeout'
  if (lower.includes('evict')) return 'host_evicted'
  if (lower.includes('revok') || lower.includes('cancel') || lower.includes('abort')) {
    return 'revoked'
  }
  if (lower.includes('err') || lower.includes('fail')) return 'error'
  return 'completed'
}

export function buildValidatedTurnReceiptV5(params: {
  readonly poolKind: InferencePoolKind
  readonly engineFamily: InferenceEngineFamily
  readonly driverId: string
  readonly driverVersion: string
  readonly req: UnifiedTurnRequest
  readonly canonicalModel: string
  readonly upstreamModel: string
  readonly serviceTier: InferenceServiceTier
  readonly placementEpoch: number
  readonly usageSemantics: string
  readonly usage: NormalizedUsageCounters
  readonly status: 'success' | 'error' | 'interrupted'
  readonly errorCode?: string
  readonly rawEvidenceDigest: string
  readonly finalizedAt: string
}): TurnReceiptV5 {
  const normalizedUsage: NormalizedUsageCounters = Object.freeze({
    inputTokens: safeNonNegativeInt(params.usage.inputTokens),
    outputTokens: safeNonNegativeInt(params.usage.outputTokens),
    cacheReadTokens: safeNonNegativeInt(params.usage.cacheReadTokens),
    cacheWriteTokens: safeNonNegativeInt(params.usage.cacheWriteTokens),
    ...(params.usage.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: safeNonNegativeInt(params.usage.reasoningTokens) }),
  })
  const body: TurnReceiptV5Body = {
    version: 5,
    poolKind: params.poolKind,
    engineFamily: params.engineFamily,
    driverId: params.driverId,
    driverVersion: params.driverVersion,
    tenantId: params.req.tenantId,
    sessionKey: params.req.sessionKey,
    turnId: params.req.turnId,
    turnKey: params.req.turnKey,
    requestId: params.req.requestId,
    logicalModel: params.req.logicalModel,
    canonicalModel: sanitizeModelId(params.canonicalModel, params.req.logicalModel),
    upstreamModel: sanitizeModelId(params.upstreamModel, params.req.logicalModel),
    serviceTier: params.serviceTier,
    placementEpoch: Math.max(1, Math.floor(params.placementEpoch)),
    usageSemantics: sanitizeIdentifier(params.usageSemantics, DEFAULT_UNIFIED_USAGE_SEMANTICS),
    usage: normalizedUsage,
    status: params.status,
    ...(params.errorCode === undefined
      ? {}
      : { errorCode: sanitizeIdentifier(params.errorCode, 'engine_error') }),
    rawEvidenceDigest: isSha256Hex(params.rawEvidenceDigest)
      ? params.rawEvidenceDigest
      : remoteCanonicalSha256({
          domain: 'oc-raw-evidence-v5-fallback',
          turnId: params.req.turnId,
          requestId: params.req.requestId,
        }),
    finalizedAt: params.finalizedAt,
  }
  const digests = computeTurnReceiptV5Digests(body)
  return validateTurnReceiptV5({
    ...body,
    semanticDigest: digests.semanticDigest,
    receiptDigest: digests.receiptDigest,
  })
}

export class CreditBudgetGuard {
  readonly creditBudgetFen: bigint | undefined
  readonly serviceTier: InferenceServiceTier
  private readonly estimateCreditsFen: CreditEstimatorFn
  private readonly seenSamples = new Set<string>()
  private inputTokens = 0
  private outputTokens = 0
  private cacheReadTokens = 0
  private cacheWriteTokens = 0
  private reasoningTokens: number | undefined = undefined
  private creditsFen = 0n
  private exceeded = false

  constructor(opts: {
    readonly creditBudgetFen?: bigint
    readonly serviceTier: InferenceServiceTier
    readonly estimateCreditsFen?: CreditEstimatorFn
  }) {
    this.creditBudgetFen = opts.creditBudgetFen
    this.serviceTier = opts.serviceTier
    this.estimateCreditsFen = opts.estimateCreditsFen ?? defaultEstimateCreditsFen
  }

  get cumulativeCreditsFen(): bigint {
    return this.creditsFen
  }
  get budgetExceeded(): boolean {
    return this.exceeded
  }
  get sampleCount(): number {
    return this.seenSamples.size
  }
  get cumulativeUsage(): NormalizedUsageCounters {
    return Object.freeze({
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      ...(this.reasoningTokens === undefined ? {} : { reasoningTokens: this.reasoningTokens }),
    })
  }

  recordSample(
    sampleId: string,
    usage: NormalizedUsageCounters,
  ): { readonly duplicate: boolean; readonly justTriggered: boolean; readonly cumulativeCreditsFen: bigint } {
    if (this.seenSamples.has(sampleId)) {
      return { duplicate: true, justTriggered: false, cumulativeCreditsFen: this.creditsFen }
    }
    this.seenSamples.add(sampleId)
    const normalized: NormalizedUsageCounters = {
      inputTokens: safeNonNegativeInt(usage.inputTokens),
      outputTokens: safeNonNegativeInt(usage.outputTokens),
      cacheReadTokens: safeNonNegativeInt(usage.cacheReadTokens),
      cacheWriteTokens: safeNonNegativeInt(usage.cacheWriteTokens),
      ...(usage.reasoningTokens === undefined
        ? {}
        : { reasoningTokens: safeNonNegativeInt(usage.reasoningTokens) }),
    }
    this.inputTokens += normalized.inputTokens
    this.outputTokens += normalized.outputTokens
    this.cacheReadTokens += normalized.cacheReadTokens
    this.cacheWriteTokens += normalized.cacheWriteTokens
    if (normalized.reasoningTokens !== undefined) {
      this.reasoningTokens = (this.reasoningTokens ?? 0) + normalized.reasoningTokens
    }
    const delta = this.estimateCreditsFen(normalized, this.serviceTier)
    if (delta > 0n) this.creditsFen += delta
    let justTriggered = false
    if (this.creditBudgetFen !== undefined && !this.exceeded && this.creditsFen >= this.creditBudgetFen) {
      this.exceeded = true
      justTriggered = true
    }
    return { duplicate: false, justTriggered, cumulativeCreditsFen: this.creditsFen }
  }
}

export async function reapToolHostResources(params: {
  readonly leaseId: string
  readonly reason: string
  readonly jobRegistry?: ExecEnvJobRegistry
  readonly toolBroker?: ToolBrokerServer
}): Promise<{ readonly touched: boolean; readonly reapProof?: ExecEnvReapStopProof }> {
  let touched = false
  let reapProof: ExecEnvReapStopProof | undefined
  if (params.jobRegistry) {
    const classesToReap: readonly JobLifecycleClass[] = ['ephemeral_turn']
    reapProof = await params.jobRegistry.reapByClass(params.leaseId, classesToReap, {
      reason: mapStopReasonToExecEnvReason(params.reason),
    })
    touched = true
  }
  if (params.toolBroker) {
    params.toolBroker.markLeaseDisconnected(params.leaseId, params.reason)
    touched = true
  }
  return { touched, ...(reapProof === undefined ? {} : { reapProof }) }
}
