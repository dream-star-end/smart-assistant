/**
 * Logical turn reservation, inbox activation, and automatic retry loop
 * extracted from `runOneTurnWithRetry`.
 */
import { nativeRuns } from '../engine/nativeRuns.js'
import { engineDriver } from './turnUnits/engineDriver.js'
import { runDriver } from './turnDriverPort.js'
import { turnRuntime } from './turnGeneration.js'
import { planned } from '../transport/turnPlanClient.js'
import { AUTOMATIC_TURN_RETRY_LIMIT, AUTOMATIC_TURN_RETRY_MAX, hasMeaningfulAutomaticRecoveryProgress, type GrokExecutionDescriptor } from '@openclaude/protocol'
import {
  getTurnDispatchByDispatchId,
  recordTurnDispatchRunning,
  reserveTurnIndex,
} from '@openclaude/storage'
import type { AutomaticRetryState, CollabAgentPolicy } from '../engine/engineAdapter.js'
import type {
  DurableRuntimeEvent,
  SegmentRecord,
  SessionStreamEvent,
  TurnToolEntry,
} from '../engine/engineEvents.js'
import { contextRebuildsTotal } from '../metrics.js'
import { triggerLocalCatalogRefreshOnConfigChanged } from '../modelCatalogClient.js'
import { log } from '../sessionManagerLog.js'
import {
  abortRetryLoopIfCancelled,
  type AttemptTerminalOutcome,
  extractMemoryObservationText,
  isMatchingRejectedDispatch,
  LogicalTurnCancellationSettledError,
  LogicalTurnInterruptError,
  type RetryLoopCancelContext,
  settleAttemptCatchOrCancel,
  type TurnCancellationDeps,
  waitRetryDelayOrCancel,
} from '../sessionTurnCancel.js'
import type { AgentSession } from '../sessionTypes.js'
import type { TurnModelAuthority } from '../subprocessRunner.js'
import { deriveLosslessTurnKey } from '../v3MasterSink.js'
import { TRANSIENT_RETRY_INPUT, takeDurableEventOrdinal } from './sessionUtils.js'
import {
  MASTER_SINK_PERSIST_CHANNELS,
  masterOwnsM4Recovery,
  SafeCcbContextRebuildRetryError,
  TRANSIENT_RETRY_ERROR_CODES,
  Upstream429RetryError,
} from './turnState.js'
import type { TurnQueueLifecycle, TurnUserInput } from './types.js'
import { checkTaskMedia } from './recallTrace.js'

export interface TurnRetryLoopDeps {
  cancelHost: RetryLoopCancelContext['host']
  cancelDeps: TurnCancellationDeps
  getResumeMapId: (sessionKey: string) => string | undefined
  beginMemoryTurnTracking: (args: {
    sessionKey: string
    turnIndex: number
    agentId: string
    userText: string
  }) => Promise<void>
  failClosedOnRunningCasMiss: (args: {
    userId: string
    sessionId: string
    clientMessageId: string
    dispatchId: string
    cause: unknown
  }) => Promise<never>
  notifyDispatchRunningReceipt: (
    dispatchContext: NonNullable<AgentSession['_currentDispatch']>,
    runningRow: NonNullable<Awaited<ReturnType<typeof recordTurnDispatchRunning>>>,
  ) => void
  runOneTurn: (args: {
    session: AgentSession
    retryInput: TurnUserInput
    onEvent: (e: SessionStreamEvent) => void
    requestId?: string
    traceId?: string
    collabAgentPolicy?: CollabAgentPolicy
    assistantMessageId: string
    thinkingMessageId: string
    toolMessageIdFactory: (blockId: string) => string
    turnKey: string
    clientMessageId?: string
    modelAuthority?: TurnModelAuthority
    retryRuntimeEvents: DurableRuntimeEvent[]
    retryAssistantSegments: SegmentRecord[]
    retryThinkingSegments: SegmentRecord[]
    retryTools: TurnToolEntry[]
    retryStructuredBlocks: Array<Record<string, unknown>>
    queueTurn: boolean
    retryPhantomErrors: boolean
    retryTransientErrors: boolean
    attemptOrdinal: number
    retryState: AutomaticRetryState
    modelSwitchTransition?: AgentSession['_modelSwitchTransition']
    grokExecutionDescriptor?: GrokExecutionDescriptor
    attemptOutcome?: AttemptTerminalOutcome
  }) => Promise<void>
  isExplicitRemoteOverflowError: (err: unknown) => boolean
  tryUniversalOverflowAutoCompact: (
    session: AgentSession,
    retryInput: TurnUserInput,
    onEvent: (e: SessionStreamEvent) => void,
  ) => Promise<TurnUserInput | null>
  isUniversalOverflowError: (msg: string, errorClass: string) => boolean
  classifyRunError: (msg: string) => { code: string }
  advanceTransientBreaker: (
    retryState: AutomaticRetryState,
    errorClass: string,
    threshold: number,
  ) => { open: boolean; consecutive: number }
  resolveTransientBreakerThreshold: () => number
  formatTransientCircuitOpenError: (errorClass: string, consecutive: number) => string
  transientRetryDelayMs: (attempt: number) => number
}

async function activateTurnDispatchInbox(args: {
  session: AgentSession
  dispatchContext: NonNullable<AgentSession['_currentDispatch']>
  projectedTurnIndex: number
  turnKey: string
  requestId?: string
  deps: TurnRetryLoopDeps
  onZeroSubmitCancelled?: () => void
}): Promise<boolean> {
  const { session, dispatchContext, projectedTurnIndex, turnKey, requestId, deps } = args
  let runningRow: Awaited<ReturnType<typeof recordTurnDispatchRunning>> = null
  let recordErr: unknown
  try {
    runningRow = await recordTurnDispatchRunning({
      userId: dispatchContext.userId,
      sessionId: dispatchContext.sessionId,
      clientMessageId: dispatchContext.clientMessageId,
      agentId: session.agentId,
      turnIndex: projectedTurnIndex,
      turnKey,
      requestId: typeof requestId === 'string' && requestId !== '' ? requestId : null,
      createdAt: Date.now(),
    })
  } catch (err) {
    recordErr = err
  }
  if (recordErr !== undefined || runningRow === null) {
    if (recordErr === undefined) {
      try {
        const current = await getTurnDispatchByDispatchId(
          dispatchContext.dispatchId,
          dispatchContext.attemptNo,
        )
        if (current && isMatchingRejectedDispatch(current, dispatchContext)) {
          log.info('DISPATCH_QUEUED_CANCELLED_BEFORE_START', {
            dispatchId: current.dispatchId,
            attemptNo: current.attemptNo,
            state: current.state,
          })
          args.onZeroSubmitCancelled?.()
          return false
        }
      } catch (err) {
        recordErr = err
      }
    }
    log.error(
      'turn dispatch running CAS unconfirmed — refusing model call (fail-closed)',
      {
        sessionKey: session.sessionKey,
        dispatchId: dispatchContext.dispatchId,
        recordMissed: runningRow === null,
      },
      recordErr instanceof Error ? recordErr : undefined,
    )
    await deps.failClosedOnRunningCasMiss({
      userId: dispatchContext.userId,
      sessionId: dispatchContext.sessionId,
      clientMessageId: dispatchContext.clientMessageId,
      dispatchId: dispatchContext.dispatchId,
      cause: recordErr,
    })
  }
  session._currentDispatch = dispatchContext
  if (runningRow) deps.notifyDispatchRunningReceipt(dispatchContext, runningRow)
  return true
}

// The session lock owns both operations. The adapter may only discard an
// incompatible idle process; it can never launch or grant a capability here.
// Reservation (including running CAS) keeps its usual Stop semantics.
function reserveWithIdleDrain<T>(
  session: AgentSession, policy: CollabAgentPolicy | undefined,
  signal: AbortSignal | undefined, traceId: string | undefined, reserve: () => Promise<T>,
): Promise<T> {
  const runner = session.runner
  const owner = session._externalTurnAbort
  if (!policy || !runner.retireIdleForTurn || !owner || signal !== owner.signal || signal.aborted ||
      session._activeTurnCount !== 1 || session.channel !== 'webchat' || session.agentId !== 'main' ||
      session.parentSessionKey || session._turnReadOnly || session._advisorTurn || session._turnInternalCompact ||
      session._plannedTeardown || session._replacing || runner.executionBackend ||
      runner.executionTarget?.kind !== 'local') return reserve()

  const start = performance.now()
  const drain = runner.retireIdleForTurn(policy)
  if (!drain) return reserve()

  // Let libuv flush the old process's input EOF before synchronous SQLite
  // work. A microtask alone serializes the shutdown behind the scan.
  const closed = drain.then(() => performance.now() - start)
  const reserved = new Promise<void>(resolve => setImmediate(resolve))
    .then(reserve).then(value => ({ value, reserveMs: performance.now() - start }))
  return Promise.allSettled([reserved, closed] as const).then(([result, exit]) => {
    if (result.status === 'rejected') throw result.reason
    if (exit.status === 'rejected' || session.runner !== runner || session._externalTurnAbort !== owner ||
        session._plannedTeardown || session._replacing) {
      // Once CAS succeeds, a raw rejection could strand the inbox. Use
      // the existing zero-submit terminal and preserve an earlier Stop.
      if (!signal.aborted) owner.abort(new LogicalTurnInterruptError('system'))
    }
    log.info('turn_idle_retirement', {
      traceId, engine: runner.engineId, reserveMs: result.value.reserveMs, elapsedMs: performance.now() - start,
      drainMs: exit.status === 'fulfilled' ? exit.value : null, cancelled: signal.aborted,
    })
    return result.value.value
  })
}

async function reserveLogicalTurn(args: {
  session: AgentSession
  userTextOrBlocks: TurnUserInput
  requestId?: string
  traceId?: string
  dispatchContext?: AgentSession['_currentDispatch']
  queueLifecycle?: TurnQueueLifecycle
  alreadyCancelled: boolean
  deps: TurnRetryLoopDeps
  onZeroSubmitCancelled?: () => void
}): Promise<{
  projectedTurnIndex: number
  turnKey: string
  assistantMessageId: string
  thinkingMessageId: string
  toolMessageIdFactory: (blockId: string) => string
  memoryTrackingPromise: Promise<void> | null
} | null> {
  const { session, userTextOrBlocks, requestId, traceId, dispatchContext, queueLifecycle, deps } = args
  const legacyId = deps.getResumeMapId(session.sessionKey)
  const projectedTurnIndex = await reserveTurnIndex(session.sessionKey, {
    minimumLastTurn: session.turns,
    legacySessionIds: legacyId && legacyId !== session.sessionKey ? [legacyId] : [],
  })
  session.turns = projectedTurnIndex - 1
  const turnKey = deriveLosslessTurnKey({
    sessionId: session.peerId,
    agentId: session.agentId,
    turnIndex: projectedTurnIndex,
    status: 'completed',
    text: '',
  })
  session._currentTurnKey = turnKey
  session._currentTurnIndex = projectedTurnIndex
  session._nextDurableEventOrdinal = 0
  if (dispatchContext) {
    const active = await activateTurnDispatchInbox({
      session, dispatchContext, projectedTurnIndex, turnKey, requestId, deps,
      onZeroSubmitCancelled: args.onZeroSubmitCancelled,
    })
    if (!active) return null
  }
  // Start memory observation tracking asynchronously in the background so local fs/SQLite
  // scanning never delays `runOneTurn` dispatch; settled safely in `finally` at turn end.
  let memoryTrackingPromise: Promise<void> | null = null
  if (!session._turnInternalCompact && !args.alreadyCancelled) {
    const memoryObservationText = extractMemoryObservationText(userTextOrBlocks)
    try {
      memoryTrackingPromise = Promise.resolve(
        deps.beginMemoryTurnTracking({
          sessionKey: session.sessionKey,
          turnIndex: projectedTurnIndex,
          agentId: session.agentId,
          userText: memoryObservationText,
        }),
      ).catch((err) => {
        log.warn(
          'memory turn observation start failed',
          { sessionKey: session.sessionKey, turnIndex: projectedTurnIndex },
          err,
        )
      })
    } catch (err) {
      log.warn(
        'memory turn observation start failed',
        { sessionKey: session.sessionKey, turnIndex: projectedTurnIndex },
        err,
      )
    }
  }
  if (queueLifecycle) {
    await queueLifecycle.onTurnReserved({
      turnIndex: projectedTurnIndex,
      turnKey,
      ...(traceId ? { traceId } : {}),
    })
  }
  return {
    projectedTurnIndex,
    turnKey,
    assistantMessageId: `srv-${session.peerId}-${session.agentId}-t${projectedTurnIndex}`,
    thinkingMessageId: `srv-${session.peerId}-${session.agentId}-t${projectedTurnIndex}-thinking`,
    toolMessageIdFactory: (blockId: string) =>
      `srv-${session.peerId}-${session.agentId}-t${projectedTurnIndex}-tool-${blockId}`,
    memoryTrackingPromise,
  }
}

// A generic 5xx, timeout or lost stream may already have dispatched work.
// Only retry an explicit refusal, a connection setup failure or a network
// failure that the adapter can prove happened before admission.
export function remoteTransientClass(
  code: string, detail: string, preAdmissionRejected: boolean,
): 'rate_limited' | 'network_error' | undefined {
  if (code === 'rate_limited' && (preAdmissionRejected || /\b(?:429|RATE_LIMITED)\b/i.test(detail))) {
    return 'rate_limited'
  }
  if (code !== 'network_error' && code !== 'upstream_failed') return
  if (/\b(?:ENOTFOUND|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN)\b/i.test(detail) ||
      (preAdmissionRejected && (code === 'network_error' || /\bECONNRESET\b/i.test(detail)))) {
    return 'network_error'
  }
}

interface RetryLoopState {
  remoteProgress: boolean
  retryState: AutomaticRetryState
  phantomRetryUsed: boolean
  retryInput: TurnUserInput
  contextOverflowRetryIndex: number
  attemptOrdinal: number
  overflowAutoCompactAttempted: boolean
  retryRuntimeEvents: DurableRuntimeEvent[]
  retryAssistantSegments: SegmentRecord[]
  retryThinkingSegments: SegmentRecord[]
  retryTools: TurnToolEntry[]
  retryStructuredBlocks: Array<Record<string, unknown>>
}

function remoteHasProgress(loop: RetryLoopState, session: AgentSession, turnKey: string): boolean {
  return loop.remoteProgress || session.runner.pendingToolCalls > 0 ||
    session._pendingAgentGroups?.some(entry => entry.ownerTurnKey === undefined || entry.ownerTurnKey === turnKey) === true ||
    loop.retryTools.length > 0 || loop.retryAssistantSegments.length > 0 ||
    loop.retryThinkingSegments.length > 0 || loop.retryStructuredBlocks.length > 0 ||
    hasMeaningfulAutomaticRecoveryProgress(loop.retryRuntimeEvents)
}

async function tryHandleImmediateRecoveryError(args: {
  err: unknown
  msg: string
  errorClass: string
  loop: RetryLoopState
  session: AgentSession
  onEvent: (e: SessionStreamEvent) => void
  traceId?: string
  cancelCtx: RetryLoopCancelContext
  contextOverflowRetryInputs: string[]
  deps: TurnRetryLoopDeps
  canRetry: () => boolean
  emitRetryStatus: (code: string, delayMs?: number) => boolean
  clearRetryStatus: () => void
}): Promise<'continue' | 'return' | null> {
  const { err, msg, errorClass, loop, session, onEvent, traceId, cancelCtx, contextOverflowRetryInputs, deps } = args
  if (/PHANTOM_TURN/i.test(msg)) {
    log.warn('phantom turn detected', {
      sessionKey: session.sessionKey,
      phantomRetryUsed: loop.phantomRetryUsed,
      ...(traceId ? { traceId } : {}),
    })
    // Full shutdown revokes a remote lane rather than warming a new process.
    if (!session.runner.executionBackend) await session.runner.shutdown()
    await abortRetryLoopIfCancelled(cancelCtx)
    if (loop.phantomRetryUsed) return 'return'
    if (!args.canRetry()) throw err
    loop.phantomRetryUsed = true
    args.emitRetryStatus('PHANTOM_RETRY')
    args.clearRetryStatus()
    loop.attemptOrdinal += 1
    return 'continue'
  }
  if (
    errorClass === 'context_too_long' &&
    (session.providerTag === 'codex' || err instanceof SafeCcbContextRebuildRetryError) &&
    args.canRetry() &&
    loop.contextOverflowRetryIndex < contextOverflowRetryInputs.length
  ) {
    loop.contextOverflowRetryIndex += 1
    contextRebuildsTotal.inc({ reason: 'context_overflow_retry' })
    loop.retryInput = contextOverflowRetryInputs[loop.contextOverflowRetryIndex - 1]!
    log.warn('native context window exhausted; rebuilding with smaller history', {
      sessionKey: session.sessionKey,
      provider: session.providerTag,
      attempt: loop.contextOverflowRetryIndex,
      maxRetries: loop.retryState.max,
      ...(traceId ? { traceId } : {}),
    })
    args.emitRetryStatus('CONTEXT_REBUILD_RETRY')
    args.clearRetryStatus()
    loop.attemptOrdinal += 1
    return 'continue'
  }
  if (!loop.overflowAutoCompactAttempted && deps.isUniversalOverflowError(msg, errorClass) && loop.retryAssistantSegments.length === 0) {
    loop.overflowAutoCompactAttempted = true
    const recovered = await deps.tryUniversalOverflowAutoCompact(session, loop.retryInput, onEvent)
    await abortRetryLoopIfCancelled(cancelCtx)
    if (recovered) {
      loop.retryInput = recovered
      loop.attemptOrdinal += 1
      return 'continue'
    }
  }
  return null
}

async function handleTransientBackoffRetry(args: {
  err: unknown
  msg: string
  errorClass: string
  loop: RetryLoopState
  session: AgentSession
  traceId?: string
  cancelCtx: RetryLoopCancelContext
  deps: TurnRetryLoopDeps
  canRetry: () => boolean
  emitRetryStatus: (code: string, delayMs?: number) => boolean
  clearRetryStatus: () => void
}): Promise<'continue'> {
  const { err, msg, errorClass, loop, session, traceId, cancelCtx, deps } = args
  const isTransient =
    TRANSIENT_RETRY_ERROR_CODES.has(errorClass) ||
    (errorClass === 'unknown' && /AbortError|operation was aborted|timed?\s*out/i.test(msg))
  if (!isTransient || !args.canRetry() || masterOwnsM4Recovery(session)) throw err
  if (TRANSIENT_RETRY_ERROR_CODES.has(errorClass)) {
    const breaker = deps.advanceTransientBreaker(
      loop.retryState,
      errorClass,
      deps.resolveTransientBreakerThreshold(),
    )
    if (breaker.open) {
      log.warn('transient retry circuit open', {
        sessionKey: session.sessionKey, errorClass, consecutive: breaker.consecutive,
        attempt: loop.retryState.attempt, ...(traceId ? { traceId } : {}),
      })
      throw new Error(deps.formatTransientCircuitOpenError(errorClass, breaker.consecutive), { cause: err })
    }
  }
  const delay = Math.max(
    deps.transientRetryDelayMs(loop.retryState.attempt),
    errorClass === 'rate_limited' && err instanceof Upstream429RetryError
      ? Math.max(0, err.hint.retryNotBeforeMs - Date.now())
      : 0,
  )
  log.warn('transient error, retrying', {
    sessionKey: session.sessionKey, attempt: loop.retryState.attempt + 1,
    maxRetries: loop.retryState.max, delayS: Math.round(delay / 1000),
    error: msg, ...(traceId ? { traceId } : {}),
  })
  args.emitRetryStatus('TRANSIENT_RETRY', delay)
  // Remote eligibility requires zero execution: there is nothing to continue.
  if (!session.runner.executionBackend) loop.retryInput = TRANSIENT_RETRY_INPUT
  await waitRetryDelayOrCancel(cancelCtx, delay, args.clearRetryStatus)
  loop.attemptOrdinal += 1
  return 'continue'
}

async function handleRetryLoopError(args: {
  err: unknown
  loop: RetryLoopState
  session: AgentSession
  onEvent: (e: SessionStreamEvent) => void
  traceId?: string
  cancelCtx: RetryLoopCancelContext
  attemptOutcome: AttemptTerminalOutcome
  contextOverflowRetryInputs: string[]
  deps: TurnRetryLoopDeps
  canRetry: () => boolean
  emitRetryStatus: (code: string, delayMs?: number) => boolean
  clearRetryStatus: () => void
}): Promise<'continue' | 'return'> {
  const { err, loop, session, onEvent, cancelCtx, attemptOutcome, deps } = args
  await settleAttemptCatchOrCancel(cancelCtx, attemptOutcome)
  if (nativeRuns.has(session.sessionKey, cancelCtx.turnKey)) throw err
  const msg = err instanceof Error ? err.message : String(err)
  const isExplicitRemoteOverflow = deps.isExplicitRemoteOverflowError(err)
  const remote = Boolean(session.runner.executionBackend)
  if (remote && (attemptOutcome.terminalPersisted || remoteHasProgress(loop, session, cancelCtx.turnKey))) throw err
  if (isExplicitRemoteOverflow && !loop.overflowAutoCompactAttempted && loop.retryAssistantSegments.length === 0) {
    loop.overflowAutoCompactAttempted = true
    const recovered = await deps.tryUniversalOverflowAutoCompact(session, loop.retryInput, onEvent)
    await abortRetryLoopIfCancelled(cancelCtx)
    if (recovered) {
      loop.retryInput = recovered
      loop.attemptOrdinal += 1
      return 'continue'
    }
    if (session.runner.executionBackend) throw err
  }
  if (/AUTH_ERROR/i.test(msg)) throw err
  const errorClass = deps.classifyRunError(msg).code
  if (remote) {
    if (isExplicitRemoteOverflow || !args.canRetry() || masterOwnsM4Recovery(session)) throw err
    if (/^PHANTOM_TURN(?:$|:)/.test(msg)) {
      if (loop.phantomRetryUsed) throw err
      const retry = await tryHandleImmediateRecoveryError({ ...args, msg, errorClass })
      if (!retry) throw err
      return retry
    }
    const preAdmission = err instanceof Error && 'preAdmissionRejected' in err && err.preAdmissionRejected === true
    const transient = remoteTransientClass(errorClass, msg, preAdmission)
    if (!transient) throw err
    return handleTransientBackoffRetry({ ...args, msg, errorClass: transient })
  }
  if (errorClass === 'model_config_changed_retry_turn') {
    triggerLocalCatalogRefreshOnConfigChanged('session_turn_throw')
  }
  const immediate = await tryHandleImmediateRecoveryError({ ...args, msg, errorClass })
  if (immediate !== null) return immediate
  return handleTransientBackoffRetry({ ...args, msg, errorClass })
}

function createRetryLoopState(
  session: AgentSession,
  userTextOrBlocks: TurnUserInput,
  clientMessageId?: string,
  automaticRetryState?: AutomaticRetryState,
): RetryLoopState {
  return {
    retryState: automaticRetryState ?? {
      rootClientMessageId: clientMessageId ?? session.sessionKey,
      attempt: 0,
      max: AUTOMATIC_TURN_RETRY_LIMIT,
    },
    remoteProgress: false,
    phantomRetryUsed: false,
    retryInput: userTextOrBlocks,
    contextOverflowRetryIndex: 0,
    attemptOrdinal: 0,
    overflowAutoCompactAttempted: false,
    retryRuntimeEvents: [],
    retryAssistantSegments: [],
    retryThinkingSegments: [],
    retryTools: [],
    retryStructuredBlocks: [],
  }
}

function createRetryStatusEmitter(
  session: AgentSession,
  loop: RetryLoopState,
  onEvent: (e: SessionStreamEvent) => void,
  canRetry: () => boolean,
): (code: string, delayMs?: number) => boolean {
  return (code: string, delayMs = 0): boolean => {
    if (!canRetry()) return false
    loop.retryState.attempt += 1
    loop.retryRuntimeEvents.push({
      ordinal: takeDurableEventOrdinal(session),
      observedAt: Date.now(),
      source: 'gateway',
      payload: {
        type: 'retry_status',
        code,
        rootClientMessageId: loop.retryState.rootClientMessageId,
        attempt: loop.retryState.attempt,
        max: AUTOMATIC_TURN_RETRY_MAX,
      },
    })
    onEvent({
      kind: 'turn_status',
      status: {
        status: 'retrying',
        retry: { attempt: loop.retryState.attempt, max: loop.retryState.max, delayMs, retryAt: Date.now() + delayMs },
      },
    })
    return true
  }
}

export async function executeTurnWithRetryLoop(args: {
  deps: TurnRetryLoopDeps
  session: AgentSession
  userTextOrBlocks: TurnUserInput
  onEvent: (e: SessionStreamEvent) => void
  requestId?: string
  traceId?: string
  collabAgentPolicy?: CollabAgentPolicy
  modelAuthority?: TurnModelAuthority
  clientMessageId?: string
  dispatchContext?: AgentSession['_currentDispatch']
  queueLifecycle?: TurnQueueLifecycle
  logicalTurnSignal?: AbortSignal
  contextOverflowRetryInputs: string[]
  automaticRetryState?: AutomaticRetryState
  modelSwitchTransition?: AgentSession['_modelSwitchTransition']
  grokExecutionDescriptor?: GrokExecutionDescriptor
  onZeroSubmitCancelled?: () => void
}): Promise<void> {
  const { deps, session, onEvent, requestId, traceId, logicalTurnSignal } = args
  // Re-entrant delivery after a crash must not start a second executor.
  // Only use stable request identity, never text similarity.
  const prior = nativeRuns.recover(session.sessionKey, args.clientMessageId)
  if (prior) {
    throw new Error(prior.pending
      ? 'NATIVE_DELEGATION_UNCONFIRMED: 本次请求已发起原生子任务，结果待确认，未重复执行。'
      : 'NATIVE_DELEGATION_REPLAY: 本次请求已有原生子任务记录，请查看原回合。')
  }
  const policy = args.dispatchContext && !args.modelSwitchTransition && !args.queueLifecycle?.queueTurn &&
    !args.automaticRetryState?.attempt ? args.collabAgentPolicy : undefined
  const reserved = await reserveWithIdleDrain(session, policy, logicalTurnSignal, traceId, () =>
    reserveLogicalTurn({
      session, userTextOrBlocks: args.userTextOrBlocks, requestId, traceId,
      dispatchContext: args.dispatchContext, queueLifecycle: args.queueLifecycle, deps,
      alreadyCancelled: logicalTurnSignal?.aborted === true,
      onZeroSubmitCancelled: args.onZeroSubmitCancelled,
    }),
  )
  if (!reserved) return
  const loop = createRetryLoopState(session, args.userTextOrBlocks, args.clientMessageId, args.automaticRetryState)
  const isCc5NativeBackend = session.runner.executionBackend?.kind === 'cc5-interactive-v1'
  const canRetry = (): boolean =>
    loop.retryState.attempt < Math.min(loop.retryState.max, AUTOMATIC_TURN_RETRY_LIMIT) &&
    !isCc5NativeBackend &&
    (!session.runner.executionBackend || !masterOwnsM4Recovery(session))
  const forwardAttemptEvent = (event: SessionStreamEvent): void => {
    // A refused call can still emit a zero-token usage envelope.
    if (event.kind === 'usage') {
      if (Object.values(event.usage).some(value => typeof value === 'number' && value !== 0)) {
        loop.remoteProgress = true
      }
    } else if (event.kind !== 'turn_status' && event.kind !== 'context_pressure') {
      loop.remoteProgress = true
    }
    onEvent(event)
  }
  const emitRetryStatus = createRetryStatusEmitter(session, loop, onEvent, canRetry)
  const clearRetryStatus = (): void => onEvent({ kind: 'turn_status', status: null })
  const cancelCtx: RetryLoopCancelContext = {
    host: deps.cancelHost, deps: deps.cancelDeps, session, logicalTurnSignal,
    clientMessageId: args.clientMessageId, turnIndex: reserved.projectedTurnIndex, turnKey: reserved.turnKey,
    onEvent, requestId, traceId, modelSwitchTransition: args.modelSwitchTransition,
    retryRuntimeEvents: loop.retryRuntimeEvents, retryAssistantSegments: loop.retryAssistantSegments,
    retryThinkingSegments: loop.retryThinkingSegments, retryTools: loop.retryTools,
    retryStructuredBlocks: loop.retryStructuredBlocks,
    persistsToMasterSink: !session._turnInternalCompact && MASTER_SINK_PERSIST_CHANNELS.has(session.channel),
    onZeroSubmitCancelled: args.onZeroSubmitCancelled,
  }
  try {
    await runDriver(turnRuntime()?.pinnedDriver() ?? engineDriver, {
      async plan() {
        // Only numeric budgets cross the generation boundary. A plan can
        // narrow recovery but cannot authorize a retry, dispatch or write.
        const [transient, phantom] = await planned([2, Number.isSafeInteger(loop.retryState.attempt) ? Math.max(0, loop.retryState.attempt) : 0,
          Number.isSafeInteger(loop.retryState.max) ? Math.max(0, Math.min(loop.retryState.max, AUTOMATIC_TURN_RETRY_LIMIT)) : AUTOMATIC_TURN_RETRY_LIMIT, Number(!canRetry()),
          Number(masterOwnsM4Recovery(session)), Number(loop.phantomRetryUsed)])
        return { transient: transient === 1, phantom: phantom === 1 }
      },
      async execute({ transient, phantom }) {
        const media = checkTaskMedia(session, loop.retryInput, args.modelAuthority)
        if (media) await media
        // Check the durable Stop fence *after* all worker I/O.
        await abortRetryLoopIfCancelled(cancelCtx, {
          checkPreStartFence: loop.attemptOrdinal === 0,
          zeroSubmit: loop.attemptOrdinal === 0,
        })
        const attemptOutcome: AttemptTerminalOutcome = { terminalPersisted: false }
        try {
          await deps.runOneTurn({
            session, retryInput: loop.retryInput, requestId, traceId,
            onEvent: session.runner.executionBackend ? forwardAttemptEvent : onEvent,
            collabAgentPolicy: args.collabAgentPolicy, assistantMessageId: reserved.assistantMessageId,
            thinkingMessageId: reserved.thinkingMessageId, toolMessageIdFactory: reserved.toolMessageIdFactory,
            turnKey: reserved.turnKey, clientMessageId: args.clientMessageId, modelAuthority: args.modelAuthority,
            retryRuntimeEvents: loop.retryRuntimeEvents, retryAssistantSegments: loop.retryAssistantSegments,
            retryThinkingSegments: loop.retryThinkingSegments, retryTools: loop.retryTools,
            retryStructuredBlocks: loop.retryStructuredBlocks, queueTurn: args.queueLifecycle?.queueTurn === true,
            retryPhantomErrors: phantom && !masterOwnsM4Recovery(session) && !loop.phantomRetryUsed && canRetry(),
            retryTransientErrors: transient && canRetry(),
            attemptOrdinal: loop.attemptOrdinal, retryState: loop.retryState,
            modelSwitchTransition: args.modelSwitchTransition, grokExecutionDescriptor: args.grokExecutionDescriptor,
            attemptOutcome,
          })
          return 'return'
        } catch (err: unknown) {
          return handleRetryLoopError({
            err, loop, session, onEvent, traceId, cancelCtx, attemptOutcome,
            contextOverflowRetryInputs: args.contextOverflowRetryInputs,
            deps, canRetry, emitRetryStatus, clearRetryStatus,
          })
        }
      },
    })
  } catch (err: unknown) {
    if (err instanceof LogicalTurnCancellationSettledError) return
    throw err
  } finally {
    nativeRuns.finish(session.sessionKey, reserved.turnKey)
    if (reserved.memoryTrackingPromise) await reserved.memoryTrackingPromise
  }
}
