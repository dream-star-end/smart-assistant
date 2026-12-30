/**
 * Delegate preflight (team review, agent/model resolution, per-turn quota),
 * progress emission, owner locator freezing, and capacity-reject mapping.
 */
import { randomBytes } from 'node:crypto'
import { ROUNDTABLE_DELEGATE_RUN_PREFIX } from '@openclaude/protocol/roundtableTypes'
import { isRoundtableDelegateInput } from './settlementTapeBudget.js'
import { canDelegateAtDepth } from '../contracts/delegateDepth.js'
import { nativeRuns } from '../engine/nativeRuns.js'
import { fetchIdentityCompatProjection } from '@openclaude/storage'
import {
  AGENT_MODEL_AUTO,
  assertIdentityCompatReady,
  resolveIdentityCompat,
  type DelegateFailureClass,
  type OutboundMessage,
} from '@openclaude/protocol'
import {
  isTeamReviewExecution,
  isTopLevelCollabAgent,
  isTopLevelInteractiveSessionKey,
} from '../agentVisibility.js'
import { resolveGatewayPort } from '../gatewayTypes.js'
import { resolveDelegateFlagOffModel } from '../localExecution.js'
import { isModelAuthorityRequired } from '../modelAuthority.js'
import { getLocalCatalogView } from '../modelCatalogClient.js'
import {
  buildTeamReviewContext,
  parseTeamReviewMode,
  pickReviewerModel,
  type ReviewEvidenceItem,
  type TeamReviewMode,
} from '../teamMode.js'
import { resolveDelegateProgressBinding } from '../terminalStreamFence.js'
import type { LocalExecutionDecision } from '../localExecution.js'
import type { DelegateOwnerTurnLocator } from '../delegateLateCompletion.js'
import type { RunDelegateInput } from '../delegatePolicy.js'
import type {
  DelegateProgressBlock,
  DelegateProgressRouting,
} from '../delegateProgress.js'
import type { WaitForDelegateCapacityResult } from '../delegateCapacityRuntime.js'
import type {
  DelegateProgressContext,
  DelegateRuntimeDeps,
  DelegateRuntimeHost,
  DelegateTaskResult,
  ResolveDelegateParentResult,
} from './runtimeTypes.js'

export interface LaunchOwnerInfo {
  requiredFamily?: string
  turnKey?: string
  turnIndex?: number
}

export function captureLaunchOwnerInfo(
  host: DelegateRuntimeHost,
  parentSessionKey?: string,
): LaunchOwnerInfo {
  const session =
    typeof parentSessionKey === 'string' && parentSessionKey
      ? host.sessions.getByKey(parentSessionKey)
      : undefined
  const turnKey = session?._billingParentTurnKey ?? session?._currentTurnKey
  const turnIndex =
    session?._currentTurnIndex ??
    (session && Number.isSafeInteger(session.turns) ? Math.max(1, session.turns + 1) : undefined)
  return { turnKey, turnIndex, requiredFamily: session?._swarmRequiredFamily }
}

export async function resolveTeamReviewSetup(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  input: RunDelegateInput,
): Promise<
  | { ok: false; result: DelegateTaskResult }
  | { ok: true; isReview: boolean; context?: string; reviewerModelOverride?: string }
> {
  let isReview = input.isReview === true
  let context = input.context
  let reviewerModelOverride: string | undefined
  if (isReview || !isTeamReviewExecution(input.targetAgentId)) {
    return { ok: true, isReview, context, reviewerModelOverride }
  }
  isReview = true
  const parent =
    typeof input.parentSessionKey === 'string' && input.parentSessionKey
      ? host.sessions.getByKey(input.parentSessionKey)
      : undefined
  if (
    !parent?._teamModeTurn ||
    input.depth > 0 ||
    Boolean(parent.parentSessionKey) ||
    !isTopLevelInteractiveSessionKey(input.parentSessionKey) ||
    (typeof parent.agentId === 'string' && !isTopLevelCollabAgent(parent.agentId))
  ) {
    return {
      ok: false,
      result: {
        kind: 'rejected',
        httpStatus: 409,
        message: '质量审查仅在团队模式的队长回合中可用;当前回合请直接完成任务。',
      },
    }
  }
  const reviewMode: TeamReviewMode = parseTeamReviewMode(input.reviewMode)
  const evidence: ReviewEvidenceItem[] = (parent._pendingAgentGroups ?? []).map((entry) => ({
    runId: entry.group.runId,
    agentId: entry.group.agentId,
    model: host._delegateModelByRunId?.get(entry.group.runId),
    goal: entry.group.goal,
    status: entry.group.status,
    resultSummary: entry.group.resultSummary,
  }))
  context = buildTeamReviewContext({
    mode: reviewMode,
    userTask: parent._currentTurnUserText ?? '',
    leaderDraft: (context ?? '').trim(),
    evidence,
  })
  if (isModelAuthorityRequired()) {
    try {
      const view = await getLocalCatalogView()
      reviewerModelOverride = pickReviewerModel(view, {
        leaderModel: parent.model ?? host.deps.config.defaults.model,
        avoidModels: evidence
          .map((e) => e.model)
          .filter((m): m is string => typeof m === 'string'),
        requireLocalEngines: deps.isReviewRequireLocalEngines(),
      })
    } catch (err) {
      host.log.warn('team_reviewer_catalog_unavailable', {
        parentSessionKey: input.parentSessionKey,
        error: (err as Error)?.message ?? String(err),
      })
    }
  }
  host.log.info('team_review_request', {
    parentSessionKey: input.parentSessionKey,
    reviewMode,
    evidenceCount: evidence.length,
    reviewerModel: reviewerModelOverride ?? '(agent default)',
  })
  return { ok: true, isReview, context, reviewerModelOverride }
}

type AgentsConfigAgent = Awaited<ReturnType<DelegateRuntimeHost['_getAgentsConfig']>>['agents'][number]

export async function lookupDelegateTargetAndCaller(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  input: RunDelegateInput,
): Promise<
  | { ok: false; result: DelegateTaskResult }
  | { ok: true; targetAgent: AgentsConfigAgent; callerToolsets?: string[] }
> {
  if (!canDelegateAtDepth(input.depth)) {
    return {
      ok: false,
      result: { kind: 'rejected', httpStatus: 400, message: 'delegation depth limit exceeded (max 3)' },
    }
  }
  const { targetAgentId, sourceAgent } = input
  const cfg = await host._getAgentsConfig()
  input.taskboardControl?.assertOpen()
  const identityProjection = await fetchIdentityCompatProjection()
  input.taskboardControl?.assertOpen()
  const targetIdentity = identityProjection
    ? resolveIdentityCompat(targetAgentId, identityProjection)
    : undefined
  if (targetIdentity) assertIdentityCompatReady(targetIdentity)
  const callerExecId =
    typeof sourceAgent === 'string' && identityProjection
      ? resolveIdentityCompat(sourceAgent, identityProjection).executionAgentId
      : sourceAgent
  const coreSelfCheck = deps.rejectSelfDelegate({
    callerAgentId: callerExecId,
    targetAgentId: targetIdentity?.executionAgentId ?? targetAgentId,
    allowSelf: input.allowSelf === true || (!input.resumable && sourceAgent === targetAgentId),
  })
  if (!coreSelfCheck.ok) {
    return { ok: false, result: { kind: 'rejected', httpStatus: 400, message: coreSelfCheck.error } }
  }
  const targetAgent = cfg.agents.find((a) => a.id === (targetIdentity?.executionAgentId ?? targetAgentId))
  if (!targetAgent) {
    return {
      ok: false,
      result: { kind: 'rejected', httpStatus: 404, message: `agent "${targetAgentId}" not found` },
    }
  }
  const callerAgent = typeof sourceAgent === 'string'
    ? cfg.agents.find((a) => a.id === callerExecId)
    : undefined
  const callerToolsets = Array.isArray(callerAgent?.toolsets) ? callerAgent.toolsets : undefined
  return { ok: true, targetAgent, callerToolsets }
}

export async function resolveDelegateModelExecution(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    delegatedAgent: AgentsConfigAgent
    isReview: boolean
    reviewerModelOverride?: string
  },
): Promise<
  | { ok: false; result: DelegateTaskResult }
  | {
      ok: true
      requestedModel?: string
      execAgent: AgentsConfigAgent
      delegateExec?: LocalExecutionDecision
      flagOffDelegateModel?: string
      explicitTaskboardAgentMatch: boolean
    }
> {
  const { input, delegatedAgent, isReview, reviewerModelOverride } = opts
  const isTaskboardAuto = input.modelPolicy === 'taskboard-stage-agent-auto' && !input.model
  const hasTaskboardAgentDefault = Boolean(
    isTaskboardAuto && delegatedAgent.model && delegatedAgent.model !== AGENT_MODEL_AUTO,
  )
  const requestedModel = isReview ? reviewerModelOverride : input.model || undefined
  let execAgent = requestedModel ? { ...delegatedAgent, model: requestedModel } : delegatedAgent
  let delegateExec: LocalExecutionDecision | undefined
  const preferGrokDefault = !requestedModel && !isReview && deps.isPreferGrokDefaultExempt()
  try {
    delegateExec = await deps.resolveLocalExecutionIfEnforced({
      agent: execAgent,
      kind: 'billed_delegate',
      model: requestedModel,
      sessionKey: input.parentSessionKey ?? input.sessionKey,
      defaultModel: host.deps.config.defaults.model,
      preferredModels: preferGrokDefault ? deps.DELEGATE_DEFAULT_PREFERRED_MODELS : undefined,
      preferAgentModelOverPreferred: hasTaskboardAgentDefault,
      warn: (message, fields) => host.log.warn(message, { targetAgentId: input.targetAgentId, ...fields }),
    })
  } catch (err) {
    const mapped = host._mapLocalExecutionError(err)
    if (!mapped) throw err
    return {
      ok: false,
      result: { kind: 'rejected', httpStatus: mapped.httpStatus, message: mapped.message, code: mapped.code },
    }
  }
  let flagOffDelegateModel: string | undefined
  if (!delegateExec && !isModelAuthorityRequired()) {
    flagOffDelegateModel = resolveDelegateFlagOffModel({
      requestedModel,
      agentModel: execAgent.model,
      defaultModel: host.deps.config.defaults.model,
      preferredModels: preferGrokDefault ? deps.DELEGATE_DEFAULT_PREFERRED_MODELS : undefined,
      preferAgentModelOverPreferred: hasTaskboardAgentDefault,
    })
    execAgent = { ...execAgent, model: flagOffDelegateModel }
  }
  const explicitTaskboardAgentMatch = Boolean(
    hasTaskboardAgentDefault &&
      (delegateExec ? delegateExec.selectedFromAgent === true : delegatedAgent.model === flagOffDelegateModel),
  )
  return { ok: true, requestedModel, execAgent, delegateExec, flagOffDelegateModel, explicitTaskboardAgentMatch }
}

export function acquirePerTurnDelegateQuota(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  input: RunDelegateInput,
  isReview: boolean,
): { ok: false; result: DelegateTaskResult } | { ok: true; refundMemberQuota: () => void } {
  const { targetAgentId, parentSessionKey, sourceAgent } = input
  const delegateGuardKey =
    input.delegationGuardOwnerKey ||
    (typeof parentSessionKey === 'string' && parentSessionKey
      ? parentSessionKey
      : `delegate-src:${typeof sourceAgent === 'string' && sourceAgent ? sourceAgent : 'system'}`)
  if (isTeamReviewExecution(targetAgentId)) {
    const hiddenLimit = deps.resolveHiddenDelegationsPerTurn()
    if (!host._hiddenDelegateGuard.tryAcquire(delegateGuardKey, Date.now(), hiddenLimit)) {
      host.log.warn('delegate_hidden_limit', { targetAgentId, guardKey: delegateGuardKey, limit: hiddenLimit })
      return {
        ok: false,
        result: {
          kind: 'rejected',
          httpStatus: 429,
          message: `审查委派已达本轮上限(${hiddenLimit}次),请基于已有审查结论收尾,不要再发起新的审查委派`,
        },
      }
    }
    return { ok: true, refundMemberQuota: () => {} }
  }
  if (isReview) return { ok: true, refundMemberQuota: () => {} }
  const memberLimit = deps.resolveMemberDelegationsPerTurn()
  const memberGuard = (host._memberDelegateGuard ??= deps.createPerTurnDelegationGuard(memberLimit))
  // Completed children still count against this turn, not against concurrency.
  // Keep the raw retry ceiling fixed when computing the remaining budget.
  const used = nativeRuns.capacity(parentSessionKey).spent
  const acquired = memberGuard.acquireToken(delegateGuardKey, Date.now(), memberLimit - used,
    Math.max(memberLimit * 2, memberLimit + 4))
  if (!acquired.ok) {
    host.log.warn('delegate_member_limit', { targetAgentId, guardKey: delegateGuardKey, limit: memberLimit })
    return {
      ok: false,
      result: {
        kind: 'rejected',
        httpStatus: 429,
        message: `本轮委派已达上限(${memberLimit} 次/turn)。请先整合已经收到的成员结果,基于现有产出继续推进;若确实还需要更多子任务,合并为更少的委派或分两轮进行,不要在同一轮内持续拆分委派。`,
      },
    }
  }
  let refunded = false
  return {
    ok: true,
    refundMemberQuota: () => {
      if (!refunded) {
        refunded = true
        memberGuard.refundToken(acquired.token)
      }
    },
  }
}

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, limit = 512): void {
  map.set(key, value)
  if (map.size > limit) {
    const first = map.keys().next().value
    if (first !== undefined) map.delete(first)
  }
}

function freezeDelegateOwnerLocator(
  host: DelegateRuntimeHost,
  opts: {
    progressRouting: DelegateProgressRouting | null
    nestedProgress: boolean
    delegateParent: ResolveDelegateParentResult
    launchOwner: LaunchOwnerInfo
  },
): DelegateOwnerTurnLocator | undefined {
  const progressTarget = opts.progressRouting?.target ?? null
  if (!progressTarget) return undefined
  if (opts.nestedProgress && opts.progressRouting?.firstLevelRunId) {
    const inherited = host._delegateOwnerByRunId?.get(opts.progressRouting.firstLevelRunId)
    if (inherited) return inherited
  }
  const ownerSession = host.sessions.getByKey(progressTarget.sessionKey)
  const currentTurnKey = ownerSession?._currentTurnKey
  const ownerTurnKey = opts.nestedProgress
    ? (opts.delegateParent?.billingParentTurnKey ?? currentTurnKey)
    : (opts.launchOwner.turnKey ?? currentTurnKey)
  if (!ownerTurnKey) return undefined
  const currentMatchesOwner = Boolean(currentTurnKey && currentTurnKey === ownerTurnKey)
  const fallbackTurnIndex =
    ownerSession && Number.isSafeInteger(ownerSession.turns) ? Math.max(1, ownerSession.turns + 1) : 1
  return {
    parentSessionId: progressTarget.peerId,
    parentTurnKey: ownerTurnKey,
    turnIndex:
      (currentMatchesOwner ? ownerSession?._currentTurnIndex : opts.launchOwner.turnIndex) ??
      fallbackTurnIndex,
  }
}

function detectBackgroundOriginInject(
  host: DelegateRuntimeHost,
  input: RunDelegateInput,
  nestedProgress: boolean,
): boolean {
  if (input.callbackOnComplete === 'origin-inject' || input.callbackOnComplete === 'none') return true
  const jobCb = input.backgroundJobId ? host._delegateJobs?.snapshotOf(input.backgroundJobId)?.callback : undefined
  if (jobCb === 'origin-inject' || jobCb === 'none') return true
  if (!nestedProgress || !host._delegateJobs || typeof input.parentSessionKey !== 'string') {
    return false
  }
  const activeOriginInjectKeys = new Set(
    host._delegateJobs
      .listNonTerminal()
      .filter((j) => j.callback === 'origin-inject' && typeof j.sessionKey === 'string')
      .map((j) => j.sessionKey as string),
  )
  if (activeOriginInjectKeys.size === 0) return false
  let curKey: string | undefined = input.parentSessionKey
  for (let hop = 0; hop < 5 && curKey; hop++) {
    if (activeOriginInjectKeys.has(curKey)) return true
    curKey = host.sessions.getByKey(curKey)?.parentSessionKey
  }
  return false
}

function deliverProgressBlockToTarget(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: {
    input: RunDelegateInput
    targetAgent: AgentsConfigAgent
    progressTarget: NonNullable<DelegateProgressRouting['target']>
    nestedProgress: boolean
    foldsIntoFirstLevel: boolean
    emitProgressRunId: string
    nestLabel: string
    expectedOwnerTurnKey?: string
    isBackgroundOriginInject: boolean
  },
  block: DelegateProgressBlock,
): void {
  const {
    input,
    targetAgent,
    progressTarget,
    nestedProgress,
    foldsIntoFirstLevel,
    emitProgressRunId,
    nestLabel,
  } = ctx
  const { targetAgentId, goal } = input
  const { formatDelegateParentWorkingDetail } = deps
  const outBlock = nestedProgress
    ? deps.toNestedDelegateProgressLine(block, {
        runId: emitProgressRunId,
        agentId: targetAgentId,
        label: nestLabel,
      })
    : block
  if (!outBlock) return
  const parentSession = host.sessions.getByKey(progressTarget.sessionKey)
  const sameOwnerTurn = ctx.expectedOwnerTurnKey
    ? parentSession?._currentTurnKey === ctx.expectedOwnerTurnKey &&
      !parentSession?._sealedOwnerTurnKeys?.has(ctx.expectedOwnerTurnKey)
    : parentSession?._currentTurnKey === undefined
  const liveCmid = sameOwnerTurn
    ? (parentSession?._runningClientMessageId ?? parentSession?._currentDispatch?.clientMessageId)
    : undefined
  const binding = resolveDelegateProgressBinding({
    candidate: typeof liveCmid === 'string' ? liveCmid : undefined,
    isFenced: (cmid) =>
      host._outboundRing?.isTurnFenced(progressTarget.sessionKey, cmid) === true,
  })
  const out: OutboundMessage & { _userId?: string } = {
    type: 'outbound.message',
    sessionKey: progressTarget.sessionKey,
    channel: progressTarget.channel,
    peer: { id: progressTarget.peerId, kind: 'dm' },
    ...(binding.clientMessageId ? { clientMessageId: binding.clientMessageId } : {}),
    blocks: [deps.toOutboundProgressBlock(outBlock)],
    isFinal: false,
    _userId: progressTarget.userId,
  }
  host.deliver(out)
  const liveDetail = formatDelegateParentWorkingDetail({
    block: outBlock,
    agentLabel: targetAgent.displayName || targetAgentId,
    parallelCount: host._activeDelegationsByParent.get(progressTarget.sessionKey)?.size,
  })
  if (liveDetail) {
    if (sameOwnerTurn && !ctx.isBackgroundOriginInject) {
      const _buildTurnStatusFrame =
        host._buildTurnStatusFrame ??
        resolveGatewayPort<DelegateRuntimeHost['_buildTurnStatusFrame']>('buildTurnStatusFrame')
      host.deliver(
        _buildTurnStatusFrame(
          {
            sessionKey: progressTarget.sessionKey,
            channel: progressTarget.channel,
            peer: { id: progressTarget.peerId, kind: 'dm' },
            ...(binding.clientMessageId ? { clientMessageId: binding.clientMessageId } : {}),
            ...(progressTarget.userId ? { _userId: progressTarget.userId } : {}),
          },
          { status: 'working', detail: liveDetail },
        ),
      )
    }
  }
  host._touchDelegateInflightSurface({
    jobId: foldsIntoFirstLevel ? undefined : input.backgroundJobId,
    progressRunId: emitProgressRunId,
    parentSessionKey: progressTarget.sessionKey,
    agentId: targetAgentId,
    goal,
    state: 'running',
    liveHint: liveDetail ?? '',
    runId: emitProgressRunId,
    userId: progressTarget.userId,
    preserveIdentity: foldsIntoFirstLevel,
    ownerRunId: emitProgressRunId,
    updateOnly: foldsIntoFirstLevel,
  })
}

export function buildDelegateProgressContext(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    targetAgent: AgentsConfigAgent
    resolvedModel?: string
    progressRouting: DelegateProgressRouting | null
    delegateParent: ResolveDelegateParentResult
    launchOwner: LaunchOwnerInfo
  },
): DelegateProgressContext {
  const { input, targetAgent, progressRouting, delegateParent, launchOwner } = opts
  const { targetAgentId } = input
  const progressTarget = progressRouting?.target ?? null
  const nestedProgress = progressRouting?.nested === true
  // Keep the settlement group and its billing evidence, not a second visible task on replay.
  const prefix = input.streamProgress === false && isRoundtableDelegateInput(input)
    ? ROUNDTABLE_DELEGATE_RUN_PREFIX
    : 'dlg-'
  const progressRunId = `${prefix}${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
  const delegateOwnerLocator = freezeDelegateOwnerLocator(host, {
    progressRouting,
    nestedProgress,
    delegateParent,
    launchOwner,
  })
  if (delegateOwnerLocator) {
    setBoundedMap((host._delegateOwnerByRunId ??= new Map()), progressRunId, delegateOwnerLocator)
  }
  if (typeof opts.resolvedModel === 'string' && opts.resolvedModel) {
    setBoundedMap((host._delegateModelByRunId ??= new Map()), progressRunId, opts.resolvedModel)
  }
  const foldsIntoFirstLevel = Boolean(nestedProgress && progressRouting?.firstLevelRunId)
  const emitProgressRunId = foldsIntoFirstLevel
    ? progressRouting!.firstLevelRunId!
    : progressRunId
  const nestLabel = nestedProgress
    ? [...(progressRouting?.ancestorAgentPath ?? []), targetAgentId].join('↳')
    : ''
  const expectedOwnerTurnKey =
    delegateOwnerLocator?.parentTurnKey ??
    (nestedProgress ? delegateParent?.billingParentTurnKey : undefined) ??
    launchOwner.turnKey
  const isBackgroundOriginInject = detectBackgroundOriginInject(host, input, nestedProgress)
  const emitProgress = (block: DelegateProgressBlock | null) => {
    if (!progressTarget || !block) return
    deliverProgressBlockToTarget(
      host,
      deps,
      {
        input,
        targetAgent,
        progressTarget,
        nestedProgress,
        foldsIntoFirstLevel,
        emitProgressRunId,
        nestLabel,
        expectedOwnerTurnKey,
        isBackgroundOriginInject,
      },
      block,
    )
  }
  return {
    progressRunId,
    emitProgressRunId,
    delegateOwnerLocator,
    emitProgress,
    streamProgress: Boolean(progressTarget && input.streamProgress === true),
  }
}

export function buildCapacityRejectOutcome(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    gate: Exclude<WaitForDelegateCapacityResult, { status: 'ok' }>
    isReview: boolean
    parentBucketKey?: string
    progressCtx: DelegateProgressContext
    queuedNoticeSent: boolean
    refundMemberQuota: () => void
    unregister: () => void
    memoryPrefix: string
    concurrencyPrefix: string
  },
): DelegateTaskResult {
  const { input, gate, isReview, parentBucketKey, progressCtx } = opts
  host._delegateOwnerByRunId?.delete(progressCtx.progressRunId)
  opts.unregister()
  const waitedS = gate.status === 'queue_full' ? 0 : Math.round(gate.waitedMs / 1000)
  let httpStatus: number
  let message: string
  if (gate.status === 'aborted') {
    httpStatus = 503
    message = `delegate 排队等待已被中断(用户停止,已等待 ${waitedS}s)`
  } else if (gate.blocked.kind === 'memory') {
    httpStatus = 503
    const base = `${opts.memoryPrefix}: memory ${gate.blocked.pct}% >= ${gate.blocked.limitPct}%`
    message =
      gate.status === 'timeout'
        ? `${base}; 已等待 ${waitedS}s 资源仍紧张,请稍后重试`
        : `${base}; please retry later(排队等待者已满 ${deps.DELEGATE_QUEUE_MAX_WAITERS} 个)`
    host.log.warn('delegate_resource_pressure', {
      targetAgentId: input.targetAgentId,
      outcome: gate.status,
      pct: gate.blocked.pct,
      limitPct: gate.blocked.limitPct,
      waitedMs: gate.status === 'timeout' ? gate.waitedMs : 0,
    })
  } else {
    void opts.concurrencyPrefix
    httpStatus = 429
    message = host._formatDelegateConcurrencyReject({
      isReview,
      parentBucketKey,
      waitedS: gate.status === 'timeout' ? waitedS : undefined,
      queueFull: gate.status === 'queue_full',
    })
    host.log.warn('delegate_queue_reject', {
      targetAgentId: input.targetAgentId,
      outcome: gate.status,
      waitedMs: gate.status === 'timeout' ? gate.waitedMs : 0,
    })
  }
  if (opts.queuedNoticeSent) {
    progressCtx.emitProgress(
      deps.makeDelegateProgressBlock({
        runId: progressCtx.progressRunId,
        usageRunId: progressCtx.progressRunId,
        agentId: input.targetAgentId,
        phase: 'error',
        isError: true,
        text: message,
        maxLen: 2_000,
      }),
    )
  }
  const failureClass: DelegateFailureClass =
    gate.status === 'queue_full'
      ? 'capacity_queue_full'
      : gate.status === 'aborted'
        ? 'cancelled'
        : 'capacity_timeout'
  opts.refundMemberQuota()
  return host._applyDelegateCapacityReject(input, {
    httpStatus,
    message,
    failureClass,
    drop: gate.status === 'queue_full',
  })
}
