/**
 * Post-capacity-gate acquisition: SM job claim + lease heartbeat, trace mint/bind,
 * remote-pool lane, Grok relay route + fallback, engine-reported billing admit,
 * Codex provider route/budget, and Antigravity relay route.
 */
import { isDelegateTerminalState } from '@openclaude/protocol'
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
import type { RunDelegateInput } from '../delegatePolicy.js'
import type { ReleaseDelegateSlotOpts } from '../delegateCapacityRuntime.js'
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
import type {
  DelegateRouteBundle,
  DelegateRuntimeDeps,
  DelegateRuntimeHost,
  DelegateTaskResult,
  ResolveDelegateParentResult,
} from './runtimeTypes.js'

type AgentsConfigAgent = Awaited<ReturnType<DelegateRuntimeHost['_getAgentsConfig']>>['agents'][number]

export interface RouteAcquireInput {
  input: RunDelegateInput
  sessionKey: string
  progressRunId: string
  delegatedAgent: AgentsConfigAgent
  execAgent: AgentsConfigAgent
  delegateExec?: LocalExecutionDecision
  requestedModel?: string
  flagOffDelegateModel?: string
  explicitTaskboardAgentMatch: boolean
  parentClientSessionId?: string
  delegateParent: ResolveDelegateParentResult
  slotOpts: ReleaseDelegateSlotOpts
  refundMemberQuota: () => void
  unregister: () => void
  cancelledBeforeSpawn: DelegateTaskResult
}

function claimAndStartLeaseHeartbeat(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
): { ok: false; result: DelegateTaskResult } | { ok: true; resetIdleLeaseBeats: () => void } {
  const { input, sessionKey, slotOpts, refundMemberQuota, unregister } = ctx
  let idleLeaseBeats = 0
  if (!deps.isDelegateSmEnabled() || !input.backgroundJobId) {
    return { ok: true, resetIdleLeaseBeats: () => { idleLeaseBeats = 0 } }
  }
  const claimed = host._delegateJobs?.claimQueued(input.backgroundJobId)
  if (!claimed?.ok) {
    refundMemberQuota()
    host._releaseDelegateSlot(slotOpts)
    unregister()
    if (claimed && claimed.reason === 'cutover_frozen') {
      return {
        ok: false,
        result: {
          kind: 'rejected',
          httpStatus: 503,
          message: 'delegate dispatch frozen for cutover',
          failureClass: 'cutover',
          alreadyDispatched: true,
        },
      }
    }
    const snap = host._delegateJobs?.snapshotOf(input.backgroundJobId)
    if (snap && !isDelegateTerminalState(snap.state)) {
      return {
        ok: false,
        result: { kind: 'rejected', httpStatus: 429, message: 'delegate already claimed', alreadyDispatched: true },
      }
    }
    return {
      ok: false,
      result: {
        kind: 'rejected',
        httpStatus: 429,
        message: snap?.failureDetail || 'delegate job was rejected before claim',
        failureClass: snap?.failureClass,
      },
    }
  }
  input.claimToken = claimed.claimToken
  input.fencingEpoch = claimed.fencingEpoch
  const jobId = input.backgroundJobId
  const timer = setInterval(() => {
    idleLeaseBeats += 1
    const capHit = idleLeaseBeats > deps.DELEGATE_LEASE_HEARTBEAT_MAX_BEATS
    const ok = !capHit && host._delegateJobs?.casHeartbeat(jobId, claimed.claimToken, claimed.fencingEpoch)
    if (!ok) handleDelegateLeaseFenceLost(host, timer, jobId, sessionKey, capHit)
  }, deps.DELEGATE_LEASE_HEARTBEAT_MS)
  timer.unref()
  input._leaseTimer = timer
  return { ok: true, resetIdleLeaseBeats: () => { idleLeaseBeats = 0 } }
}

function handleDelegateLeaseFenceLost(
  host: DelegateRuntimeHost,
  timer: NodeJS.Timeout,
  jobId: string,
  sessionKey: string,
  capHit: boolean,
): void {
  clearInterval(timer)
  const prefix = capHit ? 'heartbeat hard-cap 480 (2h) reached' : 'casHeartbeat failed'
  if (!sessionKey) {
    host.log.warn('delegate_lease_fence_lost', { jobId, reason: `${prefix}; child sessionKey missing` })
    return
  }
  try {
    if (!host.sessions.interrupt(sessionKey)) {
      host.log.warn('delegate_lease_fence_lost', {
        jobId,
        sessionKey,
        reason: `${prefix}; child session not interruptible`,
      })
    }
  } catch (err) {
    host.log.warn('delegate_lease_fence_interrupt_failed', { jobId, sessionKey }, err)
  }
}

function resolveDelegateTraceFence(
  input: RunDelegateInput,
  jobSnapshot?: { claimToken?: string; fencingEpoch: number },
): { claimToken: string; fencingEpoch: number } | undefined {
  if (input.claimToken && input.fencingEpoch !== undefined) {
    return { claimToken: input.claimToken, fencingEpoch: input.fencingEpoch }
  }
  if (jobSnapshot?.claimToken) {
    return { claimToken: jobSnapshot.claimToken, fencingEpoch: jobSnapshot.fencingEpoch }
  }
  return undefined
}

function lostBackgroundJobOwnership(
  host: DelegateRuntimeHost,
  backgroundJobId: string | undefined,
  fence: { claimToken: string; fencingEpoch: number } | undefined,
): boolean {
  if (!backgroundJobId) return false
  const current = host._delegateJobs?.snapshotOf(backgroundJobId)
  if (!current || current.state !== 'running' || !fence) return true
  return current.claimToken !== fence.claimToken || current.fencingEpoch !== fence.fencingEpoch
}

async function tryMintAndBindTrace(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
  fence: { claimToken: string; fencingEpoch: number } | undefined,
): Promise<{ aborted: boolean; missingReason: string }> {
  const { input, sessionKey, progressRunId, delegateExec, requestedModel } = ctx
  let traceAborted = false
  let missingReason = 'master-trace-not-configured'
  const traceWait = deps.registerDelegateTraceWait(host, sessionKey)
  try {
    const trace = await deps.mintDelegateTrace({
      sessionKey,
      agentId: input.targetAgentId,
      delegateRunId: input.backgroundJobId ?? progressRunId,
      parentTraceId: input.parentTraceId,
      model: delegateExec?.canonicalModel ?? requestedModel,
    })
    if (!traceWait.isAborted() && trace) {
      const bound =
        !input.backgroundJobId ||
        (Boolean(fence) && host._delegateJobs?.bindTrace(input.backgroundJobId, trace, fence!))
      if (!bound) traceAborted = true
      else input.traceId = trace.traceId
    }
  } catch (err) {
    void err
    missingReason = 'master-trace-unavailable'
  } finally {
    traceWait.close()
  }
  const lostOwner = lostBackgroundJobOwnership(host, input.backgroundJobId, fence)
  const aborted =
    traceAborted ||
    lostOwner ||
    traceWait.isAborted() ||
    host._shuttingDown ||
    Boolean(input.taskboardControl?.signal.aborted)
  return { aborted, missingReason }
}

async function mintAndBindDelegateTrace(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
): Promise<DelegateTaskResult | null> {
  const { input, progressRunId, slotOpts, refundMemberQuota, unregister } = ctx
  const jobSnapshot = input.backgroundJobId ? host._delegateJobs?.snapshotOf(input.backgroundJobId) : undefined
  input.traceId = jobSnapshot?.traceId ?? input.traceId
  if (jobSnapshot) input.parentTraceId = jobSnapshot.parentTraceId
  let traceMissingReason = 'master-trace-not-configured'
  if (!input.traceId) {
    const fence = resolveDelegateTraceFence(input, jobSnapshot)
    const outcome = await tryMintAndBindTrace(host, deps, ctx, fence)
    traceMissingReason = outcome.missingReason
    if (outcome.aborted) {
      refundMemberQuota()
      if (input._leaseTimer) clearInterval(input._leaseTimer)
      host._releaseDelegateSlot(slotOpts)
      unregister()
      return { kind: 'rejected', httpStatus: 409, message: 'delegate cancelled before spawn', failureClass: 'cancelled' }
    }
  }
  if (!input.traceId) {
    host.log.warn('delegate_trace_unbound', {
      parentTraceId: input.parentTraceId,
      delegateRunId: input.backgroundJobId ?? progressRunId,
      reason: traceMissingReason,
    })
  }
  return null
}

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
  cancelPrep: (
    route?: DelegateGrokRouteLease | null,
    admission?: DelegateEngineBillingAdmission | null,
    antigravity?: DelegateAntigravityRouteLease | null,
    remoteLane?: DelegateRemoteLaneLease | null,
  ) => Promise<DelegateTaskResult>,
  isRootTurnCancelledNow: () => boolean,
  deferReleaseOnReject = false,
): Promise<
  | { ok: false; result: DelegateTaskResult }
  | { ok: true; isRemotePoolDelegate: boolean; remoteLaneLease: DelegateRemoteLaneLease | null }
> {
  const { input, sessionKey, delegateExec, requestedModel, execAgent, parentClientSessionId, delegateParent } = ctx
  const candidate = delegateExec?.canonicalModel || requestedModel || execAgent.model
  const isRemotePoolDelegate = typeof candidate === 'string' && candidate.endsWith('-remote')
  if (!isRemotePoolDelegate || !candidate) {
    return { ok: true, isRemotePoolDelegate: false, remoteLaneLease: null }
  }
  const { slotGroupSessionKey, slotCtx } = resolveParentSlotYieldState(input.parentSessionKey)
  if (slotCtx?.cancelled || isRootTurnCancelledNow()) {
    return { ok: false, result: await cancelPrep() }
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
    return { ok: false, result: await cancelPrep(null, null, null, acquired.ok ? acquired.lease : null) }
  }
  if (!acquired.ok) {
    if (!deferReleaseOnReject) {
      ctx.refundMemberQuota()
      if (input._leaseTimer) clearInterval(input._leaseTimer)
      host._releaseDelegateSlot(ctx.slotOpts)
      ctx.unregister()
    }
    return {
      ok: false,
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
    ctx.refundMemberQuota()
    host._releaseDelegateSlot(ctx.slotOpts)
    ctx.unregister()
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
  const { input, sessionKey, requestedModel, explicitTaskboardAgentMatch, slotOpts, refundMemberQuota, unregister } = ctx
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
    refundMemberQuota()
    host._releaseDelegateSlot(slotOpts)
    unregister()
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
    return fallbackGrokRouteToCcb(host, deps, ctx, grokMintModelId, acquired, flagOffDelegateModel)
  }
  refundMemberQuota()
  host._releaseDelegateSlot(slotOpts)
  unregister()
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
  | { ok: false; result: DelegateTaskResult }
  | {
      ok: true
      admission: DelegateEngineBillingAdmission | null
      billingModel?: string
      billingEngine?: DelegateEngineBillingEngine
    }
> {
  const { input, sessionKey, requestedModel, parentClientSessionId, delegateParent, slotOpts, refundMemberQuota, unregister } = ctx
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
    refundMemberQuota()
    if (opts.grokRouteLease) opts.grokRouteLease.release().catch((err) => { void err })
    host._releaseDelegateSlot(slotOpts)
    unregister()
    return { ok: false, result: { kind: 'rejected', httpStatus: 500, message: 'engine-reported 委派暂不可用: missing model id' } }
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
    if (opts.grokRouteLease) opts.grokRouteLease.release().catch((e) => { void e })
    if (!opts.deferReleaseOnReject) {
      refundMemberQuota()
      host._releaseDelegateSlot(slotOpts)
      unregister()
    }
    const mapped = deps.mapDelegateEngineBillingError(err)
    host.log.warn('delegate_engine_billing_admit_failed', {
      targetAgentId: input.targetAgentId,
      model: billingModel,
      err: String(err),
    })
    return { ok: false, result: { kind: 'rejected', httpStatus: mapped.httpStatus, message: mapped.message } }
  }
}

async function resolveCodexRouteStep(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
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
): Promise<{ ok: false; result: DelegateTaskResult } | { ok: true; codexRoute: CodexProviderConfigOverride | null }> {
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
  if (!codexRoute) {
    host.log.warn('delegate_codex_route_unavailable', {
      targetAgentId: ctx.input.targetAgentId,
      model: opts.billingModel,
      reason: parsedRoute.ok ? 'projection_failed' : parsedRoute.reason,
    })
    await opts.billingApi.abandon(opts.admission.requestId).catch((err) => { void err })
    if (opts.grokRouteLease) opts.grokRouteLease.release().catch((err) => { void err })
    if (!opts.deferReleaseOnReject) {
      ctx.refundMemberQuota()
      if (ctx.input._leaseTimer) clearInterval(ctx.input._leaseTimer)
      host._releaseDelegateSlot(ctx.slotOpts)
      ctx.unregister()
    }
    return {
      ok: false,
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
    await opts.billingApi.abandon(opts.admission.requestId).catch((err) => { void err })
    if (opts.grokRouteLease) opts.grokRouteLease.release().catch((err) => { void err })
    if (opts.remoteLaneLease) {
      await opts.remoteLaneLease.release({ outcome: 'interrupted', releaseLane: true }).catch((err) => { void err })
    }
    if (!opts.deferReleaseOnReject) {
      ctx.refundMemberQuota()
      if (ctx.input._leaseTimer) clearInterval(ctx.input._leaseTimer)
      host._releaseDelegateSlot(ctx.slotOpts)
      ctx.unregister()
    }
    return {
      ok: false,
      result: { kind: 'rejected', httpStatus: 503, message: 'Codex 委派计费预算不可用（master 未下发有效 creditBudgetFen），未启动' },
    }
  }
  return { ok: true, codexRoute }
}

async function acquireAntigravityRouteStep(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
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
    if (acquired.ok) await acquired.lease.release().catch((err) => { void err })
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
    ctx.refundMemberQuota()
    const reason = acquired.ok ? 'projection_failed' : acquired.reason
    const httpStatus = acquired.ok ? 503 : acquired.httpStatus
    host.log.warn('delegate_antigravity_route_unavailable', {
      targetAgentId: ctx.input.targetAgentId,
      model: opts.billingModel,
      reason,
    })
    if (acquired.ok) await acquired.lease.release().catch((err) => { void err })
    if (acquired.ok || !acquired.alreadyMinted) {
      await opts.billingApi.abandon(opts.admission.requestId).catch((err) => { void err })
    }
    if (ctx.input._leaseTimer) clearInterval(ctx.input._leaseTimer)
    if (opts.grokRouteLease) opts.grokRouteLease.release().catch((err) => { void err })
    host._releaseDelegateSlot(ctx.slotOpts)
    ctx.unregister()
    return {
      ok: false,
      result: { kind: 'rejected', httpStatus, message: `Antigravity 委派暂不可用（master 未签发 relay route）: ${reason}` },
    }
  }
  return { ok: true, antigravityRoute, antigravityRouteLease: acquired.lease }
}

function createPreparationCanceller(
  host: DelegateRuntimeHost,
  ctx: RouteAcquireInput,
  billingApi: DelegateEngineBillingClient,
) {
  return async (
    route?: DelegateGrokRouteLease | null,
    admission?: DelegateEngineBillingAdmission | null,
    antigravity?: DelegateAntigravityRouteLease | null,
    remoteLane?: DelegateRemoteLaneLease | null,
  ): Promise<DelegateTaskResult> => {
    ctx.refundMemberQuota()
    try {
      await ctx.input.taskboardControl?.waitForDescendants(ctx.sessionKey).catch((err) => { void err })
      if (admission) await billingApi.abandon(admission.requestId).catch((err) => { void err })
      if (route) await route.release().catch((err) => { void err })
      if (antigravity) await antigravity.release().catch((err) => { void err })
      if (remoteLane) {
        await remoteLane.release({ outcome: 'interrupted', releaseLane: true }).catch((err) => { void err })
      }
      return ctx.cancelledBeforeSpawn
    } finally {
      host._delegateOwnerByRunId?.delete(ctx.progressRunId)
      host._releaseDelegateSlot(ctx.slotOpts)
      ctx.unregister()
    }
  }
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
  const billingApi = host._delegateEngineBilling ?? deps.defaultDelegateEngineBilling
  const cancelPrep = createPreparationCanceller(host, ctx, billingApi)
  if (ctx.input.taskboardControl?.signal.aborted || isRootTurnCancelledNow()) {
    return { ok: false, result: await cancelPrep() }
  }

  const lease = claimAndStartLeaseHeartbeat(host, deps, ctx)
  if (!lease.ok) return lease
  const traceReject = await mintAndBindDelegateTrace(host, deps, ctx)
  if (traceReject) return { ok: false, result: traceReject }

  const releaseSlotAndQuotaOnce = (() => {
    let released = false
    return () => {
      if (released) return
      released = true
      ctx.refundMemberQuota()
      if (ctx.input._leaseTimer) clearInterval(ctx.input._leaseTimer)
      host._releaseDelegateSlot(ctx.slotOpts)
      ctx.unregister()
    }
  })()

  const attemptAcquire = async (
    attemptCtx: RouteAcquireInput,
    deferReleaseOnReject: boolean,
  ): Promise<{ ok: false; result: DelegateTaskResult; deferredRelease?: boolean } | { ok: true; bundle: DelegateRouteBundle }> => {
    const remoteRes = await acquireRemotePoolLaneStep(
      host,
      deps,
      attemptCtx,
      cancelPrep,
      isRootTurnCancelledNow,
      deferReleaseOnReject,
    )
    if (!remoteRes.ok) return { ...remoteRes, deferredRelease: deferReleaseOnReject }
    const grokRes = await acquireGrokRouteStep(
      host,
      deps,
      attemptCtx,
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
    const billingRes = await admitEngineBillingStep(host, deps, attemptCtx, {
      isRemotePoolDelegate: remoteRes.isRemotePoolDelegate,
      delegateExec: grokRes.delegateExec,
      execAgent: grokRes.execAgent,
      grokRoute: grokRes.grokRoute,
      grokRouteLease: grokRes.grokRouteLease,
      billingApi,
      deferReleaseOnReject,
    })
    if (!billingRes.ok) return { ...billingRes, deferredRelease: deferReleaseOnReject }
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
    const codexRes = await resolveCodexRouteStep(host, deps, attemptCtx, routeCtx)
    if (!codexRes.ok) return { ...codexRes, deferredRelease: deferReleaseOnReject }
    const agyRes = await acquireAntigravityRouteStep(
      host,
      deps,
      attemptCtx,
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
    releaseSlotAndQuotaOnce()
    return firstAttempt
  }

  try {
    const view = await getLocalCatalogView()
    const sel = getGatewayAntigravityFailover().selectRuntimeFailover({
      sessionKey: ctx.input.parentSessionKey ?? ctx.sessionKey,
      failedModel,
      reason: cls.reason,
      immediateTrip: cls.immediateTrip,
      isRoutable: (c) => view.isRoutable(view.canonicalize(c)),
    })
    if (!sel) {
      releaseSlotAndQuotaOnce()
      return firstAttempt
    }
    const failoverExec = await deps.resolveLocalExecutionIfEnforced({
      agent: { ...ctx.delegatedAgent, model: sel.toModel },
      kind: 'billed_delegate',
      model: sel.toModel,
      sessionKey: ctx.input.parentSessionKey ?? ctx.sessionKey,
      defaultModel: host.deps.config.defaults.model,
    })
    host.log.warn('delegate_antigravity_failover', {
      targetAgentId: ctx.input.targetAgentId,
      fromModel: failedModel,
      toModel: sel.toModel,
      reason: sel.reason,
      isAudit: ctx.input.targetAgentId === 'auditor' || ctx.input.targetAgentId === 'hidden-reviewer',
    })
    return attemptAcquire(
      {
        ...ctx,
        requestedModel: sel.toModel,
        delegateExec: failoverExec,
        execAgent: { ...ctx.delegatedAgent, model: sel.toModel },
      },
      false,
    )
  } catch {
    releaseSlotAndQuotaOnce()
    return firstAttempt
  }
}
