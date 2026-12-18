/**
 * Logical-turn cancellation & pre-start / between-retry terminal persistence.
 *
 * OCV5-934: Once `runOneTurnWithRetry` has transitioned `turn_dispatch_inbox`
 * from `queued` to `running` (or on any Master-sink-persisted channel), a Stop
 * that arrived during pre-start prep or retry backoff must NOT escape as a raw
 * `AbortError` without persisting a terminal tape — doing so leaves the inbox
 * stranded in `running` and forces the user to wait 1–2 minutes for the 60s
 * recovery sweep to synthesize a fake `SERVICE_RESTART`.
 */
import type { GatewayEngineErrorEvent, GatewayTerminalErrorCode } from './ccbMessageParser.js'
import type {
  DurableRuntimeEvent,
  SegmentRecord,
  SessionStreamEvent,
  TurnSummary,
  TurnToolEntry,
} from './engine/engineEvents.js'
import { markCheckpointTurnOutcome } from './sessionCheckpointStore.js'
import { recordRecentTerminal } from './session/sessionUtils.js'
import type { persistServerAuthoredTurnOutcome } from './sessionTurnOutcome.js'
import type { AgentSession } from './sessionTypes.js'
import { log } from './sessionManagerLog.js'
import type { TurnRunnerHost } from './sessionTurnRunner.js'
import type { createTurnUsageRecorder, mapTurnTerminalStatus } from './turnUsage.js'
import { getV3MasterSinkOrNull } from './v3MasterSink.js'

/** Injected callbacks from the gateway turn layer so this module stays acyclic and leaf-scoped. */
export interface TurnCancellationDeps {
  tapeErrorCodeForGenericFailure: (detail: string | undefined) => string
  wireTerminalCodeForTape: (errorCode: string | undefined) => GatewayTerminalErrorCode | undefined
  activeGoalAttribution: (session: AgentSession) => { goalId: string; goalStateRevision: number } | undefined
  persistServerAuthoredTurnOutcome: typeof persistServerAuthoredTurnOutcome
  scheduleSessionOutputAssetCollection: (opts: {
    userId: string | undefined
    sessionId: string
    assistantText: string
    sessionKey: string
    traceId?: string
    chatProjectId?: string | null
  }) => void
  sessionPersistQueuedNotice: string
  takeDurableEventOrdinal: (session: AgentSession) => number
  asEngineErrorEvent: (event: GatewayEngineErrorEvent) => SessionStreamEvent
  createTurnUsageRecorder: typeof createTurnUsageRecorder
  mapTurnTerminalStatus: typeof mapTurnTerminalStatus
}

/** Typed logical-turn abort error carrying user vs system origin while remaining an AbortError. */
export class LogicalTurnInterruptError extends Error {
  readonly interruptReason: 'user' | 'system'
  readonly errorCode: 'USER_CANCELLED' | 'SYSTEM_INTERRUPT'

  constructor(reason: 'user' | 'system', readonly budgetReason?: string) {
    super(
      reason === 'user'
        ? 'The operation was aborted (USER_CANCELLED)'
        : 'The operation was aborted (SYSTEM_INTERRUPT)',
    )
    this.name = 'AbortError'
    this.interruptReason = reason
    this.errorCode = reason === 'user' ? 'USER_CANCELLED' : 'SYSTEM_INTERRUPT'
  }
}

export interface AttemptTerminalOutcome {
  terminalPersisted: boolean
  terminalPromise?: Promise<void>
}

export function markAttemptTerminal(
  outcome: AttemptTerminalOutcome | undefined,
  terminalPromise?: Promise<void>,
): void {
  if (!outcome) return
  outcome.terminalPersisted = true
  if (terminalPromise) outcome.terminalPromise = terminalPromise
}

export function extractMemoryObservationText(
  userTextOrBlocks: string | Array<{ type: string; [key: string]: unknown }>,
): string {
  if (typeof userTextOrBlocks === 'string') return userTextOrBlocks
  return userTextOrBlocks
    .flatMap((block) => (typeof block.text === 'string' ? [block.text] : []))
    .join('\n')
}

export function isMatchingRejectedDispatch(
  current: {
    state?: string
    userId?: string
    sessionId?: string
    clientMessageId?: string
    dispatchId?: string
    attemptNo?: number
  } | null | undefined,
  expected: NonNullable<AgentSession['_currentDispatch']>,
): boolean {
  return (
    current?.state === 'rejected' &&
    current.userId === expected.userId &&
    current.sessionId === expected.sessionId &&
    current.clientMessageId === expected.clientMessageId &&
    current.dispatchId === expected.dispatchId &&
    current.attemptNo === expected.attemptNo
  )
}

export function canRetryAttemptErrorSummary(
  result: TurnSummary | null,
  requestedTerminal: unknown,
  transientContinuationIsSafe: boolean,
): result is TurnSummary {
  return !requestedTerminal && result?.isError === true && transientContinuationIsSafe
}

export function throwIfLogicalTurnCancelled(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return
  throw signal.reason instanceof Error ? signal.reason : new Error('logical turn cancelled')
}

function waitForRetryChunk(ms: number, signal: AbortSignal | undefined): Promise<void> {
  throwIfLogicalTurnCancelled(signal)
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('logical turn cancelled'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Long Retry-After dates must never overflow Node's timer into a 1ms retry. */
export async function waitForRetryDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  throwIfLogicalTurnCancelled(signal)
  const deadline = Date.now() + ms
  do {
    await waitForRetryChunk(Math.min(60_000, Math.max(0, deadline - Date.now())), signal)
    throwIfLogicalTurnCancelled(signal)
  } while (Date.now() < deadline)
}

export interface LogicalTurnCancellationResolution {
  status: 'interrupted' | 'crashed'
  reason: string
  errorCode: string
}

export function resolveLogicalTurnCancellation(input: {
  signal: AbortSignal | undefined
  preStartStopped: boolean
  hasDispatchContext: boolean
  persistsToMasterSink: boolean
  tapeErrorCodeForGenericFailure: (detail: string | undefined) => string
}): LogicalTurnCancellationResolution | null {
  if (input.preStartStopped) {
    if (!input.persistsToMasterSink && !input.hasDispatchContext) return null
    return { status: 'interrupted', reason: '本轮已由用户停止。', errorCode: 'USER_CANCELLED' }
  }
  if (!input.signal?.aborted) return null
  const abortReason = input.signal.reason
  if (
    abortReason &&
    typeof abortReason === 'object' &&
    (abortReason as { code?: unknown }).code === 'TURN_IDLE_TIMEOUT'
  ) {
    return null
  }
  if (abortReason instanceof LogicalTurnInterruptError) {
    if (!input.persistsToMasterSink && !input.hasDispatchContext) return null
    return abortReason.interruptReason === 'user'
      ? { status: 'interrupted', reason: '本轮已由用户停止。', errorCode: 'USER_CANCELLED' }
      : { status: 'interrupted', reason: abortReason.budgetReason ?? '本轮因系统调度中断。', errorCode: 'SYSTEM_INTERRUPT' }
  }
  if (!input.hasDispatchContext) return null
  const detail =
    abortReason instanceof Error && abortReason.message.trim().length > 0
      ? abortReason.message
      : '本轮已取消。'
  return { status: 'crashed', reason: detail, errorCode: input.tapeErrorCodeForGenericFailure(detail) }
}

export interface PreInjectHistoryGuard {
  bindNativeHandoff(handoff: AgentSession['_modelSwitchTransition'] | null): void
  restore(): void
  restoreIfNotStarted(logicalTurnRun: Promise<void> | null): void
}

export function createPreInjectHistoryGuard(session: AgentSession): PreInjectHistoryGuard {
  const snapshot = {
    injected: session._historicalContextInjected,
    injectedKey: session._historicalContextInjectedKey,
    rebuildNotice: session._contextRebuildNotice,
    rebuildNoticeSent: session._contextRebuildNoticeSent,
    forceOnFirstTurn: session._forceHistoricalContextOnFirstTurn,
  }
  let boundHandoff: AgentSession['_modelSwitchTransition'] | null = null
  const restore = (): void => {
    session._historicalContextInjected = snapshot.injected
    session._historicalContextInjectedKey = snapshot.injectedKey
    session._contextRebuildNotice = snapshot.rebuildNotice
    session._contextRebuildNoticeSent = snapshot.rebuildNoticeSent
    session._forceHistoricalContextOnFirstTurn = snapshot.forceOnFirstTurn
    if (boundHandoff) boundHandoff.summaryInjected = false
  }
  return {
    bindNativeHandoff(handoff) {
      boundHandoff = handoff
    },
    restore,
    restoreIfNotStarted(logicalTurnRun) {
      if (logicalTurnRun === null) restore()
    },
  }
}

export interface PersistLogicalTurnCancellationArgs {
  host: Pick<
    TurnRunnerHost,
    'drainPendingAgentGroups' | '_settleDrainedOwnerGroups' | '_trackPersistence'
  >
  deps: TurnCancellationDeps
  session: AgentSession
  resolution: LogicalTurnCancellationResolution
  turnIndex: number
  turnKey: string
  onEvent: (e: SessionStreamEvent) => void
  requestId?: string
  traceId?: string
  clientMessageId?: string
  modelSwitchTransition?: AgentSession['_modelSwitchTransition']
  retryRuntimeEvents: readonly DurableRuntimeEvent[]
  retryAssistantSegments: readonly SegmentRecord[]
  retryThinkingSegments: readonly SegmentRecord[]
  retryTools: readonly TurnToolEntry[]
  retryStructuredBlocks: ReadonlyArray<Record<string, unknown>>
  persistsToMasterSink: boolean
}

function cloneIndexedSegments(segments: readonly SegmentRecord[]): SegmentRecord[] {
  return segments.map((segment, index) => ({ ...structuredClone(segment), index }))
}

function buildCancellationRuntimeEvents(
  session: AgentSession,
  retryRuntimeEvents: readonly DurableRuntimeEvent[],
  resolution: LogicalTurnCancellationResolution,
  takeOrdinal: (session: AgentSession) => number,
): DurableRuntimeEvent[] {
  const events: DurableRuntimeEvent[] = [
    ...retryRuntimeEvents.map((event) => structuredClone(event)),
    {
      ordinal: takeOrdinal(session),
      observedAt: Date.now(),
      source: 'gateway',
      payload: {
        type: 'terminal_error',
        status: resolution.status,
        code: resolution.errorCode,
        detail: resolution.reason,
      },
    },
  ]
  if (session._durableDelegateRuntimeEvents) {
    session._durableDelegateRuntimeEvents.push(...events.map((event) => structuredClone(event)))
  }
  return events
}

function emitCancellationTerminalOutcome(input: {
  deps: TurnCancellationDeps
  session: AgentSession
  resolution: LogicalTurnCancellationResolution
  turnIndex: number
  toolCount: number
  requestId?: string
  traceId?: string
  onEvent: (e: SessionStreamEvent) => void
  persistenceAcknowledged: boolean
  persistenceQueuedToOutbox: boolean
}): void {
  const { deps, session, resolution, turnIndex, toolCount, requestId, traceId, onEvent } = input
  deps.createTurnUsageRecorder().record({
    agentId: session.agentId,
    sessionKey: session.sessionKey,
    turnIndex,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, model: session.model },
    toolCalls: toolCount,
    durationMs: 0,
    terminalStatus: deps.mapTurnTerminalStatus({ persistStatus: resolution.status, errorCode: resolution.errorCode }),
    ...(requestId ? { requestId } : {}),
    ...(session._currentTurnTraceId ? { traceId: session._currentTurnTraceId } : {}),
  })
  if (input.persistenceAcknowledged) {
    const wireCode = deps.wireTerminalCodeForTape(resolution.errorCode)
    onEvent(deps.asEngineErrorEvent({ kind: 'error', error: resolution.reason, ...(wireCode ? { errorCode: wireCode } : {}) }))
  } else if (input.persistenceQueuedToOutbox) {
    log.warn('pre-turn cancellation delivered in degraded persist-queued mode', {
      sessionKey: session.sessionKey,
      errorCode: resolution.errorCode,
      ...(traceId ? { traceId } : {}),
    })
    onEvent(deps.asEngineErrorEvent({ kind: 'error', error: resolution.reason || deps.sessionPersistQueuedNotice, errorCode: 'session_persist_unavailable' }))
  }
}

export async function persistLogicalTurnCancellation(
  args: PersistLogicalTurnCancellationArgs,
): Promise<void> {
  const { host, deps, session, resolution, turnIndex, turnKey, onEvent, requestId, traceId, clientMessageId, modelSwitchTransition } = args
  markCheckpointTurnOutcome(session, 'failed')
  if (clientMessageId) {
    recordRecentTerminal(session, clientMessageId, resolution.status, resolution.errorCode)
  }
  if (modelSwitchTransition && session._modelSwitchTransition === modelSwitchTransition) {
    modelSwitchTransition.state = 'prepared'
    modelSwitchTransition.summaryInjected = false
  }
  const partialAgentGroups = host.drainPendingAgentGroups(session, turnKey)
  const runtimeEvents = buildCancellationRuntimeEvents(session, args.retryRuntimeEvents, resolution, deps.takeDurableEventOrdinal)
  const assistantSegments = cloneIndexedSegments(args.retryAssistantSegments)
  const assistantText = assistantSegments.map((segment) => segment.text).join('')
  const thinkingSegments = cloneIndexedSegments(args.retryThinkingSegments)
  const thinkingText = thinkingSegments.map((segment) => segment.text).join('')
  const tools = args.retryTools.map((tool) => structuredClone(tool))
  const structuredBlocks = args.retryStructuredBlocks.map((block) => structuredClone(block))

  let persistenceAcknowledged = !args.persistsToMasterSink
  let persistenceQueuedToOutbox = false
  try {
    session.turns = Math.max(session.turns, turnIndex)
    if (args.persistsToMasterSink) {
      if (assistantText.length > 0) {
        deps.scheduleSessionOutputAssetCollection({
          userId: session.userId, chatProjectId: session.turnChatProjectId, sessionId: session.peerId,
          assistantText, sessionKey: session.sessionKey, ...(traceId ? { traceId } : {}),
        })
      }
      const outcomePromise = deps.persistServerAuthoredTurnOutcome({
        sessionKey: session.sessionKey, peerId: session.peerId, agentId: session.agentId, userId: session.userId,
        turnIndex, ...deps.activeGoalAttribution(session), ...(clientMessageId ? { clientMessageId } : {}), turnKey,
        ...(session._currentDispatch ? { dispatch: session._currentDispatch } : {}),
        text: assistantText, ...(thinkingText.length > 0 ? { thinkingText } : {}),
        status: resolution.status, errorCode: resolution.errorCode, errorDetail: resolution.reason,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, ...(session.model ? { model: session.model } : {}), turn: turnIndex, ...(traceId ? { traceId } : {}) },
        ...(requestId ? { requestId } : {}), ...(session.ccbSessionId ? { agentSessionId: session.ccbSessionId } : {}),
        ...(tools.length > 0 ? { tools } : {}), ...(assistantSegments.length > 0 ? { assistantSegments } : {}),
        ...(thinkingSegments.length > 0 ? { thinkingSegments } : {}),
        ...(partialAgentGroups.length > 0 ? { agentGroups: partialAgentGroups } : {}),
        ...(structuredBlocks.length > 0 ? { structuredBlocks } : {}), runtimeEvents,
      })
      host._trackPersistence(outcomePromise)
      const outcome = await outcomePromise
      host._settleDrainedOwnerGroups(session, turnKey, partialAgentGroups, outcome)
      persistenceAcknowledged = outcome === 'acked' || outcome === 'skipped'
      persistenceQueuedToOutbox = getV3MasterSinkOrNull() === null && outcome === 'queued'
    }
  } finally {
    emitCancellationTerminalOutcome({
      deps, session, resolution, turnIndex, toolCount: tools.length, requestId, traceId, onEvent,
      persistenceAcknowledged, persistenceQueuedToOutbox,
    })
  }
}

export interface RetryLoopCancelContext {
  host: Pick<
    TurnRunnerHost,
    '_takePreStartStop' | 'drainPendingAgentGroups' | '_settleDrainedOwnerGroups' | '_trackPersistence'
  >
  deps: TurnCancellationDeps
  session: AgentSession
  logicalTurnSignal?: AbortSignal
  clientMessageId?: string
  turnIndex: number
  turnKey: string
  onEvent: (e: SessionStreamEvent) => void
  requestId?: string
  traceId?: string
  modelSwitchTransition?: AgentSession['_modelSwitchTransition']
  retryRuntimeEvents: readonly DurableRuntimeEvent[]
  retryAssistantSegments: readonly SegmentRecord[]
  retryThinkingSegments: readonly SegmentRecord[]
  retryTools: readonly TurnToolEntry[]
  retryStructuredBlocks: ReadonlyArray<Record<string, unknown>>
  persistsToMasterSink: boolean
  onZeroSubmitCancelled?: () => void
}

export async function handleRetryLoopCancellation(
  ctx: RetryLoopCancelContext,
  opts?: { checkPreStartFence?: boolean; zeroSubmit?: boolean },
): Promise<boolean> {
  const { host, deps, session, logicalTurnSignal, clientMessageId } = ctx
  const takeFence = Boolean(opts?.checkPreStartFence || logicalTurnSignal?.aborted)
  const preStartStopped = Boolean(takeFence && clientMessageId && host._takePreStartStop(session.peerId, clientMessageId))
  if (!preStartStopped && !logicalTurnSignal?.aborted) return false
  if (opts?.zeroSubmit) ctx.onZeroSubmitCancelled?.()
  const resolution = resolveLogicalTurnCancellation({
    signal: logicalTurnSignal,
    preStartStopped,
    hasDispatchContext: Boolean(session._currentDispatch),
    persistsToMasterSink: ctx.persistsToMasterSink,
    tapeErrorCodeForGenericFailure: deps.tapeErrorCodeForGenericFailure,
  })
  if (!resolution) {
    if (logicalTurnSignal?.aborted) throwIfLogicalTurnCancelled(logicalTurnSignal)
    if (preStartStopped) throw new LogicalTurnInterruptError('user')
    return false
  }
  await persistLogicalTurnCancellation({
    host, deps, session, resolution, turnIndex: ctx.turnIndex, turnKey: ctx.turnKey, onEvent: ctx.onEvent,
    requestId: ctx.requestId, traceId: ctx.traceId, clientMessageId, modelSwitchTransition: ctx.modelSwitchTransition,
    retryRuntimeEvents: ctx.retryRuntimeEvents, retryAssistantSegments: ctx.retryAssistantSegments,
    retryThinkingSegments: ctx.retryThinkingSegments, retryTools: ctx.retryTools,
    retryStructuredBlocks: ctx.retryStructuredBlocks, persistsToMasterSink: ctx.persistsToMasterSink,
  })
  return true
}

export async function handleAttemptCatchCancellation(
  ctx: RetryLoopCancelContext,
  attemptOutcome: AttemptTerminalOutcome,
): Promise<boolean> {
  if (attemptOutcome.terminalPersisted) {
    if (attemptOutcome.terminalPromise) {
      await attemptOutcome.terminalPromise
      return true
    }
    throwIfLogicalTurnCancelled(ctx.logicalTurnSignal)
    return false
  }
  return handleRetryLoopCancellation(ctx)
}

/** Internal control-flow sentinel: logical cancellation already persisted its terminal outcome. */
export class LogicalTurnCancellationSettledError extends Error {
  constructor() {
    super('logical turn cancellation settled')
    this.name = 'LogicalTurnCancellationSettledError'
  }
}

export async function abortRetryLoopIfCancelled(
  ctx: RetryLoopCancelContext,
  opts?: { checkPreStartFence?: boolean; zeroSubmit?: boolean },
): Promise<void> {
  if (await handleRetryLoopCancellation(ctx, opts)) {
    throw new LogicalTurnCancellationSettledError()
  }
}

export async function settleAttemptCatchOrCancel(
  ctx: RetryLoopCancelContext,
  attemptOutcome: AttemptTerminalOutcome,
): Promise<void> {
  if (await handleAttemptCatchCancellation(ctx, attemptOutcome)) {
    throw new LogicalTurnCancellationSettledError()
  }
}

export async function waitRetryDelayOrCancel(
  ctx: RetryLoopCancelContext,
  delayMs: number,
  clearRetryStatus: () => void,
): Promise<void> {
  try {
    await waitForRetryDelay(delayMs, ctx.logicalTurnSignal)
  } catch (waitErr) {
    if (ctx.logicalTurnSignal?.aborted && (await handleRetryLoopCancellation(ctx))) {
      throw new LogicalTurnCancellationSettledError()
    }
    throw waitErr
  } finally {
    clearRetryStatus()
  }
}
