/**
 * Delegate turn execution: prompt formatting, timeout watchdog, streaming event
 * collection, bounded timeout shutdown/drain/settlement, and verdict parsing.
 */
import {
  REVIEW_VERDICT_NEEDS_FIX,
  REVIEW_VERDICT_PASS,
  type DurableCodexBilling,
  type DurableGoalUsageRecord,
  type ReviewVerdict,
} from '@openclaude/protocol'
import {
  clearAssistantWorkerMilestone,
  recordAssistantWorkerMilestone,
  translateToolEventToMilestone,
} from '../assistant/liveMilestone.js'
import { emitClusterStreamEventForJob } from '../assistant/clusterTrace.js'
import { classifyDelegateOutputError } from '../errorClassify.js'
import { triggerLocalCatalogRefreshOnConfigChanged } from '../modelCatalogClient.js'
import { bindDelegateWait, readTurnWait } from '../engine/turnWait.js'
import type { SessionStreamEvent as StreamEvent } from '../ccbMessageParser.js'
import type { AgentSession } from '../sessionTypes.js'
import type { RunDelegateInput } from '../delegatePolicy.js'
import {
  waitForDelegateSettlement,
  type DelegateProgressContext,
  type DelegateRouteBundle,
  type DelegateRuntimeDeps,
  type DelegateRuntimeHost,
  type DelegateTurnBuffers,
  type DelegateTurnOutcome,
} from './runtimeTypes.js'
import { updateProjectedDelegateActivity } from './swarmProjection.js'

const DELEGATE_INTERRUPT_DRAIN_DEFAULT_MS = 5_000
const DELEGATE_SHUTDOWN_WAIT_DEFAULT_MS = 8_000
const DELEGATE_OUTPUT_DRAIN_WAIT_DEFAULT_MS = 15_000
const DELEGATE_SUBMIT_SETTLE_DEFAULT_MS = 15_000

const ARTIFACT_DISCIPLINE_PREAMBLE =
  '\n\n【产物纪律】你和委派方在同一台容器、共享文件系统。若本任务会产出大产物(完整代码/长文档/数据文件/报告),请写入 `/home/agent/.openclaude/generated/<描述性文件名>`,回传只给「文件路径 + ≤1500 字的蒸馏摘要」(委派方可用 Read 按路径取回完整内容);小结果(结论/短答案)直接回传即可,不要把超长完整内容整段回传。'

export function buildDelegateTaskPrompt(
  goal: string,
  context: string | undefined,
  isReview: boolean,
  readOnly = false,
): string {
  const swarmMatch = /^\/swarm(?:\s+([\s\S]*))?$/i.exec(goal.trimStart())
  const swarmPrefix = swarmMatch ? '/swarm ' : ''
  const cleanGoal = swarmMatch ? (swarmMatch[1]?.trim() || goal.trim()) : goal
  const base = context
    ? `${swarmPrefix}[委派任务]\n\n目标: ${cleanGoal}\n\n上下文:\n${context}\n\n请完成上述任务并返回结果摘要。`
    : `${swarmPrefix}[委派任务]\n\n目标: ${cleanGoal}\n\n请完成上述任务并返回结果摘要。`
  return isReview || readOnly ? base : base + ARTIFACT_DISCIPLINE_PREAMBLE
}

function createTimeoutWatchdog(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  session: AgentSession,
  idleTimeoutMs: number | undefined,
  getLastActivityAt: () => number,
): { timeoutPromise: Promise<never>; clear: () => void } {
  const timeoutConfig = host._delegateTimeoutConfig ?? deps.resolveTimeoutConfigForInput(idleTimeoutMs)
  let timer: NodeJS.Timeout | null = null
  const clear = () => {
    if (timer) clearInterval(timer)
    timer = null
  }
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setInterval(() => {
      const now = Date.now()
      const lastActivityAt = getLastActivityAt()
      const pendingToolCalls = session.runner?.pendingToolCalls ?? 0
      let lastToolOrJobHeartbeatAt = Math.max(
        session.runner?.lastActivityAt ?? 0,
        session.runner?.idleWatchdogActivityAt ?? 0,
      )
      let hasActiveBackgroundJobs = false
      // Only probe bg job snapshots when the base idle window is exceeded and no runner tool is pending.
      if (pendingToolCalls === 0 && now - Math.max(lastActivityAt, lastToolOrJobHeartbeatAt) > timeoutConfig.idleTimeoutMs) {
        const bgSessionId = session.peerId || session.sessionKey
        const bgJobs = bgSessionId ? deps.listSessionBgCommands(bgSessionId) : []
        if (bgJobs.length > 0) {
          hasActiveBackgroundJobs = true
          for (const job of bgJobs) {
            if (job.updatedAt > lastToolOrJobHeartbeatAt) lastToolOrJobHeartbeatAt = job.updatedAt
          }
        }
      }
      const reason = deps.getDelegateTimeoutReason(now, lastActivityAt, timeoutConfig, {
        pendingToolCalls,
        ...readTurnWait(session, now),
        hasActiveBackgroundJobs,
        ...(lastToolOrJobHeartbeatAt > 0 ? { lastToolOrJobHeartbeatAt } : {}),
      })
      if (!reason) return
      clear()
      const err = new Error(reason.message)
      err.name = 'DelegateTimeoutError'
      reject(err)
    }, timeoutConfig.checkIntervalMs)
  })
  return { timeoutPromise, clear }
}

interface EventCollectorState {
  output: string
  error: string
  timedOut: boolean
  cancelled: boolean
  ownGoalUsageRecord?: DurableGoalUsageRecord
  liveEngineBilling: DurableCodexBilling | null
  liveSettleTask: Promise<void> | null
  liveExternalBilling: { status: 'success' | 'error' | 'unavailable'; terminalCode?: string } | null
}

function recordCodexBillingEvent(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  state: EventCollectorState,
  session: AgentSession,
  routeBundle: DelegateRouteBundle,
  progressRunId: string,
  targetAgentId: string,
  sessionKey: string,
  e: Extract<StreamEvent, { kind: 'codex_billing' }>,
): void {
  if (session._platformGoal?.status === 'active') {
    state.ownGoalUsageRecord = {
      runId: progressRunId,
      agentId: targetAgentId,
      engine: deps.resolveBillingGoalUsageEngine(e.engine),
      inputTokens: e.usage?.input_tokens ?? state.ownGoalUsageRecord?.inputTokens ?? 0,
      outputTokens: e.usage?.output_tokens ?? state.ownGoalUsageRecord?.outputTokens ?? 0,
      cacheReadTokens: e.usage?.cache_read_input_tokens ?? state.ownGoalUsageRecord?.cacheReadTokens ?? 0,
      cacheCreationTokens:
        e.usage?.cache_creation_input_tokens ?? state.ownGoalUsageRecord?.cacheCreationTokens ?? 0,
    }
  }
  if (!routeBundle.engineBillingAdmission) return
  const { kind: _droppedKind, ...billingPayload } = e
  void _droppedKind
  const billing = billingPayload as DurableCodexBilling
  state.liveEngineBilling = billing
  state.liveSettleTask = routeBundle.billingApi.settle(billing).catch((err) => {
    host.log.warn('delegate_engine_billing_settle_failed', {
      targetAgentId,
      sessionKey,
      requestId: billing.requestId,
      err: String(err),
    })
  })
}

function recordFinalGoalUsage(
  deps: DelegateRuntimeDeps,
  state: EventCollectorState,
  session: AgentSession,
  progressRunId: string,
  targetAgentId: string,
  meta: Extract<StreamEvent, { kind: 'final' }>['meta'],
): void {
  if (session._platformGoal?.status !== 'active') return
  const prev = state.ownGoalUsageRecord
  state.ownGoalUsageRecord = {
    runId: progressRunId,
    agentId: targetAgentId,
    engine: deps.resolveFinalGoalUsageEngine(session.runner.engineId),
    inputTokens: meta?.inputTokens ?? prev?.inputTokens ?? 0,
    outputTokens: meta?.outputTokens ?? prev?.outputTokens ?? 0,
    cacheReadTokens: meta?.cacheReadTokens ?? prev?.cacheReadTokens ?? 0,
    cacheCreationTokens: meta?.cacheCreationTokens ?? prev?.cacheCreationTokens ?? 0,
  }
}

function recordStreamEventToTranscript(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    session: AgentSession
    sessionKey: string
    routeBundle: DelegateRouteBundle
    progressCtx: DelegateProgressContext
    buffers: DelegateTurnBuffers
    state: EventCollectorState
  },
  e: StreamEvent,
): void {
  const { input, session, sessionKey, routeBundle, progressCtx, buffers, state } = opts
  const { targetAgentId } = input
  const { progressRunId } = progressCtx
  if (e.kind === 'block') {
    buffers.durableTranscript.push(e.block)
  } else if (e.kind === 'error') {
    buffers.durableTranscript.push({ kind: 'error', error: e.error })
  } else if (e.kind === 'final') {
    buffers.durableTranscript.push({ kind: 'final', meta: e.meta })
    recordFinalGoalUsage(deps, state, session, progressRunId, targetAgentId, e.meta)
  } else if (e.kind === 'codex_billing') {
    recordCodexBillingEvent(host, deps, state, session, routeBundle, progressRunId, targetAgentId, sessionKey, e)
  } else if (e.kind === 'external_billing') {
    state.liveExternalBilling = {
      status: e.status,
      ...(e.terminalCode ? { terminalCode: e.terminalCode } : {}),
    }
  }
}

function reportProjectedDelegateStreamEvent(
  input: RunDelegateInput,
  session: AgentSession,
  progressRunId: string,
  e: StreamEvent,
): void {
  const parentKey = input.parentSessionKey
  if (!parentKey) return
  if (e.kind === 'block' && e.block.kind === 'tool_use') {
    const activity = e.block.summary ? `${e.block.toolName}: ${e.block.summary}` : e.block.toolName
    updateProjectedDelegateActivity({
      parentSessionKey: parentKey,
      runId: progressRunId,
      activity,
      ...(e.block.partial ? {} : { stepIncrement: 1, toolCallIncrement: 1 }),
    })
  } else if (e.kind === 'usage') {
    updateProjectedDelegateActivity({
      parentSessionKey: parentKey,
      runId: progressRunId,
      inputTokens: e.usage.inputTokens,
      outputTokens: e.usage.outputTokens,
      cacheReadTokens: e.usage.cacheReadTokens,
    })
  } else if (e.kind === 'final') {
    updateProjectedDelegateActivity({
      parentSessionKey: parentKey,
      runId: progressRunId,
      inputTokens: e.meta?.inputTokens,
      outputTokens: e.meta?.outputTokens,
      cacheReadTokens: e.meta?.cacheReadTokens,
      model: session.runner?.model || session.model || undefined,
    })
  }
}

export function recordAssistantMilestoneFromStreamEvent(
  host: Pick<DelegateRuntimeHost, '_touchDelegateInflightSurface'> & Partial<Pick<DelegateRuntimeHost, 'log'>>,
  input: Pick<RunDelegateInput, 'backgroundJobId' | 'parentSessionKey' | 'targetAgentId'>,
  e: StreamEvent,
): void {
  const jobId = input.backgroundJobId
  if (!jobId || e.kind !== 'block') return
  let milestone = null
  if (e.block.kind === 'tool_use') {
    let inputSummary = e.block.summary ?? e.block.inputPreview
    if (
      !inputSummary &&
      e.block.inputJson &&
      typeof e.block.inputJson === 'object' &&
      'command' in e.block.inputJson
    ) {
      const cmd = (e.block.inputJson as { command?: unknown }).command
      if (typeof cmd === 'string') inputSummary = cmd
    }
    milestone = translateToolEventToMilestone(e.block.toolName, inputSummary)
  } else if (e.block.kind === 'plan') {
    milestone = translateToolEventToMilestone('plan')
  } else {
    const candidate = e.block as { kind?: string; toolName?: string; summary?: string }
    if (candidate.kind === 'tool_start' && typeof candidate.toolName === 'string') {
      milestone = translateToolEventToMilestone(candidate.toolName, candidate.summary)
    }
  }
  if (!milestone) return
  recordAssistantWorkerMilestone(jobId, milestone)
  if (input.parentSessionKey && typeof host._touchDelegateInflightSurface === 'function') {
    try {
      host._touchDelegateInflightSurface({
        jobId,
        parentSessionKey: input.parentSessionKey,
        agentId: input.targetAgentId,
        state: 'running',
        liveHint: milestone.liveHint,
        updateOnly: true,
      })
    } catch (err) {
      host.log?.warn('delegate_milestone_projection_failed', { errorType: err instanceof Error ? err.name : typeof err })
    }
  }
}

function handleDelegateStreamEvent(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    session: AgentSession
    sessionKey: string
    routeBundle: DelegateRouteBundle
    progressCtx: DelegateProgressContext
    buffers: DelegateTurnBuffers
    state: EventCollectorState
  },
  e: StreamEvent,
): void {
  const { input, sessionKey, progressCtx, buffers, state } = opts
  recordStreamEventToTranscript(host, deps, opts, e)
  reportProjectedDelegateStreamEvent(input, opts.session, progressCtx.progressRunId, e)
  recordAssistantMilestoneFromStreamEvent(host, input, e)
  emitClusterStreamEventForJob(input.backgroundJobId, e, {
    model: opts.session.runner?.model || opts.session.model || undefined,
  })
  const progressBlock =
    e.kind === 'usage'
      ? deps.makeDelegateUsageProgressBlock({
          runId: progressCtx.progressRunId,
          usageRunId: progressCtx.progressRunId,
          agentId: input.targetAgentId,
          usage: e.usage,
        })
      : deps.makeDelegateBlockPassthrough(e, progressCtx.progressRunId, input.targetAgentId, progressCtx.progressRunId)
  if (progressBlock || e.kind === 'block' || e.kind === 'error') buffers.markChildActivity()
  if (state.timedOut) return
  if (e.kind === 'block' && input.onPlannerBlock) input.onPlannerBlock(e.block)
  if (e.kind === 'block' && e.block.kind === 'text') state.output += e.block.text
  if (e.kind === 'error') {
    state.error = e.error
    state.cancelled = e.errorCode === 'user_cancelled'
    if (state.cancelled && input.taskboardControl?.rootSessionKey === sessionKey) {
      input.taskboardControl.requestStop()
    }
  }
  if (progressCtx.streamProgress) progressCtx.emitProgress(progressBlock)
}

async function settleTimedOutSubmit(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  session: AgentSession,
  submitPromise: Promise<unknown>,
  targetAgentId: string,
  sessionKey: string,
  timeoutErr: unknown,
): Promise<boolean> {
  try {
    session.runner.interrupt()
  } catch (err) {
    host.log.warn('delegate_interrupt_failed', { errorType: err instanceof Error ? err.name : typeof err })
  }
  const drainMs = deps.parseNonNegativeMs('OPENCLAUDE_DELEGATE_INTERRUPT_DRAIN_MS', DELEGATE_INTERRUPT_DRAIN_DEFAULT_MS)
  let settlement = await waitForDelegateSettlement(submitPromise, drainMs)
  if (!settlement.settled) {
    const shutdown = await waitForDelegateSettlement(
      Promise.resolve().then(() => session.runner.shutdown()),
      deps.parseNonNegativeMs('OPENCLAUDE_DELEGATE_SHUTDOWN_WAIT_MS', DELEGATE_SHUTDOWN_WAIT_DEFAULT_MS),
    )
    if (!shutdown.settled) {
      host.log.error('delegate force shutdown exceeded terminal deadline', { targetAgentId, sessionKey })
    } else if (shutdown.error !== undefined) {
      host.log.error('delegate force shutdown failed after timeout', {
        targetAgentId,
        sessionKey,
        error: (shutdown.error as Error)?.message ?? String(shutdown.error),
      })
    }
    const drained = await waitForDelegateSettlement(
      session.runner.waitForOutputDrain(),
      deps.parseNonNegativeMs('OPENCLAUDE_DELEGATE_OUTPUT_DRAIN_WAIT_MS', DELEGATE_OUTPUT_DRAIN_WAIT_DEFAULT_MS),
    )
    if (!drained.settled) {
      host.log.error('delegate output drain exceeded terminal deadline', { targetAgentId, sessionKey })
    }
    settlement = await waitForDelegateSettlement(
      submitPromise,
      deps.parseNonNegativeMs('OPENCLAUDE_DELEGATE_SUBMIT_SETTLE_MS', DELEGATE_SUBMIT_SETTLE_DEFAULT_MS),
    )
    if (!settlement.settled) {
      host.log.error('delegate submit never settled after forced shutdown', { targetAgentId, sessionKey })
    }
  }
  if (settlement.error !== undefined && settlement.error !== timeoutErr) {
    host.log.warn('delegate submit settled after timeout with error', {
      targetAgentId,
      sessionKey,
      error: (settlement.error as Error)?.message ?? String(settlement.error),
    })
  }
  return settlement.settled
}

function buildDelegateSubmitOptions(
  session: AgentSession,
  routeBundle: DelegateRouteBundle,
  input?: Pick<RunDelegateInput, 'readOnly'>,
) {
  return {
    platformGoal: session._platformGoal ?? null,
    ...(input?.readOnly ? { readOnly: true } : {}),
    ...(routeBundle.remoteLaneLease ? { modelAuthority: routeBundle.remoteLaneLease.turnModelAuthority } : {}),
    ...(routeBundle.engineBillingAdmission?.grokExecutionDescriptor
      ? { grokExecutionDescriptor: routeBundle.engineBillingAdmission.grokExecutionDescriptor }
      : {}),
    ...(routeBundle.engineBillingAdmission?.creditBudgetFen !== undefined
      ? { creditBudgetFen: routeBundle.engineBillingAdmission.creditBudgetFen }
      : {}),
    ...(routeBundle.grokRoute ? { grokRoute: routeBundle.grokRoute } : {}),
    ...(routeBundle.codexRoute ? { codexRoute: routeBundle.codexRoute } : {}),
    ...(routeBundle.antigravityRoute ? { antigravityRoute: routeBundle.antigravityRoute } : {}),
  }
}

function finalizeSuccessfulTurnOutput(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    targetAgentId: string
    isReview: boolean
    progressCtx: DelegateProgressContext
    state: EventCollectorState
    dlgRun: ReturnType<DelegateRuntimeHost['_runLog']['start']>
  },
): ReviewVerdict | undefined {
  const { targetAgentId, isReview, progressCtx, state, dlgRun } = opts
  if (!state.error) {
    const delegatedApiError = classifyDelegateOutputError(state.output)
    if (delegatedApiError) {
      if (delegatedApiError.code === 'model_config_changed_retry_turn') {
        triggerLocalCatalogRefreshOnConfigChanged('delegate_output_error')
      }
      state.error = `${delegatedApiError.message}\n\n${delegatedApiError.detail}`
    }
  }
  let verdict: ReviewVerdict | undefined
  if (isReview && !state.error) {
    const parsedVerdict = deps.parseVerificationVerdict(state.output)
    if (parsedVerdict) verdict = parsedVerdict.passed ? REVIEW_VERDICT_PASS : REVIEW_VERDICT_NEEDS_FIX
  }
  if (progressCtx.streamProgress) {
    progressCtx.emitProgress(
      deps.makeDelegateProgressBlock({
        runId: progressCtx.progressRunId,
        usageRunId: progressCtx.progressRunId,
        agentId: targetAgentId,
        phase: state.error ? 'error' : 'done',
        isError: Boolean(state.error),
        text: state.error || state.output || '子 agent 已完成,无文本输出。',
        maxLen: Number.MAX_SAFE_INTEGER,
      }),
    )
  }
  host._runLog.complete(dlgRun, {
    status: state.error ? 'failed' : 'completed',
    error: state.error || undefined,
    ...(verdict ? { verdict } : {}),
  })
  return verdict
}

export async function executeDelegateTurn(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    session: AgentSession
    sessionKey: string
    context?: string
    isReview: boolean
    requestedModel?: string
    routeBundle: DelegateRouteBundle
    progressCtx: DelegateProgressContext
    buffers: DelegateTurnBuffers
    detachAncestorActivity?: () => void
  },
): Promise<{ abortedBeforeSubmit: true } | { abortedBeforeSubmit: false; outcome: DelegateTurnOutcome }> {
  const { input, session, sessionKey, context, isReview, requestedModel, routeBundle, progressCtx, buffers } = opts
  const { targetAgentId, goal } = input
  const submitModel =
    routeBundle.remoteLaneLease?.canonicalModel ??
    routeBundle.delegateExec?.canonicalModel ??
    requestedModel ??
    routeBundle.flagOffDelegateModel
  // Synchronous permit, after route acquisition and before any turn effects.
  // On refusal use the existing cancelPreparation path (no synthetic billing).
  let admitted = !input.taskboardControl?.signal.aborted
  if (admitted && input.beforeSubmit) {
    try { admitted = input.beforeSubmit(submitModel) } catch { admitted = false }
  }
  if (!admitted) {
    opts.detachAncestorActivity?.()
    await host.sessions.destroySession(sessionKey)
    return { abortedBeforeSubmit: true }
  }
  const prompt = buildDelegateTaskPrompt(goal, context, isReview, input.readOnly === true)
  const dlgRun = host._runLog.start({
    agentId: targetAgentId,
    sessionKey,
    taskType: 'delegate',
    ...(isReview ? { isReview: true } : {}),
  })
  const state: EventCollectorState = {
    output: '',
    error: '',
    timedOut: false,
    cancelled: false,
    liveEngineBilling: null,
    liveSettleTask: null,
    liveExternalBilling: null,
  }
  let verdict: ReviewVerdict | undefined
  let submitSettled = false
  const watchdog = createTimeoutWatchdog(host, deps, session, input.idleTimeoutMs, buffers.getLastChildActivityAt)
  const turnStartedAt = Date.now()
  const submitRequestId =
    routeBundle.remoteLaneLease?.billingRequestId ?? routeBundle.engineBillingAdmission?.requestId
  const submitPromise = host.sessions.submit(
    session,
    prompt,
    (e) => handleDelegateStreamEvent(host, deps, { input, session, sessionKey, routeBundle, progressCtx, buffers, state }, e),
    input.effort,
    submitModel,
    submitRequestId,
    input.traceId,
    undefined,
    buildDelegateSubmitOptions(session, routeBundle, input),
  )
  const unbindWait = input.backgroundJobId && input.parentSessionKey && input.parentTraceId
    ? bindDelegateWait(host.sessions.getByKey(input.parentSessionKey), session, input)
    : undefined
  try {
    await Promise.race([submitPromise, watchdog.timeoutPromise])
    submitSettled = true
    watchdog.clear()
    verdict = finalizeSuccessfulTurnOutput(host, deps, { targetAgentId, isReview, progressCtx, state, dlgRun })
  } catch (err) {
    const errObj = err as Error | undefined
    state.error = state.error || errObj?.message || String(err)
    if (errObj?.name === 'DelegateTimeoutError') {
      state.timedOut = true
      watchdog.clear()
      submitSettled = await settleTimedOutSubmit(host, deps, session, submitPromise, targetAgentId, sessionKey, err)
    } else {
      submitSettled = true
    }
    if (progressCtx.streamProgress) {
      progressCtx.emitProgress(
        deps.makeDelegateProgressBlock({
          runId: progressCtx.progressRunId,
          usageRunId: progressCtx.progressRunId,
          agentId: targetAgentId,
          phase: 'error',
          isError: true,
          text: state.error,
          maxLen: Number.MAX_SAFE_INTEGER,
        }),
      )
    }
    host._runLog.complete(dlgRun, { status: 'failed', error: state.error })
  } finally {
    unbindWait?.()
    watchdog.clear()
    if (input.backgroundJobId) clearAssistantWorkerMilestone(input.backgroundJobId)
  }
  return {
    abortedBeforeSubmit: false,
    outcome: { ...state, verdict, submitSettled, turnStartedAt },
  }
}
