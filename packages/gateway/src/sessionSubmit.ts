/**
 * Session submit path: submit, getOrCreate / exclusive create, idle finish, external turns, resume-id resolution.
 */
import { requiresNativeCodex } from './engine/providerPin.js'
import { resolveGatewayPort } from './gatewayTypes.js'
import { beginIdleWait, endIdleWait } from './engine/idleWait.js'
import { boxIdleAdmission } from './boxIdleRecovery.js'
import { buildBoxIdleDeps } from './session/boxIdleEffects.js'
import {
  BOX_NATIVE_CONTEXT_OWNER,
  SESSION_COMPACT_IN_PROGRESS,
  isBoxApiModel,
  isRemoteExecutionGenerationAdvance,
  isServiceTier,
  sameRemoteExecutionBackend,
  type ServiceTier,
  type TurnPromptProof,
} from '@openclaude/protocol'
import { isCcbSlashCommandPrompt } from './ccbNativeCompaction.js'
import { restartRunnerForConfigChange } from './engine/runnerConfigRestart.js'
import { cancelIdlePreExpiry } from './engine/boxContextBudget.js'
import { cc5SessionBackend, assertFreshCc5Session } from './engine/remoteSessionScope.js'
import { buildModeTitle, withBuildModeWorkflow } from './inbound/appDevelopmentMode.js'
import { getSystemHelpRelay, isSystemHelpBrokerEngineSupported } from './contracts/systemHelpBinding.js'
import type { PromptPrivacyRunner } from './promptPrivacyRuntime.js'
import {
  type resolveRuntimeExecutionAgent,
  IdentityAssetsError,
  getMaxTurnIdx,
  hasPersistedTurnActivity,
  MemoryDir,
  type MemoryTurnPolicyDecision,
  classifyMemoryTurnPolicy,
  memoryTurnPolicyRecords,
  inheritMemoryTurnPolicy,
  readMemoryTurnPolicy,
  paths,
  type KernelFileLock,
} from '@openclaude/storage'
import type { SessionStreamEvent } from './engine/engineEvents.js'
import {
  createEngine,
  EngineNotEnabledError,
  isEngineEnabled,
  resolveEngine,
} from './engine/registry.js'
import { acceptsIdentityPermission } from './engine/turnAdmission.js'
import { isEngineLocalTurnExempt, isModelAuthorityRequired } from './gatewayRuntimeSettings.js'
import { normalizeEngineTag } from './resumeStore.js'
import { adoptRunContext, persistRunContextSnapshot } from './runContextPersist.js'
import { pickIdleTimeoutMs } from './engine/engineIdleTimeouts.js'
import { isCommercialManagedRuntime } from './v3MasterSink.js'
import { persistServerAuthoredTurnOutcome } from './sessionTurnOutcome.js'
import { RuntimeRecycleDrainingError } from './session/sessionUtils.js'
import { acquireMemoryTurnLease } from './contracts/turnPolicyLease.js'
import { wantsPersonalRecall } from './engine/semanticIndex.js'
import { beginMemoryPromptScope } from './engine/memoryPromptPolicy.js'
import { isRegisteredAssistantOrchestrator } from './engine/assistantOrchestratorHook.js'
import { recordProvidedMemoryHints, shouldEnableImplicitMemoryRecall } from './session/turnMemory.js'
import { recallTrace } from './session/recallTrace.js'

export { shouldEnableImplicitMemoryRecall } from './session/turnMemory.js'
import type { ContextTurnHandle } from './contextAuthority.js'
import { parseRemoteV4ResumeId } from './contracts/remoteResumeId.js'
import { log } from './sessionManagerLog.js'
import { LogicalTurnInterruptError, type PreInjectHistoryGuard } from './sessionTurnCancel.js'
import { watchCompactStop } from './session/compactStop.js'
import {
  AUTO_COMPACT_CANCEL_GRACE_MS,
  AUTO_COMPACT_WAIT_TIMEOUT_MS,
  DURABLE_AUTO_COMPACT_DRAIN_MS,
  cancelAutoCompaction,
  isSessionAutoCompacting,
  isSessionCompacting,
  waitForAutoCompaction,
  beginCheckpointTurnOutcome,
  hasCompletedTurnReceipt,
  type PersistedCheckpointRecord,
} from './sessionCheckpointStore.js'
import { prepareSessionAuthorityBeforeCreate } from './sessionAuthorityHook.js'
import {
  beginTurnOverflowContext,
  cancelScheduledPostTurnAutoCompact,
  clearTurnOverflowContext,
  getTurnActiveCheckpointGeneration,
  maybeAutoCompactBeforeTurn,
  schedulePostTurnAutoCompact,
} from './sessionAutoCompact.js'
import type { SessionHostPort as SessionManager } from './contracts/sessionHostPort.js'
import type { AgentSession } from './sessionTypes.js'
import type {
  GetOrCreateOpts,
  PromptQueueExecutionFence,
  PromptQueueExternalTurnReservation,
  SubmitOpts,
  TurnUserInput,
} from './session/types.js'
import { dispatchTimingFields, PassiveStageTiming } from './contracts/engineStageTiming.js'
import { applyEngineRoutes } from './engine/routeOverrides.js'
import {
  applyRuntimeIdentityAdmission,
  applySubmitTurnFlags,
  buildIdentityRefreshOpts,
  checkSubmitCommercialAndBillingGuards,
  extractCurrentUserText,
  isDispatchCancelledBeforeStart,
  normalizeToolsetListForCompare,
  resolveCachedRuntimeExecutionAgent,
  resolveModelSwitchAdmission,
  resolveRuntimeIdentityAdmissionCandidate,
  sameToolsetsForCompare,
  shouldRefreshSessionIdentity,
  startReplayLifecycleSafely,
  validateSubmitQueueAdmission,
} from './session/submitAdmission.js'
import {
  prepareSubmitRunnerPayload,
} from './session/submitContextPrep.js'
import {
  ackTurnCheckpointOnSuccess,
  createTurnLivenessWatchdog,
  finalizeSubmitReplayAndState,
  handleTurnIdleTimeoutError,
  isTurnIdleTimeoutError,
  runSubmitPreBarrierCleanup,
  wrapOnEventForHeadlessPermissionAutoDeny,
  type SubmitCleanupDeps,
} from './session/submitLifecycle.js'
import { finishIdleUnderLockFlow } from './session/boxIdleFlow.js'
import {
  attachSessionRunnerListeners,
  computeCanIdentityRefresh,
  computeSessionContextFingerprint,
  needsSessionReplacement,
  resolveMappedResumeForCreate,
  resolveReplacementRebuildNotice,
  shutdownReplacedSession,
  validateCreateModelSwitchGuard,
} from './session/sessionCreate.js'
import {
  beginExternalTurnFlow,
  recordExternalTurnFlow,
  type ExternalTurnDeps,
} from './session/externalTurn.js'

export interface SessionSubmitHost extends Pick<SessionManager,
  | '_ccbJsonlExists' | '_costImpreciseFor' | '_cursorWorkspacePath'
  | '_cursorWorkspacePathForSession' | '_forgetResumeEntry' | '_getOrCreateExclusive'
  | '_getRepoSnapshot' | '_lastCostFor' | '_markResumeRejected' | '_ownsPromptQueueExecutionFence'
  | '_promptQueueDispatchFences' | '_promptQueueExecutionKeys' | '_promptQueueExecutions'
  | '_pushResumeHistory' | '_releaseGrokResumeHead' | '_resolveDurableResumeId' | '_resumeIdFor'
  | '_resumeMap' | '_resumeMapCostImprecise' | '_resumeMapHistory'
  | '_resumeHeadPromotedFromHistory' | '_resumeMapLastCost' | '_resumeMapProvider'
  | '_resumeMapTimestamps' | '_resumeRejectedIds' | '_saveResumeMap' | '_sessionIdToKey'
  | '_trackPersistence' | 'applyIdleResetIfRequested' | 'finishIdleUnderLock'
  | 'runOneTurnWithRetry' | 'scheduleIdleDrain'
> {
  readonly _turnServices: Pick<SessionManager['_turnServices'],
    'beginSubmitInputs' | 'readRunnerPromptRevision' | 'submitInputCleanup'>
  _resolveDefaultWorkspaceCwd: SessionManager['_resolveDefaultWorkspaceCwd']
  _resolveExecutionModel: SessionManager['_resolveExecutionModel']
  _enterSessionCreateGate: SessionManager['_enterSessionCreateGate']
  consumePreStartStop?(peerId: string, clientMessageId: string): boolean
  authorityStateRuntime?: SessionManager['authorityStateRuntime']
  capsuleRuntime?: SessionManager['capsuleRuntime']
  getResumeStore?: SessionManager['getResumeStore']
  awaitResumeMapFlush: SessionManager['awaitResumeMapFlush']
  beginClientTurn: SessionManager['beginClientTurn']
  config: SessionManager['config']
  endClientTurn: SessionManager['endClientTurn']
  getOrCreate: SessionManager['getOrCreate']
  isRuntimeRecycleDraining: SessionManager['isRuntimeRecycleDraining']
  onCcbTaskNotification: SessionManager['onCcbTaskNotification']
  onCcbTaskNotificationDelivered: SessionManager['onCcbTaskNotificationDelivered']
  sessions: SessionManager['sessions']
}

function persistServerAuthoredTurn(
  args: Parameters<typeof persistServerAuthoredTurnOutcome>[0],
): Promise<boolean> {
  return persistServerAuthoredTurnOutcome(args).then((r) => r === 'acked' || r === 'skipped')
}

function buildCleanupDeps(host: SessionSubmitHost): SubmitCleanupDeps {
  return {
    ...host._turnServices.submitInputCleanup,
    getTurnActiveCheckpointGeneration,
    clearTurnOverflowContext,
    boxTurnMayIdle: boxIdleAdmission.boxTurnMayIdle,
    writeIdleCandidate: boxIdleAdmission.writeIdleCandidate,
    currentIdleSource: (dir, sessionKey) => {
      const s = host.sessions.get(sessionKey)
      if (s && !mayHaveBoxIdleState(s, undefined)) return undefined
      return boxIdleAdmission.currentIdleSource(dir, sessionKey)
    },
    isIdleCompactRejected: boxIdleAdmission.isRejected,
    releasePromptQueueSession: (s) => {
      host._promptQueueExecutions.delete(s)
      host._promptQueueExecutionKeys.delete(s.sessionKey)
    },
    scheduleIdleDrain: (s) => host.scheduleIdleDrain(s),
  }
}

function buildExternalTurnDeps(host: SessionSubmitHost): ExternalTurnDeps {
  return {
    getResumeMapId: (key) => host._resumeMap.get(key),
    trackPersistence: (p) => host._trackPersistence(p),
    persistServerAuthoredTurn,
    forgetResumeEntry: (key) => host._forgetResumeEntry(key),
    saveResumeMap: () => host._saveResumeMap(),
    isRuntimeRecycleDraining: () => host.isRuntimeRecycleDraining(),
    ownsPromptQueueExecutionFence: (key, fence) => host._ownsPromptQueueExecutionFence(key, fence),
    beginClientTurn: (s) => host.beginClientTurn(s),
    endClientTurn: (s, outcome, clientMessageId) => host.endClientTurn(s, outcome, clientMessageId),
    hasQueueExecutionSession: (s) => host._promptQueueExecutions.has(s),
    hasQueueExecutionKey: (key) => host._promptQueueExecutionKeys.has(key),
    hasDispatchFenceKey: (key) => host._promptQueueDispatchFences.has(key),
    addQueueExecution: (s) => {
      host._promptQueueExecutions.add(s)
      host._promptQueueExecutionKeys.add(s.sessionKey)
    },
    deleteQueueExecution: (s) => {
      host._promptQueueExecutions.delete(s)
      host._promptQueueExecutionKeys.delete(s.sessionKey)
    },
  }
}

/**
 * Returns false when this session cannot have Box native idle state on disk
 * (e.g. non-CCB engines like Codex/Antigravity/Grok/Cursor/ZCode, remote lanes,
 * or non-Box CCB models with no active/prior Box native context).
 * Short-circuiting avoids synchronous disk `readdirSync`/`readFileSync` on every turn.
 */
export function mayHaveBoxIdleState(
  session: AgentSession,
  opts: SubmitOpts | undefined,
  model?: string,
): boolean {
  if (
    (session._idleInternalTurns ?? 0) > 0 ||
    Boolean(session._idlePreExpiryActive) ||
    Boolean(session._idleRunning) ||
    Boolean(session._idlePreExpiryTimer) ||
    Boolean(session._idlePreExpirySource)
  ) {
    return true
  }
  if (session.providerTag && session.providerTag !== 'ccb') return false
  if (session.runner.executionBackend) return false
  if (session._boxContextOwner === BOX_NATIVE_CONTEXT_OWNER) {
    return true
  }
  const effectiveModel = model ?? session.model
  if (effectiveModel && isBoxApiModel(effectiveModel)) {
    return true
  }
  const execDesc = opts?.modelAuthority?.executionDescriptor as { contextOwner?: unknown } | undefined
  const nextContextOwner = typeof execDesc?.contextOwner === 'string' ? execDesc.contextOwner : undefined
  if (nextContextOwner === BOX_NATIVE_CONTEXT_OWNER) {
    return true
  }
  if (effectiveModel) return false
  // Minimal mock/stub sessions with neither providerTag nor model fall back safely.
  return session.providerTag === undefined
}

async function resolveIdleRecoveryUnderLock(
  host: SessionSubmitHost,
  session: AgentSession,
  opts: SubmitOpts | undefined,
  closeIdleWait: (() => void) | undefined,
  model?: string,
): Promise<void> {
  if (closeIdleWait || mayHaveBoxIdleState(session, opts, model)) {
    if (opts?.modelSwitchInternal === undefined) await host.applyIdleResetIfRequested(session)
    const barrier = boxIdleAdmission.readBarrier(paths.home, session.sessionKey)
    if (barrier && opts?.modelSwitchInternal === undefined) {
      try {
        await host.finishIdleUnderLock(session, barrier.source)
      } catch (error) {
        if (error instanceof Error && error.message === 'IDLE_RECOVERY_CORRUPT') throw error
        log.warn('box idle recovery remains unsafe', { sessionKey: session.sessionKey }, error)
        throw barrier.rejection()
      }
      barrier.assertReleased()
    }
  }
  endIdleWait(session)
  closeIdleWait?.()
  session._idleDeadline = undefined
  const execDesc = opts?.modelAuthority?.executionDescriptor as { contextOwner?: unknown } | undefined
  session._boxContextOwner = typeof execDesc?.contextOwner === 'string' ? execDesc.contextOwner : undefined
}

function applyRunnerServiceTier(
  session: AgentSession,
  opts: SubmitOpts | undefined,
  modelChanged: boolean,
  model: string | undefined,
): boolean {
  const maybeSetServiceTier = (
    session.runner as { setServiceTier?: (tier: ServiceTier | null, m: string | undefined) => string }
  ).setServiceTier
  if (!Object.prototype.hasOwnProperty.call(opts ?? {}, 'serviceTier') || typeof maybeSetServiceTier !== 'function') {
    return false
  }
  return (
    maybeSetServiceTier.call(
      session.runner,
      isServiceTier(opts?.serviceTier) ? opts.serviceTier : null,
      modelChanged ? model : session.runner.model,
    ) === 'restart'
  )
}

async function restartRunnerIfConfigChanged(args: {
  session: AgentSession
  traceId: string | undefined
  assertPrivacyStopped: () => void
  flags: {
    effortChanged: boolean
    modelChanged: boolean
    toolsetsChanged: boolean
    iuiChanged: boolean
    privacyChanged: boolean
    serviceTierChanged: boolean
  }
}): Promise<void> {
  const { session, traceId, flags } = args
  if (
    !flags.effortChanged &&
    !flags.modelChanged &&
    !flags.toolsetsChanged &&
    !flags.iuiChanged &&
    !flags.privacyChanged &&
    !flags.serviceTierChanged
  ) {
    return
  }
  log.info('runner_config_restart', {
    sessionKey: session.sessionKey,
    running: session.runner.isRunning,
    ...flags,
  })
  try {
    await restartRunnerForConfigChange(session.runner)
    if (flags.privacyChanged) args.assertPrivacyStopped()
  } catch (err) {
    if (flags.privacyChanged) {
      throw new Error('助手隐私设置尚未生效，本轮未发送；请稍后重试或新建会话。', { cause: err })
    }
    log.warn('effort/model/toolsets-change shutdown failed', {
      sessionKey: session.sessionKey,
      effortChanged: flags.effortChanged,
      modelChanged: flags.modelChanged,
      toolsetsChanged: flags.toolsetsChanged,
      iuiChanged: flags.iuiChanged,
      serviceTierChanged: flags.serviceTierChanged,
      ...(traceId ? { traceId } : {}),
    }, err)
  }
}

function runnerToolsetChange(session: AgentSession, opts: SubmitOpts | undefined) {
  const runner = session.runner as { setToolsets?: (value: ReturnType<typeof normalizeToolsetListForCompare>) => void; toolsets?: unknown }
  const set = runner.setToolsets
  const desired = normalizeToolsetListForCompare(opts?.toolsets)
  const changed = Object.prototype.hasOwnProperty.call(opts ?? {}, 'toolsets') &&
    typeof set === 'function' && !sameToolsetsForCompare(runner.toolsets, desired)
  return { changed, apply: () => set?.call(session.runner, desired) }
}

async function syncRunnerConfigBeforeTurn(args: {
  promptProof?: TurnPromptProof
  host: SessionSubmitHost
  session: AgentSession
  traceId: string | undefined
  effortLevel: string | null | undefined
  model: string | undefined
  opts: SubmitOpts | undefined
  assertSessionCurrent: () => void
}): Promise<void> {
  const { host, session, traceId, effortLevel, model, opts, assertSessionCurrent } = args
  if (traceId !== undefined) session.runner.setTraceId(traceId)
  else session.runner.setTraceId?.(undefined)
  session._currentTurnTraceId = traceId
  const revision = host._turnServices.readRunnerPromptRevision(session, assertSessionCurrent, args.promptProof)
  const [privacyChanged, desiredIui] = await revision.pending
  applyEngineRoutes(session.runner, opts)
  const prevEffort = session.runner.effortLevel
  const prevModel = session.runner.model
  const desiredEffort = effortLevel === null ? undefined : effortLevel
  const effortChanged = effortLevel !== undefined && prevEffort !== desiredEffort
  const modelChanged = model !== undefined && prevModel !== model
  const toolsets = runnerToolsetChange(session, opts)
  const toolsetsChanged = toolsets.changed
  const iuiChanged = revision.needsUiRestart(desiredIui)
  assertSessionCurrent()
  if (effortChanged) session.runner.setEffortLevel(desiredEffort)
  if (modelChanged) {
    session.runner.setModel(model)
    session.model = model ?? host.config.defaults.model ?? session.model
  }
  if (toolsetsChanged) toolsets.apply()
  const serviceTierChanged = applyRunnerServiceTier(session, opts, modelChanged, model)
  const maybeNeedsRestart = (
    session.runner as {
      needsRestartForConfigChange?: (changes: {
        effortChanged: boolean
        modelChanged: boolean
        toolsetsChanged: boolean
        prevEffort: string | undefined
        nextEffort: string | undefined
        prevModel: string | undefined
        nextModel: string | undefined
      }) => boolean
    }
  ).needsRestartForConfigChange
  const configParamRestartRequired =
    typeof maybeNeedsRestart === 'function'
      ? maybeNeedsRestart.call(session.runner, {
          effortChanged,
          modelChanged,
          toolsetsChanged,
          prevEffort,
          nextEffort: desiredEffort,
          prevModel,
          nextModel: modelChanged ? model : prevModel,
        })
      : effortChanged || modelChanged || toolsetsChanged
  await restartRunnerIfConfigChanged({
    session, traceId,
    assertPrivacyStopped: revision.assertPrivacyStopped,
    flags: {
      effortChanged: configParamRestartRequired && effortChanged,
      modelChanged: configParamRestartRequired && modelChanged,
      toolsetsChanged: configParamRestartRequired && toolsetsChanged,
      iuiChanged,
      privacyChanged,
      serviceTierChanged,
    },
  })
  if (Object.prototype.hasOwnProperty.call(opts ?? {}, 'platformGoal')) {
    const goal = opts?.platformGoal ? structuredClone(opts.platformGoal) : null
    session._platformGoal = goal
    await session.runner.setGoalState(goal)
  }
}

function compactionInProgress(): Error {
  return Object.assign(new Error(SESSION_COMPACT_IN_PROGRESS), { code: SESSION_COMPACT_IN_PROGRESS })
}

function cancelInFlightAutoCompaction(session: AgentSession, waitMs: number): boolean {
  let cancelled = cancelAutoCompaction(session.sessionKey)
  if (session._turnInternalCompact) {
    cancelled = true
    try {
      session._externalTurnAbort?.abort(new LogicalTurnInterruptError('system'))
    } catch (err) {
      log.debug('auto_compact_abort_failed', { sessionKey: session.sessionKey, err: String(err) })
    }
    try {
      session.runner.interrupt?.('system')
    } catch (err) {
      log.debug('auto_compact_runner_interrupt_failed', { sessionKey: session.sessionKey, err: String(err) })
    }
  }
  log.warn('auto_compact_wait_timeout', {
    sessionKey: session.sessionKey,
    waitMs,
    cancelled,
  })
  return cancelled
}

function assertSessionSubmitReady(host: SessionSubmitHost, session: AgentSession, opts: SubmitOpts | undefined): void {
  if (host.isRuntimeRecycleDraining()) throw new RuntimeRecycleDrainingError()
  if (!opts?._internalCompact && isSessionCompacting(session.sessionKey)) {
    throw compactionInProgress()
  }
}

function shouldBeginIdleWait(session: AgentSession, opts: SubmitOpts | undefined, model?: string): boolean {
  if (opts?.modelSwitchInternal !== undefined) return false
  if (
    (session._idleInternalTurns ?? 0) > 0 ||
    Boolean(session._idlePreExpiryActive) ||
    Boolean(session._idleRunning)
  ) {
    return true
  }
  if (!mayHaveBoxIdleState(session, opts, model)) return false
  return Boolean(boxIdleAdmission.currentIdleSource(paths.home, session.sessionKey))
}

function assertCompactWaitOwner(host: SessionSubmitHost, session: AgentSession, signal?: AbortSignal) {
  if (signal?.aborted) {
    throw Object.assign(new Error('DURABLE_DISPATCH_UNAVAILABLE'), { code: 'DURABLE_DISPATCH_UNAVAILABLE' })
  }
  if (session._plannedTeardown || session._replacing || host.sessions.get(session.sessionKey) !== session) {
    throw Object.assign(new Error('SYSTEM_INTERRUPT'), { code: 'SYSTEM_INTERRUPT' })
  }
}

// Keep this dispatch's Stop/lease subscription outside session.lock: native
// /compact may need to acquire that same lock to submit its internal turn.
async function waitForSubmitCompaction(
  host: SessionSubmitHost, session: AgentSession, opts: SubmitOpts | undefined,
  onEvent: (e: SessionStreamEvent) => void,
) {
  const signal = opts?.queueLifecycle?.signal
  const dispatch = opts?.dispatchContext
  const cmid = dispatch?.clientMessageId ?? opts?.replayLifecycle?.clientMessageId
  const waiter = watchCompactStop(host, session.peerId, cmid, dispatch, signal)
  let finishWait: (() => void) | undefined
  try {
    // Subscribe before the durable read so a racing queued CAS cannot be lost.
    if (dispatch && await isDispatchCancelledBeforeStart(dispatch)) return null
    if (!waiter.signal.aborted) finishWait = beginIdleWait(session, onEvent)
    const waitMs = opts?._autoCompactWaitTimeoutMs ?? AUTO_COMPACT_WAIT_TIMEOUT_MS
    const released = await waitForAutoCompaction(session.sessionKey, waitMs, waiter.signal)
    if (await isDispatchCancelledBeforeStart(dispatch)) return null
    if (!waiter.stoppedClient && isSessionAutoCompacting(session.sessionKey)) {
      assertCompactWaitOwner(host, session, signal)
      // A queued receipt has already acknowledged delivery. Drain that same
      // dispatch without interrupting a successor generation or resubmitting.
      const cancelled = !released && cancelInFlightAutoCompaction(session, waitMs)
      if (dispatch || cancelled) {
        const drainMs = dispatch
          ? DURABLE_AUTO_COMPACT_DRAIN_MS
          : Math.min(AUTO_COMPACT_CANCEL_GRACE_MS, Math.max(50, waitMs))
        await waitForAutoCompaction(session.sessionKey, drainMs, waiter.signal)
        if (await isDispatchCancelledBeforeStart(dispatch)) return null
      }
    }
    return { stoppedClient: waiter.stoppedClient }
  } finally {
    waiter.dispose()
    finishWait?.()
  }
}

function validateQueueTurn(host: SessionSubmitHost, session: AgentSession, opts?: SubmitOpts) {
  const queueTurn = opts?.queueLifecycle !== undefined
  validateSubmitQueueAdmission({
    session, queueTurn, queueExecutionFence: opts?.queueExecutionFence,
    ownsDispatchFence: host._ownsPromptQueueExecutionFence(session.sessionKey, opts?.queueExecutionFence),
    hasQueueExecutionSession: host._promptQueueExecutions.has(session),
    hasQueueExecutionKey: host._promptQueueExecutionKeys.has(session.sessionKey),
    hasDispatchFenceKey: host._promptQueueDispatchFences.has(session.sessionKey),
  })
  return queueTurn
}

function readInitialTurns(host: SessionSubmitHost, session: AgentSession) {
  if (session.turns !== 0) return Promise.resolve(session.turns)
  const legacyId = host._resumeMap.get(session.sessionKey)
  return getMaxTurnIdx(legacyId && legacyId !== session.sessionKey ? [session.sessionKey, legacyId] : [session.sessionKey])
}

function shouldNarrowRecall(session: AgentSession): boolean {
  return session.runner.supportsScopedMemoryHints === true && isEngineLocalTurnExempt() &&
    session.runner.executionTarget?.kind === 'local' && session.channel === 'webchat' &&
    !!session.userId && !session.parentSessionKey && !session.projectId && !session.turnChatProjectId &&
    !isRegisteredAssistantOrchestrator(session.sessionKey)
}

// Owned by one submission, never by the mutable session. Record each resource
// as soon as it exists so partial preparation follows the same cleanup path.
interface SubmitResources {
  closeIdleWait?: () => void
  closeHelpLogical?: () => void
  promptScope?: ReturnType<typeof beginMemoryPromptScope>
  memoryTurnPolicyLease?: Awaited<ReturnType<typeof acquireMemoryTurnLease>>
  contextTurn?: ContextTurnHandle
  recall?: ReturnType<typeof bindSubmitRecall>
  historyGuard?: PreInjectHistoryGuard
  pendingCheckpoint: PersistedCheckpointRecord | null
  checkpointAcked: boolean
  replayLifecycleStarted: boolean
  unhandledTurnError?: unknown
  postTurnHistoricalMessages?: readonly unknown[]
}

type SwitchAdmission = ReturnType<typeof resolveModelSwitchAdmission>
type SubmitInputs = ReturnType<SessionSubmitHost['_turnServices']['beginSubmitInputs']>

function bindSubmitRecall(args: {
  session: AgentSession
  inputs: SubmitInputs
  turnUserText: string
  memoryTurnPolicy: MemoryTurnPolicyDecision
  logicalTurnAbort: AbortController
  promptScope: ReturnType<typeof beginMemoryPromptScope>
  bindHints: boolean
  continuity: boolean
  narrow: boolean
}) {
  const { session, inputs, turnUserText, memoryTurnPolicy, logicalTurnAbort, promptScope, bindHints, continuity, narrow } = args
  // Overlap authorized recall with normal payload preparation. The
  // submit lock owns this scope, including overflow retries and aborts.
  const authority = inputs.contextAuthorities.mintTurn()
  const current = () => !!authority && !authority.revoked && !logicalTurnAbort.signal.aborted &&
    authority.expiresAt > Date.now() && promptScope.current()
  const stats = recallTrace()
  let provided = 0
  let turnRecall: Promise<(() => void) | undefined> | undefined
  if (bindHints) {
    const implicit = shouldEnableImplicitMemoryRecall({
      continuity,
      channel: session.channel,
      userId: session.userId,
      parentSessionKey: session.parentSessionKey,
      sessionKey: session.sessionKey,
      turnUserText,
      memoryTurnPolicy,
    })
    const semantic = {
      file: undefined, continuity, implicit, signal: logicalTurnAbort.signal,
      observe: stats.bind(implicit),
    }
    turnRecall = session.runner.bindTurnRecall?.(
      turnUserText, memoryTurnPolicy.allowed && current(), () => inputs.readRecall(semantic),
      { current, onProvided: count => { provided = count }, narrow, semantic },
    )
    // Prevent premature unhandledRejection while prepareSubmitRunnerPayload awaits before `await turnRecall`.
    turnRecall?.catch(() => undefined)
  }
  return { turnRecall, current, provided: () => provided, stats, completed: false }
}

async function prepareSubmitContext(turn: SerializedSubmit, args: {
  logicalTurnAbort: AbortController
  resources: SubmitResources
  parentMemoryPolicy: MemoryTurnPolicyDecision | undefined
  initialTurns: number
  privacyRunner: AgentSession['runner']
  assertSessionCurrent: () => void
  admission: Awaited<ReturnType<typeof applyRuntimeIdentityAdmission>>
}) {
  const { host, session, opts, userTextOrBlocks, modelSwitch } = turn
  const { logicalTurnAbort, resources, parentMemoryPolicy, initialTurns, privacyRunner, assertSessionCurrent, admission } = args
  const { consumingModelSwitch, transition } = modelSwitch
  session.turnChatProjectId = Object.prototype.hasOwnProperty.call(opts ?? {}, 'turnChatProjectId') ? opts?.turnChatProjectId : undefined
  session.lastUsedAt = Date.now()
  session.toolUseIdToName.clear()
  const turnUserText = extractCurrentUserText(userTextOrBlocks)
  if (!session._turnInternalCompact) session.currentUserText = turnUserText
  const directPolicy = classifyMemoryTurnPolicy(turnUserText, session.channel)
  const memoryTurnPolicy = session.parentSessionKey && directPolicy.allowed
    ? inheritMemoryTurnPolicy(parentMemoryPolicy ?? null)
    : directPolicy
  const skipEfficiencyNote =
    opts?.modelSwitchInternal !== undefined || isCcbSlashCommandPrompt(userTextOrBlocks)
  const bindHints = !skipEfficiencyNote && !consumingModelSwitch && !session._turnInternalCompact && !session._turnReadOnly
  const continuity = bindHints && wantsPersonalRecall(turnUserText, memoryTurnPolicy)
  const narrow = continuity && shouldNarrowRecall(session)
  const promptScope = beginMemoryPromptScope(session.sessionKey, session.agentId, memoryTurnPolicy.allowed, narrow)
  resources.promptScope = promptScope
  await promptScope.prepareRunner(session.runner, restartRunnerForConfigChange)
  assertSessionCurrent()
  const inputs = host._turnServices.beginSubmitInputs(host, session, turnUserText, memoryTurnPolicy.allowed, skipEfficiencyNote, (err) => {
    log.debug('efficiency guard prepare failed', { sessionKey: session.sessionKey, err: String(err) })
  })
  resources.memoryTurnPolicyLease = await acquireMemoryTurnLease(memoryTurnPolicyRecords, {
    sessionKey: session.sessionKey, decision: memoryTurnPolicy, logicalTurnAbort,
    interrupt: () => session.runner.interrupt(),
    onRefreshFailure: (err) => log.error('memory turn policy refresh failed; interrupting turn', { sessionKey: session.sessionKey, reason: memoryTurnPolicy.reason, err: String(err) }),
  })
  const { contextAuthorities } = inputs
  const contextTurn = contextAuthorities.beginTurn({
    memoryPolicy: memoryTurnPolicy, promptPrivacyFingerprint: (privacyRunner as PromptPrivacyRunner).promptPolicyFingerprint, identity: admission.context,
  })
  resources.contextTurn = contextTurn
  logicalTurnAbort.signal.addEventListener('abort', () => contextTurn?.rotate(), { once: true })
  if (!session._turnInternalCompact) session.currentAssistantBuf = ''
  session.runner.lastActivityAt = Date.now()
  if (session.turns === 0) session.turns = initialTurns
  const contextPrepDeps = inputs.context({ buildModeTitle, withBuildModeWorkflow })
  const recall = bindSubmitRecall({
    session, inputs, turnUserText, memoryTurnPolicy, logicalTurnAbort, promptScope, bindHints, continuity, narrow,
  })
  resources.recall = recall
  const prep = await prepareSubmitRunnerPayload({
    session, userTextOrBlocks, opts, consumingModelSwitch, transition, deps: contextPrepDeps,
    onHistoryGuard: (guard) => { resources.historyGuard = guard },
  })
  if (prep.effectiveMasterHistoricalMessages) resources.postTurnHistoricalMessages = prep.effectiveMasterHistoricalMessages
  const assistantTail = skipEfficiencyNote || consumingModelSwitch ? undefined : await inputs.readTail()
  if (recall.turnRecall) await recall.turnRecall
  return { inputs, prep, assistantTail, recall }
}

type PreparedSubmit = Awaited<ReturnType<typeof prepareSubmitContext>>

// Check authority synchronously at handoff, not before the last await. A
// revocation must also strip the hint from every overflow retry payload.
function finalizeSubmitTail(session: AgentSession, prepared: PreparedSubmit) {
  const { recall } = prepared
  let { assistantTail } = prepared
  if (assistantTail?.withoutMemory !== undefined && !recall.current()) {
    assistantTail = { ...assistantTail, text: assistantTail.withoutMemory ?? '', providedMemoryCount: 0 }
  }
  if (recall.turnRecall || assistantTail?.providedMemoryCount || assistantTail?.acknowledge) beginCheckpointTurnOutcome(session)
  prepared.assistantTail = assistantTail
}

function acknowledgeSubmit(turn: SerializedSubmit, logicalTurnAbort: AbortController, prepared: PreparedSubmit) {
  const { host, session, requestId, opts } = turn
  const { assistantTail, recall, prep } = prepared
  if (!logicalTurnAbort.signal.aborted && hasCompletedTurnReceipt(session)) {
    recall.completed = true
    assistantTail?.acknowledge?.()
    const count = recall.provided() + (assistantTail?.providedMemoryCount ?? 0)
    if (count && session._currentTurnIndex) host._trackPersistence(recordProvidedMemoryHints(
      session.sessionKey, session.agentId, session._currentTurnIndex, count,
    ))
  }
  return ackTurnCheckpointOnSuccess({
    session, activeCkptGen: getTurnActiveCheckpointGeneration(session) ?? prep.pendingCheckpoint?.generation,
    opts, requestId, authorityStateRuntime: host.authorityStateRuntime,
  })
}

async function cleanupSubmitContext(
  session: AgentSession, resources: SubmitResources, modelSwitch: SwitchAdmission, deps: SubmitCleanupDeps,
) {
  const { recall, contextTurn, memoryTurnPolicyLease, closeIdleWait, closeHelpLogical, pendingCheckpoint, checkpointAcked } = resources
  if (recall?.turnRecall) {
    try {
      const disposeRecall = await recall.turnRecall
      disposeRecall?.()
      const detail = recall.stats.snapshot(recall.provided(), recall.completed)
      if (detail) log.info('memory_recall_outcome', detail)
    } catch (err) {
      log.warn('turn recall cleanup failed', { sessionKey: session.sessionKey, err: String(err) })
    }
  }
  try {
    await runSubmitPreBarrierCleanup({ session, closeIdleWait, closeHelpLogical, ...modelSwitch, checkpointAcked, pendingCheckpoint, deps })
  } catch (err) {
    log.warn('submit pre-barrier cleanup failed', { sessionKey: session.sessionKey, err: String(err) })
  }
  try {
    contextTurn?.end()
  } catch (err) {
    log.warn('context turn end failed', { sessionKey: session.sessionKey, err: String(err) })
  }
  try {
    await memoryTurnPolicyLease?.stop()
  } catch (err) {
    log.warn('memory turn policy cleanup failed', { sessionKey: session.sessionKey, err: String(err) })
  }
}

function detachStuckSession(host: SessionSubmitHost, dirty: AgentSession) {
  if (host.sessions?.get(dirty.sessionKey) === dirty) host.sessions.delete(dirty.sessionKey)
  if (host._sessionIdToKey?.get(dirty.peerId) === dirty.sessionKey && !host.sessions?.has(dirty.sessionKey)) {
    host._sessionIdToKey.delete(dirty.peerId)
  }
}

function scheduleSubmitFollowUp(
  turn: SerializedSubmit, idleFollowUp: boolean, logicalTurnAbort: AbortController, resources: SubmitResources,
) {
  const { host, session, opts, model } = turn
  if (idleFollowUp) host.scheduleIdleDrain(session)
  else if (
    !resources.unhandledTurnError &&
    !logicalTurnAbort.signal.aborted &&
    !opts?._internalCompact &&
    opts?.modelSwitchInternal === undefined
  ) {
    schedulePostTurnAutoCompact(
      host as unknown as import('./sessionLifecycle.js').SessionLifecycleHost,
      session,
      {
        model,
        modelAuthority: opts?.modelAuthority,
        historicalMessages: resources.postTurnHistoricalMessages,
      },
    )
  }
}

// Resolve both reads at once. A durable cancellation takes precedence over a
// failed identity read, and must never mutate or restart the existing runner.
function readSubmitAdmission(session: AgentSession, opts: SubmitOpts | undefined) {
  return Promise.all([
    isDispatchCancelledBeforeStart(opts?.dispatchContext),
    resolveRuntimeIdentityAdmissionCandidate(session).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ])
}

function finalizeSubmitState(
  turn: SerializedSubmit, resources: SubmitResources, logicalTurnAbort: AbortController, deps: SubmitCleanupDeps,
) {
  const { session, opts, queueTurn } = turn
  try {
    return finalizeSubmitReplayAndState({
      session, opts, replayLifecycleStarted: resources.replayLifecycleStarted,
      unhandledTurnError: resources.unhandledTurnError, logicalTurnAbort, queueTurn, deps,
    })
  } catch (err) {
    log.warn('submit replay/state finalize failed', { sessionKey: session.sessionKey, err: String(err) })
    return false
  }
}

export async function submit(
  this: SessionSubmitHost,
  session: AgentSession,
  userTextOrBlocks: TurnUserInput,
  onEvent: (e: SessionStreamEvent) => void,
  effortLevel?: string | null,
  model?: string,
  requestId?: string,
  traceId?: string,
  optsArg?: SubmitOpts,
  legacyOpts?: SubmitOpts,
): Promise<void> {
  const opts = optsArg ?? legacyOpts
  const pipeline = new PassiveStageTiming(
    { engine: session.runner.engineId, traceId, ...dispatchTimingFields(opts?.dispatchContext) },
    fields => log.info('turn_pipeline_timing', { ...fields }),
  )
  if (shouldRefreshSessionIdentity(session, opts)) {
    session = await this.getOrCreate(buildIdentityRefreshOpts(session, model, opts))
  }
  cancelScheduledPostTurnAutoCompact(session.sessionKey)
  let stoppedClient: string | undefined
  if (!opts?._internalCompact && isSessionAutoCompacting(session.sessionKey)) {
    const waited = await waitForSubmitCompaction(this, session, opts, onEvent)
    if (!waited) return
    assertCompactWaitOwner(this, session, opts?.queueLifecycle?.signal)
    stoppedClient = waited.stoppedClient
  }
  if (!stoppedClient) assertSessionSubmitReady(this, session, opts)
  if (!checkSubmitCommercialAndBillingGuards({
    session, requestId, traceId, modelSwitchInternal: opts?.modelSwitchInternal, onEvent,
    isCommercialManagedRuntime, isEngineLocalTurnExempt,
  })) return
  const queueTurn = validateQueueTurn(this, session, opts)
  if (stoppedClient) {
    // Reuse the zero-submit running CAS and terminal tape. The preceding native
    // /compact can still own session.lock and the live turn's mutable fields.
    const cancelled: AgentSession = {
      ...session, _turnInternalCompact: false, _currentDispatch: undefined, _currentTurnTraceId: traceId,
      _platformGoal: opts?.platformGoal, _durableDelegateRuntimeEvents: undefined, _pendingAgentGroups: undefined,
      _sealedOwnerTurnKeys: undefined, _ackedExactOwnerRuns: undefined,
      _recentTerminalRing: session._recentTerminalRing ??= [],
    }
    return this.runOneTurnWithRetry(
      cancelled, '', onEvent, requestId, traceId, undefined, undefined, stoppedClient,
      opts?.dispatchContext, opts?.queueLifecycle, AbortSignal.abort(new LogicalTurnInterruptError('user')),
    )
  }
  const modelSwitch = resolveModelSwitchAdmission(session, model, opts)
  pipeline.once('precompact_start')
  const compact = await maybeAutoCompactBeforeTurn(
    this as unknown as import('./sessionLifecycle.js').SessionLifecycleHost, session, userTextOrBlocks, onEvent,
    model && model !== session.model ? { ...opts, submittedModel: model } : opts,
  )
  pipeline.once(compact.compacted ? 'precompact_completed' :
    compact.reason === 'native_headroom' || compact.reason === 'deferred_post_turn' ? 'precompact_deferred' : 'precompact_exit')
  return runSerializedSubmit({
    host: this, session, userTextOrBlocks, onEvent, effortLevel, model, requestId, traceId,
    opts, pipeline, queueTurn, modelSwitch,
  })
}

interface SerializedSubmit {
  host: SessionSubmitHost
  session: AgentSession
  userTextOrBlocks: TurnUserInput
  onEvent: (event: SessionStreamEvent) => void
  effortLevel?: string | null
  model?: string
  requestId?: string
  traceId?: string
  opts?: SubmitOpts
  pipeline: PassiveStageTiming
  queueTurn: boolean
  modelSwitch: SwitchAdmission
}

function handleSubmitFailure(
  err: unknown, turn: SerializedSubmit, resources: SubmitResources,
  logicalTurnAbort: AbortController, logicalTurnRun: Promise<void> | null,
) {
  const { host, session, traceId, onEvent } = turn
  if (!isTurnIdleTimeoutError(err)) {
    resources.historyGuard?.restoreIfNotStarted(logicalTurnRun)
    resources.unhandledTurnError = err
    throw err
  }
  return handleTurnIdleTimeoutError({
    err, session, traceId, logicalTurnAbort, logicalTurnRun, onEvent,
    trackPersistence: (p) => host._trackPersistence(p),
    onDetachedStuckSession: (dirty) => detachStuckSession(host, dirty),
  })
}

async function runSerializedSubmit(turn: SerializedSubmit): Promise<void> {
  const { host, session, userTextOrBlocks, onEvent, effortLevel, model, requestId, traceId,
    opts, pipeline, queueTurn, modelSwitch } = turn
  const { transition, consumingModelSwitch } = modelSwitch
  pipeline.once('submit_lock_wait')
  const prev = session.lock
  let release: () => void = () => {}
  let memoryTurnBarrier: KernelFileLock | undefined
  let acquireBarrierPromise: Promise<void> | undefined
  const resources: SubmitResources = {
    pendingCheckpoint: null, checkpointAcked: false, replayLifecycleStarted: false,
    postTurnHistoricalMessages: opts?.historicalMessages,
  }
  const logicalTurnAbort = new AbortController()
  let logicalTurnRun: Promise<void> | null = null
  if (queueTurn) { host._promptQueueExecutions.add(session); host._promptQueueExecutionKeys.add(session.sessionKey) }
  session.lock = new Promise<void>((r) => (release = r))
  cancelIdlePreExpiry(session)
  session._activeTurnCount = (session._activeTurnCount ?? 0) + 1
  try {
    if (shouldBeginIdleWait(session, opts, model)) resources.closeIdleWait = beginIdleWait(session, onEvent)
    await prev
    applySubmitTurnFlags(session, opts, onEvent)
    if (opts?.creditBudgetFen !== undefined) session._turnCreditBudgetFen = opts.creditBudgetFen
    pipeline.once('submit_lock_acquired')
    await resolveIdleRecoveryUnderLock(host, session, opts, resources.closeIdleWait, model)
    const [cancelledBeforeStart, identity] = await readSubmitAdmission(session, opts)
    if (cancelledBeforeStart) return
    if (!identity.ok) throw identity.error
    const candidate = identity.value
    const admission = await applyRuntimeIdentityAdmission(session, candidate, restartRunnerForConfigChange)
    session._externalTurnAbort = logicalTurnAbort
    resources.replayLifecycleStarted = startReplayLifecycleSafely(session, opts?.replayLifecycle)
    const privacyRunner = session.runner
    const assertSessionCurrent = () => {
      if (session._plannedTeardown || session._replacing || session.runner !== privacyRunner) {
        throw new Error('SESSION_PRIVACY_OPERATION_CANCELLED')
      }
    }
    acquireBarrierPromise = (async () => {
      if (isCommercialManagedRuntime() && session.channel !== 'auto-dream') {
        memoryTurnBarrier = await new MemoryDir(session.agentId).acquireSharedBarrier({
          totalBudgetMs: 60_000, perAttemptMs: 5_000, retryDelayMs: 100,
        })
      }
      pipeline.once('memory_barrier_acquired')
    })()
    const parentMemoryPolicyPromise = session.parentSessionKey ? readMemoryTurnPolicy(session.parentSessionKey) : undefined
    const initialTurnsPromise = readInitialTurns(host, session)
    const [, , parentMemoryPolicy, initialTurns] = await Promise.all([
      acquireBarrierPromise,
      syncRunnerConfigBeforeTurn({ host, session, traceId, effortLevel, model, opts, assertSessionCurrent, promptProof: candidate.promptProof }),
      parentMemoryPolicyPromise,
      initialTurnsPromise,
    ])
    pipeline.once('runner_config_ready')
    const prepared = await prepareSubmitContext(turn, {
      logicalTurnAbort, resources, parentMemoryPolicy, initialTurns, privacyRunner, assertSessionCurrent, admission,
    })
    finalizeSubmitTail(session, prepared)
    const { inputs, prep, assistantTail } = prepared
    resources.pendingCheckpoint = prep.pendingCheckpoint
    assertSessionCurrent()
    resources.closeHelpLogical = getSystemHelpRelay(host)?.begin(session, opts?.systemHelpBootstrap)
    const watchdog = createTurnLivenessWatchdog({ session, logicalTurnAbort, pickIdleTimeoutMs })
    pipeline.once('context_ready')
    beginTurnOverflowContext(session, userTextOrBlocks, resources.pendingCheckpoint?.generation, prep.effectiveMasterHistoricalMessages ?? undefined)
    const effectiveOnEvent = wrapOnEventForHeadlessPermissionAutoDeny({ session, onEvent })
    logicalTurnRun = host.runOneTurnWithRetry(
      session, inputs.withAssistantTail(prep.runnerPayload, assistantTail), effectiveOnEvent, requestId, traceId, opts?.collabAgentPolicy, opts?.modelAuthority,
      opts?.replayLifecycle?.clientMessageId, opts?.dispatchContext, opts?.queueLifecycle, logicalTurnAbort.signal,
      consumingModelSwitch ? [] : prep.contextOverflowRetryInputs.map(input => inputs.withAssistantTail(input, assistantTail)),
      opts?.automaticRetryState,
      consumingModelSwitch ? transition : undefined, opts?.grokExecutionDescriptor, resources.historyGuard?.restore,
    )
    try {
      await Promise.race([logicalTurnRun, watchdog.promise])
      resources.checkpointAcked = acknowledgeSubmit(turn, logicalTurnAbort, prepared)
    } finally { watchdog.stop() }
  } catch (err: unknown) {
    await handleSubmitFailure(err, turn, resources, logicalTurnAbort, logicalTurnRun)
  } finally {
    const cleanupDeps = buildCleanupDeps(host)
    let idleFollowUp = false
    try {
      await cleanupSubmitContext(session, resources, modelSwitch, cleanupDeps)
      await acquireBarrierPromise?.catch((err) => {
        log.debug('memory barrier await rejected during cleanup', { sessionKey: session.sessionKey, err: String(err) })
      })
      await memoryTurnBarrier?.release().catch((err) => {
        log.warn('memory barrier release failed', { sessionKey: session.sessionKey, err: String(err) })
      })
      idleFollowUp = finalizeSubmitState(turn, resources, logicalTurnAbort, cleanupDeps)
    } finally {
      resources.promptScope?.end()
      release()
    }
    scheduleSubmitFollowUp(turn, idleFollowUp, logicalTurnAbort, resources)
  }
}

function adoptExistingSessionMetadata(
  existing: AgentSession,
  opts: GetOrCreateOpts,
  nextFingerprint: string | undefined,
  identityCreationOpts: AgentSession['_identityCreationOpts'],
  useAdoptRunContext: boolean,
): AgentSession {
  existing.lastUsedAt = Date.now()
  if (opts.title && (!existing.title || existing.title === 'New conversation')) existing.title = opts.title
  if (opts.userId && !existing.userId) existing.userId = opts.userId
  if (opts.repoSessionId && !existing.repoSessionId) existing.repoSessionId = opts.repoSessionId
  if (opts.parentSessionKey && !existing.parentSessionKey) existing.parentSessionKey = opts.parentSessionKey
  if (opts.projectId !== undefined) existing.projectId = opts.projectId
  if (nextFingerprint) existing.contextFingerprint = nextFingerprint
  if (opts.runContext) {
    existing.runContext = useAdoptRunContext
      ? adoptRunContext(existing.runContext, opts.runContext)
      : opts.runContext
  }
  existing._identityCreationOpts = identityCreationOpts
  return existing
}

async function reconcileCanonicalSessionAfterLock(args: {
  host: SessionSubmitHost
  existing: AgentSession
  opts: GetOrCreateOpts
  identityAgentFingerprint: string | undefined
  identityCreationOpts: AgentSession['_identityCreationOpts']
  engineId: string
  executionModel: string
  executionBackend: ReturnType<typeof cc5SessionBackend>
  hasAuthorizedMigration: boolean
  workspaceMode: NonNullable<GetOrCreateOpts['workspaceMode']>
  nextFingerprint: string | undefined
}): Promise<{ reused: AgentSession } | { canonical: AgentSession }> {
  const { host, opts, identityAgentFingerprint, identityCreationOpts, engineId, executionModel, executionBackend, hasAuthorizedMigration, workspaceMode, nextFingerprint } = args
  let existing = args.existing
  await existing.lock
  const canonical = host.sessions.get(opts.sessionKey)
  if (canonical && canonical !== existing) {
    await canonical.lock
    if (
      canonical.runner.executionBackend &&
      !sameRemoteExecutionBackend(canonical.runner.executionBackend, executionBackend) &&
      !hasAuthorizedMigration &&
      !isRemoteExecutionGenerationAdvance(canonical.runner.executionBackend, executionBackend)
    ) {
      throw new Error('CC5_BACKEND_SCOPE_CHANGED')
    }
    const desiredEngineNow =
      opts.model !== undefined || opts.executionAuthority !== undefined || requiresNativeCodex(opts.agent.provider)
        ? engineId
        : canonical.providerTag
    const canonicalDiff = needsSessionReplacement({
      session: canonical, opts, identityAgentFingerprint, desiredEngine: desiredEngineNow, executionModel, executionBackend, workspaceMode,
    })
    if (!canonicalDiff.needsReplace) {
      return { reused: adoptExistingSessionMetadata(canonical, opts, nextFingerprint, identityCreationOpts, false) }
    }
    existing = canonical
    existing._replacing = true
  }
  return { canonical: existing }
}

async function executeExistingSessionReplacement(args: {
  host: SessionSubmitHost
  existing: AgentSession
  opts: GetOrCreateOpts
  identity: Awaited<ReturnType<typeof resolveRuntimeExecutionAgent>>
  identityAgentFingerprint: string | undefined
  identityCreationOpts: AgentSession['_identityCreationOpts']
  engineId: string
  desiredEngine: string
  executionModel: string
  executionBackend: ReturnType<typeof cc5SessionBackend>
  hasAuthorizedMigration: boolean
  workspaceMode: NonNullable<GetOrCreateOpts['workspaceMode']>
  nextFingerprint: string | undefined
  diff: ReturnType<typeof needsSessionReplacement>
  replacementNotice: AgentSession['_contextRebuildNotice']
  assertFreshBackendTarget: (current: AgentSession | undefined) => Promise<void>
}): Promise<
  | { reused: AgentSession }
  | {
      reused?: undefined
      existing: AgentSession
      identityRefreshSession: AgentSession | undefined
      contextRebuildNotice: AgentSession['_contextRebuildNotice']
    }
> {
  const { host, opts, identity, identityAgentFingerprint, identityCreationOpts, engineId, desiredEngine, executionModel, executionBackend, hasAuthorizedMigration, workspaceMode, nextFingerprint, diff, replacementNotice } = args
  let existing = args.existing
  existing._replacing = true
  let identityRefreshSession: AgentSession | undefined
  let contextRebuildNotice: AgentSession['_contextRebuildNotice'] = replacementNotice
  try {
    const reconciled = await reconcileCanonicalSessionAfterLock({
      host, existing, opts, identityAgentFingerprint, identityCreationOpts, engineId,
      executionModel, executionBackend, hasAuthorizedMigration, workspaceMode, nextFingerprint,
    })
    if ('reused' in reconciled) return { reused: reconciled.reused }
    existing = reconciled.canonical
    if (executionBackend && !sameRemoteExecutionBackend(existing.runner.executionBackend, executionBackend)) {
      await args.assertFreshBackendTarget(existing)
    }
    const resolveWorkspaceCwd =
      host._resolveDefaultWorkspaceCwd ??
      resolveGatewayPort<SessionSubmitHost['_resolveDefaultWorkspaceCwd']>('resolveDefaultWorkspaceCwd')
    const canRefresh = computeCanIdentityRefresh({
      existing, identityContext: identity.context, opts, identityAgentFingerprint, targetEngine: engineId, executionModel,
      cursorTransportChanged: diff.cursorTransportChanged, backendChanged: diff.backendChanged,
      workspaceModeChanged: diff.workspaceModeChanged, workspaceCwdChanged: diff.workspaceCwdChanged,
      projectIdChanged: diff.projectIdChanged, workspaceMode, resolveDefaultWorkspaceCwd: resolveWorkspaceCwd,
    })
    identityRefreshSession = canRefresh ? existing : undefined
    contextRebuildNotice = await resolveReplacementRebuildNotice({
      existing, sessionKey: opts.sessionKey, legacyId: host._resumeMap.get(opts.sessionKey), replacementNotice,
    })
    await shutdownReplacedSession({
      existing, sessionKey: opts.sessionKey, executionBackend, identityRefreshSession,
      engineChanged: existing.providerTag !== desiredEngine, workspaceModeChanged: diff.workspaceModeChanged,
      deleteSessionIfCanonical: (key, expected) => {
        if (host.sessions.get(key) === expected) host.sessions.delete(key)
      },
    })
  } catch (err) {
    if (executionBackend || existing.runner.executionBackend) {
      existing._replacing = false
      throw err
    }
    if (identityRefreshSession) throw err
    log.warn(
      'session-replacement shutdown failed',
      { sessionKey: opts.sessionKey, engineChanged: existing.providerTag !== desiredEngine, workspaceModeChanged: diff.workspaceModeChanged },
      err,
    )
    if (host.sessions.get(opts.sessionKey) === existing) host.sessions.delete(opts.sessionKey)
  }
  return { existing, identityRefreshSession, contextRebuildNotice }
}

function replacementNoticeForBackend(
  host: SessionSubmitHost, existing: AgentSession, opts: GetOrCreateOpts, desiredEngine: AgentSession['providerTag'],
  executionBackend: ReturnType<typeof cc5SessionBackend>, diff: ReturnType<typeof needsSessionReplacement>,
): AgentSession['_contextRebuildNotice'] {
  const generationAdvancedOnly =
    isRemoteExecutionGenerationAdvance(existing.runner.executionBackend, executionBackend) &&
    existing.providerTag === desiredEngine &&
    existing.agentId === opts.agent.id &&
    !diff.cursorTransportChanged &&
    !diff.workspaceModeChanged &&
    !diff.workspaceCwdChanged &&
    !diff.projectIdChanged
  const resumingBoundRemoteOverEmptyPreheat =
    !existing.turns &&
    !existing.runner.nativeSessionId &&
    !existing.runner.executionBackend &&
    executionBackend !== undefined &&
    normalizeEngineTag(host._resumeMapProvider.get(opts.sessionKey)) === desiredEngine
  if (resumingBoundRemoteOverEmptyPreheat || generationAdvancedOnly) return undefined
  return existing.providerTag !== desiredEngine ? 'engine-switch' : 'native-resume-loss'
}

async function resolveOrReplaceExistingSession(args: {
  host: SessionSubmitHost
  existing: AgentSession
  opts: GetOrCreateOpts
  identity: Awaited<ReturnType<typeof resolveRuntimeExecutionAgent>>
  identityAgentFingerprint: string | undefined
  identityCreationOpts: AgentSession['_identityCreationOpts']
  engineId: string
  executionModel: string
  executionBackend: ReturnType<typeof cc5SessionBackend>
  hasAuthorizedMigration: boolean
  ownsDispatchFence: boolean
  workspaceMode: NonNullable<GetOrCreateOpts['workspaceMode']>
  assertFreshBackendTarget: (current: AgentSession | undefined) => Promise<void>
}): Promise<
  | { reused: AgentSession }
  | {
      reused?: undefined
      existing: AgentSession
      identityRefreshSession: AgentSession | undefined
      contextRebuildNotice: AgentSession['_contextRebuildNotice']
    }
> {
  const { host, existing, opts, identityAgentFingerprint, identityCreationOpts, engineId, executionModel, executionBackend, ownsDispatchFence, workspaceMode } = args
  const desiredEngine =
    opts.model !== undefined || opts.executionAuthority !== undefined || requiresNativeCodex(opts.agent.provider)
      ? engineId
      : existing.providerTag
  const nextProjectId = opts.projectId === undefined ? (existing.projectId ?? null) : opts.projectId
  const nextFingerprint = opts.contextFingerprint ?? (await computeSessionContextFingerprint(nextProjectId, opts.assetsRevision))
  const diff = needsSessionReplacement({
    session: existing, opts, identityAgentFingerprint, desiredEngine, executionModel, executionBackend, workspaceMode,
  })
  if (!diff.needsReplace) {
    return { reused: adoptExistingSessionMetadata(existing, opts, nextFingerprint, identityCreationOpts, true) }
  }
  log.info('session_runner_replace', {
    sessionKey: opts.sessionKey,
    agentChanged: existing.agentId !== opts.agent.id,
    identityChanged: existing._identityAgentFingerprint !== identityAgentFingerprint,
    engineChanged: existing.providerTag !== desiredEngine,
    cursorTransportChanged: diff.cursorTransportChanged,
    backendChanged: diff.backendChanged,
    workspaceModeChanged: diff.workspaceModeChanged,
    workspaceCwdChanged: diff.workspaceCwdChanged,
    projectIdChanged: diff.projectIdChanged,
  })
  const replacementNotice = replacementNoticeForBackend(host, existing, opts, desiredEngine, executionBackend, diff)
  if (
    host._promptQueueExecutionKeys.has(opts.sessionKey) ||
    (host._promptQueueDispatchFences.has(opts.sessionKey) && !ownsDispatchFence)
  ) {
    throw new Error('PROMPT_QUEUE_EXECUTION_INVARIANT: engine switch cannot replace an active queue session')
  }
  return executeExistingSessionReplacement({
    ...args, desiredEngine, nextFingerprint, diff, replacementNotice,
  })
}

async function buildInitialOrRefreshedSession(args: {
  host: SessionSubmitHost
  opts: GetOrCreateOpts
  existing: AgentSession | undefined
  identityRefreshSession: AgentSession | undefined
  identity: Awaited<ReturnType<typeof resolveRuntimeExecutionAgent>>
  identityAgentFingerprint: string | undefined
  identityCreationOpts: AgentSession['_identityCreationOpts']
  engineId: string
  executionModel: string
  workspaceMode: NonNullable<GetOrCreateOpts['workspaceMode']>
  cwd: string
  repoSessionId: string | undefined
  runner: AgentSession['runner']
  notice: AgentSession['_contextRebuildNotice']
  resumeTransportMismatch: boolean
}): Promise<AgentSession> {
  const { host, opts, existing, identityRefreshSession, identity, identityAgentFingerprint, identityCreationOpts, engineId, executionModel, workspaceMode, cwd, repoSessionId, runner, notice, resumeTransportMismatch } = args
  const now = Date.now()
  if (identityRefreshSession) {
    identityRefreshSession.runner = runner
    identityRefreshSession._identityAgentFingerprint = identityAgentFingerprint
    identityRefreshSession._identityCreationOpts = identityCreationOpts
    identityRefreshSession._identityCompat = identity.context
    identityRefreshSession.agentProvider = opts.agent.provider
    identityRefreshSession._contextRebuildNotice = notice
    identityRefreshSession._forceHistoricalContextOnFirstTurn = resumeTransportMismatch || undefined
    identityRefreshSession._historicalContextInjected = false
    identityRefreshSession._historicalContextInjectedKey = undefined
    identityRefreshSession.lastUsedAt = now
    return identityRefreshSession
  }
  return {
    _identityAgentFingerprint: identityAgentFingerprint, _identityCreationOpts: identityCreationOpts,
    _identityCompat: opts.hermeticNoTools ? undefined : identity.context,
    sessionKey: opts.sessionKey, agentId: opts.agent.id, channel: opts.channel ?? 'webchat', peerId: opts.peerId ?? 'unknown',
    userId: opts.userId, workspaceMode, workspaceCwd: cwd, projectId: opts.projectId,
    ...(opts.desktopProjectRoot ? { desktopProjectRoot: opts.desktopProjectRoot } : {}),
    contextFingerprint: opts.contextFingerprint ?? (await computeSessionContextFingerprint(opts.projectId, opts.assetsRevision)),
    runContext: opts.runContext, frozenProjectContext: opts.frozenProjectContext,
    repoSessionId,
    title: opts.title ?? 'New conversation', parentSessionKey: opts.parentSessionKey,
    _billingParentTurnKey: opts.usageAttribution?.parentTurnKey,
    _usageAttribution: opts.usageAttribution ? { ...opts.usageAttribution } : undefined,
    startedAt: now, runner, ccbSessionId: null, lock: Promise.resolve(), lastUsedAt: now,
    totalCostUSD: host._lastCostFor(opts.sessionKey, engineId) ?? 0,
    costImprecise: host._costImpreciseFor(opts.sessionKey, engineId),
    totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheCreationTokens: 0, turns: 0,
    _lastCcbCumulativeCost: host._lastCostFor(opts.sessionKey, engineId) ?? 0, model: executionModel,
    ...(existing?._modelSwitchTransition ? { _modelSwitchTransition: existing._modelSwitchTransition } : {}),
    toolUseIdToName: new Map(), executionTarget: { kind: 'local' }, providerTag: engineId, agentProvider: opts.agent.provider,
    _contextRebuildNotice: notice, _forceHistoricalContextOnFirstTurn: resumeTransportMismatch || undefined,
  }
}

function forgetLocalResumeForMigration(host: SessionSubmitHost, key: string): void {
  const store = host.getResumeStore?.()
  if (store) {
    store.forget(key)
    return
  }
  host._resumeMap.delete(key)
  host._resumeMapTimestamps.delete(key)
  host._resumeMapProvider.delete(key)
  host._resumeMapLastCost.delete(key)
  host._resumeMapCostImprecise.delete(key)
  host._resumeMapHistory.delete(key)
  host._resumeHeadPromotedFromHistory.delete(key)
}

/**
 * P0 B1 exit boundary: `createEngine` never receives the legacy shared session `contextFile(sessionKey)`.
 * Non-Broker / persistent engines (`!isSystemHelpBrokerEngineSupported`) are denied System Help projection;
 * supported Broker engines project verified per-attempt credentials strictly through ToolBroker.
 */
function resolveEngineCreateSystemHelpContextFile(engineId: string): undefined {
  if (!isSystemHelpBrokerEngineSupported(engineId)) return undefined
  return undefined
}

function needsHistoricalResume(
  opts: GetOrCreateOpts, runner: AgentSession['runner'], hadSameProviderResume: boolean, mappedResumeId?: string,
): boolean {
  if (opts.hermeticNoTools || !hadSameProviderResume) return false
  return !mappedResumeId || Boolean(runner.isResumeIdCompatible && !runner.isResumeIdCompatible(mappedResumeId))
}

async function createAndRegisterSession(args: {
  host: SessionSubmitHost
  opts: GetOrCreateOpts
  existing: AgentSession | undefined
  identityRefreshSession: AgentSession | undefined
  identity: Awaited<ReturnType<typeof resolveRuntimeExecutionAgent>>
  identityAgentFingerprint: string | undefined
  identityCreationOpts: AgentSession['_identityCreationOpts']
  engineId: string
  executionModel: string
  executionBackend: ReturnType<typeof cc5SessionBackend>
  hasAuthorizedMigration: boolean
  workspaceMode: NonNullable<GetOrCreateOpts['workspaceMode']>
  repoSessionId: string | undefined
  contextRebuildNotice: AgentSession['_contextRebuildNotice']
}): Promise<AgentSession> {
  const { host, opts, existing, identityRefreshSession, identity, identityAgentFingerprint, identityCreationOpts, engineId, executionModel, executionBackend, hasAuthorizedMigration, workspaceMode, repoSessionId } = args
  const resolveWorkspaceCwd =
    host._resolveDefaultWorkspaceCwd ??
    resolveGatewayPort<SessionSubmitHost['_resolveDefaultWorkspaceCwd']>('resolveDefaultWorkspaceCwd')
  const cwd = opts.workspaceCwd ?? opts.agent.cwd ?? resolveWorkspaceCwd(workspaceMode, repoSessionId)
  const persona = opts.hermeticNoTools ? undefined : (opts.agent.persona ?? paths.agentClaudeMd(opts.agent.id))
  const { mappedResumeId, hadSameProviderResume } = resolveMappedResumeForCreate({
    opts, targetEngine: engineId, cwd, repoSessionId, executionBackend, hasAuthorizedMigration,
    storedResumeId: host._resumeMap.get(opts.sessionKey), storedResumeProvider: host._resumeMapProvider.get(opts.sessionKey),
    parseRemoteV4ResumeId, forgetResumeEntry: (k) => host._forgetResumeEntry(k),
    forgetLocalResumeForMigration: (k) => forgetLocalResumeForMigration(host, k),
    adoptAuthorizedMigrationEpoch: (k, epoch) => {
      host.authorityStateRuntime?.adoptAuthorizedMigrationEpoch?.(k, epoch)
    },
    saveResumeMap: () => host._saveResumeMap(),
    resumeIdFor: (k, p, w) => host._resumeIdFor(k, p, w), cursorWorkspacePath: (b, r, pb) => host._cursorWorkspacePath(b, r, pb),
  })
  if (!isEngineEnabled(engineId)) throw new EngineNotEnabledError(engineId)
  // P0 B1: Retire legacy shared contextFile(sessionKey) projection.
  // Non-Broker / persistent engines are denied System Help projection; supported Broker engines
  // bind per-attempt credentials exclusively via ToolBroker verified BoundSystemHelpAttempt.
  const projectedSystemHelpContextFile = resolveEngineCreateSystemHelpContextFile(engineId)
  const runner = createEngine(engineId, {
    peerId: opts.peerId, sessionKey: opts.sessionKey, executionBackend,
    ...(opts.executionAuthority ? { executionAuthority: opts.executionAuthority } : {}),
    systemHelpContextFile: projectedSystemHelpContextFile,
    agentId: opts.agent.id, agentBaseDir: cwd, config: host.config, persona,
    identityCompat: opts.hermeticNoTools ? undefined : identity.context, model: executionModel,
    permissionMode: opts.permissionMode ?? (identity.context.assets ? identity.context.assets.effectivePermissionMode : (opts.agent.permissionMode ?? host.config.defaults.permissionMode)),
    agentProvider: opts.agent.provider, agentMcpServers: opts.agent.mcpServers,
    agentToolsets: opts.agent.toolsets ?? host.config.defaults.toolsets, delegationDepth: opts.delegationDepth,
    resumeSessionId: mappedResumeId,
    resolveResumeFallback: (staleId: string) => {
      const promoted = host._resolveDurableResumeId(
        opts.sessionKey, engineId, undefined, host._cursorWorkspacePath(cwd, repoSessionId, Boolean(opts.projectId)),
        { exclude: staleId, syncRunner: false },
      )
      return promoted && promoted !== staleId ? promoted : undefined
    },
    effortLevel: opts.effortLevel === null ? undefined : opts.effortLevel,
    sessionId: repoSessionId, projectId: opts.projectId ?? undefined,
    runContext: opts.runContext, persistRunContextSnapshot,
    frozenProjectContext: opts.frozenProjectContext, getRepoSnapshot: host._getRepoSnapshot,
    workload: opts.workload, skillTrainRunId: opts.skillTrainRunId, skillEvalMode: opts.skillEvalMode,
    skillEvalExclude: opts.skillEvalExclude, skillEvalDraft: opts.skillEvalDraft, usageAttribution: opts.usageAttribution,
    hermeticNoTools: opts.hermeticNoTools, advisorExecutionLock: opts.advisorExecutionLock, structuredOutputSchema: opts.structuredOutputSchema,
  })
  const resumeTransportMismatch = needsHistoricalResume(opts, runner, hadSameProviderResume, mappedResumeId)
  const notice = resumeTransportMismatch ? 'native-resume-loss' : args.contextRebuildNotice
  const session = await buildInitialOrRefreshedSession({
    host, opts, existing, identityRefreshSession, identity, identityAgentFingerprint,
    identityCreationOpts, engineId, executionModel, workspaceMode, cwd, repoSessionId,
    runner, notice, resumeTransportMismatch,
  })
  attachSessionRunnerListeners(session, runner, {
    sessionKey: opts.sessionKey, targetEngine: engineId,
    getResumeMapId: (k) => host._resumeMap.get(k), setResumeMapId: (k, id) => { host._resumeMap.set(k, id) },
    getResumeMapProvider: (k) => host._resumeMapProvider.get(k), setResumeMapProvider: (k, t) => { host._resumeMapProvider.set(k, t) },
    deleteResumeMapHistory: (k) => { host._resumeMapHistory.delete(k) }, pushResumeHistory: (k, p) => host._pushResumeHistory(k, p),
    getPromotedResumeHead: (k) => host._resumeHeadPromotedFromHistory.get(k), deletePromotedResumeHead: (k) => { host._resumeHeadPromotedFromHistory.delete(k) },
    markResumeRejected: (k, id) => host._markResumeRejected(k, id),
    resolveDurableResumeId: (k, t, h, w, o) => host._resolveDurableResumeId(k, t, h, w, o),
    forgetResumeEntry: (k) => host._forgetResumeEntry(k), saveResumeMap: () => host._saveResumeMap(),
    cursorWorkspacePathForSession: (s) => host._cursorWorkspacePathForSession(s),
    onCcbTaskNotification: host.onCcbTaskNotification, onCcbTaskNotificationDelivered: host.onCcbTaskNotificationDelivered,
  })
  host.sessions.set(opts.sessionKey, session)
  if (opts.peerId) host._sessionIdToKey.set(opts.peerId, opts.sessionKey)
  return session
}

function resolveCreationEngine(
  host: SessionSubmitHost, opts: GetOrCreateOpts, identity: Awaited<ReturnType<typeof resolveRuntimeExecutionAgent>>,
) {
  const resolveExecModel =
    host._resolveExecutionModel ??
    resolveGatewayPort<SessionSubmitHost['_resolveExecutionModel']>('resolveExecutionModel')
  const executionModel = resolveExecModel(
    opts.model ?? opts.agent.model,
    host.config.defaults.model,
    opts.executionAuthority,
    { explicit: typeof opts.model === 'string' && opts.model !== '' },
  )
  const engineId = resolveEngine(executionModel, opts.agent, opts.executionAuthority, {
    requireAuthority: isModelAuthorityRequired(),
  })
  if (identity.context.assets && !acceptsIdentityPermission(engineId, identity.context.assets.effectivePermissionMode)) {
    throw new IdentityAssetsError(
      'COMPAT_PERMISSION_CONFLICT',
      'COMPAT_PERMISSION_CONFLICT: selected engine cannot enforce the registered permission mode',
    )
  }
  return { executionModel, engineId }
}

function isAuthorizedPoolTransition(poolMigration: GetOrCreateOpts['poolMigration']): boolean {
  return Boolean(
    poolMigration?.allowBackendTransition &&
      poolMigration.migrationId.trim().length >= 8 &&
      Number.isSafeInteger(poolMigration.placementEpoch) &&
      poolMigration.placementEpoch >= 1,
  )
}

function resolveCreationBackend(args: {
  host: SessionSubmitHost
  opts: GetOrCreateOpts
  engineId: string
  executionModel: string
  existing: AgentSession | undefined
  poolMigration: GetOrCreateOpts['poolMigration']
  hasAuthorizedMigration: boolean
}) {
  const { host, opts, engineId, executionModel, existing, poolMigration, hasAuthorizedMigration } = args
  const executionBackend = cc5SessionBackend({
    ...opts, engineId, executionModel, storedResumeId: host._resumeMap.get(opts.sessionKey), poolMigration,
  })
  const backendChanged = !sameRemoteExecutionBackend(existing?.runner.executionBackend, executionBackend)
  const generationAdvanced = isRemoteExecutionGenerationAdvance(existing?.runner.executionBackend, executionBackend)
  if (existing?.runner.executionBackend && backendChanged && !hasAuthorizedMigration && !generationAdvanced) {
    throw new Error('CC5_BACKEND_SCOPE_CHANGED')
  }
  const assertFreshBackendTarget = (current: AgentSession | undefined) =>
    assertFreshCc5Session({
      current, storedResumeId: host._resumeMap.get(opts.sessionKey),
      storedResumeProvider: normalizeEngineTag(host._resumeMapProvider.get(opts.sessionKey)),
      executionBackend, poolMigration,
      sessionIds: [opts.sessionKey, ...(opts.peerId ? [opts.peerId] : [])], hasPersistedTurnActivity,
    })
  const needsFreshTarget = Boolean(executionBackend && (!existing || backendChanged))
  return { executionBackend, needsFreshTarget, assertFreshBackendTarget }
}

function initialSessionContext(
  host: SessionSubmitHost, existing: AgentSession | undefined, opts: GetOrCreateOpts, engineId: string,
) {
  const previousEngine = existing?.providerTag ?? normalizeEngineTag(host._resumeMapProvider.get(opts.sessionKey))
  const contextRebuildNotice: AgentSession['_contextRebuildNotice'] =
    previousEngine && previousEngine !== engineId ? 'engine-switch' : undefined
  const workspaceMode = opts.workspaceMode ?? existing?.workspaceMode ?? 'legacy'
  return { contextRebuildNotice, workspaceMode }
}

function adoptReusedSessionEpoch(
  host: SessionSubmitHost, session: AgentSession, key: string, placementEpoch: number,
): void {
  if (!session.ccbSessionId && !host._resumeMap.has(key)) {
    host.authorityStateRuntime?.adoptAuthorizedMigrationEpoch?.(key, placementEpoch)
  }
}

export async function _getOrCreateExclusive(
  this: SessionSubmitHost,
  opts: GetOrCreateOpts,
): Promise<AgentSession> {
  const ownsDispatchFence = this._ownsPromptQueueExecutionFence(opts.sessionKey, opts.promptQueueExecutionFence)
  if (!ownsDispatchFence && (opts.promptQueueExecutionFence || this._promptQueueDispatchFences.has(opts.sessionKey))) {
    throw new Error('PROMPT_QUEUE_EXECUTION_INVARIANT: queue preflight owns this logical session')
  }
  const { promptQueueExecutionFence: _fence, modelSwitchId: _switchId, preheatOnly: _preheatOnly, poolMigration: _poolMigration, ...identityCreationOpts } = opts
  const identity = opts.hermeticNoTools ? { agent: opts.agent, context: {} } : await resolveCachedRuntimeExecutionAgent(opts.agent)
  opts = { ...opts, agent: identity.agent }
  const identityAgentFingerprint = identity.context.assets ? JSON.stringify(opts.agent) : undefined
  const { executionModel, engineId } = resolveCreationEngine(this, opts, identity)
  let existing = this.sessions.get(opts.sessionKey)
  if (opts.preheatOnly && existing) return existing
  const poolMigration = opts.poolMigration
  const hasAuthorizedMigration = isAuthorizedPoolTransition(poolMigration)
  if (this.authorityStateRuntime && this.getResumeStore) {
    await prepareSessionAuthorityBeforeCreate({
      authorityRuntime: this.authorityStateRuntime, capsuleRuntime: this.capsuleRuntime,
      resumeStore: this.getResumeStore(), sessionKey: opts.sessionKey,
      engine: engineId as 'ccb' | 'codex' | 'antigravity' | 'grok' | 'cursor' | 'zcode' | 'pi',
      workspaceCwd: opts.workspaceCwd ?? opts.agent.cwd,
      placementEpoch: hasAuthorizedMigration ? poolMigration?.placementEpoch : undefined, existingSession: existing,
    })
  }
  const { executionBackend, needsFreshTarget, assertFreshBackendTarget } = resolveCreationBackend({
    host: this, opts, engineId, executionModel, existing, poolMigration, hasAuthorizedMigration,
  })
  if (needsFreshTarget) await assertFreshBackendTarget(existing)
  validateCreateModelSwitchGuard(existing, executionModel, opts.modelSwitchId)
  const context = initialSessionContext(this, existing, opts, engineId)
  const { workspaceMode } = context
  let contextRebuildNotice: AgentSession['_contextRebuildNotice'] = context.contextRebuildNotice
  let identityRefreshSession: AgentSession | undefined
  try {
    if (existing) {
      const resolved = await resolveOrReplaceExistingSession({
        host: this, existing, opts, identity, identityAgentFingerprint, identityCreationOpts,
        engineId, executionModel, executionBackend, hasAuthorizedMigration, ownsDispatchFence,
        workspaceMode, assertFreshBackendTarget,
      })
      if (resolved.reused) {
        if (hasAuthorizedMigration && poolMigration) {
          adoptReusedSessionEpoch(this, resolved.reused, opts.sessionKey, poolMigration.placementEpoch)
        }
        return resolved.reused
      }
      existing = resolved.existing
      identityRefreshSession = resolved.identityRefreshSession
      contextRebuildNotice = resolved.contextRebuildNotice
    }
    const repoSessionId = opts.repoSessionId ?? opts.peerId
    return await createAndRegisterSession({
      host: this, opts, existing, identityRefreshSession, identity, identityAgentFingerprint,
      identityCreationOpts, engineId, executionModel, executionBackend, hasAuthorizedMigration,
      workspaceMode, repoSessionId, contextRebuildNotice,
    })
  } finally {
    if (identityRefreshSession) identityRefreshSession._replacing = false
  }
}

export async function getOrCreate(
  this: SessionSubmitHost,
  opts: GetOrCreateOpts,
): Promise<AgentSession> {
  return this._enterSessionCreateGate(opts.sessionKey, () => this._getOrCreateExclusive(opts))
}

export async function finishIdleUnderLock(
  this: SessionSubmitHost,
  session: AgentSession,
  source: { sessionId: string; turnKey: string },
  recoveryDir: string = paths.home,
  mode: 'after_turn' | 'pre_expiry' = 'after_turn',
): ReturnType<typeof finishIdleUnderLockFlow> {
  return finishIdleUnderLockFlow(
    buildBoxIdleDeps(),
    session, source, recoveryDir, mode,
  )
}

export async function recordExternalTurn(
  this: SessionSubmitHost,
  session: AgentSession,
  args: {
    userText: string
    assistantText: string
    requestId: string
    traceId?: string
    model?: string
    chatProjectId?: string | null
  },
  reservation?: PromptQueueExternalTurnReservation,
): Promise<{ turnIndex: number; messageId: string }> {
  return recordExternalTurnFlow(buildExternalTurnDeps(this), session, args, reservation)
}

export async function beginExternalTurn(
  this: SessionSubmitHost,
  session: AgentSession,
  opts?: {
    queueTurn?: boolean
    queueExecutionFence?: PromptQueueExecutionFence
    clientMessageId?: string
  },
): Promise<{ signal: AbortSignal; finish: (outcome: 'completed' | 'errored') => void }> {
  return beginExternalTurnFlow(buildExternalTurnDeps(this), session, opts)
}

export { _resumeIdFor, _resolveDurableResumeId } from './sessionResumeLadder.js'
