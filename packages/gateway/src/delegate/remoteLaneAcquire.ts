/**
 * Post-capacity-gate acquisition: SM job claim + lease heartbeat, trace mint/bind,
 * remote-pool lane, Grok relay route + fallback, engine-reported billing admit,
 * Codex provider route/budget, and Antigravity relay route.
 */
import {
  type ChildSlotResolution,
  getDefaultSlotYieldCoordinator,
} from '@openclaude/protocol/collaboration'
import {
  getGatewayAntigravityFailover,
  isAntigravityFailoverEnabled,
  isRecoverableFailoverError,
} from '../antigravityFailoverRuntime.js'
import { getLocalCatalogView } from '../modelCatalogClient.js'
import { isEngineLocalTurnExempt, isModelAuthorityRequired } from '../modelAuthority.js'
import {
  _buildCodexAdmitRouteOverride,
  _buildSafeAntigravityRouteOverride,
} from '../routeOverrides.js'
import type { LocalExecutionDecision } from '../localExecution.js'
import type { DelegateGrokRouteLease } from '../delegateGrokRoute.js'
import type { DelegateAntigravityRouteLease } from '../delegateAntigravityRoute.js'
import type { DelegateRemoteLaneLease } from '../delegateRemoteLane.js'
import { lookupRemoteSwarmMcpContext } from '../remoteSwarmRuntime.js'
import type {
  DelegateEngineBillingAdmission,
  DelegateEngineBillingClient,
  DelegateEngineBillingEngine,
} from '../delegateEngineBilling.js'
import type { CodexProviderConfigOverride } from '../engine/codexShared.js'
import type { AntigravityRouteOverride } from '../engine/antigravityAdapter.js'
import {
  type AcquireCleanup,
  type RouteAcquireInput,
  claimAndStartLeaseHeartbeat,
  createAcquireCleanup,
  createPreparationCanceller,
  mintAndBindDelegateTrace,
} from './leaseAndTrace.js'
import type {
  DelegateRouteBundle,
  DelegateRuntimeDeps,
  DelegateRuntimeHost,
  DelegateTaskResult,
} from './runtimeTypes.js'

export type { RouteAcquireInput }

type AgentsConfigAgent = Awaited<ReturnType<DelegateRuntimeHost['_getAgentsConfig']>>['agents'][number]

function resolveParentSlotYieldState(parentSessionKey?: string): {
  readonly slotGroupSessionKey?: string
  readonly slotCtx: ChildSlotResolution | null
} {
  const cleaned =
    typeof parentSessionKey === 'string' && parentSessionKey.trim().length > 0
      ? parentSessionKey.trim()
      : undefined
  if (!cleaned) return { slotCtx: null }
  const swarmRootSessionKey = lookupRemoteSwarmMcpContext(cleaned)?.coordinatorSessionKey
  const slotGroupSessionKey = swarmRootSessionKey ?? cleaned
  const slotCtx = getDefaultSlotYieldCoordinator().resolveChildSlotContext({
    parentSessionKey: slotGroupSessionKey,
  })
  return { slotGroupSessionKey, slotCtx }
}

async function acquireRemotePoolLaneStep(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
  cleanup: AcquireCleanup,
  cancelPrep: (
    route?: DelegateGrokRouteLease | null,
    admission?: DelegateEngineBillingAdmission | null,
    antigravity?: DelegateAntigravityRouteLease | null,
    remoteLane?: DelegateRemoteLaneLease | null,
  ) => Promise<DelegateTaskResult>,
  isRootTurnCancelledNow: () => boolean,
  deferReleaseOnReject = false,
): Promise<
  | { ok: false; result: DelegateTaskResult; deferredRelease: boolean }
  | { ok: true; isRemotePoolDelegate: boolean; remoteLaneLease: DelegateRemoteLaneLease | null }
> {
  const { input, sessionKey, delegateExec, requestedModel, execAgent, parentClientSessionId, delegateParent } = ctx
  const candidate = delegateExec?.canonicalModel || requestedModel || execAgent.model
  const isRemotePoolDelegate = typeof candidate === 'string' && candidate.endsWith('-remote')
  if (!isRemotePoolDelegate || !candidate) {
    return { ok: true, isRemotePoolDelegate: false, remoteLaneLease: null }
  }
  const { slotGroupSessionKey, slotCtx } = resolveParentSlotYieldState(input.parentSessionKey)
  if (Boolean(input.taskboardControl?.signal.aborted) || slotCtx?.cancelled || isRootTurnCancelledNow()) {
    return { ok: false, result: await cancelPrep(), deferredRelease: false }
  }
  const laneArgs: Parameters<typeof deps.acquireDelegateRemoteLane>[0] = {
    sessionKey,
    model: candidate,
    agentId: input.targetAgentId,
    delegateAgentId: input.targetAgentId,
    ...(parentClientSessionId ? { parentSessionId: parentClientSessionId } : {}),
    ...(delegateParent?.billingParentTurnKey ? { parentTurnKey: delegateParent.billingParentTurnKey } : {}),
    ...(slotGroupSessionKey ? { slotGroupSessionKey } : {}),
    ...(slotCtx
      ? {
          slotGroupId: slotCtx.slotGroupId,
          parentSpanYielded: slotCtx.parentSpanYielded,
          rootTurnId: slotCtx.rootTurnId,
        }
      : {}),
    log: host.log,
  }
  const acquired = await deps.acquireDelegateRemoteLane(laneArgs)
  const cancelledAfterAcquire =
    Boolean(input.taskboardControl?.signal.aborted) || isRootTurnCancelledNow()
  if (cancelledAfterAcquire) {
    return {
      ok: false,
      result: await cancelPrep(null, null, null, acquired.ok ? acquired.lease : null),
      deferredRelease: false,
    }
  }
  if (!acquired.ok) {
    if (!deferReleaseOnReject) {
      cleanup.releaseAllOnce()
    }
    return {
      ok: false,
      deferredRelease: deferReleaseOnReject,
      result: {
        kind: 'rejected',
        httpStatus: acquired.httpStatus,
        message: `远端模型委派暂不可用（${acquired.code}）: ${acquired.reason}`,
      },
    }
  }
  return { ok: true, isRemotePoolDelegate: true, remoteLaneLease: acquired.lease }
}

async function fallbackGrokRouteToCcb(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
  cleanup: AcquireCleanup,
  fromModel: string,
  failure: { httpStatus: number; reason: string },
  flagOffDelegateModel?: string,
): Promise<
  | { ok: false; result: DelegateTaskResult }
  | {
      ok: true
      grokRoute: null
      grokRouteLease: null
      delegateExec?: LocalExecutionDecision
      execAgent: AgentsConfigAgent
      flagOffDelegateModel?: string
    }
> {
  host.log.warn('delegate_grok_fallback', {
    targetAgentId: ctx.input.targetAgentId,
    httpStatus: failure.httpStatus,
    reason: failure.reason,
    from: fromModel,
    to: deps.DELEGATE_GROK_FALLBACK_MODEL,
  })
  let delegateExec: LocalExecutionDecision | undefined
  try {
    delegateExec = await deps.resolveLocalExecutionIfEnforced({
      agent: { ...ctx.delegatedAgent, model: deps.DELEGATE_GROK_FALLBACK_MODEL },
      kind: 'billed_delegate',
      model: deps.DELEGATE_GROK_FALLBACK_MODEL,
      defaultModel: host.deps.config.defaults.model,
    })
  } catch (err) {
    cleanup.releaseAllOnce()
    const mapped = host._mapLocalExecutionError(err)
    if (!mapped) throw err
    return { ok: false, result: { kind: 'rejected', httpStatus: mapped.httpStatus, message: mapped.message, code: mapped.code } }
  }
  const execAgent = { ...ctx.delegatedAgent, model: deps.DELEGATE_GROK_FALLBACK_MODEL }
  const nextFlagOff = !delegateExec && !isModelAuthorityRequired() ? deps.DELEGATE_GROK_FALLBACK_MODEL : flagOffDelegateModel
  return { ok: true, grokRoute: null, grokRouteLease: null, delegateExec, execAgent, flagOffDelegateModel: nextFlagOff }
}

async function acquireGrokRouteStep(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
  cleanup: AcquireCleanup,
  state: {
    isRemotePoolDelegate: boolean
    remoteLaneLease: DelegateRemoteLaneLease | null
    delegateExec?: LocalExecutionDecision
    execAgent: AgentsConfigAgent
    flagOffDelegateModel?: string
  },
  cancelPrep: (
    route?: DelegateGrokRouteLease | null,
    admission?: DelegateEngineBillingAdmission | null,
    antigravity?: DelegateAntigravityRouteLease | null,
    remoteLane?: DelegateRemoteLaneLease | null,
  ) => Promise<DelegateTaskResult>,
): Promise<
  | { ok: false; result: DelegateTaskResult }
  | {
      ok: true
      grokRoute: { baseUrl: string; routeToken: string } | null
      grokRouteLease: DelegateGrokRouteLease | null
      delegateExec?: LocalExecutionDecision
      execAgent: AgentsConfigAgent
      flagOffDelegateModel?: string
    }
> {
  const { shouldMintDelegateGrokRoute, delegateGrokMintModelId } = deps
  const { input, sessionKey, requestedModel, explicitTaskboardAgentMatch } = ctx
  const { delegateExec, execAgent, flagOffDelegateModel } = state
  const grokMintModelId = delegateGrokMintModelId({
    canonicalModel: delegateExec?.canonicalModel,
    requestedModel,
    agentModel: execAgent.model,
  })
  const grokDelegate =
    !state.isRemotePoolDelegate &&
    shouldMintDelegateGrokRoute({
      delegateEngine: delegateExec?.engine,
      requestedModel,
      agentModel: execAgent.model,
    })
  if (input.taskboardControl?.signal.aborted) {
    return { ok: false, result: await cancelPrep(null, null, null, state.remoteLaneLease) }
  }
  if (!grokDelegate) {
    return { ok: true, grokRoute: null, grokRouteLease: null, delegateExec, execAgent, flagOffDelegateModel }
  }
  if (!grokMintModelId) {
    cleanup.releaseAllOnce()
    return { ok: false, result: { kind: 'rejected', httpStatus: 500, message: 'Grok 委派暂不可用: missing grok model id' } }
  }
  const acquired = await (host._acquireDelegateGrokRoute ?? deps.acquireDelegateGrokRoute)({
    modelId: grokMintModelId,
    sessionId: sessionKey,
    log: host.log,
  })
  if (input.taskboardControl?.signal.aborted) {
    return { ok: false, result: await cancelPrep(acquired.ok ? acquired.lease : null, null, null, state.remoteLaneLease) }
  }
  if (acquired.ok) {
    return {
      ok: true,
      grokRoute: { baseUrl: acquired.lease.baseUrl, routeToken: acquired.lease.routeToken },
      grokRouteLease: acquired.lease,
      delegateExec,
      execAgent,
      flagOffDelegateModel,
    }
  }
  if (!requestedModel && !explicitTaskboardAgentMatch) {
    return fallbackGrokRouteToCcb(host, deps, ctx, cleanup, grokMintModelId, acquired, flagOffDelegateModel)
  }
  cleanup.releaseAllOnce()
  host.log.warn('delegate_grok_route_denied', {
    targetAgentId: input.targetAgentId,
    httpStatus: acquired.httpStatus,
    reason: acquired.reason,
  })
  return { ok: false, result: { kind: 'rejected', httpStatus: acquired.httpStatus, message: `Grok 委派暂不可用: ${acquired.reason}` } }
}

async function admitEngineBillingStep(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
  cleanup: AcquireCleanup,
  opts: {
    isRemotePoolDelegate: boolean
    delegateExec?: LocalExecutionDecision
    execAgent: AgentsConfigAgent
    grokRoute: { baseUrl: string; routeToken: string } | null
    grokRouteLease: DelegateGrokRouteLease | null
    billingApi: DelegateEngineBillingClient
    deferReleaseOnReject?: boolean
  },
): Promise<
  | { ok: false; result: DelegateTaskResult; deferredRelease: boolean }
  | {
      ok: true
      admission: DelegateEngineBillingAdmission | null
      billingModel?: string
      billingEngine?: DelegateEngineBillingEngine
    }
> {
  const { input, sessionKey, requestedModel, parentClientSessionId, delegateParent } = ctx
  const engineReported =
    !opts.isRemotePoolDelegate &&
    deps.shouldAdmitDelegateEngineBilling({
      delegateEngine: opts.delegateExec?.engine,
      requestedModel,
      agentModel: opts.execAgent.model,
    })
  if (!engineReported) return { ok: true, admission: null }
  const billingModel = opts.delegateExec?.canonicalModel || requestedModel || opts.execAgent.model
  if (!billingModel) {
    if (opts.grokRouteLease) {
      opts.grokRouteLease.release().catch((err) => {
        // best-effort: route release failure must not block missing-model rejection
        void err
      })
    }
    cleanup.releaseAllOnce()
    return {
      ok: false,
      deferredRelease: false,
      result: { kind: 'rejected', httpStatus: 500, message: 'engine-reported 委派暂不可用: missing model id' },
    }
  }
  const billingEngine = deps.resolveDelegateEngineBillingEngine({
    delegateEngine: opts.delegateExec?.engine,
    model: billingModel,
  })
  try {
    const admission = await opts.billingApi.admit({
      model: billingModel,
      ...(opts.grokRoute ? { grokRouteToken: opts.grokRoute.routeToken } : {}),
      engine: billingEngine,
      agentId: input.targetAgentId,
      delegateAgentId: input.targetAgentId,
      sessionKey,
      ...(parentClientSessionId ? { parentSessionId: parentClientSessionId } : {}),
      ...(delegateParent?.billingParentTurnKey ? { parentTurnKey: delegateParent.billingParentTurnKey } : {}),
    })
    return { ok: true, admission, billingModel, billingEngine }
  } catch (err) {
    if (opts.grokRouteLease) {
      opts.grokRouteLease.release().catch((e) => {
        // best-effort: route release failure must not mask admit error
        void e
      })
    }
    const deferRelease = Boolean(opts.deferReleaseOnReject)
    if (!deferRelease) {
      cleanup.releaseAllOnce()
    }
    const mapped = deps.mapDelegateEngineBillingError(err)
    host.log.warn('delegate_engine_billing_admit_failed', {
      targetAgentId: input.targetAgentId,
      model: billingModel,
      err: String(err),
    })
    return {
      ok: false,
      deferredRelease: deferRelease,
      result: { kind: 'rejected', httpStatus: mapped.httpStatus, message: mapped.message },
    }
  }
}

async function resolveCodexRouteStep(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
  cleanup: AcquireCleanup,
  opts: {
    billingEngine?: DelegateEngineBillingEngine
    billingModel?: string
    admission: DelegateEngineBillingAdmission | null
    delegateExec?: LocalExecutionDecision
    billingApi: DelegateEngineBillingClient
    grokRouteLease: DelegateGrokRouteLease | null
    remoteLaneLease: DelegateRemoteLaneLease | null
    deferReleaseOnReject?: boolean
  },
): Promise<
  | { ok: false; result: DelegateTaskResult; deferredRelease: boolean }
  | { ok: true; codexRoute: CodexProviderConfigOverride | null }
> {
  if (opts.billingEngine !== 'codex' || !opts.admission || !opts.billingModel) {
    return { ok: true, codexRoute: null }
  }
  const parsedRoute = deps.parseAdvisorAdmitRoute(opts.admission.route)
  const codexRoute = parsedRoute.ok
    ? _buildCodexAdmitRouteOverride({
        route: parsedRoute.route,
        agentId: ctx.input.targetAgentId,
        model: opts.billingModel,
        officialRelayPort: host.deps.config.gateway.port,
        ...(deps.isCodexAuthorityEngine(opts.delegateExec?.engine) && opts.delegateExec?.canonicalModel
          ? { authority: { canonicalModel: opts.delegateExec.canonicalModel, engine: 'codex' as const } }
          : {}),
      })
    : null
  const deferRelease = Boolean(opts.deferReleaseOnReject)
  if (!codexRoute) {
    host.log.warn('delegate_codex_route_unavailable', {
      targetAgentId: ctx.input.targetAgentId,
      model: opts.billingModel,
      reason: parsedRoute.ok ? 'projection_failed' : parsedRoute.reason,
    })
    await opts.billingApi.abandon(opts.admission.requestId).catch((err) => {
      // best-effort: abandon failure must not block route-unavailable rejection
      void err
    })
    if (opts.grokRouteLease) {
      opts.grokRouteLease.release().catch((err) => {
        // best-effort: route release failure must not block rejection
        void err
      })
    }
    if (!deferRelease) {
      cleanup.releaseAllOnce()
    }
    return {
      ok: false,
      deferredRelease: deferRelease,
      result: { kind: 'rejected', httpStatus: 503, message: 'Codex 委派路由不可用（master 未签发 provider route），未启动' },
    }
  }
  if (
    !isEngineLocalTurnExempt() &&
    (opts.admission.creditBudgetFen === undefined || opts.admission.creditBudgetFen <= 0n)
  ) {
    host.log.warn('delegate_codex_credit_budget_unavailable', {
      targetAgentId: ctx.input.targetAgentId,
      model: opts.billingModel,
    })
    await opts.billingApi.abandon(opts.admission.requestId).catch((err) => {
      // best-effort: abandon failure must not block credit-budget rejection
      void err
    })
    if (opts.grokRouteLease) {
      opts.grokRouteLease.release().catch((err) => {
        // best-effort: route release failure must not block rejection
        void err
      })
    }
    if (opts.remoteLaneLease) {
      await opts.remoteLaneLease.release({ outcome: 'interrupted', releaseLane: true }).catch((err) => {
        // best-effort: remote lane release failure must not block rejection
        void err
      })
    }
    if (!deferRelease) {
      cleanup.releaseAllOnce()
    }
    return {
      ok: false,
      deferredRelease: deferRelease,
      result: { kind: 'rejected', httpStatus: 503, message: 'Codex 委派计费预算不可用（master 未下发有效 creditBudgetFen），未启动' },
    }
  }
  return { ok: true, codexRoute }
}

async function acquireAntigravityRouteStep(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
  cleanup: AcquireCleanup,
  opts: {
    billingEngine?: DelegateEngineBillingEngine
    billingModel?: string
    admission: DelegateEngineBillingAdmission | null
    delegateExec?: LocalExecutionDecision
    billingApi: DelegateEngineBillingClient
    grokRouteLease: DelegateGrokRouteLease | null
    remoteLaneLease: DelegateRemoteLaneLease | null
  },
  cancelPrep: (
    route?: DelegateGrokRouteLease | null,
    admission?: DelegateEngineBillingAdmission | null,
    antigravity?: DelegateAntigravityRouteLease | null,
    remoteLane?: DelegateRemoteLaneLease | null,
  ) => Promise<DelegateTaskResult>,
  isRootTurnCancelledNow: () => boolean,
): Promise<
  | { ok: false; result: DelegateTaskResult }
  | { ok: true; antigravityRoute: AntigravityRouteOverride | null; antigravityRouteLease: DelegateAntigravityRouteLease | null }
> {
  if (opts.billingEngine !== 'antigravity' || !opts.admission) {
    return { ok: true, antigravityRoute: null, antigravityRouteLease: null }
  }
  const { slotCtx: parentSlotBefore } = resolveParentSlotYieldState(ctx.input.parentSessionKey)
  if (parentSlotBefore?.cancelled || isRootTurnCancelledNow()) {
    return { ok: false, result: await cancelPrep(opts.grokRouteLease, opts.admission, null, opts.remoteLaneLease) }
  }
  const agyRouteFn = host._acquireDelegateAntigravityRoute ?? deps.acquireDelegateAntigravityRoute
  const agyRouteArgs: Parameters<typeof agyRouteFn>[0] & {
    slotGroupId?: string
    parentSpanYielded?: boolean
    rootTurnId?: string
  } = {
    requestId: opts.admission.requestId,
    ...(parentSlotBefore
      ? {
          slotGroupId: parentSlotBefore.slotGroupId,
          parentSpanYielded: parentSlotBefore.parentSpanYielded,
          rootTurnId: parentSlotBefore.rootTurnId,
        }
      : {}),
    log: host.log,
  }
  const acquired = await agyRouteFn(agyRouteArgs)
  if (ctx.input.taskboardControl?.signal.aborted || isRootTurnCancelledNow()) {
    if (acquired.ok) {
      await acquired.lease.release().catch((err) => {
        // best-effort: route lease release during cancel must not block unwind
        void err
      })
    }
    const admissionToCancel = !acquired.ok && acquired.alreadyMinted ? null : opts.admission
    return { ok: false, result: await cancelPrep(opts.grokRouteLease, admissionToCancel, null, opts.remoteLaneLease) }
  }
  const antigravityRoute = acquired.ok
    ? _buildSafeAntigravityRouteOverride({
        agent: ctx.delegatedAgent,
        model: opts.billingModel ?? opts.delegateExec?.canonicalModel,
        rawRoute: acquired.lease.route,
        officialRelayPort: host.deps.config.gateway.port,
        ...(opts.delegateExec?.canonicalModel
          ? { authority: { canonicalModel: opts.delegateExec.canonicalModel, engine: 'antigravity' as const } }
          : {}),
      })
    : null
  if (!acquired.ok || !antigravityRoute) {
    const reason = acquired.ok ? 'projection_failed' : acquired.reason
    const httpStatus = acquired.ok ? 503 : acquired.httpStatus
    host.log.warn('delegate_antigravity_route_unavailable', {
      targetAgentId: ctx.input.targetAgentId,
      model: opts.billingModel,
      reason,
    })
    if (acquired.ok) {
      await acquired.lease.release().catch((err) => {
        // best-effort: release unprojected antigravity route lease
        void err
      })
    }
    if (acquired.ok || !acquired.alreadyMinted) {
      await opts.billingApi.abandon(opts.admission.requestId).catch((err) => {
        // best-effort: abandon unstarted billing admission
        void err
      })
    }
    if (opts.grokRouteLease) {
      opts.grokRouteLease.release().catch((err) => {
        // best-effort: release grok route lease on rejection
        void err
      })
    }
    cleanup.releaseAllOnce()
    return {
      ok: false,
      result: { kind: 'rejected', httpStatus, message: `Antigravity 委派暂不可用（master 未签发 relay route）: ${reason}` },
    }
  }
  return { ok: true, antigravityRoute, antigravityRouteLease: acquired.lease }
}

export async function acquireDelegateRoutesAndBilling(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  baseCtx: RouteAcquireInput,
): Promise<{ ok: false; result: DelegateTaskResult } | { ok: true; bundle: DelegateRouteBundle }> {
  const coordinator = getDefaultSlotYieldCoordinator()
  const { slotGroupSessionKey, slotCtx } = resolveParentSlotYieldState(baseCtx.input.parentSessionKey)
  const expectedRootTurnId = slotCtx?.rootTurnId
  let rootCancelledMidAcquire = Boolean(slotCtx?.cancelled)
  const isRootTurnCancelledNow = (): boolean => {
    if (rootCancelledMidAcquire) return true
    if (expectedRootTurnId && coordinator.isRootTurnCancelled(expectedRootTurnId)) return true
    const latest = resolveParentSlotYieldState(baseCtx.input.parentSessionKey).slotCtx
    if (!latest) return false
    if (expectedRootTurnId && latest.rootTurnId !== expectedRootTurnId) return true
    return latest.cancelled
  }
  const detachRootCancel = slotCtx
    ? coordinator.attachChildSpan({
        childSpanId: baseCtx.sessionKey,
        parentSessionKey: slotGroupSessionKey,
        slotGroupId: slotCtx.slotGroupId,
        rootTurnId: slotCtx.rootTurnId,
        onCancel: () => {
          rootCancelledMidAcquire = true
          try {
            host.sessions.interrupt(baseCtx.sessionKey)
          } catch (err) {
            // best-effort: session may not exist yet before spawn
            void err
          }
        },
      })
    : () => {}
  const ctx: RouteAcquireInput = {
    ...baseCtx,
    unregister: () => {
      detachRootCancel()
      baseCtx.unregister()
    },
  }
  const cleanup = createAcquireCleanup(host, ctx)
  const billingApi = host._delegateEngineBilling ?? deps.defaultDelegateEngineBilling
  const cancelPrep = createPreparationCanceller(host, ctx, billingApi, cleanup)
  try {
    if (ctx.input.taskboardControl?.signal.aborted || isRootTurnCancelledNow()) {
      return { ok: false, result: await cancelPrep() }
    }

    const lease = claimAndStartLeaseHeartbeat(host, deps, ctx, cleanup)
    if (!lease.ok) return lease
    const traceReject = await mintAndBindDelegateTrace(host, deps, ctx, cleanup)
    if (traceReject) return { ok: false, result: traceReject }

    const attemptAcquire = async (
      attemptCtx: RouteAcquireInput,
      deferReleaseOnReject: boolean,
    ): Promise<{ ok: false; result: DelegateTaskResult; deferredRelease?: boolean } | { ok: true; bundle: DelegateRouteBundle }> => {
      const remoteRes = await acquireRemotePoolLaneStep(
        host,
        deps,
        attemptCtx,
        cleanup,
        cancelPrep,
        isRootTurnCancelledNow,
        deferReleaseOnReject,
      )
      if (!remoteRes.ok) return remoteRes
      const grokRes = await acquireGrokRouteStep(
        host,
        deps,
        attemptCtx,
        cleanup,
        {
          isRemotePoolDelegate: remoteRes.isRemotePoolDelegate,
          remoteLaneLease: remoteRes.remoteLaneLease,
          delegateExec: attemptCtx.delegateExec,
          execAgent: attemptCtx.execAgent,
          flagOffDelegateModel: attemptCtx.flagOffDelegateModel,
        },
        cancelPrep,
      )
      if (!grokRes.ok) return grokRes
      if (attemptCtx.input.taskboardControl?.signal.aborted || isRootTurnCancelledNow()) {
        return { ok: false, result: await cancelPrep(grokRes.grokRouteLease, null, null, remoteRes.remoteLaneLease) }
      }
      const billingRes = await admitEngineBillingStep(host, deps, attemptCtx, cleanup, {
        isRemotePoolDelegate: remoteRes.isRemotePoolDelegate,
        delegateExec: grokRes.delegateExec,
        execAgent: grokRes.execAgent,
        grokRoute: grokRes.grokRoute,
        grokRouteLease: grokRes.grokRouteLease,
        billingApi,
        deferReleaseOnReject,
      })
      if (!billingRes.ok) return billingRes
      if (attemptCtx.input.taskboardControl?.signal.aborted || isRootTurnCancelledNow()) {
        return { ok: false, result: await cancelPrep(grokRes.grokRouteLease, billingRes.admission, null, remoteRes.remoteLaneLease) }
      }
      const routeCtx = {
        billingEngine: billingRes.billingEngine,
        billingModel: billingRes.billingModel,
        admission: billingRes.admission,
        delegateExec: grokRes.delegateExec,
        billingApi,
        grokRouteLease: grokRes.grokRouteLease,
        remoteLaneLease: remoteRes.remoteLaneLease,
        deferReleaseOnReject,
      }
      const codexRes = await resolveCodexRouteStep(host, deps, attemptCtx, cleanup, routeCtx)
      if (!codexRes.ok) return codexRes
      const agyRes = await acquireAntigravityRouteStep(
        host,
        deps,
        attemptCtx,
        cleanup,
        routeCtx,
        cancelPrep,
        isRootTurnCancelledNow,
      )
      if (!agyRes.ok) return agyRes
      return {
        ok: true,
        bundle: {
          delegateExec: grokRes.delegateExec,
          execAgent: grokRes.execAgent,
          flagOffDelegateModel: grokRes.flagOffDelegateModel,
          remoteLaneLease: remoteRes.remoteLaneLease,
          grokRoute: grokRes.grokRoute,
          grokRouteLease: grokRes.grokRouteLease,
          billingApi,
          engineBillingAdmission: billingRes.admission,
          billingEngine: billingRes.billingEngine,
          codexRoute: codexRes.codexRoute,
          antigravityRoute: agyRes.antigravityRoute,
          antigravityRouteLease: agyRes.antigravityRouteLease,
          resetIdleLeaseBeats: lease.resetIdleLeaseBeats,
          cancelPreparation: () =>
            cancelPrep(grokRes.grokRouteLease, billingRes.admission, agyRes.antigravityRouteLease, remoteRes.remoteLaneLease),
        },
      }
    }

    const failoverAllowed = isAntigravityFailoverEnabled()
    const firstAttempt = await attemptAcquire(ctx, failoverAllowed)
    if (firstAttempt.ok) return firstAttempt
    if (!failoverAllowed || !firstAttempt.deferredRelease) return firstAttempt

    const failedModel = ctx.delegateExec?.canonicalModel || ctx.requestedModel || ctx.execAgent.model
    const cls = isRecoverableFailoverError(firstAttempt.result)
    if (!failedModel || !cls.recoverable) {
      cleanup.releaseAllOnce()
      return firstAttempt
    }

    let sel: ReturnType<ReturnType<typeof getGatewayAntigravityFailover>['selectRuntimeFailover']>
    let failoverExec: LocalExecutionDecision | undefined
    try {
      const view = await getLocalCatalogView()
      sel = getGatewayAntigravityFailover().selectRuntimeFailover({
        sessionKey: ctx.input.parentSessionKey ?? ctx.sessionKey,
        failedModel,
        reason: cls.reason,
        immediateTrip: cls.immediateTrip,
        isRoutable: (c) => view.isRoutable(view.canonicalize(c)),
      })
      if (!sel) {
        cleanup.releaseAllOnce()
        return firstAttempt
      }
      failoverExec = await deps.resolveLocalExecutionIfEnforced({
        agent: { ...ctx.delegatedAgent, model: sel.toModel },
        kind: 'billed_delegate',
        model: sel.toModel,
        sessionKey: ctx.input.parentSessionKey ?? ctx.sessionKey,
        defaultModel: host.deps.config.defaults.model,
      })
    } catch {
      cleanup.releaseAllOnce()
      return firstAttempt
    }
    if (ctx.input.taskboardControl?.signal.aborted || isRootTurnCancelledNow()) {
      return { ok: false, result: await cancelPrep() }
    }
    host.log.warn('delegate_antigravity_failover', {
      targetAgentId: ctx.input.targetAgentId,
      fromModel: failedModel,
      toModel: sel.toModel,
      reason: sel.reason,
      isAudit: ctx.input.targetAgentId === 'auditor' || ctx.input.targetAgentId === 'hidden-reviewer',
    })
    return await attemptAcquire(
      {
        ...ctx,
        requestedModel: sel.toModel,
        delegateExec: failoverExec,
        execAgent: { ...ctx.delegatedAgent, model: sel.toModel },
      },
      false,
    )
  } catch (err) {
    cleanup.releaseAllOnce()
    throw err
  }
}
