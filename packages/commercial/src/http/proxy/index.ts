/**
 * V3 Phase 4(2026-05-18 anthropicProxy.ts 三层拆分 §4.7):handler 工厂。
 *
 * 步骤 0-9 主编排:
 *   0) 路径白名单
 *   1) 容器身份双因子(strategy.resolve) + 1b count_tokens
 *   2) per-uid rate-limit(主 Redis + fallback in-process)
 *   3) per-uid 并发上限(ConcurrencyLimiter.acquire)
 *   4) 读 body + zod strict + byte budgets + 4-pre API key 限额 + 4a cursorExternal + 4b authority gate
 *   5) pricing + 5a' health gate + 5b authorize + 5c route/capability + Box preflight + 5d/5e envelope/strip
 *   6) input cap / quota gate + preCheck(openSettlementUnit)
 *   7) pickUpstream + dispatch/sponsorship 校验
 *   8-11) inflight journal + finalizer + runUpstreamRoundTrip
 */

import { findRouteProviderForModel, staticProviderSupportsVision } from '@openclaude/protocol'
import { incrAnthropicProxyReject } from '../../admin/metrics.js'
import { AuthzDeniedError, AuthzLoadError, type ProxyIdentity } from '../../types/proxyAuthorization.js'
import { IdentityError } from '../../types/proxyIdentityError.js'
import type { SettlementUnit } from '../../billing/settlementUnit.js'
import {
  type VerificationSponsorshipSnapshot,
  isVerificationModel,
  resolveAuthorityTurnDispatchSponsorship,
} from '../../billing/verificationSponsorship.js'
import { proxyRuntimeFlags } from '../../config.js'
import { rootLogger } from '../../logging/logger.js'
import { recordUserImpactBestEffort } from '../../selfheal/userImpact.js'
import { egressTraceFields } from '../egressTrace.js'
import { ensureRequestId, setSecurityHeaders } from '../util.js'
import {
  BOX_NATIVE_CONTEXT_ROUTE_READY,
  selectBoxNativeByteBudget,
} from './boxNativeContextOwner.js'
import { applyFastServiceTierPricing } from './fastServiceTier.js'
import { trackModelRequestEnd, trackModelRequestStart } from './inflightTracker.js'
import type { ModelAuthorityDecision } from './modelAuthorityGate.js'
import { runBoxPreflightStages, validateBoxUpstreamRequest } from './proxyBoxPreflight.js'
import type { AnthropicProxyDeps } from './proxyDepsTypes.js'
import {
  checkPreReadRateLimit,
  createProxyIngressConfig,
  evaluateProxyModelAuthorityGate,
  handleCountTokensRequest,
  passProxyClassRate,
  readAndValidateProxyBody,
  tryDispatchCursorExternal,
  validateProxyBodyConstraints,
} from './proxyIngressGuards.js'
import {
  applyPhase5PlatformEnvelope,
  checkProviderHealthGate,
  checkStaticProviderQuotaGate,
  deniedModelIdsForAlternatives,
  extractCcWorkload,
  selectAndCheckRouteCeiling,
  wireAndValidateUpstreamConfig,
} from './proxyRouteAndQuota.js'
import {
  admitInflightJournalAndDispatchRoundTrip,
  admitStandardVerificationSponsorship,
  finalizeSessionSwitchRelabel,
  lookupBillingDispatchIdentity,
  openProxySettlementUnit,
  pickAndClassifyUpstream,
  rejectDispatchAndRelease,
} from './proxyUpstreamAdmission.js'
import {
  type AnthropicProxyHandler,
  DEFAULT_MAX_CONCURRENT_PER_UID,
  PROXY_BYTE_BUDGET_BOX_NATIVE_V1,
  PROXY_BYTE_BUDGET_LEGACY,
  REQUEST_ID_HEADER,
  applyModelDefaultEffort,
  applyWorkloadMode,
  errSummary,
  estimateContextInputTokens,
  estimateInputTokens,
  estimateMaxCostBothSides,
  extractUsageAttribution,
  sendJsonError,
  stripNonTextContentBlocks,
} from './shared.js'
import { releaseUpstreamSession } from './upstream.js'

export { extractCcWorkload }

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

// ─── handler 工厂 ─────────────────────────────────────────────────────────

export function makeAnthropicProxyHandler(deps: AnthropicProxyDeps): AnthropicProxyHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'anthropicProxy' })
  const fetchFn = deps.fetchImpl ?? fetch
  const cfg = createProxyIngressConfig(deps)

  return async function handle(req, res, ctx) {
    const proxyReceivedAt = performance.now()
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    const reqLog = log.child({
      requestId,
      ...egressTraceFields(req),
      hostUuid: ctx.hostUuid,
      boundIp: ctx.boundIp,
      method: req.method ?? 'GET',
      path: req.url ?? '',
    })

    // 0) 路径白名单
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`)
    const isCountTokens =
      deps.allowCountTokens === true && url.pathname === '/v1/messages/count_tokens'
    const isContextStage = url.pathname === '/v1/messages/context'
    if (
      req.method !== 'POST' ||
      (url.pathname !== '/v1/messages' && !isCountTokens && !isContextStage)
    ) {
      reqLog.warn('proxy_bad_path', { method: req.method, path: url.pathname })
      incrAnthropicProxyReject('bad_path')
      sendJsonError(res, 404, 'NOT_FOUND', 'endpoint not found', requestId)
      return
    }

    // 1) 容器身份双因子 + post-auth 流量计数
    let identity: ProxyIdentity
    try {
      identity = await deps.identity.resolve(req, ctx)
    } catch (err) {
      if (err instanceof IdentityError) {
        reqLog.warn('proxy_identity_failed', { errcode: err.code, detail: err.message })
        incrAnthropicProxyReject('identity')
        sendJsonError(res, 401, 'UNAUTHORIZED', 'container identity verification failed', requestId)
        return
      }
      throw err
    }
    const uid = identity.uid
    const containerIdBig = identity.containerId
    const userLog = reqLog.child({
      uid: uid.toString(),
      containerId: containerIdBig === null ? null : containerIdBig.toString(),
    })

    const stageTiming = (stage: string) =>
      userLog.info('proxy_stage_timing', {
        stage,
        elapsedMs: performance.now() - proxyReceivedAt,
      })
    stageTiming('proxy_received')

    // 1b) count_tokens(仅 allowCountTokens 实例)
    if (isCountTokens) {
      await handleCountTokensRequest({
        req,
        res,
        requestId,
        maxBodyBytes: cfg.maxBodyBytes,
        userLog,
      })
      return
    }

    // 2) 限流(per-uid 滑动固定窗口)
    if (
      !(await checkPreReadRateLimit({
        rateLimitRedis: deps.rateLimitRedis,
        preReadRateCfg: cfg.preReadRateCfg,
        fallbackLimiter: cfg.fallbackLimiter,
        fallbackCap: cfg.fallbackCap,
        uid,
        res,
        requestId,
        userLog,
      }))
    )
      return

    // 3) per-uid 并发上限
    const sharedSlot = cfg.concurrency.acquire(`uid:${uid.toString()}`)
    if (!sharedSlot) {
      userLog.warn('proxy_concurrency_full', {
        max: deps.maxConcurrentPerUid ?? DEFAULT_MAX_CONCURRENT_PER_UID,
      })
      incrAnthropicProxyReject('concurrency')
      sendJsonError(res, 429, 'CONCURRENT_LIMIT', 'too many concurrent requests', requestId)
      return
    }
    let releaseSlot: () => void = sharedSlot
    let openedSettlement: SettlementUnit | undefined

    try {
      // 4) 读 + parse + 校验 body
      const parsedBody = await readAndValidateProxyBody({
        req,
        res,
        requestId,
        messageReadCeiling: cfg.messageReadCeiling,
        userLog,
      })
      if (!parsedBody.ok) return
      let body = parsedBody.body
      const rawBodyBytes = parsedBody.rawBodyBytes

      const bodyConstraints = validateProxyBodyConstraints({
        deps,
        req,
        res,
        requestId,
        isContextStage,
        identity,
        body,
        rawBodyBytes,
        userLog,
      })
      if (bodyConstraints.rejected) return
      const { deferLegacyUntilVerifiedBox, contextRequest, rejectOverBudget } = bodyConstraints

      // 4a) 引擎模型(仅 external API-key 实例注入 cursorExternal)
      if (
        !contextRequest &&
        (await tryDispatchCursorExternal({
          deps,
          req,
          res,
          requestId,
          uid,
          identity,
          body,
          userLog,
        }))
      ) {
        return
      }

      // 4b) 模型执行权威 gate
      const gateRes = await evaluateProxyModelAuthorityGate({
        deps,
        req,
        res,
        requestId,
        uid,
        containerIdBig,
        body,
        deferLegacyUntilVerifiedBox,
        rejectOverBudget,
        userLog,
      })
      if (gateRes.rejected) return
      const gate = gateRes.gate

      // 5) 取 pricing
      const basePricing = gate
        ? gate.snapshot.billingPricingFor(body.model)
        : deps.pricing.get(body.model)
      if (!basePricing || (!gate && !basePricing.enabled)) {
        userLog.warn('proxy_unknown_model', { model: body.model, catalogGated: gate !== null })
        incrAnthropicProxyReject('unknown_model')
        sendJsonError(res, 400, 'UNKNOWN_MODEL', `model '${body.model}' not enabled`, requestId)
        return
      }
      const { pricing } = applyFastServiceTierPricing(
        body as { model: string; service_tier?: unknown },
        basePricing,
      )

      // 5a') provider 健康度拦截
      const getDeniedModelIds = () => deniedModelIdsForAlternatives(deps, gate, uid)
      const healthRes = await checkProviderHealthGate({
        deps,
        gate,
        body,
        uid,
        res,
        requestId,
        userLog,
        getDeniedModelIds,
        degradedAlternatives,
      })
      if (healthRes.rejected) return
      const healthFallback = healthRes.healthFallback

      // 5b) 模型授权
      try {
        if (gate === null) {
          await deps.identity.authorize(identity, pricing, body.model)
        }
      } catch (err) {
        if (err instanceof AuthzLoadError) {
          userLog.error('proxy_authz_load_failed', { err: errSummary(err.cause) })
          recordUserImpactBestEffort({
            conditionKey: 'ops.monitor:svc_v5',
            userId: uid,
            requestId,
            target: 'service:v5',
            failureCode: 'INTERNAL_AUTHZ_LOAD',
          })
          sendJsonError(res, 500, 'INTERNAL', 'internal error', requestId)
          return
        }
        if (err instanceof AuthzDeniedError) {
          userLog.warn('proxy_unauthorized_model', { model: err.modelId, role: err.role })
          incrAnthropicProxyReject('unauthorized_model')
          sendJsonError(res, 403, 'NOT_AUTHORIZED', 'model not authorized', requestId)
          return
        }
        throw err
      }

      // 5b') per-model 默认思考深度注入 & 5b'') 在飞计量
      applyModelDefaultEffort(body, pricing.default_effort)
      trackModelRequestStart(body.model)
      {
        const inflightModel = body.model
        res.once('close', () => trackModelRequestEnd(inflightModel))
      }

      // 5c) Upstream route 选择 + 能力上限
      const route = selectAndCheckRouteCeiling({
        body,
        gate,
        healthFallback,
        deferLegacyUntilVerifiedBox,
        rejectOverBudget,
        res,
        requestId,
        userLog,
      })
      if (!route) return

      const modelSupportsVision = gate
        ? gate.descriptor.capabilityProfile.supportsVision
        : route.kind === 'static'
          ? staticProviderSupportsVision(route.provider, route.upstreamModel)
          : route.kind !== 'box'
      const byteBudget =
        selectBoxNativeByteBudget({
          authorityKind: gate?.authorityKind,
          routeKind: route.kind,
          canonicalModel: gate?.descriptor.canonicalModel,
          providerId: gate?.descriptor.providerId,
          declaredContextOwner: gate?.descriptor.capabilityProfile.ccb.contextOwner,
          verifiedSignedContextOwner: gate?.verifiedSignedContextOwner ?? null,
          routeReady: BOX_NATIVE_CONTEXT_ROUTE_READY,
          containerId: containerIdBig,
          externalApiKey: identity.apiKey != null,
          transportConfigured: proxyRuntimeFlags().boxModelApi && deps.boxModel !== undefined,
        }) === 'box-native-v1'
          ? PROXY_BYTE_BUDGET_BOX_NATIVE_V1
          : PROXY_BYTE_BUDGET_LEGACY
      if (deferLegacyUntilVerifiedBox && rejectOverBudget(byteBudget)) return

      if (route.kind === 'box' && cfg.boxConcurrency) {
        const releaseBox = cfg.boxConcurrency.acquire(`box:uid:${uid.toString()}`)
        if (!releaseBox) {
          userLog.warn('proxy_box_concurrency_full', { max: cfg.boxConcurrency.maxPerKey })
          incrAnthropicProxyReject('concurrency')
          sendJsonError(res, 429, 'CONCURRENT_LIMIT', 'too many concurrent requests', requestId)
          return
        }
        releaseSlot()
        releaseSlot = releaseBox
      }
      if (cfg.boxRateCfg && cfg.boxFallbackLimiter && cfg.generalFallbackLimiter) {
        const isBox = route.kind === 'box'
        const passed = await passProxyClassRate({
          rateLimitRedis: deps.rateLimitRedis,
          cfg: isBox ? cfg.boxRateCfg : cfg.generalRateCfg,
          fallback: isBox ? cfg.boxFallbackLimiter : cfg.generalFallbackLimiter,
          label: isBox ? 'box' : 'general',
          uid,
          res,
          requestId,
          userLog,
        })
        if (!passed) return
      }

      const boxPreflight = await runBoxPreflightStages({
        deps,
        res,
        requestId,
        uid,
        containerIdBig,
        gate,
        route,
        byteBudget,
        contextRequest,
        isContextStage,
        body,
        rawBodyBytes,
        userLog,
      })
      if (boxPreflight.handled) return
      body = boxPreflight.body
      const { switchCompaction, boxPrepared } = boxPreflight

      const poolWiring = wireAndValidateUpstreamConfig({
        deps,
        route,
        body,
        res,
        requestId,
        userLog,
      })
      if (!poolWiring) return
      if (
        route.kind === 'box' &&
        !validateBoxUpstreamRequest({
          deps,
          res,
          requestId,
          containerIdBig,
          byteBudget,
          body,
          boxPrepared,
          userLog,
        })
      )
        return

      // 5d) Phase 5 platform envelope rewriter
      if (
        !(await applyPhase5PlatformEnvelope({
          deps,
          containerIdBig,
          route,
          uid,
          body,
          res,
          requestId,
          userLog,
        }))
      )
        return

      // 5e) 静态 key 文本 provider text-only 输入兜底(必须在 estimateInputTokens 之前)
      // biome-ignore format: anthropicProxy.test.ts source-text contract
      if (route.kind === "static") {
        // biome-ignore format: anthropicProxy.test.ts source-text contract
        const stripped = stripNonTextContentBlocks(body.messages, { keepImages: modelSupportsVision })
        if (stripped.imagesStripped + stripped.documentsStripped > 0) {
          body.messages = stripped.messages as typeof body.messages
          userLog.warn('proxy_static_text_only_nontext_stripped', {
            provider: route.provider.id,
            model: body.model,
            images: stripped.imagesStripped,
            documents: stripped.documentsStripped,
          })
        }
      }

      // 6) 双侧 cost 估算 + input caps + quota gate + preCheck
      const inputTokens = estimateInputTokens(body)
      const signedWindow = gate?.descriptor.contextWindow
      if (
        route.kind === 'static' &&
        signedWindow != null &&
        route.provider.maxInputTokens != null &&
        signedWindow < route.provider.maxInputTokens
      ) {
        const contextInputTokens = estimateContextInputTokens(body)
        if (contextInputTokens > signedWindow) {
          userLog.warn('proxy_signed_context_window_exceeded', {
            provider: route.provider.id,
            model: body.model,
            estimatedInputTokens: contextInputTokens,
            limit: signedWindow,
          })
          incrAnthropicProxyReject('too_large')
          // biome-ignore format: anthropicProxy.test.ts source-text contract
          sendJsonError(res, 413, "PROMPT_TOO_LONG", `Prompt is too long: ${contextInputTokens} tokens > ${signedWindow} maximum`, requestId)
          return
        }
      }
      if (
        route.kind === 'static' &&
        !modelSupportsVision &&
        route.provider.maxInputTokens != null &&
        inputTokens > route.provider.maxInputTokens
      ) {
        userLog.warn('proxy_static_provider_input_tokens_too_large', {
          provider: route.provider.id,
          model: body.model,
          estimatedInputTokens: inputTokens,
          limit: route.provider.maxInputTokens,
        })
        incrAnthropicProxyReject('too_large')
        sendJsonError(res, 413, 'BODY_FIELD_TOO_LARGE', 'request body too large', requestId)
        return
      }

      const quotaRes = await checkStaticProviderQuotaGate({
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
      })
      if (quotaRes.rejected) return
      const quotaProbeProviderId = quotaRes.quotaProbeProviderId

      const totalMaxCost = estimateMaxCostBothSides(inputTokens, body.max_tokens, pricing)
      const settlement = await openProxySettlementUnit({
        deps,
        res,
        requestId,
        uid,
        body,
        route,
        totalMaxCost,
        stageTiming,
        userLog,
      })
      if (!settlement) return
      openedSettlement = settlement

      // 7) 取账号 + dispatcher + (按需)刷 token
      const pickResult = await pickAndClassifyUpstream({
        deps,
        poolWiring,
        req,
        res,
        requestId,
        uid,
        body,
        route,
        settlement,
        stageTiming,
        userLog,
      })
      if (!pickResult.ok) return
      const { session, pickDeps } = pickResult

      const ccWorkload = extractCcWorkload(body.system)
      const attribution = applyWorkloadMode(extractUsageAttribution(body.metadata), ccWorkload)
      const lookupRes = await lookupBillingDispatchIdentity({
        deps,
        req,
        res,
        requestId,
        gate,
        session,
        settlement,
        userLog,
      })
      if (!lookupRes.ok) return
      let dispatchIdentity = lookupRes.dispatchIdentity
      let verificationSponsorship: VerificationSponsorshipSnapshot | null = null
      try {
        if (
          !gate?.billingRequestId &&
          gate?.authorityKind === 'bridge_signed' &&
          gate.authorityTurnId !== null
        ) {
          // biome-ignore format: verificationSponsorshipWiring.test.ts source-text contract
          const leaseAdmission = await resolveAuthorityTurnDispatchSponsorship(deps.pgPool, {
            requestId,
            userId: uid,
            model: body.model,
            canonicalModel: gate.authorityCanonicalModel ?? gate.canonicalModel,
            authorityTurnId: gate.authorityTurnId,
          });
          if (leaseAdmission.kind === 'conflict') {
            userLog.error('verification_sponsorship_identity_conflict', {
              reason: leaseAdmission.reason,
              authorityTurnId: gate.authorityTurnId,
            })
            await rejectDispatchAndRelease({
              deps,
              res,
              requestId,
              session,
              settlement,
              status: 409,
              code: 'VERIFICATION_SPONSORSHIP_CONFLICT',
              message: 'billing verification identity conflict',
              rejectKey: 'verification_sponsorship_conflict',
              userLog,
            })
            return
          }
          if (leaseAdmission.kind === 'admitted') {
            dispatchIdentity = leaseAdmission.dispatchIdentity
            verificationSponsorship = leaseAdmission.sponsorship
          } else if (leaseAdmission.kind === 'ineligible') {
            dispatchIdentity = leaseAdmission.dispatchIdentity
            if (isVerificationModel(body.model)) {
              userLog.warn('verification_sponsorship_ineligible', {
                reason: leaseAdmission.reason,
                authorityTurnId: gate.authorityTurnId,
              })
            }
          }
        } else {
          verificationSponsorship = await admitStandardVerificationSponsorship({
            deps,
            requestId,
            uid,
            model: body.model,
            dispatchIdentity,
          })
        }
      } catch (err) {
        await releaseUpstreamSession(deps.scheduler, session, { kind: 'client_error' }, userLog)
        session.zeroizeSecrets()
        await settlement.abort()
        userLog.error('verification_sponsorship_admission_failed', { err: errSummary(err) })
        sendJsonError(
          res,
          503,
          'VERIFICATION_SPONSORSHIP_UNAVAILABLE',
          'billing verification unavailable',
          requestId,
        )
        return
      }

      const sessionId = await finalizeSessionSwitchRelabel({
        deps,
        uid,
        initialSessionId: attribution.sessionId,
        dispatchIdentity,
        switchCompaction,
        userLog,
      })

      // 8-11) inflight journal + finalizer + upstream round-trip
      const baseJournalCtxJson = buildProxyJournalCtxJson({
        runtimeKind: deps.runtimeKind,
        gate,
        dispatchIdentity,
        turnKey: attribution.turnKey ?? undefined,
        workload: ccWorkload,
      })
      await admitInflightJournalAndDispatchRoundTrip({
        deps,
        fetchFn,
        req,
        res,
        ctx,
        requestId,
        uid,
        containerIdBig,
        apiKeyId: identity.apiKey?.id ?? null,
        body,
        pricing,
        gate,
        route,
        healthFallback,
        byteBudget,
        boxPrepared,
        quotaProbeProviderId,
        settlement,
        session,
        pickDeps,
        attribution,
        sessionId,
        dispatchIdentity,
        verificationSponsorship,
        baseJournalCtxJson,
        stageTiming,
        userLog,
      })
    } finally {
      releaseSlot()
      await openedSettlement?.abort()
    }
  }
}
