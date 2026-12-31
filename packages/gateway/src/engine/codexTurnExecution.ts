/**
 * Codex app-server turn execution, thread attach/resume self-heal, narrow-path retry,
 * and per-attempt state/usage lifecycle.
 *
 * Extracted from CodexAppServerRunner (codexAppServerRunner.ts) — OCV5-830.
 * The runner keeps non-async one-line forwarders calling these implementations with
 * the instance as `this`.
 */
import {
  AUTOMATIC_TURN_RETRY_LIMIT,
  type ServiceTier,
  turnErrorSemantics,
} from '@openclaude/protocol'
import { codexTurnProgram, type CodexCompletion, type CodexTurnProgram } from './codexTurnProgram.js'
import { studioSkillInputs, type StudioPin } from './codexStudioInput.js'
import type { ClassifiedErrorCode } from '../errorClassify.js'
import {
  buildCodexTurnPolicyParams,
  ensureCodexTurnServiceTierSupported,
} from './codexAdvisorReadOnly.js'
import {
  _EMPTY_TOKEN_BREAKDOWN,
  _subtractTokenBreakdown,
  log,
  type JsonRpcCallError,
} from './codexAppServerProtocol.js'
import { supportsLocalUltra } from './nativeAdmission.js'
import { observeNativeDelegation } from './nativeDelegation.js'
import { settleDanglingCodexToolUses } from './codexAppServerNotifications.js'
import { ultraTurnParams } from './codexManagedUltra.js'
import { assertPersistentContext, persistentTurnParams, verifyPersistentCatalog } from './codexPersistentTurn.js'
import { CodexNativeDelegation } from './codexNativeDelegation.js'
import type { CodexAppServerRunner } from './codexAppServerRunner.js'
import { isPersistentTurn, isUltraTurn, type AutomaticRetryState, type CollabAgentPolicy } from './engineAdapter.js'
import { rememberImageStderr } from './imageGenerationFailure.js'
import { isRegisteredAssistantOrchestrator } from './assistantOrchestratorHook.js'
import {
  captureTurnTiming,
  initializeTurn,
  prepareTurn,
  tryAuthRotationRetryOnUsageLimit,
  type TurnOwnership,
  type TurnRequest,
} from './codexTurnThread.js'
import {
  emitCancelledTurn,
  emitNativeTurnResult,
  reconcileUltraChildrenOnExit,
  settleRelayReplay,
  settleTurnFailure,
} from './codexTurnSettlement.js'

// Keep the runner and its test hooks on the original entry point.
export {
  CODEX_DELEGATE_CONTEXT_REFRESH_INTERVAL_MS,
  _setCodexDelegateContextRefreshMsForTests,
  startNewThread,
  startTurnDelegateContextRefresh,
} from './codexTurnThread.js'
export { consumeActiveTurnUsage, emitForcedShutdownResult } from './codexTurnSettlement.js'

const NATIVE_COMPACTION_TIMEOUT_MS = 15 * 60_000

export interface CodexTurnExecutionHost {
  opts: CodexAppServerRunner['opts']
  proc: CodexAppServerRunner['proc']
  threadId: CodexAppServerRunner['threadId']
  effortLevel: CodexAppServerRunner['effortLevel']
  attached: CodexAppServerRunner['attached']
  initialized: CodexAppServerRunner['initialized']
  initializedPayload: CodexAppServerRunner['initializedPayload']
  shuttingDown: CodexAppServerRunner['shuttingDown']
  staleProcGeneration: CodexAppServerRunner['staleProcGeneration']
  pendingStartInterrupt: CodexAppServerRunner['pendingStartInterrupt']
  turnInterrupted: CodexAppServerRunner['turnInterrupted']
  activeTurnId: CodexAppServerRunner['activeTurnId']
  activeRequestId: CodexAppServerRunner['activeRequestId']
  forcedShutdownResultEmitted: CodexAppServerRunner['forcedShutdownResultEmitted']
  currentTurnCompleter: CodexAppServerRunner['currentTurnCompleter']
  currentAssistantBuf: CodexAppServerRunner['currentAssistantBuf']
  hasCurrentStructuredOutput: CodexAppServerRunner['hasCurrentStructuredOutput']
  currentStructuredOutput: CodexAppServerRunner['currentStructuredOutput']
  currentPlanDraft: CodexAppServerRunner['currentPlanDraft']
  conversationMode: CodexAppServerRunner['conversationMode']
  priorTurnTotal: CodexAppServerRunner['priorTurnTotal']
  activeTurnTotal: CodexAppServerRunner['activeTurnTotal']
  currentTurnUsage: CodexAppServerRunner['currentTurnUsage']
  attemptHadObservableOutput: CodexAppServerRunner['attemptHadObservableOutput']
  attemptHadToolOrPermission: CodexAppServerRunner['attemptHadToolOrPermission']
  attemptEmittedTerminal: CodexAppServerRunner['attemptEmittedTerminal']
  pendingRetryAbort: CodexAppServerRunner['pendingRetryAbort']
  retryBackoffProcGone: CodexAppServerRunner['retryBackoffProcGone']
  inflightItemHandlers: CodexAppServerRunner['inflightItemHandlers']
  emittedToolUseIds: CodexAppServerRunner['emittedToolUseIds']
  emittedToolResultIds: CodexAppServerRunner['emittedToolResultIds']
  reasoningItemState: CodexAppServerRunner['reasoningItemState']
  nativeDelegation: CodexAppServerRunner['nativeDelegation']
  collabReceiverToSpawnId: CodexAppServerRunner['collabReceiverToSpawnId']
  collabSpawnReceivers: CodexAppServerRunner['collabSpawnReceivers']
  completedCollabSpawnResults: CodexAppServerRunner['completedCollabSpawnResults']
  currentCollabAgentPolicy: CodexAppServerRunner['currentCollabAgentPolicy']
  pendingUserInputs: CodexAppServerRunner['pendingUserInputs']
  queue: CodexAppServerRunner['queue']
  cachedOverrides: CodexAppServerRunner['cachedOverrides']
  spawnedAuthFingerprint: CodexAppServerRunner['spawnedAuthFingerprint']
  activeTurnAuthRotated: CodexAppServerRunner['activeTurnAuthRotated']
  remoteInstructions: CodexAppServerRunner['remoteInstructions']
  _boundRepoBinding: CodexAppServerRunner['_boundRepoBinding']
  _serviceTier: CodexAppServerRunner['_serviceTier']
  advisorReadOnly: CodexAppServerRunner['advisorReadOnly']
  spawnedAdvisorReadOnly: CodexAppServerRunner['spawnedAdvisorReadOnly']
  spawnedNativeMultiAgent: CodexAppServerRunner['spawnedNativeMultiAgent']
  advisorReadOnlyConfig: CodexAppServerRunner['advisorReadOnlyConfig']
  nativeContext: CodexAppServerRunner['nativeContext']
  outputDrainPromise: CodexAppServerRunner['outputDrainPromise']
  recycleInflight: CodexAppServerRunner['recycleInflight']
  pendingConsultRespawn: CodexAppServerRunner['pendingConsultRespawn']
  platformGoal: CodexAppServerRunner['platformGoal']
  syncedPlatformGoalSignature: CodexAppServerRunner['syncedPlatformGoalSignature']
  syncedPlatformGoal: CodexAppServerRunner['syncedPlatformGoal']
  _preheatPromise: CodexAppServerRunner['_preheatPromise']
  _preheatGeneration: CodexAppServerRunner['_preheatGeneration']
  _unannouncedPreheatThread: CodexAppServerRunner['_unannouncedPreheatThread']
  _preheatedSignature: CodexAppServerRunner['_preheatedSignature']

  on: CodexAppServerRunner['on']
  off: CodexAppServerRunner['off']
  emit: CodexAppServerRunner['emit']
  emitToolResult: CodexAppServerRunner['emitToolResult']
  shutdown: CodexAppServerRunner['shutdown']
  interrupt: CodexAppServerRunner['interrupt']
  ensureSpawned: CodexAppServerRunner['ensureSpawned']
  sendRequest: CodexAppServerRunner['sendRequest']
  syncPlatformGoal: CodexAppServerRunner['syncPlatformGoal']
  refreshDelegateContext: CodexAppServerRunner['refreshDelegateContext']
  settleAllPendingUserInputs: CodexAppServerRunner['settleAllPendingUserInputs']
  resetCallUsageAttribution: CodexAppServerRunner['resetCallUsageAttribution']
  audioRouteReady: CodexAppServerRunner['audioRouteReady']
  studioRouteReady: CodexAppServerRunner['studioRouteReady']
  routeOrCatalogChanged: CodexAppServerRunner['routeOrCatalogChanged']
  preheatSignature: CodexAppServerRunner['preheatSignature']
  _currentRepoSnapshot: CodexAppServerRunner['_currentRepoSnapshot']
  _applyRepoBindingFromSnapshot: CodexAppServerRunner['_applyRepoBindingFromSnapshot']
  remoteResumeParams: CodexAppServerRunner['remoteResumeParams']
  _startNewThread: CodexAppServerRunner['_startNewThread']
  resetAttemptState: CodexAppServerRunner['resetAttemptState']
  verifyTurnServiceTier: CodexAppServerRunner['verifyTurnServiceTier']
  buildTurnStartParams: CodexAppServerRunner['buildTurnStartParams']
  shouldRetryTurnStart: CodexAppServerRunner['shouldRetryTurnStart']
  computeRetryDelayMs: CodexAppServerRunner['computeRetryDelayMs']
  abortableDelay: CodexAppServerRunner['abortableDelay']
  consumeActiveTurnUsage: CodexAppServerRunner['consumeActiveTurnUsage']
  activeAttemptUsageIsZero: CodexAppServerRunner['activeAttemptUsageIsZero']
  _isZeroBreakdown: CodexAppServerRunner['_isZeroBreakdown']
  _consumeRateLimitsForEmit: CodexAppServerRunner['_consumeRateLimitsForEmit']
  emitResult: CodexAppServerRunner['emitResult']
  emitTurnStatus: CodexAppServerRunner['emitTurnStatus']
  emitRetryingStatus: CodexAppServerRunner['emitRetryingStatus']
  classifyErrorClass: CodexAppServerRunner['classifyErrorClass']
  recycleProcKeepQueue: CodexAppServerRunner['recycleProcKeepQueue']
  readCurrentAuthFingerprint: CodexAppServerRunner['readCurrentAuthFingerprint']
  getAuthRotationPollIntervalMs: CodexAppServerRunner['getAuthRotationPollIntervalMs']
  getAuthRotationWaitWindowMs: CodexAppServerRunner['getAuthRotationWaitWindowMs']
  clearRateLimitsForAuthRotation: CodexAppServerRunner['clearRateLimitsForAuthRotation']
  classifyRunErrorCode(errStr: string | undefined): ClassifiedErrorCode
  runWithTurnTrace<T>(threadId: string | null, traceId: string | undefined, fn: () => Promise<T>): Promise<T>
  recycleAfterUserCancelled(): Promise<void>
}

export function buildTurnStartParams(
  this: CodexTurnExecutionHost,
  prompt: string,
  serviceTier: ServiceTier | null = this._serviceTier,
): Record<string, unknown> {
  const persistent = isPersistentTurn(this.currentCollabAgentPolicy)
  if (persistent) assertPersistentContext(this, serviceTier)
  const ultra = isUltraTurn(this.currentCollabAgentPolicy)
  if (ultra && (!supportsLocalUltra(this.opts.model) || this.opts.remote || this.advisorReadOnly ||
      serviceTier != null || this.opts.hermeticNoTools || (this.opts.delegationDepth ?? 0) > 0)) {
    throw new Error('Ultra 当前不适用于此执行环境。')
  }
  if (this.opts.remote) {
    return {
      threadId: this.threadId,
      input: [{ type: 'text', text: prompt }],
      ...(this.effortLevel ? { effort: this.effortLevel } : {}),
    }
  }
  const params = buildCodexTurnPolicyParams(prompt, this.threadId, {
    ...this.opts,
    effortLevel: ultra ? 'max' : this.effortLevel,
    serviceTier,
    mode: this.conversationMode,
    readOnly: this.advisorReadOnly,
    assistantOrchestrator: isRegisteredAssistantOrchestrator(this.opts.sessionKey),
  })
  if (persistent) return persistentTurnParams(params, this.opts.model)
  return ultra ? ultraTurnParams(params) : params
}

export function resetAttemptState(this: CodexTurnExecutionHost): void {
  if (this.pendingUserInputs.size > 0) {
    log.error('resetAttemptState: pendingUserInputs not empty at attempt boundary', {
      sessionKey: this.opts.sessionKey,
      count: this.pendingUserInputs.size,
    })
    this.settleAllPendingUserInputs('attempt reset')
  }
  if (this.activeTurnTotal !== null) {
    const delta = _subtractTokenBreakdown(
      this.activeTurnTotal,
      this.priorTurnTotal ?? _EMPTY_TOKEN_BREAKDOWN,
    )
    if (!this._isZeroBreakdown(delta)) {
      log.error('resetAttemptState: non-zero usage delta at attempt boundary — promoting', {
        sessionKey: this.opts.sessionKey,
        delta,
      })
      this.priorTurnTotal = this.activeTurnTotal
    }
    this.activeTurnTotal = null
  }
  this.currentTurnCompleter = null
  this.activeTurnId = null
  this.currentAssistantBuf = ''
  this.hasCurrentStructuredOutput = false
  this.currentStructuredOutput = undefined
  this.currentPlanDraft = ''
  this.reasoningItemState.clear()
  settleDanglingCodexToolUses(this)
  this.emittedToolUseIds.clear()
  this.emittedToolResultIds.clear()
  this.inflightItemHandlers.clear()
  if (observeNativeDelegation() || supportsLocalUltra(this.opts.model)) {
    this.nativeDelegation = new CodexNativeDelegation()
  } else {
    this.nativeDelegation = undefined
  }
  this.collabReceiverToSpawnId.clear()
  this.collabSpawnReceivers.clear()
  this.completedCollabSpawnResults.clear()
  this.currentTurnUsage = null
  this.resetCallUsageAttribution()
  this.attemptHadObservableOutput = false
  this.attemptHadToolOrPermission = false
  this.attemptEmittedTerminal = false
  rememberImageStderr(this, null)
}

export async function verifyTurnServiceTier(
  this: CodexTurnExecutionHost,
  readOnly: boolean,
  serviceTier: ServiceTier | null,
): Promise<void> {
  const controller = new AbortController()
  this.pendingRetryAbort = controller
  this.retryBackoffProcGone = false
  try {
    if (isPersistentTurn(this.currentCollabAgentPolicy)) {
      assertPersistentContext(this, serviceTier)
      await verifyPersistentCatalog(this, controller.signal)
      // Stop may win after the RPC resolved but before this continuation.
      if (controller.signal.aborted) throw new Error('Codex persistent check interrupted')
      return
    }
    await ensureCodexTurnServiceTierSupported({
      model: this.opts.model,
      readOnly,
      serviceTier,
      remote: Boolean(this.opts.remote),
      initialized: this.initializedPayload,
      signal: controller.signal,
      listModels: (cursor, sig) => this.sendRequest('model/list', cursor ? { cursor } : {}, sig),
    })
  } catch (err) {
    if (
      controller.signal.aborted &&
      controller.signal.reason === 'user-stop' &&
      !this.retryBackoffProcGone
    ) {
      this.pendingStartInterrupt = true
      return
    }
    throw err
  } finally {
    if (this.pendingRetryAbort === controller) this.pendingRetryAbort = null
  }
}

export function shouldRetryTurnStart(
  this: CodexTurnExecutionHost,
  err: unknown,
  retryState: AutomaticRetryState,
): boolean {
  if (retryState.attempt >= Math.min(retryState.max, AUTOMATIC_TURN_RETRY_LIMIT)) return false
  const e = err as Partial<JsonRpcCallError> | null | undefined
  if (
    !e ||
    typeof e.rpcCode !== 'number' ||
    typeof e.rpcMessage !== 'string' ||
    e.rpcMethod !== 'turn/start'
  ) {
    return false
  }
  if (!this.proc || this.proc.killed) return false
  if (this.activeTurnId !== null) return false
  if (this.currentTurnCompleter === null) return false
  if (!turnErrorSemantics(this.classifyRunErrorCode(e.rpcMessage)).retryable) return false
  if (this.attemptHadObservableOutput || this.attemptHadToolOrPermission) return false
  if (this.attemptEmittedTerminal) return false
  if (!this.activeAttemptUsageIsZero()) return false
  if (this.pendingUserInputs.size > 0) return false
  return true
}

function compactBeforeStart(host: CodexTurnExecutionHost, turnTraceId: string | undefined) {
  return host.nativeContext.compactIfNeeded({
    threadId: host.threadId,
    traceId: turnTraceId,
    timeoutMs: NATIVE_COMPACTION_TIMEOUT_MS,
    send: () => host.sendRequest('thread/compact/start', { threadId: host.threadId }),
    drainFailure: async () => {
      const drained = host.outputDrainPromise
      if (!host.shuttingDown) await host.recycleProcKeepQueue('native-context-compaction-failed')
      await drained
    },
  })
}

function armTurnCompletion(host: CodexTurnExecutionHost, request: TurnRequest) {
  const completed = new Promise<CodexCompletion>((resolve, reject) => {
    host.currentTurnCompleter = { resolve, reject }
  })
  // Close can reject this promise even when turn/start never returns an ACK.
  void completed.catch(() => {})
  if (host.pendingStartInterrupt) {
    host.pendingStartInterrupt = false
    host.currentTurnCompleter = null
    emitCancelledTurn(host, request.requestId, Date.now() - request.startedAt)
    return null
  }
  return completed
}

// Keep validation, request construction and the actual RPC synchronous up to
// runWithTurnTrace. Only a rejected start (not a completion) can be retried.
function sendTurnStart(
  host: CodexTurnExecutionHost,
  request: TurnRequest,
  persistent: boolean,
  checkedProc: CodexTurnExecutionHost['proc'],
  checkedModel: string | undefined,
) {
  const { turnTraceId, timingStartedAt, collabAgentPolicy, prompt, turnServiceTier, imageUrls, program } = request
  log.info('codex_turn_timing', {
    traceId: turnTraceId,
    threadId: host.threadId,
    stage: 'turn_start_sent',
    elapsedMs: performance.now() - timingStartedAt,
  })
  // A shutdown or model change while awaiting catalog/compaction must
  // not consume the old grant or silently send an ordinary turn.
  if (persistent && (host.currentCollabAgentPolicy !== collabAgentPolicy ||
      !checkedProc || checkedProc !== host.proc || checkedProc.killed || checkedModel !== host.opts.model)) {
    throw new Error('CODEX_PERSISTENT_TURN_STALE')
  }
  const params = host.buildTurnStartParams(prompt, turnServiceTier)
  if (request.audioUrls.length) {
    if (request.readOnly || !host.audioRouteReady() || !checkedProc || checkedProc !== host.proc ||
        checkedProc.killed || checkedModel !== host.opts.model || !Array.isArray(params.input)) {
      throw new Error('音频附件的模型或通道已变化，未发送音频。')
    }
    params.input = [...params.input, ...request.audioUrls.map(url => ({ type: 'audio', url }))]
  }
  if (imageUrls.length && Array.isArray(params.input)) {
    params.input = [...params.input, ...program.images(imageUrls)]
  }
  // Resolve only the current turn's reviewed local skills. A queued turn that
  // changed route, process or catalog continues normally without stale pins.
  if (request.studio && !request.readOnly && checkedProc && checkedProc === host.proc &&
      !checkedProc.killed && checkedModel === host.opts.model && host.studioRouteReady() && Array.isArray(params.input)) {
    params.input = [...params.input, ...studioSkillInputs(request.studio, host.opts.sessionKey)]
  }
  return host.runWithTurnTrace(host.threadId, turnTraceId, () =>
    host.sendRequest('turn/start', params),
  )
}

function beginStartBackoff(host: CodexTurnExecutionHost, retryState: AutomaticRetryState, startErr: unknown) {
  if (!host.shouldRetryTurnStart(startErr, retryState)) throw startErr
  host.currentTurnCompleter = null
  const nextAttempt = retryState.attempt + 1
  retryState.attempt = nextAttempt
  const delayMs = host.computeRetryDelayMs(nextAttempt)
  const cls = host.classifyRunErrorCode((startErr as JsonRpcCallError).rpcMessage)
  log.warn('codex turn/start rejected — auto-retrying (narrow path)', {
    sessionKey: host.opts.sessionKey,
    attempt: nextAttempt,
    nextAttempt,
    delayMs,
    errorClass: cls,
    rpcCode: (startErr as JsonRpcCallError).rpcCode,
  })
  host.emitRetryingStatus({
    attempt: nextAttempt,
    max: Math.min(retryState.max, AUTOMATIC_TURN_RETRY_LIMIT),
    delayMs,
    retryAt: Date.now() + delayMs,
  })
  const controller = new AbortController()
  host.pendingRetryAbort = controller
  host.retryBackoffProcGone = false
  return { delayMs, signal: controller.signal }
}

function checkBackoffProcess(host: CodexTurnExecutionHost): void {
  if (!host.proc || host.proc.killed || host.shuttingDown || host.retryBackoffProcGone) {
    throw new Error('codex app-server gone during retry backoff')
  }
}

// No async boundary between the ACK and adoption of its native Stop target.
function completeTurnAttempt(
  host: CodexTurnExecutionHost,
  request: TurnRequest,
  owner: TurnOwnership,
  reply: unknown,
  completed: Promise<CodexCompletion>,
) {
  const { turnTraceId, timingStartedAt, program } = request
  log.info('codex_turn_timing', {
    traceId: turnTraceId,
    threadId: host.threadId,
    stage: 'turn_start_accepted',
    elapsedMs: performance.now() - timingStartedAt,
  })
  // Only the attempt that crossed native admission may own this result.
  // Keep the live Stop target and terminal release in the resident runner.
  return program.complete({
    reply, completed, handlers: host.inflightItemHandlers,
    accepted: id => {
      host.activeTurnId = id
      owner.acceptedTurnId = id
      if (host.pendingStartInterrupt) {
        host.pendingStartInterrupt = false
        host.interrupt()
      }
    },
    drained: () => {
      // Clear ownership BEFORE recycling Ultra children: handleProcClose
      // must not emit a second forced result for this attempt.
      host.activeTurnId = null
      host.currentTurnCompleter = null
    },
  })
}

export async function runTurn(
  this: CodexTurnExecutionHost,
  prompt: string,
  requestId?: string,
  collabAgentPolicy?: CollabAgentPolicy,
  automaticRetryState?: AutomaticRetryState,
  traceId?: string | null,
  readOnly = false,
  turnServiceTier: ServiceTier | null = this._serviceTier,
  imageUrls: readonly string[] = [],
  program: CodexTurnProgram = codexTurnProgram,
  audioUrls: readonly string[] = [],
  studio?: StudioPin,
): Promise<void> {
  const timing = captureTurnTiming(this, traceId)
  if (this._preheatPromise) await this._preheatPromise.catch(() => {})
  const request = {
    prompt, requestId, collabAgentPolicy, readOnly, turnServiceTier, imageUrls, audioUrls, program, studio,
    ...timing,
  }
  const { turnTraceId, startedAt } = timing
  const setup = initializeTurn(this, request, automaticRetryState)
  const { owner } = setup
  try {
    const { persistent, assistantOrchestrator, effectiveCwd } = await prepareTurn(this, request, setup)
    this.nativeContext.beginTurn()
    let authSwitchRetried = false
    for (;;) {
      this.resetAttemptState()
      owner.acceptedTurnId = null
      const checkedProc = this.proc
      const checkedModel = this.opts.model
      if (!this.pendingStartInterrupt) await this.verifyTurnServiceTier(readOnly, turnServiceTier)
      if (!this.pendingStartInterrupt && !this.opts.remote) await compactBeforeStart(this, turnTraceId)

      const completed = armTurnCompletion(this, request)
      if (!completed) return

      let reply: unknown
      try {
        reply = await sendTurnStart(this, request, persistent, checkedProc, checkedModel)
      } catch (err) {
        const { delayMs, signal } = beginStartBackoff(this, setup.retryState, err)
        let interrupted: boolean
        try {
          interrupted = await this.abortableDelay(delayMs, signal)
        } finally {
          this.pendingRetryAbort = null
          this.emitTurnStatus(null)
        }
        checkBackoffProcess(this)
        if (!interrupted) continue
        this.activeTurnId = null
        this.currentTurnCompleter = null
        const usage = this.consumeActiveTurnUsage()
        return emitCancelledTurn(this, requestId, Date.now() - startedAt, usage)
      }

      const { turnId, turn } = await completeTurnAttempt(this, request, owner, reply, completed)
      owner.ultraChildrenReconciled = true
      await reconcileUltraChildrenOnExit(this, owner.wantNativeMultiAgent, turn?.status === 'completed')
      const relayReplayed = settleRelayReplay(this, turnId)
      const authRetry = await tryAuthRotationRetryOnUsageLimit({
        host: this, turn, authSwitchRetried: authSwitchRetried || relayReplayed,
        repoSnap: setup.repoSnap, effectiveCwd, collabAgentPolicy, assistantOrchestrator, turnTraceId,
        stopDelegateContextRefresh: owner.stopDelegateContextRefresh,
      })
      if (authRetry.stopDelegateContextRefresh) owner.stopDelegateContextRefresh = authRetry.stopDelegateContextRefresh
      if (authRetry.attempted) authSwitchRetried = true
      if (authRetry.action === 'retry') continue
      if (authRetry.action === 'cancelled') {
        const usage = this.consumeActiveTurnUsage()
        return emitCancelledTurn(this, requestId, Date.now() - startedAt, usage)
      }
      return emitNativeTurnResult.call(this, turn, startedAt, requestId, relayReplayed)
    }
  } catch (err) {
    if (this.recycleInflight) await this.recycleInflight
    const replayTurnId = this.activeTurnId ?? owner.acceptedTurnId
    this.activeTurnId = null
    this.currentTurnCompleter = null
    if (!owner.ultraChildrenReconciled) {
      owner.ultraChildrenReconciled = true
      await reconcileUltraChildrenOnExit(this, owner.wantNativeMultiAgent, false)
    }
    if (this.inflightItemHandlers.size > 0) await Promise.allSettled([...this.inflightItemHandlers])
    settleTurnFailure(this, request, replayTurnId, err)
  } finally {
    await owner.stopDelegateContextRefresh()
    this.off('message', setup.observeFirstDelta)
    this.currentCollabAgentPolicy = undefined
    this.activeRequestId = undefined
    this.pendingStartInterrupt = false
    this.turnInterrupted = false
    this.activeTurnAuthRotated = false
  }
}
