/**
 * Session creation helper & post-spawn attachment for `_runDelegateTaskCore`.
 */
import { randomBytes } from 'node:crypto'
import type { DurableCodexBilling, DurableGoalUsageRecord, DurableRuntimeEvent } from '@openclaude/protocol'
import { isHiddenSystemAgentId } from '../agentVisibility.js'
import type { AgentSession } from '../sessionTypes.js'
import type { ReleaseDelegateSlotOpts } from '../delegateCapacityRuntime.js'
import type { RunDelegateInput } from '../delegatePolicy.js'
import type { DelegateProgressRouting } from '../delegateProgress.js'
import type { TaskboardRunControl } from '../taskboard/runControl.js'
import type {
  DelegateProgressContext,
  DelegateRouteBundle,
  DelegateRuntimeDeps,
  DelegateRuntimeHost,
  DelegateTaskResult,
  DelegateTurnBuffers,
  ResolveDelegateParentArgs,
  ResolveDelegateParentResult,
} from './runtimeTypes.js'

export function resolveDelegateParentOp(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  args: ResolveDelegateParentArgs,
): ResolveDelegateParentResult {
  if (typeof args.parentSessionKey !== 'string' || !args.parentSessionKey) return null
  const parent = host.sessions.getByKey(args.parentSessionKey)
  if (!parent) return null
  const taskboardOk =
    parent.channel === 'taskboard' &&
    Boolean(args.taskboardControl) &&
    deps.lookupTaskboardRunControl(parent.sessionKey)?.control === args.taskboardControl
  if (parent.channel !== 'webchat' && parent.channel !== 'delegate' && !taskboardOk) return null
  const profile = parent._identityCompat?.assets?.profile
  const matchesAlias =
    Boolean(profile) &&
    typeof args.sourceAgent === 'string' &&
    [profile!.legacyAgentId, profile!.canonicalAgentId].includes(args.sourceAgent) &&
    parent.agentId === profile!.canonicalAgentId
  if (
    typeof args.sourceAgent === 'string' &&
    args.sourceAgent &&
    parent.agentId !== args.sourceAgent &&
    !matchesAlias
  ) {
    return null
  }
  return {
    sessionKey: parent.sessionKey,
    repoSessionId: parent.repoSessionId ?? parent.peerId,
    workspaceMode: parent.workspaceMode,
    billingParentTurnKey: parent._billingParentTurnKey ?? parent._currentTurnKey,
    platformGoal: parent._platformGoal,
    ...(parent.workspaceCwd ? { workspaceCwd: parent.workspaceCwd } : {}),
    ...(args.taskboardControl
      ? { workspaceCwd: parent.workspaceCwd, projectId: parent.projectId, frozenProjectContext: parent.frozenProjectContext }
      : {}),
  }
}

export function markDelegateAncestorActivityOp(
  host: DelegateRuntimeHost,
  parentSessionKey: string | undefined,
): void {
  if (host._markingDelegateAncestorActivity) return
  host._markingDelegateAncestorActivity = true
  try {
    const seen = new Set<string>()
    const now = Date.now()
    let sessionKey = parentSessionKey
    for (let depth = 0; sessionKey && depth < 5 && !seen.has(sessionKey); depth++) {
      seen.add(sessionKey)
      const ancestor = host.sessions.getByKey(sessionKey)
      if (!ancestor) return
      ancestor.runner.lastActivityAt = Math.max(ancestor.runner.lastActivityAt, now)
      try {
        ancestor.runner.emit?.('activity')
      } catch (err) {
        void err
      }
      sessionKey = ancestor.parentSessionKey
    }
  } finally {
    host._markingDelegateAncestorActivity = false
  }
}

export function attachTaskboardRunControl(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  input: RunDelegateInput,
): { control?: TaskboardRunControl; leave?: () => void; detachStop?: () => void } {
  const binding = input.parentSessionKey ? deps.lookupTaskboardRunControl(input.parentSessionKey) : undefined
  if (binding?.closed) throw deps.createTaskboardCancelledError()
  const control = input.taskboardControl ?? binding?.control ?? undefined
  if (!control) return {}
  input.taskboardControl = control
  input.sessionKey ??= `agent:${input.targetAgentId}:delegate:${input.sourceAgent || 'system'}:${Date.now()}-${randomBytes(4).toString('hex')}`
  const key = input.sessionKey
  const leave = control.enter(key, key === control.rootSessionKey ? undefined : input.parentSessionKey)
  const stop = () => {
    deps.cancelDelegateTraceWait(host, key)
    host._delegateQueueWaiters?.get(key)?.()
    try {
      host._settlePendingPermissionsForStop(key)
    } catch (err) {
      host.log.warn('taskboard stop permission cleanup failed', { sessionKey: key, err: String(err) })
    }
    host._interruptDelegationsForParent(key)
    if (host.sessions.getByKey(key)) host.sessions.interrupt(key, 'user')
  }
  control.signal.addEventListener('abort', stop, { once: true })
  const detachStop = () => control.signal.removeEventListener('abort', stop)
  control.assertOpen()
  return { control, leave, detachStop }
}

export function recordTaskboardDelegateResult(
  control: TaskboardRunControl | undefined,
  input: RunDelegateInput,
  result: DelegateTaskResult,
): void {
  if (result.kind !== 'completed' || !control || !input.sessionKey) return
  control.recordResult({
    executionId: result.runId,
    sessionKey: input.sessionKey,
    agentId: input.targetAgentId,
    actualModel: result.actualModel,
    output: result.output,
    error: result.error,
    cancelled: result.cancelled,
    tokensIn: result.tokensIn,
    tokensOut: result.tokensOut,
    costUsd: result.costUsd,
    costImprecise: result.costImprecise,
  })
}

export function buildDelegateExecutionModelOverride(
  deps: DelegateRuntimeDeps,
  routeBundle: DelegateRouteBundle,
  requestedModel?: string,
): Record<string, unknown> {
  if (routeBundle.remoteLaneLease) {
    return {
      model: routeBundle.remoteLaneLease.canonicalModel,
      executionAuthority: {
        canonicalModel: routeBundle.remoteLaneLease.canonicalModel,
        engine: routeBundle.remoteLaneLease.engine,
        executionBackend: routeBundle.remoteLaneLease.executionBackend,
        supportsVision: routeBundle.remoteLaneLease.turnModelAuthority.executionDescriptor.supportsVision,
        source: 'bridge_signed' as const,
      },
    }
  }
  const fallbackModel = routeBundle.delegateExec
    ? undefined
    : (requestedModel ?? routeBundle.flagOffDelegateModel)
  return {
    ...deps.localExecutionOverride(routeBundle.delegateExec),
    ...(fallbackModel ? { model: fallbackModel } : {}),
  }
}

export function createDelegateTurnBuffers(
  resetIdleLeaseBeats: () => void,
  getSession: () => AgentSession | undefined,
): DelegateTurnBuffers {
  const durableTranscript: unknown[] = []
  const durableRuntimeEvents: DurableRuntimeEvent[] = []
  const durableEngineBillings: DurableCodexBilling[] = []
  const durableGoalUsageRecords: DurableGoalUsageRecord[] = []
  let lastChildActivityAt = Date.now()
  return {
    durableTranscript,
    durableRuntimeEvents,
    durableEngineBillings,
    durableGoalUsageRecords,
    getLastChildActivityAt: () => lastChildActivityAt,
    markChildActivity: () => {
      lastChildActivityAt = Date.now()
      resetIdleLeaseBeats()
      const s = getSession()
      if (s?.channel === 'taskboard') s._taskboardLastActivityAt = lastChildActivityAt
    },
  }
}

export function normalizeDelegateMaxTurns(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined
  return Math.max(1, Math.floor(raw))
}

export function attachSpawnedDelegateSession(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  opts: {
    input: RunDelegateInput
    session: AgentSession
    isReview: boolean
    progressRouting: DelegateProgressRouting | null
    delegateParent: ResolveDelegateParentResult
    progressCtx: DelegateProgressContext
    buffers: DelegateTurnBuffers
    hooks?: { onSessionSpawned?: () => void }
  },
): () => void {
  const { input, session, isReview, progressRouting, delegateParent, progressCtx, buffers, hooks } = opts
  const progressTarget = progressRouting?.target ?? null
  const nestedProgress = progressRouting?.nested === true
  const maxTurns = normalizeDelegateMaxTurns(input.maxTurns)
  ;(session.runner as { setMaxTurns?: (n: number | undefined) => void }).setMaxTurns?.(maxTurns)
  hooks?.onSessionSpawned?.()
  if (session.channel === 'taskboard') {
    session._taskboardLastActivityAt = buffers.getLastChildActivityAt()
  }
  session._durableDelegateTranscript = buffers.durableTranscript
  session._durableDelegateRuntimeEvents = buffers.durableRuntimeEvents
  session._durableDelegateEngineBillings = buffers.durableEngineBillings
  session._durableDelegateGoalUsageRecords = buffers.durableGoalUsageRecords
  session._platformGoal = delegateParent?.platformGoal
    ? structuredClone(delegateParent.platformGoal)
    : null
  const handleChildActivity = () => {
    buffers.markChildActivity()
    host._markDelegateAncestorActivity(delegateParent?.sessionKey)
  }
  session.runner.on?.('activity', handleChildActivity)
  session.progressRunId = progressCtx.progressRunId
  host._touchDelegateInflightSurface({
    jobId: input.backgroundJobId,
    progressRunId: progressCtx.progressRunId,
    parentSessionKey: progressTarget?.sessionKey ?? input.parentSessionKey,
    agentId: input.targetAgentId,
    goal: input.goal,
    state: 'running',
    runId: progressCtx.progressRunId,
    userId: progressTarget?.userId,
    nested: nestedProgress,
    ownerRunId: nestedProgress ? progressCtx.emitProgressRunId : undefined,
  })
  if (progressCtx.streamProgress) {
    progressCtx.emitProgress(
      deps.makeDelegateProgressBlock({
        runId: progressCtx.progressRunId,
        usageRunId: progressCtx.progressRunId,
        agentId: input.targetAgentId,
        phase: 'start',
        text: `开始委派给 ${input.targetAgentId}: ${input.goal}`,
        goal: input.goal,
        jobId: input.backgroundJobId,
      }),
    )
  }
  if (!isReview && !isHiddenSystemAgentId(input.targetAgentId) && progressTarget) {
    ;(host._turnDelegatedNonHiddenByParent ??= new Set()).add(progressTarget.sessionKey)
  }
  return () => session.runner.off?.('activity', handleChildActivity)
}

export async function handleDelegateSessionSpawnError(
  host: DelegateRuntimeHost,
  opts: {
    err: unknown
    routeBundle: DelegateRouteBundle
    slotOpts: ReleaseDelegateSlotOpts
    refundMemberQuota: () => void
    unregister: () => void
  },
): Promise<DelegateTaskResult> {
  const { err, routeBundle, slotOpts, refundMemberQuota, unregister } = opts
  refundMemberQuota()
  if (routeBundle.engineBillingAdmission) {
    await routeBundle.billingApi
      .abandon(routeBundle.engineBillingAdmission.requestId)
      .catch((abandonErr) => { void abandonErr })
  }
  if (routeBundle.grokRouteLease) routeBundle.grokRouteLease.release().catch((e) => { void e })
  if (routeBundle.antigravityRouteLease) routeBundle.antigravityRouteLease.release().catch((e) => { void e })
  if (routeBundle.remoteLaneLease) {
    routeBundle.remoteLaneLease
      .release({ outcome: 'executed_error', releaseLane: true })
      .catch((e) => { void e })
  }
  host._releaseDelegateSlot(slotOpts)
  unregister()
  const mapped = host._mapLocalExecutionError(err)
  if (mapped) {
    return { kind: 'rejected', httpStatus: mapped.httpStatus, message: mapped.message, code: mapped.code }
  }
  return { kind: 'error', message: (err as Error)?.message ?? String(err) }
}
