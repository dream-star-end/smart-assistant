/**
 * Delegate post-turn settlement: engine billing settle/abandon, tail-fold flush,
 * resource/lease release, durable team-card buffering/nesting, inflight surface
 * terminal fold, and final cost/token result construction.
 */
import {
  type AgentGroupStatus,
  type DurableAgentGroup,
  isDelegateTerminalState,
} from '@openclaude/protocol'
import type { ReleaseDelegateSlotOpts } from '../delegateCapacityRuntime.js'
import type { RunDelegateInput } from '../delegatePolicy.js'
import type { DelegateProgressRouting } from '../delegateProgress.js'
import { createEvent, eventBus } from '../eventBus.js'
import type { AgentSession } from '../sessionTypes.js'
import { resolveDelegateCostUsd } from '../usageCost.js'
import type {
  DelegateOwnBaseline,
  DelegateProgressContext,
  DelegateRouteBundle,
  DelegateRuntimeDeps,
  DelegateRuntimeHost,
  DelegateTaskResult,
  DelegateTurnBuffers,
  DelegateTurnOutcome,
  ResolveDelegateParentResult,
} from './runtimeTypes.js'
import {
  boundRoundtableResultSummary,
  governDelegateRuntimeEvents,
  governDelegateTranscript,
  isRoundtableDelegateInput,
} from './settlementTapeBudget.js'
import {
  finishProjectedDelegateMember,
  recordNamedDelegateBinding,
} from './swarmProjection.js'

type ExternalTerminalCode =
  | 'USER_CANCELLED'
  | 'CODEX_ERROR'
  | 'AUTH_UNAVAILABLE'
  | 'QUOTA_UNAVAILABLE'
  | 'ENGINE_ERROR'

async function settleEngineBillingOutcome(
  host: DelegateRuntimeHost,
  routeBundle: DelegateRouteBundle,
  outcome: DelegateTurnOutcome,
  targetAgentId: string,
  sessionKey: string,
): Promise<void> {
  const admission = routeBundle.engineBillingAdmission
  if (!admission) return
  if (outcome.liveSettleTask) {
    await outcome.liveSettleTask
    return
  }
  if (outcome.liveEngineBilling) {
    try {
      await routeBundle.billingApi.settle(outcome.liveEngineBilling)
    } catch (err) {
      host.log.warn('delegate_engine_billing_settle_failed', {
        targetAgentId,
        sessionKey,
        requestId: admission.requestId,
        err: String(err),
      })
    }
    return
  }
  if (routeBundle.billingEngine === 'antigravity' && outcome.submitSettled) {
    const externalBillingStatus: 'success' | 'error' =
      outcome.liveExternalBilling === null
        ? outcome.error
          ? 'error'
          : 'success'
        : outcome.liveExternalBilling.status === 'success'
          ? 'success'
          : 'error'
    try {
      await routeBundle.billingApi.settle({
        requestId: admission.requestId,
        engineSessionId: admission.engineSessionId,
        status: externalBillingStatus,
        durationMs: Math.max(0, Date.now() - outcome.turnStartedAt),
        ...(outcome.liveExternalBilling?.terminalCode
          ? { terminalCode: outcome.liveExternalBilling.terminalCode as ExternalTerminalCode }
          : {}),
      })
    } catch (err) {
      host.log.warn('delegate_engine_billing_settle_failed', {
        targetAgentId,
        sessionKey,
        requestId: admission.requestId,
        err: String(err),
      })
    }
    return
  }
  if (outcome.submitSettled) {
    await routeBundle.billingApi.abandon(admission.requestId).catch((err) => {
      void err
    })
    return
  }
  host.log.warn('delegate_engine_billing_kept_inflight', {
    targetAgentId,
    sessionKey,
    requestId: admission.requestId,
    timedOut: outcome.timedOut,
  })
}

export async function finalizeDelegateTurnResources(
  host: DelegateRuntimeHost,
  opts: {
    input: RunDelegateInput
    session: AgentSession
    sessionKey: string
    routeBundle: DelegateRouteBundle
    buffers: DelegateTurnBuffers
    outcome: DelegateTurnOutcome
    slotOpts: ReleaseDelegateSlotOpts
    refundMemberQuota: () => void
    detachAncestorActivity?: () => void
    unregister: () => void
  },
): Promise<void> {
  const { input, session, sessionKey, routeBundle, buffers, outcome } = opts
  if (
    outcome.error &&
    outcome.output.trim().length === 0 &&
    !outcome.timedOut &&
    !outcome.cancelled
  ) {
    opts.refundMemberQuota()
  }
  try {
    await input.taskboardControl?.waitForDescendants(sessionKey)
    opts.detachAncestorActivity?.()
    await settleEngineBillingOutcome(host, routeBundle, outcome, input.targetAgentId, sessionKey)
    try {
      await host.sessions.flushSessionTailFolding(session)
    } catch (err) {
      host.log.warn('delegate tail-fold flush before collection failed', {
        sessionKey,
        err: String(err),
      })
    }
  } finally {
    if (session._durableDelegateTranscript === buffers.durableTranscript) {
      session._durableDelegateTranscript = undefined
    }
    if (session._durableDelegateRuntimeEvents === buffers.durableRuntimeEvents) {
      session._durableDelegateRuntimeEvents = undefined
    }
    if (
      outcome.submitSettled &&
      session._durableDelegateEngineBillings === buffers.durableEngineBillings
    ) {
      session._durableDelegateEngineBillings = undefined
    }
    if (session._durableDelegateGoalUsageRecords === buffers.durableGoalUsageRecords) {
      session._durableDelegateGoalUsageRecords = undefined
    }
    opts.unregister()
    host._releaseDelegateSlot(opts.slotOpts)
    if (routeBundle.grokRouteLease) {
      await routeBundle.grokRouteLease.release().catch((err) => {
        host.log.warn('delegate grok route lease release failed', { sessionKey, err: String(err) })
      })
    }
    if (routeBundle.antigravityRouteLease) {
      await routeBundle.antigravityRouteLease.release().catch((err) => {
        host.log.warn('delegate antigravity route lease release failed', {
          sessionKey,
          err: String(err),
        })
      })
    }
    if (routeBundle.remoteLaneLease) {
      await routeBundle.remoteLaneLease
        .release({
          outcome: outcome.error
            ? outcome.cancelled
              ? 'interrupted'
              : 'executed_error'
            : 'completed',
          releaseLane: true,
        })
        .catch((err) => {
          host.log.warn('delegate remote lane lease release failed', {
            sessionKey,
            err: String(err),
          })
        })
    }
    host._hiddenDelegateGuard.resetForParent(sessionKey)
    host._memberDelegateGuard?.resetForParent(sessionKey)
    if (!input.resumable) {
      const destroy = host.sessions
        .destroySession(sessionKey)
        .catch((err) =>
          host.log.warn('delegate session destroy failed', { sessionKey, err: String(err) }),
        )
      if (input.taskboardControl) await destroy
    }
  }
}

function warnIfOversizedDelegateTranscript(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    progressRunId: string
    agentId: string
    parentSessionKey: string | null
    rawBlocks: number
    coalescedTranscript: unknown[]
  },
): void {
  const bytes = deps.estimateTranscriptBytes(opts.coalescedTranscript)
  if (bytes >= 0 && bytes < deps.DELEGATE_TRANSCRIPT_WARN_BYTES && opts.rawBlocks < 2000) {
    return
  }
  const kinds: Record<string, number> = {}
  for (const b of opts.coalescedTranscript) {
    const k = b && typeof b === 'object' ? String((b as { kind?: unknown }).kind ?? '?') : '?'
    kinds[k] = (kinds[k] ?? 0) + 1
  }
  host.log.warn('delegate transcript oversized', {
    runId: opts.progressRunId,
    agentId: opts.agentId,
    parentSessionKey: opts.parentSessionKey,
    rawBlocks: opts.rawBlocks,
    coalescedBlocks: opts.coalescedTranscript.length,
    bytes,
    kinds,
  })
}

export function buildDurableDelegateGroup(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    progressRunId: string
    progressTargetKey?: string
    delegateParentKey?: string
    buffers: DelegateTurnBuffers
    outcome: DelegateTurnOutcome
    hasEngineBillingAdmission: boolean
  },
): { durableGroup: DurableAgentGroup; status: AgentGroupStatus; resultSummary: string } {
  const { input, progressRunId, buffers, outcome } = opts
  const status: AgentGroupStatus = outcome.timedOut ? 'timeout' : outcome.error ? 'failed' : 'ok'
  const resultSummary = outcome.error ? outcome.error : outcome.output.trim()
  const streamProgress = input.streamProgress !== false
  const isRoundtable = isRoundtableDelegateInput(input)
  const parentSessionKey = opts.progressTargetKey ?? opts.delegateParentKey ?? null
  const goalUsageRecords = [
    ...(outcome.ownGoalUsageRecord ? [outcome.ownGoalUsageRecord] : []),
    ...buffers.durableGoalUsageRecords,
  ]
  const coalescedTranscript = deps.coalesceDelegateTranscript(buffers.durableTranscript)
  warnIfOversizedDelegateTranscript(host, deps, {
    progressRunId,
    agentId: input.targetAgentId,
    parentSessionKey,
    rawBlocks: buffers.durableTranscript.length,
    coalescedTranscript,
  })
  const governedTranscript = governDelegateTranscript(coalescedTranscript, {
    streamProgress,
    isRoundtable,
  })
  if (governedTranscript.compacted && !governedTranscript.omitted) {
    host.log.warn('delegate transcript compacted', {
      runId: progressRunId,
      agentId: input.targetAgentId,
      parentSessionKey,
      streamProgress,
      isRoundtable,
      rawBytes: governedTranscript.rawBytes,
      finalBytes: governedTranscript.finalBytes,
      finalBlocks: governedTranscript.transcript.length,
    })
  }
  const governedRuntimeEvents = governDelegateRuntimeEvents(buffers.durableRuntimeEvents, {
    streamProgress,
  })
  if (governedRuntimeEvents.compacted) {
    host.log.warn('delegate runtimeEvents compacted', {
      runId: progressRunId,
      agentId: input.targetAgentId,
      parentSessionKey,
      streamProgress,
      isRoundtable,
      rawCount: governedRuntimeEvents.rawCount,
      coalescedCount: governedRuntimeEvents.coalescedCount,
      finalCount: governedRuntimeEvents.events.length,
      rawBytes: governedRuntimeEvents.rawBytes,
      finalBytes: governedRuntimeEvents.finalBytes,
    })
  }
  const boundedSummary = boundRoundtableResultSummary(resultSummary, {
    streamProgress,
    isRoundtable,
  })
  const includeEngineBillings =
    buffers.durableEngineBillings.length > 0 ||
    (opts.hasEngineBillingAdmission && !outcome.submitSettled)
  const durableGroup: DurableAgentGroup = {
    runId: progressRunId,
    agentId: input.targetAgentId,
    goal: input.goal,
    status,
    ...(boundedSummary.resultSummary.length > 0
      ? { resultSummary: boundedSummary.resultSummary }
      : {}),
    ...(governedTranscript.transcript.length > 0
      ? { transcript: governedTranscript.transcript }
      : {}),
    ...(governedRuntimeEvents.events.length > 0
      ? { runtimeEvents: governedRuntimeEvents.events }
      : {}),
    ...(includeEngineBillings ? { engineBillings: buffers.durableEngineBillings } : {}),
    ...(goalUsageRecords.length > 0 ? { goalUsageRecords } : {}),
    completedAt: Date.now(),
    ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
  }
  return { durableGroup, status, resultSummary }
}

function deliverDurableDelegateGroup(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    progressRouting: DelegateProgressRouting | null
    delegateParent: ResolveDelegateParentResult
    progressCtx: DelegateProgressContext
    durableGroup: DurableAgentGroup
    status: AgentGroupStatus
    resultSummary: string
  },
): void {
  const {
    input,
    progressRouting,
    delegateParent,
    progressCtx,
    durableGroup,
    status,
    resultSummary,
  } = opts
  const progressTarget = progressRouting?.target ?? null
  const nestedProgress = progressRouting?.nested === true
  const deliverCard = (): void => {
    if (!progressTarget) return
    if (!progressCtx.delegateOwnerLocator) {
      host.log.warn(deps.DELEGATE_CARD_DROPPED_MISSING_OWNER_MSG, {
        runId: progressCtx.progressRunId,
      })
      return
    }
    const buffered = host.sessions.bufferPendingAgentGroup(
      progressTarget.sessionKey,
      durableGroup,
      progressCtx.delegateOwnerLocator,
    )
    if (!buffered) {
      host.sessions.deliverLateDelegateAgentGroup({
        owner: progressCtx.delegateOwnerLocator,
        group: durableGroup,
        sessionKey: progressTarget.sessionKey,
      })
    }
  }
  host._delegateOwnerByRunId?.delete(progressCtx.progressRunId)
  if (progressTarget && !nestedProgress) {
    deliverCard()
    return
  }
  if (!nestedProgress || !delegateParent) return
  const directParent = host.sessions.getByKey(delegateParent.sessionKey)
  if (durableGroup.engineBillings && directParent?._durableDelegateEngineBillings) {
    directParent._durableDelegateEngineBillings.push(
      ...durableGroup.engineBillings.map((b) => structuredClone(b)),
    )
  }
  if (durableGroup.goalUsageRecords && directParent?._durableDelegateGoalUsageRecords) {
    directParent._durableDelegateGoalUsageRecords.push(
      ...durableGroup.goalUsageRecords.map((r) => structuredClone(r)),
    )
  }
  const parentTranscript = directParent?._durableDelegateTranscript
  if (Array.isArray(parentTranscript)) {
    const suffix = status !== 'ok' && resultSummary ? `\n结果：\n${resultSummary}` : ''
    parentTranscript.push({
      kind: 'text',
      text: `【嵌套委派 · ${input.targetAgentId}】\n目标：${input.goal}\n状态：${status}${suffix}`,
      _nestedDelegateRunId: progressCtx.progressRunId,
      _nestedDelegateAgentId: input.targetAgentId,
      _nestedDelegateStatus: status,
      _nestedDelegateCompletedAt: durableGroup.completedAt,
      ...(durableGroup.runtimeEvents
        ? { _nestedDelegateRuntimeEvents: durableGroup.runtimeEvents }
        : {}),
    })
    if (durableGroup.transcript) parentTranscript.push(...durableGroup.transcript)
  } else if (progressTarget) {
    deliverCard()
  }
}

function foldDelegateInflightSurfaceTerminal(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    progressRouting: DelegateProgressRouting | null
    progressCtx: DelegateProgressContext
    durableGroup: DurableAgentGroup
  },
): void {
  if (!deps.isDelegateInflightSurfaceEffective()) return
  const { input, progressRouting, progressCtx, durableGroup } = opts
  const progressTarget = progressRouting?.target ?? null
  const nestedProgress = progressRouting?.nested === true
  try {
    const parentKey = progressTarget?.sessionKey ?? input.parentSessionKey
    const jobId = deps.resolveInflightSurfaceJobId(input.backgroundJobId, progressCtx.progressRunId)
    if (!jobId || !parentKey) return
    const surface = host._ensureDelegateInflightSurface()
    const snap = input.backgroundJobId
      ? host._delegateJobs?.snapshotOf(String(input.backgroundJobId))
      : undefined
    const fence = snap ? { fencingEpoch: snap.fencingEpoch, generation: snap.generation } : {}
    if (!surface.get(jobId)) {
      surface.upsertEnqueue({
        jobId,
        parentSessionKey: parentKey,
        agentId: input.targetAgentId,
        goal: input.goal,
        runId: progressCtx.progressRunId,
        state: 'running',
        userId: progressTarget?.userId,
        nested: nestedProgress,
        ownerRunId: nestedProgress ? progressCtx.emitProgressRunId : undefined,
        ...fence,
      })
    }
    surface.foldTerminal({
      jobId,
      group: durableGroup,
      state: snap && isDelegateTerminalState(snap.state) ? snap.state : 'completed',
      parentSessionKey: parentKey,
      userId: progressTarget?.userId,
      ...fence,
    })
  } catch (err) {
    host.log.warn(
      'delegate inflight surface fold failed',
      { jobId: input.backgroundJobId, progressRunId: progressCtx.progressRunId },
      err as Error,
    )
  }
}

function computeTokenDelta(total: number, baseline?: number): number | null {
  if (baseline === undefined) return total || null
  return total >= baseline ? total - baseline || null : null
}

export async function emitAndBuildCompletedDelegateResult(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    session: AgentSession
    sessionKey: string
    progressRouting: DelegateProgressRouting | null
    delegateParent: ResolveDelegateParentResult
    progressCtx: DelegateProgressContext
    buffers: DelegateTurnBuffers
    outcome: DelegateTurnOutcome
    hasEngineBillingAdmission: boolean
    ownBaseline?: DelegateOwnBaseline
  },
): Promise<DelegateTaskResult> {
  const {
    input,
    session,
    sessionKey,
    progressRouting,
    delegateParent,
    progressCtx,
    buffers,
    outcome,
  } = opts
  eventBus.emit(
    'agent.completed',
    createEvent('agent.completed', input.targetAgentId, {
      sessionKey,
      output: outcome.output.trim(),
      error: outcome.error || undefined,
    }),
  )
  const { durableGroup, status, resultSummary } = buildDurableDelegateGroup(host, deps, {
    input,
    progressRunId: progressCtx.progressRunId,
    progressTargetKey: progressRouting?.target?.sessionKey,
    delegateParentKey: delegateParent?.sessionKey,
    buffers,
    outcome,
    hasEngineBillingAdmission: opts.hasEngineBillingAdmission,
  })
  deliverDurableDelegateGroup(host, deps, {
    input,
    progressRouting,
    delegateParent,
    progressCtx,
    durableGroup,
    status,
    resultSummary,
  })
  foldDelegateInflightSurfaceTerminal(host, deps, {
    input,
    progressRouting,
    progressCtx,
    durableGroup,
  })

  const baseline = opts.ownBaseline
  const deltaInputTokens = baseline
    ? Math.max(0, (session.totalInputTokens ?? 0) - baseline.input)
    : session.totalInputTokens
  const deltaOutputTokens = baseline
    ? Math.max(0, (session.totalOutputTokens ?? 0) - baseline.output)
    : session.totalOutputTokens
  const deltaCacheReadTokens = baseline
    ? Math.max(0, (session.totalCacheReadTokens ?? 0) - (baseline.cacheRead ?? 0))
    : session.totalCacheReadTokens
  const deltaCacheCreationTokens = baseline
    ? Math.max(0, (session.totalCacheCreationTokens ?? 0) - (baseline.cacheCreation ?? 0))
    : session.totalCacheCreationTokens
  const vendorCostDelta =
    baseline && baseline.cost != null && (session.totalCostUSD ?? 0) >= baseline.cost
      ? (session.totalCostUSD ?? 0) - baseline.cost
      : baseline
        ? 0
        : session.totalCostUSD
  const counterRegressed =
    baseline != null &&
    ((session.totalInputTokens ?? 0) < baseline.input ||
      (session.totalOutputTokens ?? 0) < baseline.output ||
      (baseline.cost != null && (session.totalCostUSD ?? 0) < baseline.cost))

  const priced = await resolveDelegateCostUsd({
    ...session,
    totalCostUSD: vendorCostDelta,
    totalInputTokens: deltaInputTokens,
    totalOutputTokens: deltaOutputTokens,
    totalCacheReadTokens: deltaCacheReadTokens,
    totalCacheCreationTokens: deltaCacheCreationTokens,
    model: session.model || session.runner?.model || undefined,
    engine: session.providerTag || session.runner?.engineId,
    isError: Boolean(outcome.error),
    terminalBillingStatus: outcome.liveExternalBilling?.status ?? outcome.liveEngineBilling?.status,
  }).catch((err) => {
    if (!input.taskboardControl) throw err
    host.log.warn('taskboard reference price unavailable; preserving paid output', {
      sessionKey,
      err: String(err),
    })
    return { costUsd: null, costImprecise: true }
  })
  const actualModel = session.runner.model || session.model || undefined
  const tokensIn = computeTokenDelta(session.totalInputTokens, opts.ownBaseline?.input)
  const tokensOut = computeTokenDelta(session.totalOutputTokens, opts.ownBaseline?.output)
  const costUsd = counterRegressed ? null : priced.costUsd
  const projectionParentKey =
    input.parentSessionKey ?? delegateParent?.sessionKey ?? progressRouting?.target?.sessionKey
  const isolatedWorkspacePath =
    input.workspaceMode && input.workspaceMode !== 'inherit' ? input.workspaceCwd : undefined
  const workspaceBranch =
    input.workspaceMode && input.workspaceMode !== 'inherit' ? input.workspaceBranch : undefined
  if (projectionParentKey) {
    finishProjectedDelegateMember({
      parentSessionKey: projectionParentKey,
      runId: progressCtx.progressRunId,
      ok: !outcome.error,
      output: outcome.output.trim(),
      error: outcome.error || undefined,
      cancelled: outcome.cancelled,
      actualModel,
      tokensIn,
      tokensOut,
      costUsd,
      workspacePath: isolatedWorkspacePath,
      workspaceBranch,
    })
    if (input.memberName) {
      recordNamedDelegateBinding(projectionParentKey, {
        memberName: input.memberName,
        sessionKey,
        targetAgentId: input.targetAgentId,
        model: input.model ?? actualModel,
        workspaceMode: input.workspaceMode,
        workspacePath: isolatedWorkspacePath,
        workspaceBranch,
      })
    }
  }
  return {
    kind: 'completed',
    ok: !outcome.error,
    output: outcome.output.trim(),
    error: outcome.error || undefined,
    timedOut: outcome.timedOut,
    cancelled: outcome.cancelled,
    actualModel,
    runId: progressCtx.progressRunId,
    verdict: outcome.verdict,
    tokensIn,
    tokensOut,
    ...(input.beforeSubmit ? {
      cacheRead: computeTokenDelta(session.totalCacheReadTokens, opts.ownBaseline?.cacheRead),
      cacheWrite: computeTokenDelta(session.totalCacheCreationTokens, opts.ownBaseline?.cacheCreation),
    } : {}),
    costUsd,
    costImprecise: priced.costImprecise || opts.ownBaseline?.imprecise,
    ...(input.memberName ? { memberName: input.memberName } : {}),
    ...(isolatedWorkspacePath ? { workspacePath: isolatedWorkspacePath } : {}),
    ...(workspaceBranch ? { workspaceBranch } : {}),
  }
}
