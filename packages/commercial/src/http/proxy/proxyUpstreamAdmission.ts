/** Post-preCheck proxy stages: upstream selection, dispatch/sponsorship admission, journal write, and round-trip dispatch. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { type StaticRouteFallback, staticRouteFallback } from '@openclaude/protocol'
import {
  type ProxyRejectReason,
  incrAnthropicProxyReject,
  incrPrecheckCapped,
} from '../../admin/metrics.js'
import { TURN_KEY_RE, rememberOpenTurnKey } from '../../billing/openTurnAttribution.js'
import { serializeBillingPricing } from '../../billing/persistedBillingPricing.js'
import { InsufficientCreditsError } from '../../billing/preCheck.js'
import type { ModelPricing } from '../../billing/pricing.js'
import { startInflightJournal } from '../../billing/proxyBilling.js'
import { type SettlementUnit, openSettlementUnit } from '../../billing/settlementUnit.js'
import {
  type VerificationSponsorshipSnapshot,
  admitVerificationSponsorship,
  isVerificationModel,
  resolveAuthorityTurnDispatchSponsorship,
} from '../../billing/verificationSponsorship.js'
import { getDispatchByBillingRequestId } from '../../dispatch/turnDispatchStore.js'
import type { rootLogger } from '../../logging/logger.js'
import { recordUserImpactBestEffort } from '../../selfheal/userImpact.js'
import { dispatchTraceFallback, egressTraceFields } from '../egressTrace.js'
import type { ApiKeyPoolWiring } from './apiKeyPoolWiring.js'
import { serializeBoxBillingContext } from './boxBillingContext.js'
import type { PreparedContinuation } from './boxPreparedContinuation.js'
import { rememberBoxRefusal } from './boxRefusalMemory.js'
import { type BoxSwitchOutcome, relabelBoxSwitchSession } from './boxSwitchCompaction.js'
import { BOX_TOOL_MAX_WALL_MS } from './boxToolCapacity.js'
import { runUpstreamRoundTrip } from './core.js'
import type { ModelAuthorityDecision } from './modelAuthorityGate.js'
import type { AnthropicProxyDeps } from './proxyDepsTypes.js'
import type { ProxyByteBudget } from './proxyIngressGuards.js'
import {
  HttpError,
  type ProxyBody,
  errMessageShort,
  errSummary,
  runWithVerifiedProxyByteBudget,
  sendJsonError,
  stripUsageAttributionKeys,
} from './shared.js'
import {
  BOX_INTERNAL_ENDPOINT,
  type PreparedUpstreamSession,
  type UpstreamRoute,
  pickStaticFallbackUpstream,
  pickUpstream,
  releaseUpstreamSession,
} from './upstream.js'

type ProxyLog = ReturnType<typeof rootLogger.child>
export type PickUpstreamDeps = Parameters<typeof pickUpstream>[0]

export interface DispatchIdentity {
  dispatchId: string
  attemptNo: number
  sessionId: string
  traceId?: string | null
}

function computeReservationTtlSec(routeKind: string, maxTokens: number): number | undefined {
  if (routeKind === 'box') return BOX_TOOL_MAX_WALL_MS / 1000 + 300
  if (maxTokens > 200_000) return 900
  return undefined
}

export async function openProxySettlementUnit(args: {
  deps: AnthropicProxyDeps
  res: ServerResponse
  requestId: string
  uid: bigint
  body: ProxyBody
  route: UpstreamRoute
  totalMaxCost: bigint
  stageTiming: (stage: string) => void
  userLog: ProxyLog
}): Promise<SettlementUnit | null> {
  const { deps, res, requestId, uid, body, route, totalMaxCost, stageTiming, userLog } = args
  let settlement: SettlementUnit
  try {
    stageTiming('precheck_started')
    const reservationTtlSec = computeReservationTtlSec(route.kind, body.max_tokens)
    settlement = await openSettlementUnit(
      deps.preCheckRedis,
      {
        userId: uid,
        requestId,
        maxCost: totalMaxCost,
        ...(reservationTtlSec !== undefined ? { ttlSeconds: reservationTtlSec } : {}),
      },
      userLog,
    )
  } catch (err) {
    if (err instanceof InsufficientCreditsError) {
      userLog.warn('proxy_insufficient_credits', {
        balance: err.balance.toString(),
        required: err.required.toString(),
      })
      incrAnthropicProxyReject('insufficient')
      sendJsonError(
        res,
        402,
        'INSUFFICIENT_CREDITS',
        `insufficient credits: balance=${err.balance} required=${err.required}`,
        requestId,
      )
      return null
    }
    throw err
  }
  const pre = settlement.reserved
  stageTiming('precheck_complete')
  if (pre.capped) {
    incrPrecheckCapped(body.model)
    userLog.info('precheck_capped', {
      balance: pre.balance.toString(),
      originalMaxCost: pre.originalMaxCost.toString(),
      effectiveMaxCost: pre.maxCost.toString(),
    })
  }
  return settlement
}

export async function pickAndClassifyUpstream(args: {
  deps: AnthropicProxyDeps
  poolWiring: Partial<ApiKeyPoolWiring>
  req: IncomingMessage
  res: ServerResponse
  requestId: string
  uid: bigint
  body: ProxyBody
  route: UpstreamRoute
  settlement: SettlementUnit
  stageTiming: (stage: string) => void
  userLog: ProxyLog
}): Promise<
  { ok: true; session: PreparedUpstreamSession; pickDeps: PickUpstreamDeps } | { ok: false }
> {
  const {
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
  } = args
  const forceRepinHeader = req.headers['x-force-repin']
  const forceRepin =
    typeof forceRepinHeader === 'string' &&
    (forceRepinHeader === '1' || forceRepinHeader.toLowerCase() === 'true')

  const pickDeps: PickUpstreamDeps = {
    scheduler: deps.scheduler,
    refreshDeps: deps.refreshDeps,
    staticProviderKeys: deps.staticProviderKeys,
    selectApiKey: poolWiring.selectApiKey,
    apiKeyPoolHasMembers: poolWiring.apiKeyPoolHasMembers,
    upstreamEndpoint: deps.upstreamEndpoint,
    getPhase6AccountUuidEnforce: deps.getPhase6AccountUuidEnforce,
    getSessionPinMode: deps.getSessionPinMode,
    listEnabledAccountGroupsForModel: deps.listEnabledAccountGroupsForModel,
  }
  stageTiming('upstream_prepare_started')
  let pickRes: Awaited<ReturnType<typeof pickUpstream>>
  try {
    pickRes = await pickUpstream(pickDeps, body, route, userLog, uid, forceRepin)
  } catch (err) {
    if (err instanceof HttpError) {
      await settlement.abort()
      userLog.warn('proxy_upstream_rejected', {
        code: err.code,
        status: err.status,
        msg: err.message,
      })
      incrAnthropicProxyReject('unauthorized_model')
      sendJsonError(res, err.status, err.code, err.message, requestId)
      return { ok: false }
    }
    throw err
  }
  stageTiming('upstream_prepare_complete')
  if (!pickRes.ok) {
    await settlement.abort()
    switch (pickRes.error.kind) {
      case 'pool_busy':
        userLog.warn('proxy_account_pool_busy', { msg: pickRes.error.err.message })
        incrAnthropicProxyReject('account_pool_busy')
        sendJsonError(res, 429, 'ACCOUNT_POOL_BUSY', 'all accounts busy, retry later', requestId, {
          'Retry-After': '5',
        })
        return { ok: false }
      case 'pool_unavailable': {
        const reason = pickRes.error.err.reason
        const label =
          reason === 'no_uuid' || reason === 'no_uuid_post_scheduler'
            ? 'account_pool_no_uuid'
            : reason === 'egress_unavailable'
              ? 'account_pool_egress_unavailable'
              : 'account_pool'
        userLog.warn('proxy_account_pool_unavailable', {
          msg: pickRes.error.err.message,
          reason,
        })
        incrAnthropicProxyReject(label)
        recordUserImpactBestEffort({
          conditionKey: 'account_pool.all_down',
          userId: uid,
          requestId,
          target: `model:${body.model}`,
          failureCode: 'ACCOUNT_POOL_UNAVAILABLE',
          detail: { model: body.model, reason },
        })
        sendJsonError(
          res,
          503,
          'ACCOUNT_POOL_UNAVAILABLE',
          'account pool unavailable, try again',
          requestId,
        )
        return { ok: false }
      }
      case 'refresh_failed':
        incrAnthropicProxyReject('upstream_auth')
        sendJsonError(
          res,
          502,
          'UPSTREAM_AUTH_REFRESH_FAILED',
          'failed to refresh upstream token',
          requestId,
        )
        return { ok: false }
      case 'preparation_failed':
        incrAnthropicProxyReject('upstream_auth')
        sendJsonError(
          res,
          502,
          'UPSTREAM_PREPARATION_FAILED',
          'failed to prepare upstream session',
          requestId,
        )
        return { ok: false }
      case 'session_pin_unbound':
        userLog.warn('proxy_session_pin_unbound', { msg: pickRes.error.err.message })
        incrAnthropicProxyReject('session_pin_unbound')
        sendJsonError(
          res,
          409,
          'SESSION_PIN_UNBOUND',
          pickRes.error.err.message,
          requestId,
          undefined,
          {
            type: 'session_pin_unbound',
            action: pickRes.error.err.action,
            retry_strategy: pickRes.error.err.retryStrategy,
          },
        )
        return { ok: false }
      case 'session_pin_temporarily_unavailable': {
        const retryMs = pickRes.error.err.retryAfterMs
        const retrySec = Math.max(1, Math.ceil(retryMs / 1000))
        userLog.warn('proxy_session_pin_temporarily_unavailable', {
          msg: pickRes.error.err.message,
          retryAfterMs: retryMs,
        })
        incrAnthropicProxyReject('session_pin_temporarily_unavailable')
        sendJsonError(
          res,
          503,
          'SESSION_PIN_TEMPORARILY_UNAVAILABLE',
          'session pinned account temporarily unavailable, retry shortly',
          requestId,
          { 'Retry-After': String(retrySec) },
          {
            type: 'session_pin_temporarily_unavailable',
            retry_after_ms: retryMs,
            fallback_strategy: pickRes.error.err.fallbackStrategy,
          },
        )
        return { ok: false }
      }
    }
  }
  return { ok: true, session: pickRes.session, pickDeps }
}

export async function rejectDispatchAndRelease(args: {
  deps: AnthropicProxyDeps
  res: ServerResponse
  requestId: string
  session: PreparedUpstreamSession
  settlement: SettlementUnit
  status: number
  code: string
  message: string
  rejectKey: ProxyRejectReason
  userLog: ProxyLog
}): Promise<void> {
  const { deps, res, requestId, session, settlement, status, code, message, rejectKey, userLog } =
    args
  await releaseUpstreamSession(deps.scheduler, session, { kind: 'client_error' }, userLog)
  session.zeroizeSecrets()
  await settlement.abort()
  incrAnthropicProxyReject(rejectKey)
  sendJsonError(res, status, code, message, requestId)
}

export async function lookupBillingDispatchIdentity(args: {
  deps: AnthropicProxyDeps
  req: IncomingMessage
  res: ServerResponse
  requestId: string
  gate: ModelAuthorityDecision | null
  session: PreparedUpstreamSession
  settlement: SettlementUnit
  userLog: ProxyLog
}): Promise<{ ok: true; dispatchIdentity: DispatchIdentity | null } | { ok: false }> {
  const { deps, req, res, requestId, gate, session, settlement, userLog } = args
  if (!gate?.billingRequestId) return { ok: true, dispatchIdentity: null }
  let dispatchIdentity: DispatchIdentity | null = null
  try {
    dispatchIdentity = await getDispatchByBillingRequestId(deps.pgPool, gate.billingRequestId)
  } catch (err) {
    userLog.error('proxy_dispatch_lookup_failed', { err: errSummary(err) })
    await rejectDispatchAndRelease({
      deps,
      res,
      requestId,
      session,
      settlement,
      status: 503,
      code: 'DISPATCH_LOOKUP_UNAVAILABLE',
      message: 'dispatch identity lookup failed, retry shortly',
      rejectKey: 'dispatch_lookup_failed',
      userLog,
    })
    return { ok: false }
  }
  if (dispatchIdentity === null) {
    userLog.error('proxy_dispatch_row_missing', {
      note: 'signed billingRequestId has no dispatch row',
    })
    await rejectDispatchAndRelease({
      deps,
      res,
      requestId,
      session,
      settlement,
      status: 409,
      code: 'DISPATCH_IDENTITY_MISSING',
      message: 'dispatch identity not found for this request',
      rejectKey: 'dispatch_row_missing',
      userLog,
    })
    return { ok: false }
  }
  const dispatchTraceId = dispatchTraceFallback(egressTraceFields(req), dispatchIdentity.traceId)
  if (dispatchTraceId !== null) {
    userLog.info('proxy_trace_from_dispatch', {
      dispatchId: dispatchIdentity.dispatchId,
      dispatchTraceId,
    })
  }
  return { ok: true, dispatchIdentity }
}

export async function finalizeSessionSwitchRelabel(args: {
  deps: AnthropicProxyDeps
  uid: bigint
  initialSessionId: string | null
  dispatchIdentity: DispatchIdentity | null
  switchCompaction: (BoxSwitchOutcome & { kind: 'compacted' }) | null
  userLog: ProxyLog
}): Promise<string | null> {
  const sessionId =
    args.dispatchIdentity !== null ? args.dispatchIdentity.sessionId : args.initialSessionId
  if (args.switchCompaction && sessionId) {
    await relabelBoxSwitchSession(args.deps.pgPool, {
      uid: args.uid,
      billingRequestId: args.switchCompaction.billingRequestId,
      sessionId,
    }).catch((err: unknown) =>
      args.userLog.warn('proxy_box_switch_relabel_failed', { err: errSummary(err) }),
    )
  }
  return sessionId
}

export async function admitVerificationSponsorshipStage(args: {
  deps: AnthropicProxyDeps
  res: ServerResponse
  requestId: string
  uid: bigint
  model: string
  gate: ModelAuthorityDecision | null
  session: PreparedUpstreamSession
  settlement: SettlementUnit
  dispatchIdentity: DispatchIdentity | null
  userLog: ProxyLog
}): Promise<
  | {
      ok: true
      dispatchIdentity: DispatchIdentity | null
      sponsorship: VerificationSponsorshipSnapshot | null
    }
  | { ok: false }
> {
  const { deps, res, requestId, uid, model, gate, session, settlement, userLog } = args
  let dispatchIdentity = args.dispatchIdentity
  let sponsorship: VerificationSponsorshipSnapshot | null = null
  try {
    if (
      !gate?.billingRequestId &&
      gate?.authorityKind === 'bridge_signed' &&
      gate.authorityTurnId !== null
    ) {
      const leaseAdmission = await resolveAuthorityTurnDispatchSponsorship(deps.pgPool, {
        requestId,
        userId: uid,
        model,
        canonicalModel: gate.authorityCanonicalModel ?? gate.canonicalModel,
        authorityTurnId: gate.authorityTurnId,
      })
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
        return { ok: false }
      }
      if (leaseAdmission.kind === 'admitted') {
        dispatchIdentity = leaseAdmission.dispatchIdentity
        sponsorship = leaseAdmission.sponsorship
      } else if (leaseAdmission.kind === 'ineligible') {
        dispatchIdentity = leaseAdmission.dispatchIdentity
        if (isVerificationModel(model)) {
          userLog.warn('verification_sponsorship_ineligible', {
            reason: leaseAdmission.reason,
            authorityTurnId: gate.authorityTurnId,
          })
        }
      }
    } else {
      sponsorship = await admitVerificationSponsorship(deps.pgPool, {
        requestId,
        userId: uid,
        model,
        sessionId: dispatchIdentity?.sessionId ?? null,
      })
    }
    return { ok: true, dispatchIdentity, sponsorship }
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
    return { ok: false }
  }
}

export async function admitInflightJournalAndDispatchRoundTrip(args: {
  deps: AnthropicProxyDeps
  fetchFn: typeof fetch
  req: IncomingMessage
  res: ServerResponse
  ctx: { hostUuid: string; boundIp: string }
  requestId: string
  uid: bigint
  containerIdBig: bigint | null
  apiKeyId: bigint | null
  body: ProxyBody
  pricing: ModelPricing
  gate: ModelAuthorityDecision | null
  route: UpstreamRoute
  healthFallback: StaticRouteFallback | undefined
  byteBudget: ProxyByteBudget
  boxPrepared: PreparedContinuation | undefined
  quotaProbeProviderId: string | null
  settlement: SettlementUnit
  session: PreparedUpstreamSession
  pickDeps: PickUpstreamDeps
  attribution: {
    sessionId: string | null
    mode: 'chat' | 'delegate' | 'auto_dream'
    parentSessionId: string | null
    delegateAgentId: string | null
    turnKey: string | null
    parentTurnKey: string | null
  }
  sessionId: string | null
  dispatchIdentity: DispatchIdentity | null
  verificationSponsorship: VerificationSponsorshipSnapshot | null
  baseJournalCtxJson: Record<string, unknown> | undefined
  stageTiming: (stage: string) => void
  userLog: ProxyLog
}): Promise<void> {
  const {
    deps,
    fetchFn,
    req,
    res,
    ctx,
    requestId,
    uid,
    containerIdBig,
    apiKeyId,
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
  } = args
  const pre = settlement.reserved

  // 8) 写 inflight journal(必须先于 fetch — 进程在 fetch 时 crash 也有线索)
  try {
    const admitted = await startInflightJournal(deps.pgPool, {
      requestId,
      userId: uid,
      containerId: containerIdBig,
      model: body.model,
      precheckCredits: pre.maxCost,
      ...(dispatchIdentity
        ? { dispatchId: dispatchIdentity.dispatchId, attemptNo: dispatchIdentity.attemptNo }
        : {}),
      ctxJson: {
        ...baseJournalCtxJson,
        ...(route.kind === 'box'
          ? {
              boxInvocationRecovery: 'v1',
              billingPricing: serializeBillingPricing(pricing),
              boxBillingContext: serializeBoxBillingContext({
                sessionId,
                mode: attribution.mode,
                parentSessionId: attribution.parentSessionId,
                delegateAgentId: attribution.delegateAgentId,
                turnKey: attribution.turnKey,
                parentTurnKey: attribution.parentTurnKey,
                authority: gate
                  ? {
                      kind: gate.authorityKind,
                      executionRevision: gate.executionRevision,
                      projectionRevision: gate.projectionRevision,
                      securityEpoch: gate.securityEpoch,
                    }
                  : null,
                dispatchId: dispatchIdentity?.dispatchId ?? null,
                attemptNo: dispatchIdentity?.attemptNo ?? null,
                verificationSponsorship,
                apiKeyId,
              }),
            }
          : {}),
      },
    })
    if (!admitted) {
      await releaseUpstreamSession(deps.scheduler, session, { kind: 'client_error' }, userLog)
      session.zeroizeSecrets()
      await settlement.abort()
      userLog.warn('proxy_request_id_conflict')
      incrAnthropicProxyReject('request_id_conflict')
      sendJsonError(res, 409, 'REQUEST_ID_CONFLICT', 'request could not be admitted', requestId)
      return
    }
  } catch (err) {
    await releaseUpstreamSession(
      deps.scheduler,
      session,
      { kind: 'failure', error: errMessageShort(err) },
      userLog,
    )
    session.zeroizeSecrets()
    await settlement.abort()
    userLog.error('proxy_journal_insert_failed', { err: errSummary(err) })
    recordUserImpactBestEffort({
      conditionKey: 'ops.monitor:svc_v5',
      userId: uid,
      requestId,
      target: 'service:v5',
      failureCode: 'INTERNAL_JOURNAL_WRITE',
    })
    sendJsonError(res, 500, 'INTERNAL', 'internal error', requestId)
    return
  }

  if (dispatchIdentity && attribution.turnKey && TURN_KEY_RE.test(attribution.turnKey)) {
    try {
      await rememberOpenTurnKey(deps.pgPool, {
        dispatchId: dispatchIdentity.dispatchId,
        userId: uid,
        turnKey: attribution.turnKey,
      })
    } catch (err) {
      userLog.warn('open_turn_key_stamp_failed', {
        dispatchId: dispatchIdentity.dispatchId,
        err: errSummary(err),
      })
    }
  }

  // 9) 装 finalizer(settlement.handOff;从此 release 唯一调用点 = finalize)
  const boxCanonicalBody = route.kind === 'box' ? structuredClone(body) : null
  if (body.metadata?.user_id !== undefined) {
    body.metadata.user_id = stripUsageAttributionKeys(body.metadata.user_id)
  }
  const finalize = settlement.handOff(
    {
      pgPool: deps.pgPool,
      preCheckRedis: deps.preCheckRedis,
      scheduler: deps.scheduler,
    },
    {
      requestId,
      userId: uid,
      containerId: containerIdBig,
      accountId: session.accountId,
      slotId: session.slotId,
      model: body.model,
      pricing,
      log: userLog,
      sessionId,
      mode: attribution.mode,
      parentSessionId: attribution.parentSessionId,
      delegateAgentId: attribution.delegateAgentId,
      turnKey: attribution.turnKey,
      parentTurnKey: attribution.parentTurnKey,
      authority: gate
        ? {
            executionRevision: gate.executionRevision,
            projectionRevision: gate.projectionRevision,
            securityEpoch: gate.securityEpoch,
            kind: gate.authorityKind,
          }
        : null,
      dispatchId: dispatchIdentity?.dispatchId ?? null,
      attemptNo: dispatchIdentity?.attemptNo ?? null,
      verificationSponsorship,
      apiKeyId,
    },
  )

  // 10-11) upstream round-trip(切到 proxy/core.ts)
  stageTiming('roundtrip_enter')
  await runUpstreamRoundTrip({
    pgPool: deps.pgPool,
    fetchFn:
      route.kind === 'box'
        ? (((url: string, init: RequestInit) =>
            runWithVerifiedProxyByteBudget(byteBudget, () => {
              if (url !== BOX_INTERNAL_ENDPOINT || !deps.boxModel || !boxCanonicalBody) {
                throw new Error('BOX_FETCH_NOT_CONFIGURED')
              }
              return deps.boxModel.fetch({
                uid,
                sessionId,
                requestId,
                canonicalModel: boxCanonicalBody.model,
                canonicalBody: boxCanonicalBody,
                upstreamModel: session.upstreamModel,
                url,
                init,
                prepared: boxPrepared,
              })
            })) as typeof fetch)
        : fetchFn,
    appendCostCredits: deps.appendCostCredits,
    broadcastToUser: deps.broadcastToUser,
    req,
    res,
    requestId,
    uid,
    body,
    session,
    webSearch: deps.webSearch
      ? (input, signal) =>
          deps.webSearch!(input, {
            authorization: req.headers.authorization,
            hostUuid: ctx.hostUuid,
            boundIp: ctx.boundIp,
            signal,
          })
      : undefined,
    ...(() => {
      if (route.kind !== 'static') return {}
      const staticRoute = route
      const primary = session.providerId === staticRoute.provider.id
      const declared =
        staticRouteFallback(staticRoute.provider.id, session.upstreamModel) !== undefined
      return {
        recordServedUpstream: healthFallback !== undefined || !primary || declared,
        ...(primary && declared
          ? {
              fallbackSession: () =>
                pickStaticFallbackUpstream(pickDeps, body, staticRoute, userLog, uid),
            }
          : {}),
      }
    })(),
    noHistoryRewriteRetry: route.kind === 'box',
    ...(boxPrepared?.sessionId && boxPrepared.turnKey
      ? {
          onBoxRefusal: (code: string) =>
            rememberBoxRefusal(
              {
                uid,
                sessionId: boxPrepared.sessionId!,
                turnKey: boxPrepared.turnKey!,
                model: body.model,
              },
              code,
            ),
        }
      : {}),
    quotaProbeProviderId,
    finalize,
    sessionId,
    parentSessionId: attribution.parentSessionId,
    delegateAgentId: attribution.delegateAgentId,
    turnKey: attribution.turnKey,
    parentTurnKey: attribution.parentTurnKey,
    userLog,
  })
}
