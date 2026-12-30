/**
 * Submit-path liveness watchdog, idle-timeout settlement, checkpoint ack,
 * and post-turn cleanup helpers.
 */
import { paths } from '@openclaude/storage'
import type { SessionStreamEvent } from '../engine/engineEvents.js'
import { IDLE_CHECK_INTERVAL_MS } from '../engine/engineIdleTimeouts.js'
import { notifyAuthorityCheckpointAck, type SessionAuthorityRuntimePort } from '../sessionAuthorityHook.js'
import {
  ackPendingCheckpointIfTurnSucceeded,
  resetUnackedCheckpointSessionFlags,
  type PersistedCheckpointRecord,
} from '../sessionCheckpointStore.js'
import { log } from '../sessionManagerLog.js'
import type { AgentSession } from '../sessionTypes.js'
import { shouldTripIdleWatchdog } from './sessionUtils.js'
import { readTurnWait } from './turnWait.js'
import type { SubmitOpts } from './types.js'
import { TurnIdleTimeoutError } from './turnIdleTimeoutError.js'

export { TurnIdleTimeoutError }

export const IDLE_TIMEOUT_DRAIN_GRACE_MS = 10_000
export const IDLE_TIMEOUT_SHUTDOWN_GRACE_MS = 5_000

const HEADLESS_NO_PERMISSION_CHANNELS = new Set(['cron', 'delegate', 'auto-dream'])

export function isHeadlessNoPermissionChannel(channel: string | undefined): boolean {
  return typeof channel === 'string' && HEADLESS_NO_PERMISSION_CHANNELS.has(channel)
}

/**
 * Headless channels (`cron`, `delegate`, `auto-dream`) have no interactive user
 * surface to answer engine `permission_request` prompts. Without an immediate
 * deny response, `ccbAdapter`/`codexAdapter` holds `waitingForUserInput = true`,
 * suppressing the liveness watchdog and pinning both the CLI subprocess and the
 * shared `memory-barrier.lock` indefinitely.
 */
export function wrapOnEventForHeadlessPermissionAutoDeny(args: {
  session: Pick<AgentSession, 'channel' | 'sessionKey' | 'runner'>
  onEvent: (e: SessionStreamEvent) => void
}): (e: SessionStreamEvent) => void {
  if (!isHeadlessNoPermissionChannel(args.session.channel)) return args.onEvent
  return (e: SessionStreamEvent) => {
    if (e.kind === 'permission_request' && e.request.requestId) {
      const accepted =
        args.session.runner.sendPermissionResponse?.(e.request.requestId, {
          behavior: 'deny',
          message: `Permission prompts are not supported in headless ${args.session.channel} sessions`,
          toolUseID: e.request.toolUseId,
        }) ?? false
      log.warn('auto-denied permission_request on headless channel', {
        sessionKey: args.session.sessionKey,
        channel: args.session.channel,
        requestId: e.request.requestId,
        toolName: e.request.toolName,
        accepted,
      })
    }
    args.onEvent(e)
  }
}

export function createTurnLivenessWatchdog(args: {
  session: AgentSession
  logicalTurnAbort: AbortController
  pickIdleTimeoutMs: (
    status: AgentSession['currentTurnStatus'],
    pendingToolCalls: number,
    providerTag?: string,
    model?: string,
  ) => number
}): { promise: Promise<never>; stop: () => void } {
  let livenessTimer: NodeJS.Timeout | null = null
  const promise = new Promise<never>((_, reject) => {
    livenessTimer = setInterval(() => {
      // Silence during a bounded native wait is intentional. If wake-up is
      // lost, the normal watchdog still runs from the promised wake time.
      const { runner } = args.session
      const ownedClock = runner.idleWatchdogActivityAt
      const activity = ownedClock ?? runner.lastActivityAt
      const now = Date.now()
      const wait = readTurnWait(args.session, now)
      const idleMs = now - Math.max(activity, wait.restingUntil ?? 0)
      const threshold = args.pickIdleTimeoutMs(
        args.session.currentTurnStatus,
        // A native sleep has its own wake grace, not another tool window.
        // Likewise a bounded file stall clock must not take the relaxed tier.
        ownedClock !== undefined || wait.restingUntil !== undefined ? 0 : runner.pendingToolCalls,
        args.session.providerTag,
        args.session.model,
      )
      if (
        shouldTripIdleWatchdog({
          ...wait,
          idleMs,
          thresholdMs: threshold,
        })
      ) {
        const error = new TurnIdleTimeoutError(
          `idle timeout (${Math.round(idleMs / 1000)}s no output)`,
        )
        args.logicalTurnAbort.abort(error)
        reject(error)
      }
    }, IDLE_CHECK_INTERVAL_MS)
  })
  return {
    promise,
    stop: () => {
      if (livenessTimer) {
        clearInterval(livenessTimer)
        livenessTimer = null
      }
    },
  }
}

export function isTurnIdleTimeoutError(err: unknown): err is Error {
  if (err instanceof TurnIdleTimeoutError) return true
  return (
    err instanceof Error &&
    (err as Error & { code?: unknown }).code === 'TURN_IDLE_TIMEOUT'
  )
}

async function raceTurnSettlement(
  turnRun: Promise<void>,
  timeoutMs: number,
): Promise<{ settled: true; err?: unknown } | { settled: false }> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      turnRun.then(
        () => ({ settled: true as const }),
        (runErr: unknown) => ({ settled: true as const, err: runErr }),
      ),
      new Promise<{ settled: false }>((resolve) => {
        timer = setTimeout(() => resolve({ settled: false }), Math.max(1, timeoutMs))
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function handleTurnIdleTimeoutError(args: {
  err: Error
  session: AgentSession
  traceId: string | undefined
  logicalTurnAbort: AbortController
  logicalTurnRun: Promise<void> | null
  onEvent: (e: SessionStreamEvent) => void
  trackPersistence: (p: Promise<unknown>) => void
  onDetachedStuckSession?: (session: AgentSession) => void
  drainGraceMs?: number
  shutdownGraceMs?: number
}): Promise<void> {
  const { err, session, traceId, logicalTurnAbort, logicalTurnRun, onEvent, trackPersistence } = args
  const drainGraceMs = args.drainGraceMs ?? IDLE_TIMEOUT_DRAIN_GRACE_MS
  const shutdownGraceMs = args.shutdownGraceMs ?? IDLE_TIMEOUT_SHUTDOWN_GRACE_MS
  const persistTimedOutTurn = session._persistActiveTurn
  try {
    session.runner.interrupt()
  } catch (interruptErr) {
    log.debug('runner interrupt on idle timeout failed', {
      sessionKey: session.sessionKey,
      err: String(interruptErr),
    })
  }
  const m = /\((\d+)s/.exec(String(err.message))
  const minutes = m ? Math.round(Number(m[1]) / 60) : null
  const detail = minutes ? `约 ${minutes} 分钟无输出` : '长时间无输出'
  const reason = `任务${detail}，已中断。本轮已自动免单，积分将原路退回；请重试。`
  if (persistTimedOutTurn) {
    const persistence = persistTimedOutTurn(
      'interrupted',
      reason,
      'LIVENESS_TIMEOUT',
      'idle_timeout',
    )
    trackPersistence(persistence)
    await persistence
  } else {
    onEvent({ kind: 'error', error: reason })
  }
  if (logicalTurnRun) {
    let outcome = await raceTurnSettlement(logicalTurnRun, drainGraceMs)
    if (!outcome.settled) {
      log.warn('idle timeout drain grace expired; escalating to runner.shutdown()', {
        sessionKey: session.sessionKey,
        drainGraceMs,
        ...(traceId ? { traceId } : {}),
      })
      await Promise.resolve(session.runner.shutdown?.()).catch((shutdownErr) => {
        log.warn('runner shutdown escalation on idle timeout failed', {
          sessionKey: session.sessionKey,
          err: String(shutdownErr),
        })
      })
      outcome = await raceTurnSettlement(logicalTurnRun, shutdownGraceMs)
    }
    if (!outcome.settled) {
      logicalTurnRun.catch(() => {})
      session._replacing = true
      try {
        args.onDetachedStuckSession?.(session)
      } catch (detachErr) {
        log.warn('detaching stuck session from registry failed', {
          sessionKey: session.sessionKey,
          err: String(detachErr),
        })
      }
      log.error('idle timeout shutdown grace expired; detaching stuck turn to release locks', {
        sessionKey: session.sessionKey,
        shutdownGraceMs,
        ...(traceId ? { traceId } : {}),
      })
    } else if ('err' in outcome && outcome.err !== logicalTurnAbort.signal.reason) {
      throw outcome.err
    }
  }
  log.error(
    'idle timeout, interrupted',
    { sessionKey: session.sessionKey, ...(traceId ? { traceId } : {}) },
    err,
  )
}

export function ackTurnCheckpointOnSuccess(args: {
  session: AgentSession
  activeCkptGen: string | undefined
  opts: SubmitOpts | undefined
  requestId: string | undefined
  authorityStateRuntime: SessionAuthorityRuntimePort | undefined
}): boolean {
  const { session, activeCkptGen, opts, requestId, authorityStateRuntime } = args
  if (!activeCkptGen) return false
  const ckptTurnKey =
    opts?.dispatchContext?.dispatchId ??
    opts?.replayLifecycle?.clientMessageId ??
    requestId ??
    'turn-ack'
  const acked = ackPendingCheckpointIfTurnSucceeded(session, activeCkptGen, undefined, () =>
    authorityStateRuntime?.persistPendingCheckpointAckIntent?.(
      session.sessionKey,
      activeCkptGen,
      ckptTurnKey,
    ),
  )
  if (!acked) return false
  notifyAuthorityCheckpointAck({
    authorityRuntime: authorityStateRuntime,
    sessionKey: session.sessionKey,
    checkpointGeneration: activeCkptGen,
    turnKey: ckptTurnKey,
  })
  return true
}

export interface SubmitCleanupDeps {
  clearRunnerPromptPrivacy: (runner: AgentSession['runner']) => void
  getTurnActiveCheckpointGeneration: (session: AgentSession) => string | undefined
  clearTurnOverflowContext: (session: AgentSession) => void
  finalizeEfficiencyTurn: (session: AgentSession) => Promise<void>
  boxTurnMayIdle: (input: { model?: string; contextOwner?: string }) => boolean
  writeIdleCandidate: (
    dir: string,
    candidate: { v: 1; sessionKey: string; sessionId: string; turnKey: string; createdAt: number },
  ) => void
  currentIdleSource: (dir: string, sessionKey: string) => unknown
  isIdleCompactRejected: (err: unknown) => boolean
  releasePromptQueueSession: (session: AgentSession) => void
  scheduleIdleDrain: (session: AgentSession) => void
}

export async function runSubmitPreBarrierCleanup(args: {
  session: AgentSession
  closeIdleWait: (() => void) | undefined
  closeHelpLogical: (() => void) | undefined
  consumingModelSwitch: boolean
  transition: AgentSession['_modelSwitchTransition']
  checkpointAcked: boolean
  pendingCheckpoint: PersistedCheckpointRecord | null
  deps: SubmitCleanupDeps
}): Promise<void> {
  const { session, deps } = args
  args.closeIdleWait?.()
  if (!session._idleWaiters?.size && !session._idleInternalTurns) session._idleDeadline = undefined
  args.closeHelpLogical?.()
  deps.clearRunnerPromptPrivacy(session.runner)
  if (
    args.consumingModelSwitch &&
    args.transition &&
    session._modelSwitchTransition === args.transition &&
    args.transition.state === 'consuming'
  ) {
    args.transition.state = 'prepared'
    args.transition.summaryInjected = false
  }
  const unackedCkptGen = !args.checkpointAcked
    ? (deps.getTurnActiveCheckpointGeneration(session) ?? args.pendingCheckpoint?.generation)
    : undefined
  if (unackedCkptGen) resetUnackedCheckpointSessionFlags(session, unackedCkptGen)
  deps.clearTurnOverflowContext(session)
  await deps.finalizeEfficiencyTurn(session).catch((err) => {
    log.debug('efficiency guard finalize failed', {
      sessionKey: session.sessionKey,
      err: String(err),
    })
  })
}

function recordPostTurnIdleCandidate(args: {
  session: AgentSession
  unhandledTurnError: unknown
  modelSwitchInternal: string | undefined
  deps: SubmitCleanupDeps
}): boolean {
  const { session, unhandledTurnError, modelSwitchInternal, deps } = args
  const idleSessionId = session.runner.nativeSessionId ?? undefined
  const idleTurnKey = session._currentTurnKey
  if (unhandledTurnError !== undefined || !idleSessionId || !idleTurnKey || modelSwitchInternal !== undefined) {
    return false
  }
  try {
    if (
      !session.runner.executionBackend &&
      deps.boxTurnMayIdle({ model: session.model, contextOwner: session._boxContextOwner })
    ) {
      deps.writeIdleCandidate(paths.home, {
        v: 1,
        sessionKey: session.sessionKey,
        sessionId: idleSessionId,
        turnKey: idleTurnKey,
        createdAt: Date.now(),
      })
    }
    return deps.currentIdleSource(paths.home, session.sessionKey) !== undefined
  } catch (idleErr) {
    if (!deps.isIdleCompactRejected(idleErr)) {
      log.warn('idle compact failed closed', { sessionKey: session.sessionKey }, idleErr)
    }
    return false
  }
}

export function finalizeSubmitReplayAndState(args: {
  session: AgentSession
  opts: SubmitOpts | undefined
  replayLifecycleStarted: boolean
  unhandledTurnError: unknown
  logicalTurnAbort: AbortController
  queueTurn: boolean
  deps: SubmitCleanupDeps
}): boolean {
  const { session, opts, replayLifecycleStarted, unhandledTurnError, logicalTurnAbort, queueTurn, deps } = args
  try {
    if (replayLifecycleStarted) {
      try {
        opts?.replayLifecycle?.onBeforeRelease(unhandledTurnError)
      } catch (err) {
        log.warn('active-turn replay before-release hook failed', { sessionKey: session.sessionKey }, err)
      }
    }
  } finally {
    if (replayLifecycleStarted) {
      try {
        opts?.replayLifecycle?.onEnd()
      } catch (err) {
        log.warn('active-turn replay end hook failed', { sessionKey: session.sessionKey }, err)
      }
    }
  }
  if (
    opts?.replayLifecycle &&
    session._runningClientMessageId === opts.replayLifecycle.clientMessageId
  ) {
    session._runningClientMessageId = undefined
  }
  if (session._externalTurnAbort === logicalTurnAbort) {
    session._externalTurnAbort = undefined
  }
  const idleFollowUp = recordPostTurnIdleCandidate({
    session,
    unhandledTurnError,
    modelSwitchInternal: opts?.modelSwitchInternal,
    deps,
  })
  session._activeTurnCount = Math.max(0, (session._activeTurnCount ?? 0) - 1)
  session._currentTurnKey = undefined
  session._currentTurnIndex = undefined
  session._currentDispatch = undefined
  session._turnCreditBudgetFen = undefined
  session._turnReadOnly = undefined
  session._turnPermissionMode = undefined
  session._turnInternalCompact = undefined
  session._turnServiceTier = undefined
  session._antigravitySwarmCompaction = undefined
  if (queueTurn) {
    try {
      deps.releasePromptQueueSession(session)
    } catch (err) {
      log.warn('prompt queue release failed', { sessionKey: session.sessionKey }, err)
    }
  }
  return idleFollowUp
}
