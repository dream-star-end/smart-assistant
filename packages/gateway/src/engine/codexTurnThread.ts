/**
 * Owns the process/thread boundary: bind the queued request to one workspace,
 * claim or resume its thread and refresh delegation for that process. A
 * usage-limit replacement must reattach and transfer the refresh handle here.
 * Attempt dispatch, terminal emission and runner ownership stay outside.
 */
import { AUTOMATIC_TURN_RETRY_LIMIT, type ServiceTier } from '@openclaude/protocol'
import { isCodexUsageLimitError } from '../contracts/engineCodexError.js'
import type { RepoSnapshot } from '../sessionRepoWorkspace.js'
import { isRegisteredAssistantOrchestrator } from './assistantOrchestratorHook.js'
import { buildCodexThreadPolicyParams } from './codexAdvisorReadOnly.js'
import { isMissingRolloutError, log, type JsonRpcCallError } from './codexAppServerProtocol.js'
import { managedProcessFor } from './codexManagedTurn.js'
import { assertPersistentContext } from './codexPersistentTurn.js'
import type { CodexTurnExecutionHost } from './codexTurnExecution.js'
import type { CodexTurnProgram } from './codexTurnProgram.js'
import { isPersistentTurn, isUltraTurn, type AutomaticRetryState, type CollabAgentPolicy } from './engineAdapter.js'
import { allowsLocalUltraNativeMultiAgent } from './nativeAdmission.js'

const spawnedAssistantOrchestratorByHost = new WeakMap<CodexTurnExecutionHost, boolean>()

export async function startNewThread(
  this: CodexTurnExecutionHost,
  effectiveCwd: string,
  preheatGeneration?: number,
): Promise<void> {
  const res = (await this.sendRequest(
    'thread/start',
    this.opts.remote
      ? this.remoteInstructions !== null
        ? { baseInstructions: this.remoteInstructions }
        : {}
      : buildCodexThreadPolicyParams(
          effectiveCwd,
          this.opts.model,
          this.advisorReadOnly,
          this.advisorReadOnlyConfig,
          this.opts.hermeticNoTools,
          isRegisteredAssistantOrchestrator(this.opts.sessionKey),
        ),
  )) as { thread?: { id?: string } } | undefined
  const tid = res?.thread?.id
  if (typeof tid !== 'string' || !tid) {
    throw new Error('thread/start did not return thread.id')
  }
  if (preheatGeneration !== undefined && preheatGeneration !== this._preheatGeneration) {
    throw new Error('CODEX_PREHEAT_STALE')
  }
  this.threadId = tid
  this.priorTurnTotal = null
  this.activeTurnTotal = null
  this.currentTurnUsage = null
  this.resetCallUsageAttribution()
  this.syncedPlatformGoalSignature = null
  this.syncedPlatformGoal = null
  if (preheatGeneration === undefined) this.emit('session_id', tid)
  else this._unannouncedPreheatThread = true
}

export const CODEX_DELEGATE_CONTEXT_REFRESH_INTERVAL_MS = 4 * 60 * 60_000
let delegateRefreshIntervalOverrideMs: number | null = null
export function _setCodexDelegateContextRefreshMsForTests(ms: number | null): void { delegateRefreshIntervalOverrideMs = ms }
type DelegateRefreshHost = { refreshDelegateContext: (traceId?: string, isActive?: () => boolean) => unknown }

async function runPeriodicDelegateRefresh(host: DelegateRefreshHost, turnTraceId: string | undefined, isActive: () => boolean): Promise<void> {
  if (!isActive()) return
  try { await host.refreshDelegateContext(turnTraceId, isActive) } catch (err) { log.warn('codex delegate-context refresh failed', { traceId: turnTraceId, err: String(err) }) }
}

export async function startTurnDelegateContextRefresh(host: DelegateRefreshHost, turnTraceId: string | undefined): Promise<() => Promise<void>> {
  let active = true
  const isActive = () => active
  await host.refreshDelegateContext(turnTraceId, isActive)
  let inFlight: Promise<void> = Promise.resolve()
  const timer = setInterval(() => { inFlight = inFlight.then(() => runPeriodicDelegateRefresh(host, turnTraceId, isActive)) }, delegateRefreshIntervalOverrideMs ?? CODEX_DELEGATE_CONTEXT_REFRESH_INTERVAL_MS)
  timer.unref()
  return async () => { active = false; clearInterval(timer); await inFlight }
}

function createFirstDeltaObserver(
  host: Pick<CodexTurnExecutionHost, 'threadId'>,
  turnTraceId: string | undefined,
  timingStartedAt: number,
): (message: { session_id?: unknown; event?: { delta?: { type?: string; text?: string; thinking?: string } } }) => void {
  const seenDeltas = new Set<string>()
  return (message) => {
    const delta = message?.event?.delta
    const stage =
      delta?.type === 'text_delta' && delta.text?.length
        ? 'first_text_delta'
        : delta?.type === 'thinking_delta' && delta.thinking?.length
          ? 'first_reasoning_delta'
          : null
    if (!stage || seenDeltas.has(stage) || message.session_id !== host.threadId) return
    seenDeltas.add(stage)
    log.info('codex_turn_timing', {
      traceId: turnTraceId, threadId: host.threadId, stage, elapsedMs: performance.now() - timingStartedAt,
    })
  }
}

// The runner consumes notifications, not the historical UI transcript. Keep
// native context in Codex and avoid serializing/decoding it on every reattach.
// The remote driver has its own RPC contract and version lifecycle.
function resumeThread(
  host: CodexTurnExecutionHost,
  threadId: string,
  cwd: string,
  assistantOrchestrator = false,
) {
  const instructions = host.cachedOverrides?.instructionsContent
  return host.sendRequest('thread/resume', host.opts.remote
    ? host.remoteResumeParams(threadId)
    : {
        ...(instructions !== undefined ? { baseInstructions: instructions } : {}),
        threadId,
        excludeTurns: true,
        ...buildCodexThreadPolicyParams(
          cwd,
          host.opts.model,
          host.advisorReadOnly,
          host.advisorReadOnlyConfig,
          host.opts.hermeticNoTools,
          assistantOrchestrator,
        ),
      })
}

async function ensureThreadAttached(
  host: CodexTurnExecutionHost,
  effectiveCwd: string,
  assistantOrchestrator: boolean,
): Promise<void> {
  if (host.attached) return
  if (!host.threadId) {
    await host._startNewThread(effectiveCwd)
    host.attached = true
    return
  }
  try {
    await resumeThread(host, host.threadId, effectiveCwd, assistantOrchestrator)
  } catch (err) {
    if (!isMissingRolloutError(err)) throw err
    const staleThreadId = host.threadId
    const fallback = staleThreadId
      ? host.opts.resolveResumeFallback?.(staleThreadId)
      : undefined
    if (fallback && fallback !== staleThreadId) {
      log.warn('codex thread/resume missing rollout — resuming prior durable thread', {
        sessionKey: host.opts.sessionKey,
        staleThreadId,
        fallbackThreadId: fallback,
      })
      host.threadId = fallback
      host.priorTurnTotal = null
      host.activeTurnTotal = null
      host.currentTurnUsage = null
      host.resetCallUsageAttribution()
      host.syncedPlatformGoalSignature = null
      host.syncedPlatformGoal = null
      try {
        await resumeThread(host, fallback, effectiveCwd, assistantOrchestrator)
        host.emit('session_id', fallback)
        host.attached = true
        return
      } catch (err2) {
        if (!isMissingRolloutError(err2)) throw err2
        log.warn('codex fallback thread also missing rollout — restarting fresh', {
          sessionKey: host.opts.sessionKey,
          fallbackThreadId: fallback,
        })
        host.threadId = null
        await host._startNewThread(effectiveCwd)
      }
    } else {
      log.warn('codex thread/resume missing rollout — restarting fresh', {
        sessionKey: host.opts.sessionKey,
        staleThreadId,
        rpcMessage: (err as JsonRpcCallError).rpcMessage,
      })
      host.threadId = null
      await host._startNewThread(effectiveCwd)
    }
  }
  host.attached = true
}

function isEligibleForUsageLimitAuthRetry(
  host: CodexTurnExecutionHost,
  errMsg: string,
  codexErrorInfo: unknown,
  authSwitchRetried: boolean,
): boolean {
  if (authSwitchRetried) return false
  if (host.opts.remote) return false
  if (host.spawnedAuthFingerprint === null) return false
  if (!isCodexUsageLimitError(errMsg, codexErrorInfo)) return false
  if (host.currentAssistantBuf.length > 0 || host.emittedToolUseIds.size > 0) return false
  if (host.attemptHadObservableOutput || host.attemptHadToolOrPermission) return false
  if (host.attemptEmittedTerminal || host.pendingUserInputs.size > 0) return false
  if (host.pendingStartInterrupt || host.turnInterrupted || host.shuttingDown) return false
  return true
}

async function waitForCodexAuthRotation(
  host: CodexTurnExecutionHost,
  previousFingerprint: string,
): Promise<'rotated' | 'timeout' | 'user-stop' | 'aborted'> {
  const pollMs = Math.max(1, host.getAuthRotationPollIntervalMs())
  const windowMs = Math.max(0, host.getAuthRotationWaitWindowMs())
  const hasRotated = (): boolean => {
    const current = host.readCurrentAuthFingerprint()
    return current !== null && current !== previousFingerprint
  }
  if (hasRotated()) return 'rotated'
  if (windowMs === 0) return 'timeout'
  const deadline = Date.now() + windowMs
  const controller = new AbortController()
  host.pendingRetryAbort = controller
  host.retryBackoffProcGone = false
  try {
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const aborted = await host.abortableDelay(Math.min(pollMs, remaining), controller.signal)
      if (aborted) {
        if (controller.signal.reason === 'user-stop' && !host.retryBackoffProcGone) {
          return 'user-stop'
        }
        return 'aborted'
      }
      if (host.shuttingDown) return 'aborted'
      if (hasRotated()) return 'rotated'
    }
    return hasRotated() ? 'rotated' : 'timeout'
  } finally {
    if (host.pendingRetryAbort === controller) host.pendingRetryAbort = null
  }
}

export async function tryAuthRotationRetryOnUsageLimit(args: {
  host: CodexTurnExecutionHost
  turn: { status?: string; error?: { message?: string; codexErrorInfo?: unknown } } | undefined
  authSwitchRetried: boolean
  repoSnap: RepoSnapshot | null
  effectiveCwd: string
  collabAgentPolicy: CollabAgentPolicy | undefined
  assistantOrchestrator: boolean
  turnTraceId: string | undefined
  stopDelegateContextRefresh: () => Promise<void>
}): Promise<{
  attempted: boolean
  action: 'retry' | 'cancelled' | 'fallthrough'
  stopDelegateContextRefresh?: () => Promise<void>
}> {
  const { host, turn, authSwitchRetried } = args
  if (turn?.status !== 'failed') return { attempted: false, action: 'fallthrough' }
  const errMsg = turn?.error?.message ?? 'codex turn failed'
  const codexErrorInfo = turn?.error?.codexErrorInfo
  if (!isEligibleForUsageLimitAuthRetry(host, errMsg, codexErrorInfo, authSwitchRetried)) {
    return { attempted: false, action: 'fallthrough' }
  }
  const previousFp = host.spawnedAuthFingerprint!
  const outcome = await waitForCodexAuthRotation(host, previousFp)
  if (outcome === 'user-stop') return { attempted: true, action: 'cancelled' }
  if (outcome !== 'rotated') return { attempted: true, action: 'fallthrough' }

  log.info('codex usage limit hit; auth.json rotated, recycling proc and retrying once', {
    sessionKey: host.opts.sessionKey,
    traceId: args.turnTraceId,
    threadId: host.threadId,
  })
  host.clearRateLimitsForAuthRotation()
  await host.recycleProcKeepQueue('auth-file-changed-after-usage-limit')
  if (host.pendingStartInterrupt || host.turnInterrupted) {
    host.pendingStartInterrupt = false
    return { attempted: true, action: 'cancelled' }
  }
  host.activeTurnAuthRotated = true
  host.currentCollabAgentPolicy = args.collabAgentPolicy
  await host.ensureSpawned(args.repoSnap, args.effectiveCwd)
  host.currentCollabAgentPolicy = args.collabAgentPolicy
  spawnedAssistantOrchestratorByHost.set(host, args.assistantOrchestrator)
  await args.stopDelegateContextRefresh()
  const nextStop = await startTurnDelegateContextRefresh(host, args.turnTraceId)
  try {
    await ensureThreadAttached(host, args.effectiveCwd, args.assistantOrchestrator)
    await host.syncPlatformGoal()
  } catch (err) {
    await nextStop()
    throw err
  }
  host.nativeContext.beginTurn()
  return { attempted: true, action: 'retry', stopDelegateContextRefresh: nextStop }
}

// Capture before joining an in-flight preheat. Explicit null suppresses the
// runner trace; undefined inherits it.
export function captureTurnTiming(host: CodexTurnExecutionHost, traceId: string | null | undefined) {
  return {
    turnTraceId: traceId === null ? undefined : traceId ?? host.opts.traceId,
    startedAt: Date.now(),
    timingStartedAt: performance.now(),
  }
}

export interface TurnRequest extends ReturnType<typeof captureTurnTiming> {
  prompt: string
  requestId: string | undefined
  collabAgentPolicy: CollabAgentPolicy | undefined
  readOnly: boolean
  turnServiceTier: ServiceTier | null
  imageUrls: readonly string[]
  audioUrls: readonly string[]
  studio?: import('./codexStudioInput.js').StudioPin
  program: CodexTurnProgram
}

// These handles survive a failed attach, a rejected start and a replaced process.
// Never store them on the runner: a queued turn must not inherit its predecessor.
export interface TurnOwnership {
  stopDelegateContextRefresh: () => Promise<void>
  acceptedTurnId: string | null
  wantNativeMultiAgent: boolean
  ultraChildrenReconciled: boolean
}

export function initializeTurn(host: CodexTurnExecutionHost, request: TurnRequest, automaticRetryState?: AutomaticRetryState) {
  const { readOnly, turnTraceId, timingStartedAt, requestId, prompt, collabAgentPolicy } = request
  host.advisorReadOnly = readOnly
  host.activeRequestId = requestId
  host.forcedShutdownResultEmitted = false
  host.turnInterrupted = false
  host.activeTurnAuthRotated = false
  host.settleAllPendingUserInputs('next turn started')
  const repoSnap = host._currentRepoSnapshot()
  const effectiveCwd = host._applyRepoBindingFromSnapshot(repoSnap)
  log.info('codex app-server turn start', {
    traceId: turnTraceId,
    sessionKey: host.opts.sessionKey,
    resumed: host.threadId != null,
    pid: host.proc?.pid ?? null,
    reusedProc: Boolean(host.proc && host.initialized && !host.staleProcGeneration),
    promptChars: prompt.length,
    effectiveCwd,
    repoBound: host._boundRepoBinding != null,
  })
  host.currentCollabAgentPolicy = collabAgentPolicy

  const retryState = automaticRetryState ?? {
    rootClientMessageId: `local-${host.opts.sessionKey}`,
    attempt: 0,
    max: AUTOMATIC_TURN_RETRY_LIMIT,
  }
  const owner: TurnOwnership = {
    stopDelegateContextRefresh: async () => {},
    acceptedTurnId: null,
    wantNativeMultiAgent: false,
    ultraChildrenReconciled: false,
  }
  // Hermetic snapshot and cwd setup can throw before the execution try/finally.
  // Subscribe only after they succeed and before any engine work starts.
  const observeFirstDelta = createFirstDeltaObserver(host, turnTraceId, timingStartedAt)
  host.on('message', observeFirstDelta)
  return { observeFirstDelta, repoSnap, effectiveCwd, retryState, owner }
}

function processReplacementReason(
  host: CodexTurnExecutionHost,
  { readOnly }: TurnRequest,
  { repoSnap, effectiveCwd }: ReturnType<typeof initializeTurn>,
  assistantOrchestrator: boolean,
  managed: boolean,
  wantNativeMultiAgent: boolean,
) {
  const prevAssistantOrchestrator =
    host.cachedOverrides !== null
      ? Boolean(host.cachedOverrides.assistantOrchestrator)
      : spawnedAssistantOrchestratorByHost.get(host)
  if (!host.proc || host.proc.killed) return null
  if (host.spawnedAdvisorReadOnly !== null && host.spawnedAdvisorReadOnly !== readOnly) return 'read_only'
  if (!managed && host.spawnedNativeMultiAgent !== null && host.spawnedNativeMultiAgent !== wantNativeMultiAgent) {
    return 'native_policy'
  }
  if (prevAssistantOrchestrator !== undefined && prevAssistantOrchestrator !== assistantOrchestrator) return 'orchestrator'
  if (host.routeOrCatalogChanged()) return 'route_or_catalog'
  if (host._preheatedSignature !== null && host._preheatedSignature !== host.preheatSignature(repoSnap, effectiveCwd)) {
    return 'preheat_signature'
  }
  return null
}

export async function prepareTurn(
  host: CodexTurnExecutionHost,
  request: TurnRequest,
  setup: ReturnType<typeof initializeTurn>,
) {
  const { collabAgentPolicy, readOnly, turnServiceTier, turnTraceId, timingStartedAt } = request
  const { repoSnap, owner } = setup
  let { effectiveCwd } = setup
  const persistent = isPersistentTurn(host.currentCollabAgentPolicy)
  if (persistent) assertPersistentContext(host, turnServiceTier)
  const assistantOrchestrator = isRegisteredAssistantOrchestrator(host.opts.sessionKey)
  const managed = Boolean(managedProcessFor(host))
  const wantNativeMultiAgent = !managed && allowsLocalUltraNativeMultiAgent({
    model: host.opts.model,
    ultra: isUltraTurn(collabAgentPolicy),
    remote: Boolean(host.opts.remote),
    readOnly,
    hermeticNoTools: host.opts.hermeticNoTools,
    assistantOrchestrator,
    delegationDepth: host.opts.delegationDepth,
  })
  owner.wantNativeMultiAgent = wantNativeMultiAgent
  const replacementReason = processReplacementReason(host, request, setup, assistantOrchestrator, managed, wantNativeMultiAgent)
  let replacementMs: number | undefined
  if (replacementReason) {
    const startedAt = performance.now()
    const queuedTurns = host.queue
    host.queue = []
    try {
      await host.shutdown()
      replacementMs = performance.now() - startedAt
      effectiveCwd = host._applyRepoBindingFromSnapshot(repoSnap)
    } finally {
      if (queuedTurns.length > 0) {
        host.queue = queuedTurns.concat(host.queue)
      }
    }
  }
  if (host.pendingConsultRespawn) {
    host.pendingConsultRespawn = false
    await host.shutdown()
    host.shuttingDown = false
  }
  host.currentCollabAgentPolicy = collabAgentPolicy
  const prevProc = host.proc
  const wasWarmBeforeSpawn = Boolean(prevProc && host.initialized && !host.staleProcGeneration)
  await host.ensureSpawned(repoSnap, effectiveCwd)
  const reusedProcess = wasWarmBeforeSpawn && host.proc === prevProc
  // shutdown/respawn clears the previous policy. Use the queued turn, not
  // the last turn or a preheated process, as the source of truth.
  host.currentCollabAgentPolicy = collabAgentPolicy
  spawnedAssistantOrchestratorByHost.set(host, assistantOrchestrator)
  log.info('codex_turn_timing', {
    traceId: turnTraceId,
    threadId: host.threadId,
    stage: 'engine_ready',
    ...(replacementReason ? { replacementReason, replacementMs } : {}),
    preheatedProcessClaimed: reusedProcess && host._preheatedSignature !== null,
    reusedProcess,
    elapsedMs: performance.now() - timingStartedAt,
  })
  const threadStartedAt = performance.now()
  owner.stopDelegateContextRefresh = await startTurnDelegateContextRefresh(host, turnTraceId)

  const attachStartedAt = performance.now()
  const attachKind = host.attached ? 'attached' : host.threadId ? 'resume' : 'start'
  await ensureThreadAttached(host, effectiveCwd, assistantOrchestrator)

  const preheatedThreadClaimed = Boolean(host._unannouncedPreheatThread && host.threadId)
  if (host._unannouncedPreheatThread && host.threadId) {
    host._unannouncedPreheatThread = false
    host.emit('session_id', host.threadId)
  }
  host._preheatedSignature = null
  log.info('codex_turn_timing', {
    traceId: turnTraceId,
    threadId: host.threadId,
    stage: 'thread_ready',
    attachKind,
    delegateContextMs: attachStartedAt - threadStartedAt,
    attachMs: performance.now() - attachStartedAt,
    preheatedThreadClaimed,
    durationMs: performance.now() - threadStartedAt,
    elapsedMs: performance.now() - timingStartedAt,
  })
  await host.syncPlatformGoal()
  return { persistent, assistantOrchestrator, effectiveCwd }
}
