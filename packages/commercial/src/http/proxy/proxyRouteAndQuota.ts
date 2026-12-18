/** Route selection, provider health gate, upstream config validation, platform envelope, and static provider quota probe. */
import type { ServerResponse } from 'node:http'
import {
  type StaticRouteFallback,
  findRouteProviderForModel,
  getStaticProvider,
  staticRouteFallback,
} from '@openclaude/protocol'
import {
  apiKeyPoolConfiguredServices,
  apiKeyPoolHasMembers,
  selectApiKey,
} from '../../account-pool/apiKeyPool.js'
import { incrAnthropicProxyReject } from '../../admin/metrics.js'
import {
  getDegradedProviders,
  getHealthDegradedProviders,
  getProviderQuotaBlock,
  invalidateDegradedProvidersCache,
} from '../../admin/providerHealthGate.js'
import { claimProviderQuotaProbe } from '../../admin/providerQuotaCircuit.js'
import { proxyRuntimeFlags } from '../../config.js'
import type { rootLogger } from '../../logging/logger.js'
import { buildPlatformEnvelope } from '../../platform/platformEnvelopeBuilder.js'
import { recordUserImpactBestEffort } from '../../selfheal/userImpact.js'
import { type ApiKeyPoolWiring, scopedApiKeyPoolWiring } from './apiKeyPoolWiring.js'
import type { ModelAuthorityDecision } from './modelAuthorityGate.js'
import type { AnthropicProxyDeps } from './proxyDepsTypes.js'
import type { ProxyByteBudget } from './proxyIngressGuards.js'
import { PROXY_BYTE_BUDGET_LEGACY, type ProxyBody, errSummary, sendJsonError } from './shared.js'
import { STATIC_PROVIDER_META } from './staticProviderMeta.js'
import {
  UnroutableProviderError,
  type UpstreamRoute,
  checkCapabilityWithinCeiling,
  providerCapabilityCeiling,
  selectUpstreamRoute,
  validateUpstreamConfig,
} from './upstream.js'

type ProxyLog = ReturnType<typeof rootLogger.child>

export type ResolveAlternativesFn = (args: {
  gate: ModelAuthorityDecision | null
  pricing: AnthropicProxyDeps['pricing']
  uid: bigint
  deniedModelIds: ReadonlySet<string>
  degraded: ReadonlySet<string>
}) => string[]

export async function checkProviderHealthGate(args: {
  deps: AnthropicProxyDeps
  gate: ModelAuthorityDecision | null
  body: ProxyBody
  uid: bigint
  res: ServerResponse
  requestId: string
  userLog: ProxyLog
  getDeniedModelIds: () => Promise<ReadonlySet<string>>
  degradedAlternatives: ResolveAlternativesFn
}): Promise<
  { rejected: true } | { rejected: false; healthFallback: StaticRouteFallback | undefined }
> {
  const {
    deps,
    gate,
    body,
    uid,
    res,
    requestId,
    userLog,
    getDeniedModelIds,
    degradedAlternatives,
  } = args
  let healthFallback: StaticRouteFallback | undefined
  if (!proxyRuntimeFlags().providerHealthEnforce) {
    return { rejected: false, healthFallback }
  }
  const providerId = gate
    ? (gate.descriptor.providerId ?? undefined)
    : findRouteProviderForModel(body.model)?.id
  if (!providerId) {
    return { rejected: false, healthFallback }
  }
  const degradedSet = await getHealthDegradedProviders()
  const fallback =
    gate && degradedSet.has(providerId)
      ? staticRouteFallback(providerId, gate.descriptor.upstreamModelId ?? body.model)
      : undefined
  if (fallback && !degradedSet.has(fallback.providerId)) {
    healthFallback = fallback
    return { rejected: false, healthFallback }
  }
  if (degradedSet.has(providerId)) {
    const deniedModelIds = await getDeniedModelIds()
    const alts = degradedAlternatives({
      gate,
      pricing: deps.pricing,
      uid,
      deniedModelIds,
      degraded: degradedSet,
    })
    userLog.warn('proxy_provider_degraded', { model: body.model, provider: providerId })
    incrAnthropicProxyReject('provider_degraded')
    recordUserImpactBestEffort({
      conditionKey: `health.provider_degraded:${providerId}`,
      userId: uid,
      requestId,
      target: `provider:${providerId}`,
      failureCode: 'PROVIDER_DEGRADED',
      detail: { model: body.model, provider: providerId },
    })
    sendJsonError(
      res,
      503,
      'PROVIDER_DEGRADED',
      `${providerId} 服务商暂时不可用,建议改用:${alts.join('、') || '(暂无同类可用模型)'}`,
      requestId,
      { 'retry-after': '60' },
      { provider: providerId, alternatives: alts, retry_after_ms: 60_000 },
    )
    return { rejected: true }
  }
  return { rejected: false, healthFallback }
}

export function selectAndCheckRouteCeiling(args: {
  body: ProxyBody
  gate: ModelAuthorityDecision | null
  healthFallback: StaticRouteFallback | undefined
  deferLegacyUntilVerifiedBox: boolean
  rejectOverBudget: (budget: ProxyByteBudget) => boolean
  res: ServerResponse
  requestId: string
  userLog: ProxyLog
}): UpstreamRoute | null {
  const {
    body,
    gate,
    healthFallback,
    deferLegacyUntilVerifiedBox,
    rejectOverBudget,
    res,
    requestId,
    userLog,
  } = args
  let route: UpstreamRoute
  try {
    route = selectUpstreamRoute(
      body.model,
      gate
        ? {
            providerId: gate.descriptor.providerId,
            upstreamModelId: gate.descriptor.upstreamModelId,
          }
        : undefined,
    )
  } catch (err) {
    if (err instanceof UnroutableProviderError) {
      if (deferLegacyUntilVerifiedBox && rejectOverBudget(PROXY_BYTE_BUDGET_LEGACY)) return null
      userLog.error('proxy_unroutable_provider', {
        provider: err.providerId,
        model: body.model,
      })
      incrAnthropicProxyReject('model_config_invalid')
      sendJsonError(res, 503, 'MODEL_NOT_AVAILABLE', 'model not available', requestId)
      return null
    }
    throw err
  }
  if (healthFallback && route.kind === 'static') {
    userLog.info('proxy_static_fallback', {
      model: body.model,
      provider: route.provider.id,
      fallback: healthFallback.providerId,
      reason: 'provider_degraded',
    })
    route = {
      kind: 'static',
      provider: getStaticProvider(healthFallback.providerId),
      upstreamModel: healthFallback.upstreamModel,
    }
  }
  if (gate) {
    const violation = checkCapabilityWithinCeiling(
      {
        supportsVision: gate.descriptor.capabilityProfile.supportsVision,
        supportedEfforts: gate.descriptor.capabilityProfile.reasoning.supported,
      },
      providerCapabilityCeiling(route),
    )
    if (violation) {
      userLog.error('proxy_capability_exceeds_provider', {
        model: body.model,
        provider: gate.descriptor.providerId,
        violation,
      })
      incrAnthropicProxyReject('model_config_invalid')
      sendJsonError(res, 503, 'MODEL_NOT_AVAILABLE', 'model not available', requestId)
      return null
    }
  }
  return route
}

export function wireAndValidateUpstreamConfig(args: {
  deps: AnthropicProxyDeps
  route: UpstreamRoute
  body: ProxyBody
  res: ServerResponse
  requestId: string
  userLog: ProxyLog
}): Partial<ApiKeyPoolWiring> | null {
  const { deps, route, body, res, requestId, userLog } = args
  const poolWiring = scopedApiKeyPoolWiring(
    deps.apiKeyPoolEnabled,
    route.kind === 'static' ? route.provider.id : undefined,
    {
      apiKeyPoolConfigured: (service) => apiKeyPoolConfiguredServices().has(service),
      selectApiKey: (service, sticky, userId) =>
        selectApiKey(service, sticky, undefined, { userId }),
      apiKeyPoolHasMembers,
    },
  )
  const cfgErr = validateUpstreamConfig(route, {
    staticProviderKeys: deps.staticProviderKeys,
    apiKeyPoolConfigured: poolWiring.apiKeyPoolConfigured,
    boxConfigured: proxyRuntimeFlags().boxModelApi && deps.boxModel !== undefined,
  })
  if (cfgErr) {
    if (cfgErr.kind === 'box_not_configured') {
      incrAnthropicProxyReject('model_config_invalid')
      sendJsonError(res, 503, 'MODEL_NOT_AVAILABLE', 'model not available', requestId)
      return null
    }
    const meta = STATIC_PROVIDER_META[cfgErr.providerId]
    userLog.warn('proxy_static_provider_not_configured', {
      provider: cfgErr.providerId,
      model: body.model,
    })
    incrAnthropicProxyReject(meta.rejectMetricLabel)
    sendJsonError(
      res,
      503,
      meta.notConfiguredHttpCode,
      `${cfgErr.providerId} upstream not configured`,
      requestId,
    )
    return null
  }
  return poolWiring
}

export async function applyPhase5PlatformEnvelope(args: {
  deps: AnthropicProxyDeps
  containerIdBig: bigint | null
  route: UpstreamRoute
  uid: bigint
  body: ProxyBody
  res: ServerResponse
  requestId: string
  userLog: ProxyLog
}): Promise<boolean> {
  const { deps, containerIdBig, route, uid, body, res, requestId, userLog } = args
  if (containerIdBig === null && route.kind === 'oauth') {
    if (!deps.platformContextLoader || !deps.platformServerSecret) {
      userLog.error('phase5_envelope_misconfigured', {
        hasLoader: Boolean(deps.platformContextLoader),
        hasSecret: Boolean(deps.platformServerSecret),
      })
      incrAnthropicProxyReject('platform_envelope')
      sendJsonError(
        res,
        503,
        'PLATFORM_ENVELOPE_UNAVAILABLE',
        'platform envelope misconfigured',
        requestId,
      )
      return false
    }
    const platformCtx = await deps.platformContextLoader.load(uid)
    const envelopeResult = buildPlatformEnvelope({
      body,
      ctx: platformCtx,
      userId: uid,
      serverSecret: deps.platformServerSecret,
      log: userLog,
    })
    userLog.info('phase5_envelope_built', {
      systemBlocks: envelopeResult.systemBlocks,
      piiHits: envelopeResult.piiStrippedIndexes.length,
      reminderReplaced: envelopeResult.systemReminderReplaced,
      ctxAvailable: platformCtx !== null,
      fp3: envelopeResult.fp3,
    })
  }
  return true
}

export async function checkStaticProviderQuotaGate(args: {
  deps: AnthropicProxyDeps
  gate: ModelAuthorityDecision | null
  route: UpstreamRoute
  uid: bigint
  body: ProxyBody
  res: ServerResponse
  requestId: string
  userLog: ProxyLog
  getDeniedModelIds: () => Promise<ReadonlySet<string>>
  degradedAlternatives: ResolveAlternativesFn
}): Promise<{ rejected: true } | { rejected: false; quotaProbeProviderId: string | null }> {
  const {
    deps,
    gate,
    route,
    uid,
    body,
    res,
    requestId,
    userLog,
    getDeniedModelIds,
    degradedAlternatives,
  } = args
  let quotaProbeProviderId: string | null = null
  if (route.kind === 'static') {
    const providerId = route.provider.id
    const now = Date.now()
    let quotaBlock = await getProviderQuotaBlock(providerId, now)
    let blocked = quotaBlock !== null
    if (quotaBlock && quotaBlock.retryAt <= now && (quotaBlock.probeLeaseUntil ?? 0) <= now) {
      try {
        const claimed = await claimProviderQuotaProbe(providerId, now)
        invalidateDegradedProvidersCache()
        if (claimed) {
          blocked = false
          quotaProbeProviderId = providerId
        } else {
          quotaBlock = await getProviderQuotaBlock(providerId, now)
          blocked = quotaBlock !== null
        }
      } catch (err) {
        blocked = false
        userLog.warn('provider_quota_probe_claim_failed', {
          provider: providerId,
          err: errSummary(err),
        })
      }
    }
    if (blocked && quotaBlock) {
      const retryAt = Math.max(quotaBlock.retryAt, quotaBlock.probeLeaseUntil ?? 0, now + 1_000)
      const retryMs = retryAt - now
      const retrySec = Math.max(1, Math.ceil(retryMs / 1_000))
      const degraded = await getDegradedProviders(now)
      const deniedModelIds = await getDeniedModelIds()
      const alts = degradedAlternatives({
        gate,
        pricing: deps.pricing,
        uid,
        deniedModelIds,
        degraded,
      })
      userLog.warn('proxy_provider_quota_blocked', {
        provider: providerId,
        model: body.model,
        retryMs,
      })
      sendJsonError(
        res,
        400,
        'PROVIDER_QUOTA_EXHAUSTED',
        `${providerId} 当前订阅周期额度已用完,请改用其他模型;系统会自动检测恢复`,
        requestId,
        { 'Retry-After': String(retrySec) },
        { provider: providerId, alternatives: alts, retry_after_ms: retryMs },
      )
      return { rejected: true }
    }
  }
  return { rejected: false, quotaProbeProviderId }
}

/** 建议清单上限(错误文案里列太多反而没人看)。 */
const MAX_DEGRADED_ALTERNATIVES = 8

/**
 * provider 降级时的"建议改用"清单(MINOR-4,2026-07-12)。
 * 导出仅为单测(纯函数,不碰 DB);handler 之外无其它调用方。
 */
export function degradedAlternatives(args: {
  gate: ModelAuthorityDecision | null
  pricing: AnthropicProxyDeps['pricing']
  uid: bigint
  deniedModelIds: ReadonlySet<string>
  degraded: ReadonlySet<string>
}): string[] {
  if (args.gate) {
    return args.gate.snapshot
      .listForUser({
        uid: args.uid.toString(),
        role: 'user',
        grantedModelIds: new Set<string>(),
        deniedModelIds: args.deniedModelIds,
      })
      .filter((m) => !m.providerId || !args.degraded.has(m.providerId))
      .map((m) => m.modelId)
      .slice(0, MAX_DEGRADED_ALTERNATIVES)
  }
  return args.pricing
    .listPublic()
    .filter((m) => !args.deniedModelIds.has(m.id))
    .filter((m) => {
      const pid = findRouteProviderForModel(m.id)?.id
      return !pid || !args.degraded.has(pid)
    })
    .map((m) => m.id)
    .slice(0, MAX_DEGRADED_ALTERNATIVES)
}

export async function deniedModelIdsForAlternatives(
  deps: AnthropicProxyDeps,
  gate: ModelAuthorityDecision | null,
  uid: bigint,
): Promise<ReadonlySet<string>> {
  if (gate) return gate.deniedModelIds
  return (await deps.loadUserModelAuthz(uid)).deniedModelIds ?? new Set<string>()
}

/** CCB `--workload <tag>` tags (`cron`, `auto-dream`) use this alphabet. */
const CC_WORKLOAD_RE = /(?:^|[\s;:])cc_workload=([a-z0-9_-]{1,32});/

/**
 * OCV5-392: background CCB work (`--workload auto-dream`, `cron`) puts
 * `cc_workload=<tag>;` into the `x-anthropic-billing-header` line that CCB sends
 * as system block 0.
 */
export function extractCcWorkload(system: unknown): string | null {
  let first: unknown = system
  if (Array.isArray(system)) {
    const block = system[0] as { type?: unknown; text?: unknown } | undefined
    first = block && block.type === 'text' ? block.text : null
  }
  if (typeof first !== 'string' || !first.startsWith('x-anthropic-billing-header')) return null
  const line = first.split('\n', 1)[0] ?? ''
  return CC_WORKLOAD_RE.exec(line)?.[1] ?? null
}

export function buildProxyJournalCtxJson(args: {
  runtimeKind?: 'docker' | 'desktop'
  gate: ModelAuthorityDecision | null
  dispatchIdentity?: { dispatchId: string; attemptNo: number } | null
  turnKey?: string
  /** CCB billing-header workload tag (extractCcWorkload); omitted when absent. */
  workload?: string | null
}): Record<string, unknown> | undefined {
  const dispatchIdentity = args.dispatchIdentity ?? null
  const gate = args.gate
  const base: Record<string, unknown> = {}
  if (args.workload) base.workload = args.workload
  if (args.runtimeKind) {
    base.source = 'ccb_proxy'
    base.runtimeKind = args.runtimeKind
    if (dispatchIdentity) {
      base.dispatchId = dispatchIdentity.dispatchId
      base.attemptNo = dispatchIdentity.attemptNo
    }
  }
  if (!gate) return Object.keys(base).length > 0 ? base : undefined
  return {
    authorityKind: gate.authorityKind,
    executionRevision: gate.executionRevision,
    projectionRevision: gate.projectionRevision,
    billingRevision: gate.snapshot.billingRevision,
    securityEpoch: gate.securityEpoch.toString(),
    source: 'ccb_proxy',
    ...(args.workload ? { workload: args.workload } : {}),
    ...(args.runtimeKind ? { runtimeKind: args.runtimeKind } : {}),
    ...(dispatchIdentity
      ? { dispatchId: dispatchIdentity.dispatchId, attemptNo: dispatchIdentity.attemptNo }
      : {}),
    ...(gate.authorityKind === 'bridge_signed'
      ? {
          authorityTurnId: gate.authorityTurnId,
          turnLeaseIssuedAtMs: gate.turnLeaseIssuedAtMs,
          turnLeaseVerifiedAtMs: gate.turnLeaseVerifiedAtMs,
          ...(args.turnKey ? { turnKey: args.turnKey } : {}),
        }
      : {}),
  }
}
