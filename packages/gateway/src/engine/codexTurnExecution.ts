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
import type { ClassifiedErrorCode } from '../errorClassify.js'
import { isCodexUsageLimitError } from '../contracts/engineCodexError.js'
import type { RepoSnapshot } from '../sessionRepoWorkspace.js'
import {
  buildCodexThreadPolicyParams,
  buildCodexTurnPolicyParams,
  ensureCodexTurnServiceTierSupported,
} from './codexAdvisorReadOnly.js'
import {
  _EMPTY_TOKEN_BREAKDOWN,
  _codexUsageToAnthropicShape,
  _subtractTokenBreakdown,
  isMissingRolloutError,
  log,
  type CodexTokenBreakdown,
  type JsonRpcCallError,
} from './codexAppServerProtocol.js'
import { allowsLocalUltraNativeMultiAgent, supportsLocalUltra } from './nativeAdmission.js'
import { observeNativeDelegation } from './nativeDelegation.js'
import { settleDanglingCodexToolUses } from './codexAppServerNotifications.js'
import { managedProcessFor } from './codexManagedTurn.js'
import { ultraTurnParams } from './codexManagedUltra.js'
import { assertPersistentContext, persistentTurnParams, verifyPersistentCatalog } from './codexPersistentTurn.js'
import { CodexNativeDelegation } from './codexNativeDelegation.js'
import { takeCodexReplay } from './codexReplayReceipt.js'
import type { CodexAppServerRunner } from './codexAppServerRunner.js'
import { isPersistentTurn, isUltraTurn, type AutomaticRetryState, type CollabAgentPolicy } from './engineAdapter.js'
import { rememberImageStderr } from './imageGenerationFailure.js'
import { isRegisteredAssistantOrchestrator } from './assistantOrchestratorHook.js'

const spawnedAssistantOrchestratorByHost = new WeakMap<CodexTurnExecutionHost, boolean>()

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

function authRotatedEmitField(host: CodexTurnExecutionHost): { authRotatedInTurn?: true } {
  return host.activeTurnAuthRotated ? { authRotatedInTurn: true } : {}
}

// Egress already recorded A and B separately. A CLI quota snapshot in the
// same turn can't safely be attributed to either, including on shutdown.
function settleRelayReplay(host: CodexTurnExecutionHost, turnId: string | null): boolean {
  if (host.opts.remote || !takeCodexReplay(turnId)) return false
  host.clearRateLimitsForAuthRotation()
  return true
}

export function emitForcedShutdownResult(this: CodexTurnExecutionHost, reason: string): void {
  if (this.forcedShutdownResultEmitted) return
  if (!this.currentTurnCompleter && this.activeTurnId === null) return
  this.forcedShutdownResultEmitted = true
  settleRelayReplay(this, this.activeTurnId)
  const turnUsage = this.consumeActiveTurnUsage()
  const usage = turnUsage ? _codexUsageToAnthropicShape(turnUsage) : undefined
  this.emitResult({
    durationMs: 0,
    ok: false,
    error: reason,
    usage,
    requestId: this.activeRequestId,
    rateLimits: this._consumeRateLimitsForEmit(),
    ...authRotatedEmitField(this),
    stopReason: 'interrupted',
  })
}

export function consumeActiveTurnUsage(this: CodexTurnExecutionHost): CodexTokenBreakdown | null {
  const childDelta = this.nativeDelegation?.children.consumeBilledUsage() ?? null
  const hasChild = childDelta !== null && (
    childDelta.totalTokens > 0 ||
    childDelta.inputTokens > 0 ||
    childDelta.outputTokens > 0 ||
    childDelta.cachedInputTokens > 0 ||
    childDelta.reasoningOutputTokens > 0
  )
  if (this.activeTurnTotal === null && !hasChild) return null
  let delta: CodexTokenBreakdown
  if (this.activeTurnTotal !== null) {
    const baseline = this.priorTurnTotal ?? _EMPTY_TOKEN_BREAKDOWN
    delta = _subtractTokenBreakdown(this.activeTurnTotal, baseline)
    this.priorTurnTotal = this.activeTurnTotal
    this.activeTurnTotal = null
  } else {
    delta = { ..._EMPTY_TOKEN_BREAKDOWN }
  }
  if (hasChild && childDelta) {
    delta = {
      inputTokens: delta.inputTokens + childDelta.inputTokens,
      cachedInputTokens: delta.cachedInputTokens + childDelta.cachedInputTokens,
      outputTokens: delta.outputTokens + childDelta.outputTokens,
      reasoningOutputTokens: delta.reasoningOutputTokens + childDelta.reasoningOutputTokens,
      totalTokens: delta.totalTokens + childDelta.totalTokens,
    }
  }
  this.currentTurnUsage = delta
  return delta
}

/** Reconcile Ultra child threads on every turn exit (completed, failed/402,
 *  interrupted, or thrown error). If any child cannot confirm terminal stop,
 *  recycle the app-server process so OS SIGTERM/SIGKILL guarantees no orphan
 *  child thread keeps spending credits (OCV5-1561). */
async function reconcileUltraChildrenOnExit(
  host: CodexTurnExecutionHost,
  wantNativeMultiAgent: boolean,
  completedNormally: boolean,
): Promise<void> {
  if (!wantNativeMultiAgent || !host.nativeDelegation) return
  const children = host.nativeDelegation.children
  let allTerminal: boolean
  if (completedNormally) {
    allTerminal = (await children.waitForTerminals()) && !children.hasUnsettledChildren
    if (!allTerminal) {
      allTerminal = (await children.stopAndDrain(
        target => host.sendRequest('turn/interrupt', target),
        children.boundCount,
      )) && !children.hasUnsettledChildren
    }
  } else {
    allTerminal = (await children.stopAndDrain(
      target => host.sendRequest('turn/interrupt', target),
      children.boundCount,
    )) && !children.hasUnsettledChildren
  }
  if (!allTerminal && !host.shuttingDown && host.proc && !host.proc.killed) {
    log.warn('codex ultra child threads did not confirm stop — recycling app-server', {
      sessionKey: host.opts.sessionKey,
      completedNormally,
    })
    // Preserve parent `activeTurnTotal` across `recycleProcKeepQueue` (`shutdown()` clears it),
    // otherwise the subsequent `consumeActiveTurnUsage()` would lose the parent's billed tokens.
    const savedActiveTotal = host.activeTurnTotal
    try {
      await host.recycleProcKeepQueue('ultra-children-unconfirmed-stop').catch((err: unknown) => {
        log.warn('codex ultra child stop recycle failed', {
          sessionKey: host.opts.sessionKey,
          err: err instanceof Error ? err.message : String(err),
        })
      })
    } finally {
      if (savedActiveTotal !== null && host.activeTurnTotal === null) {
        host.activeTurnTotal = savedActiveTotal
      }
    }
  }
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

async function tryAuthRotationRetryOnUsageLimit(args: {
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

// The host consumes usage once, after all retries, regardless of which
// program decoded the ACK. Keep interrupted-process recycling after emit.
function emitNativeTurnResult(
  this: CodexTurnExecutionHost,
  turn: CodexCompletion,
  startedAt: number,
  requestId: string | undefined,
  relayReplayed: boolean,
): void {
  const durationMs = Date.now() - startedAt
  const status = turn?.status
  const turnUsage = this.consumeActiveTurnUsage()
  log.info('codex app-server turn end', {
    sessionKey: this.opts.sessionKey,
    status,
    durationMs,
    assistantChars: this.currentAssistantBuf.length,
    ...(turnUsage
      ? {
          inputTokens: turnUsage.inputTokens,
          outputTokens: turnUsage.outputTokens,
          cachedInputTokens: turnUsage.cachedInputTokens,
          reasoningOutputTokens: turnUsage.reasoningOutputTokens,
        }
      : {}),
  })

  const usagePayload = turnUsage ? _codexUsageToAnthropicShape(turnUsage) : undefined
  const rateLimitsPayload = relayReplayed ? undefined : this._consumeRateLimitsForEmit()

  if (status === 'completed') {
    this.emitResult({
      durationMs,
      ok: true,
      text: this.currentAssistantBuf,
      usage: usagePayload,
      requestId,
      rateLimits: rateLimitsPayload,
      ...authRotatedEmitField(this),
      stopReason: 'end_turn',
    })
  } else if (status === 'failed') {
    const errMsg = turn?.error?.message ?? 'codex turn failed'
    const codexErrorInfo = turn?.error?.codexErrorInfo
    const errorClass = this.classifyErrorClass(errMsg, codexErrorInfo)
    log.error('codex app-server turn failed status', {
      sessionKey: this.opts.sessionKey,
      errMsg,
      ...(errorClass ? { errorClass } : {}),
      ...(codexErrorInfo !== undefined ? { codexErrorInfo } : {}),
    })
    this.emitResult({
      durationMs,
      ok: false,
      error: errMsg,
      usage: usagePayload,
      requestId,
      rateLimits: rateLimitsPayload,
      ...authRotatedEmitField(this),
      ...(errorClass ? { errorClass } : {}),
    })
  } else if (status === 'interrupted') {
    this.activeTurnId = null
    this.currentTurnCompleter = null
    this.emitResult({
      durationMs,
      ok: false,
      error: 'codex turn interrupted',
      usage: usagePayload,
      requestId,
      rateLimits: rateLimitsPayload,
      ...authRotatedEmitField(this),
      stopReason: 'interrupted',
      terminalCode: 'USER_CANCELLED',
    })
    // Recycle the interrupted app-server asynchronously after settling the
    // turn so user Stop finishes in ~100ms instead of blocking on SIGTERM.
    // recycleProcKeepQueue synchronously arms recycleInflight + shuttingDown
    // so any immediate follow-up turn waits for the clean recycle before spawning.
    void this.recycleAfterUserCancelled().catch((err: unknown) => {
      log.warn('codex app-server async recycle after user-cancelled failed', {
        sessionKey: this.opts.sessionKey,
        err: err instanceof Error ? err.message : String(err),
      })
    })
  } else {
    this.emitResult({
      durationMs,
      ok: false,
      error: `codex turn unexpected status=${status ?? 'unknown'}`,
      usage: usagePayload,
      requestId,
      rateLimits: rateLimitsPayload,
      ...authRotatedEmitField(this),
    })
  }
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
): Promise<void> {
  const turnTraceId = traceId === null ? undefined : traceId ?? this.opts.traceId
  const startedAt = Date.now()
  const timingStartedAt = performance.now()
  if (this._preheatPromise) await this._preheatPromise.catch(() => {})
  this.advisorReadOnly = readOnly
  const observeFirstDelta = createFirstDeltaObserver(this, turnTraceId, timingStartedAt)
  this.on('message', observeFirstDelta)
  let stopDelegateContextRefresh: () => Promise<void> = async () => {}
  let acceptedTurnId: string | null = null
  let activeWantNativeMultiAgent = false
  let ultraChildrenReconciled = false
  this.activeRequestId = requestId
  this.forcedShutdownResultEmitted = false
  this.turnInterrupted = false
  this.activeTurnAuthRotated = false
  this.settleAllPendingUserInputs('next turn started')
  const repoSnap = this._currentRepoSnapshot()
  let effectiveCwd = this._applyRepoBindingFromSnapshot(repoSnap)
  log.info('codex app-server turn start', {
    traceId: turnTraceId,
    sessionKey: this.opts.sessionKey,
    resumed: this.threadId != null,
    pid: this.proc?.pid ?? null,
    reusedProc: Boolean(this.proc && this.initialized && !this.staleProcGeneration),
    promptChars: prompt.length,
    effectiveCwd,
    repoBound: this._boundRepoBinding != null,
  })
  this.currentCollabAgentPolicy = collabAgentPolicy

  const retryState = automaticRetryState ?? {
    rootClientMessageId: `local-${this.opts.sessionKey}`,
    attempt: 0,
    max: AUTOMATIC_TURN_RETRY_LIMIT,
  }
  try {
    const persistent = isPersistentTurn(this.currentCollabAgentPolicy)
    if (persistent) assertPersistentContext(this, turnServiceTier)
    const assistantOrchestrator = isRegisteredAssistantOrchestrator(this.opts.sessionKey)
    const managed = Boolean(managedProcessFor(this))
    const wantNativeMultiAgent = !managed && allowsLocalUltraNativeMultiAgent({
      model: this.opts.model,
      ultra: isUltraTurn(collabAgentPolicy),
      remote: Boolean(this.opts.remote),
      readOnly,
      hermeticNoTools: this.opts.hermeticNoTools,
      assistantOrchestrator,
      delegationDepth: this.opts.delegationDepth,
    })
    activeWantNativeMultiAgent = wantNativeMultiAgent
    const prevAssistantOrchestrator =
      this.cachedOverrides !== null
        ? Boolean(this.cachedOverrides.assistantOrchestrator)
        : spawnedAssistantOrchestratorByHost.get(this)
    if (
      this.proc &&
      !this.proc.killed &&
      ((this.spawnedAdvisorReadOnly !== null && this.spawnedAdvisorReadOnly !== readOnly) ||
        (!managed &&
          this.spawnedNativeMultiAgent !== null &&
          this.spawnedNativeMultiAgent !== wantNativeMultiAgent) ||
        (prevAssistantOrchestrator !== undefined &&
          prevAssistantOrchestrator !== assistantOrchestrator) ||
        this.routeOrCatalogChanged() ||
        (this._preheatedSignature !== null &&
          this._preheatedSignature !== this.preheatSignature(repoSnap, effectiveCwd)))
    ) {
      const queuedTurns = this.queue
      this.queue = []
      try {
        await this.shutdown()
        effectiveCwd = this._applyRepoBindingFromSnapshot(repoSnap)
      } finally {
        if (queuedTurns.length > 0) {
          this.queue = queuedTurns.concat(this.queue)
        }
      }
    }
    if (this.pendingConsultRespawn) {
      this.pendingConsultRespawn = false
      await this.shutdown()
      this.shuttingDown = false
    }
    this.currentCollabAgentPolicy = collabAgentPolicy
    const prevProc = this.proc
    const wasWarmBeforeSpawn = Boolean(prevProc && this.initialized && !this.staleProcGeneration)
    await this.ensureSpawned(repoSnap, effectiveCwd)
    const reusedProcess = wasWarmBeforeSpawn && this.proc === prevProc
    // shutdown/respawn clears the previous policy. Use the queued turn, not
    // the last turn or a preheated process, as the source of truth.
    this.currentCollabAgentPolicy = collabAgentPolicy
    spawnedAssistantOrchestratorByHost.set(this, assistantOrchestrator)
    log.info('codex_turn_timing', {
      traceId: turnTraceId,
      threadId: this.threadId,
      stage: 'engine_ready',
      preheatedProcessClaimed: reusedProcess && this._preheatedSignature !== null,
      reusedProcess,
      elapsedMs: performance.now() - timingStartedAt,
    })
    const threadStartedAt = performance.now()
    stopDelegateContextRefresh = await startTurnDelegateContextRefresh(this, turnTraceId)

    const attachStartedAt = performance.now()
    const attachKind = this.attached ? 'attached' : this.threadId ? 'resume' : 'start'
    await ensureThreadAttached(this, effectiveCwd, assistantOrchestrator)

    const preheatedThreadClaimed = Boolean(this._unannouncedPreheatThread && this.threadId)
    if (this._unannouncedPreheatThread && this.threadId) {
      this._unannouncedPreheatThread = false
      this.emit('session_id', this.threadId)
    }
    this._preheatedSignature = null
    log.info('codex_turn_timing', {
      traceId: turnTraceId,
      threadId: this.threadId,
      stage: 'thread_ready',
      attachKind,
      delegateContextMs: attachStartedAt - threadStartedAt,
      attachMs: performance.now() - attachStartedAt,
      preheatedThreadClaimed,
      durationMs: performance.now() - threadStartedAt,
      elapsedMs: performance.now() - timingStartedAt,
    })
    await this.syncPlatformGoal()

    this.nativeContext.beginTurn()
    let authSwitchRetried = false
    for (;;) {
      this.resetAttemptState()
      acceptedTurnId = null
      const checkedProc = this.proc
      const checkedModel = this.opts.model
      if (!this.pendingStartInterrupt) await this.verifyTurnServiceTier(readOnly, turnServiceTier)
      if (!this.pendingStartInterrupt && !this.opts.remote) {
        await this.nativeContext.compactIfNeeded({
          threadId: this.threadId,
          traceId: turnTraceId,
          timeoutMs: NATIVE_COMPACTION_TIMEOUT_MS,
          send: () => this.sendRequest('thread/compact/start', { threadId: this.threadId }),
          drainFailure: async () => {
            const drained = this.outputDrainPromise
            if (!this.shuttingDown) await this.recycleProcKeepQueue('native-context-compaction-failed')
            await drained
          },
        })
      }

      const completed = new Promise<CodexCompletion>((resolve, reject) => {
        this.currentTurnCompleter = { resolve, reject }
      })
      void completed.catch(() => {})

      if (this.pendingStartInterrupt) {
        this.pendingStartInterrupt = false
        this.currentTurnCompleter = null
        void completed.catch(() => {})
        this.emitResult({
          durationMs: Date.now() - startedAt,
          ok: false,
          error: 'codex turn interrupted',
          requestId,
          rateLimits: this._consumeRateLimitsForEmit(),
          ...authRotatedEmitField(this),
          stopReason: 'interrupted',
          terminalCode: 'USER_CANCELLED',
        })
        return
      }

      let tres: unknown
      try {
        log.info('codex_turn_timing', {
          traceId: turnTraceId,
          threadId: this.threadId,
          stage: 'turn_start_sent',
          elapsedMs: performance.now() - timingStartedAt,
        })
        // A shutdown or model change while awaiting catalog/compaction must
        // not consume the old grant or silently send an ordinary turn.
        if (persistent && (this.currentCollabAgentPolicy !== collabAgentPolicy ||
            !checkedProc || checkedProc !== this.proc || checkedProc.killed || checkedModel !== this.opts.model)) {
          throw new Error('CODEX_PERSISTENT_TURN_STALE')
        }
        const params = this.buildTurnStartParams(prompt, turnServiceTier)
        if (imageUrls.length && Array.isArray(params.input)) {
          params.input = [...params.input, ...program.images(imageUrls)]
        }
        tres = await this.runWithTurnTrace(this.threadId, turnTraceId, () =>
          this.sendRequest('turn/start', params),
        )
      } catch (startErr) {
        if (this.shouldRetryTurnStart(startErr, retryState)) {
          this.currentTurnCompleter = null
          void completed.catch(() => {})
          const nextAttempt = retryState.attempt + 1
          retryState.attempt = nextAttempt
          const delayMs = this.computeRetryDelayMs(nextAttempt)
          const cls = this.classifyRunErrorCode((startErr as JsonRpcCallError).rpcMessage)
          log.warn('codex turn/start rejected — auto-retrying (narrow path)', {
            sessionKey: this.opts.sessionKey,
            attempt: nextAttempt,
            nextAttempt,
            delayMs,
            errorClass: cls,
            rpcCode: (startErr as JsonRpcCallError).rpcCode,
          })
          this.emitRetryingStatus({
            attempt: nextAttempt,
            max: Math.min(retryState.max, AUTOMATIC_TURN_RETRY_LIMIT),
            delayMs,
            retryAt: Date.now() + delayMs,
          })
          const controller = new AbortController()
          this.pendingRetryAbort = controller
          this.retryBackoffProcGone = false
          let interruptedDuringBackoff = false
          try {
            interruptedDuringBackoff = await this.abortableDelay(delayMs, controller.signal)
          } finally {
            this.pendingRetryAbort = null
            this.emitTurnStatus(null)
          }
          if (!this.proc || this.proc.killed || this.shuttingDown || this.retryBackoffProcGone) {
            throw new Error('codex app-server gone during retry backoff')
          }
          if (interruptedDuringBackoff) {
            this.activeTurnId = null
            this.currentTurnCompleter = null
            const cancelUsage = this.consumeActiveTurnUsage()
            this.emitResult({
              durationMs: Date.now() - startedAt,
              ok: false,
              error: 'codex turn interrupted',
              usage: cancelUsage ? _codexUsageToAnthropicShape(cancelUsage) : undefined,
              requestId,
              rateLimits: this._consumeRateLimitsForEmit(),
              ...authRotatedEmitField(this),
              stopReason: 'interrupted',
              terminalCode: 'USER_CANCELLED',
            })
            return
          }
          continue
        }
        throw startErr
      }

      log.info('codex_turn_timing', {
        traceId: turnTraceId,
        threadId: this.threadId,
        stage: 'turn_start_accepted',
        elapsedMs: performance.now() - timingStartedAt,
      })
      // Only the attempt that crossed native admission may own this result.
      // Keep the live Stop target and terminal release in the resident runner.
      const { turnId, turn } = await program.complete({
        reply: tres, completed, handlers: this.inflightItemHandlers,
        accepted: id => {
          this.activeTurnId = id
          acceptedTurnId = id
          if (this.pendingStartInterrupt) {
            this.pendingStartInterrupt = false
            this.interrupt()
          }
        },
        drained: () => {
          // Clear ownership BEFORE recycling Ultra children: handleProcClose
          // must not emit a second forced result for this attempt.
          this.activeTurnId = null
          this.currentTurnCompleter = null
        },
      })
      ultraChildrenReconciled = true
      await reconcileUltraChildrenOnExit(this, wantNativeMultiAgent, turn?.status === 'completed')

      const relayReplayed = settleRelayReplay(this, turnId)
      const authRetry = await tryAuthRotationRetryOnUsageLimit({
        host: this,
        turn,
        authSwitchRetried: authSwitchRetried || relayReplayed,
        repoSnap,
        effectiveCwd,
        collabAgentPolicy,
        assistantOrchestrator,
        turnTraceId,
        stopDelegateContextRefresh,
      })
      if (authRetry.stopDelegateContextRefresh) {
        stopDelegateContextRefresh = authRetry.stopDelegateContextRefresh
      }
      if (authRetry.attempted) authSwitchRetried = true
      if (authRetry.action === 'retry') continue
      if (authRetry.action === 'cancelled') {
        const cancelUsage = this.consumeActiveTurnUsage()
        this.emitResult({
          durationMs: Date.now() - startedAt,
          ok: false,
          error: 'codex turn interrupted',
          usage: cancelUsage ? _codexUsageToAnthropicShape(cancelUsage) : undefined,
          requestId,
          rateLimits: this._consumeRateLimitsForEmit(),
          ...authRotatedEmitField(this),
          stopReason: 'interrupted',
          terminalCode: 'USER_CANCELLED',
        })
        return
      }

      emitNativeTurnResult.call(this, turn, startedAt, requestId, relayReplayed)
      return
    }
  } catch (err) {
    if (this.recycleInflight) await this.recycleInflight
    const replayTurnId = this.activeTurnId ?? acceptedTurnId
    this.activeTurnId = null
    this.currentTurnCompleter = null
    if (!ultraChildrenReconciled) {
      ultraChildrenReconciled = true
      await reconcileUltraChildrenOnExit(this, activeWantNativeMultiAgent, false)
    }
    if (this.inflightItemHandlers.size > 0) {
      await Promise.allSettled([...this.inflightItemHandlers])
    }
    const failedTurnUsage = this.consumeActiveTurnUsage()
    settleRelayReplay(this, replayTurnId)
    this.settleAllPendingUserInputs('turn failed')
    const durationMs = Date.now() - startedAt
    if (this.pendingStartInterrupt) {
      this.pendingStartInterrupt = false
      log.info('codex turn stopped before start', {
        sessionKey: this.opts.sessionKey,
        err: (err as Error).message,
      })
      this.emitResult({
        durationMs,
        ok: false,
        error: 'codex turn interrupted',
        usage: failedTurnUsage ? _codexUsageToAnthropicShape(failedTurnUsage) : undefined,
        requestId,
        rateLimits: this._consumeRateLimitsForEmit(),
        ...authRotatedEmitField(this),
        stopReason: 'interrupted',
        terminalCode: 'USER_CANCELLED',
      })
      return
    }
    const errMsg = `codex app-server: ${(err as Error).message}`
    const errorClass = this.classifyErrorClass(errMsg)
    log.error('codex app-server turn failed', {
      sessionKey: this.opts.sessionKey,
      err: (err as Error).message,
      ...(errorClass ? { errorClass } : {}),
    })
    this.emitResult({
      durationMs,
      ok: false,
      error: errMsg,
      usage: failedTurnUsage ? _codexUsageToAnthropicShape(failedTurnUsage) : undefined,
      requestId,
      rateLimits: this._consumeRateLimitsForEmit(),
      ...authRotatedEmitField(this),
      ...(errorClass ? { errorClass } : {}),
    })
  } finally {
    await stopDelegateContextRefresh()
    this.off('message', observeFirstDelta)
    this.currentCollabAgentPolicy = undefined
    this.activeRequestId = undefined
    this.pendingStartInterrupt = false
    this.turnInterrupted = false
    this.activeTurnAuthRotated = false
  }
}
