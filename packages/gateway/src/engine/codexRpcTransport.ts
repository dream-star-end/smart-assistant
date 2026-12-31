/**
 * Codex app-server process, launch-override, shutdown, and JSON-RPC stdio transport layer.
 *
 * Extracted from CodexAppServerRunner (codexAppServerRunner.ts) — OCV5-830.
 * The runner keeps non-async one-line forwarders calling these implementations with
 * the instance as `this`, preserving closure semantics, test method overrides, and
 * promise microtask timing.
 */
import type { ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexTransportModelId } from '@openclaude/protocol'
import {
  type CodexLaunchOverrides,
  buildCodexLaunchOverrides,
  shouldOmitPlatformMcp,
} from '../codexLaunchOverrides.js'
import type { RepoSnapshot } from '../sessionRepoWorkspace.js'
import { isRegisteredAssistantOrchestrator } from './assistantOrchestratorHook.js'
import { MCP_DECLINED, mcpDecision } from './codexMcpElicitation.js'
import {
  CODEX_ULTRA_NATIVE_MULTI_AGENT_ARGS,
  allowsLocalUltraNativeMultiAgent,
  codexLeafRestrictions,
  supportsLocalUltra,
} from './nativeAdmission.js'
import { managedProcessFor } from './codexManagedTurn.js'
import { settleDanglingCodexToolUses } from './codexAppServerNotifications.js'
import { isUltraTurn } from './engineAdapter.js'
import { buildAdvisorReadOnlyArgs, readAdvisorReadOnlyConfig } from './codexAdvisorReadOnly.js'
import {
  asRecord,
  isGoalAlreadyClearedError,
  isGoalsFeatureDisabledError,
  jsonRpcResult,
  log,
  type PendingCodexUserInput,
} from './codexAppServerProtocol.js'
import { detachChildStdio } from '../processGroupShutdown.js'
import {
  killCodexProcessGroup,
  readLatestCodexNativeHandoff,
  runnerShutdownTimeoutMs,
  waitForCloseWithin,
} from './codexLifecycle.js'
import {
  buildCodexLongContextArgs,
  buildCodexModelCatalogArgs,
  buildCodexMultiAgentDisableArgs,
  buildCodexProviderConfigArgs,
  buildCodexReasoningSummaryArgs,
  buildCodexTelemetryHardeningArgs,
  codexReasoningEffortConfig,
} from './codexShared.js'
import type { NativeModelHandoffArtifact } from './engineAdapter.js'
import type { CodexAppServerRunner } from './codexAppServerRunner.js'

const RUNNER_SHUTDOWN_GRACE_DEFAULT_MS = 3_000
const RUNNER_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS = 3_000
const NATIVE_COMPACTION_TIMEOUT_MS = 15 * 60_000
export const CODEX_STDOUT_MAX_LINE_BYTES = 32 * 1024 * 1024

export function consumeCodexStdoutChunk(
  host: CodexRpcTransportHost,
  proc: ChildProcessWithoutNullStreams,
  chunk: Buffer | string,
  maxLineBytes = CODEX_STDOUT_MAX_LINE_BYTES,
): void {
  if (host.proc !== proc) return
  host.lastActivityAt = Date.now()
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  const combined = host.stdoutBuf.length > 0 ? host.stdoutBuf + text : text
  let offset = 0
  let nl = combined.indexOf('\n', offset)
  while (nl >= 0) {
    const rawLine = combined.slice(offset, nl)
    if (Buffer.byteLength(rawLine, 'utf8') > maxLineBytes) {
      host.stdoutBuf = ''
      log.error('codex app-server stdout line exceeded limit; terminating process', {
        sessionKey: host.opts.sessionKey,
        pid: proc.pid,
        maxLineBytes,
      })
      detachChildStdio(proc)
      if (host.opts.remote) proc.kill()
      else killCodexProcessGroup(proc, 'SIGKILL')
      failAllPending.call(host, 'CODEX_STDOUT_BUFFER_OVERFLOW')
      return
    }
    const line = rawLine.trim()
    offset = nl + 1
    if (line) {
      host.handleLine(line)
      if (host.proc !== proc) return
    }
    nl = combined.indexOf('\n', offset)
  }
  const trailing = offset === 0 ? combined : combined.slice(offset)
  if (Buffer.byteLength(trailing, 'utf8') > maxLineBytes) {
    host.stdoutBuf = ''
    log.error('codex app-server stdout buffer exceeded limit; terminating process', {
      sessionKey: host.opts.sessionKey,
      pid: proc.pid,
      maxLineBytes,
    })
    detachChildStdio(proc)
    if (host.opts.remote) proc.kill()
    else killCodexProcessGroup(proc, 'SIGKILL')
    failAllPending.call(host, 'CODEX_STDOUT_BUFFER_OVERFLOW')
    return
  }
  host.stdoutBuf = trailing
}

export interface CodexRpcTransportHost {
  opts: CodexAppServerRunner['opts']
  proc: CodexAppServerRunner['proc']
  threadId: CodexAppServerRunner['threadId']
  effortLevel: CodexAppServerRunner['effortLevel']
  lastActivityAt: CodexAppServerRunner['lastActivityAt']
  attached: CodexAppServerRunner['attached']
  initialized: CodexAppServerRunner['initialized']
  initializedPayload: CodexAppServerRunner['initializedPayload']
  shuttingDown: CodexAppServerRunner['shuttingDown']
  processing: CodexAppServerRunner['processing']
  activeTurnId: CodexAppServerRunner['activeTurnId']
  currentCollabAgentPolicy: CodexAppServerRunner['currentCollabAgentPolicy']
  currentTurnCompleter: CodexAppServerRunner['currentTurnCompleter']
  pendingNativeCompaction: CodexAppServerRunner['pendingNativeCompaction']
  pendingRetryAbort: CodexAppServerRunner['pendingRetryAbort']
  pending: CodexAppServerRunner['pending']
  nextRequestId: CodexAppServerRunner['nextRequestId']
  pendingUserInputs: CodexAppServerRunner['pendingUserInputs']
  pendingUserInputIdsByRpc: CodexAppServerRunner['pendingUserInputIdsByRpc']
  queue: CodexAppServerRunner['queue']
  stdoutBuf: CodexAppServerRunner['stdoutBuf']
  outputDrainPromise: CodexAppServerRunner['outputDrainPromise']
  resolveOutputDrain: CodexAppServerRunner['resolveOutputDrain']
  emittedToolUseIds: CodexAppServerRunner['emittedToolUseIds']
  emittedToolResultIds: CodexAppServerRunner['emittedToolResultIds']
  activeTurnTotal: CodexAppServerRunner['activeTurnTotal']
  currentTurnUsage: CodexAppServerRunner['currentTurnUsage']
  nativeContext: CodexAppServerRunner['nativeContext']
  nativeDelegation?: CodexAppServerRunner['nativeDelegation']
  advisorReadOnly: CodexAppServerRunner['advisorReadOnly']
  spawnedAdvisorReadOnly: CodexAppServerRunner['spawnedAdvisorReadOnly']
  spawnedNativeMultiAgent: CodexAppServerRunner['spawnedNativeMultiAgent']
  advisorReadOnlyConfig: CodexAppServerRunner['advisorReadOnlyConfig']
  platformGoal: CodexAppServerRunner['platformGoal']
  platformGoalInitialized: CodexAppServerRunner['platformGoalInitialized']
  syncedPlatformGoalSignature: CodexAppServerRunner['syncedPlatformGoalSignature']
  syncedPlatformGoal: CodexAppServerRunner['syncedPlatformGoal']
  sessionDir: CodexAppServerRunner['sessionDir']
  hermeticDir: CodexAppServerRunner['hermeticDir']
  cachedOverrides: CodexAppServerRunner['cachedOverrides']
  spawnedMcpTimeoutsMs: CodexAppServerRunner['spawnedMcpTimeoutsMs']
  codexRouteConfig: CodexAppServerRunner['codexRouteConfig']
  spawnedProviderSignature: CodexAppServerRunner['spawnedProviderSignature']
  spawnedAuthFingerprint: CodexAppServerRunner['spawnedAuthFingerprint']
  remoteInstructions: CodexAppServerRunner['remoteInstructions']
  promptPolicy: CodexAppServerRunner['promptPolicy']
  _promptIntelligentUi: CodexAppServerRunner['_promptIntelligentUi']
  _promptPolicyFingerprint: CodexAppServerRunner['_promptPolicyFingerprint']
  _spawnPromise: CodexAppServerRunner['_spawnPromise']
  _preheatPromise: CodexAppServerRunner['_preheatPromise']
  _preheatGeneration: CodexAppServerRunner['_preheatGeneration']
  _unannouncedPreheatThread: CodexAppServerRunner['_unannouncedPreheatThread']
  _preheatedSignature: CodexAppServerRunner['_preheatedSignature']
  relayDeniedTracker: CodexAppServerRunner['relayDeniedTracker']

  emit: CodexAppServerRunner['emit']
  emitToolResult: CodexAppServerRunner['emitToolResult']
  shutdown: CodexAppServerRunner['shutdown']
  clearSessionId: CodexAppServerRunner['clearSessionId']
  resetInitializedState: CodexAppServerRunner['resetInitializedState']
  resetCallUsageAttribution: CodexAppServerRunner['resetCallUsageAttribution']
  cleanupLaunchOverrides: CodexAppServerRunner['cleanupLaunchOverrides']
  cleanupHermeticDir: CodexAppServerRunner['cleanupHermeticDir']
  ensureLaunchOverrides: CodexAppServerRunner['ensureLaunchOverrides']
  codexRouteSignature: CodexAppServerRunner['codexRouteSignature']
  readCurrentAuthFingerprint: CodexAppServerRunner['readCurrentAuthFingerprint']
  recordSpawnedAuthFingerprint: CodexAppServerRunner['recordSpawnedAuthFingerprint']
  buildInitializeParams: CodexAppServerRunner['buildInitializeParams']
  handleLine: CodexAppServerRunner['handleLine']
  handleStderrChunk: CodexAppServerRunner['handleStderrChunk']
  wakeRetryBackoffOnProcGone: CodexAppServerRunner['wakeRetryBackoffOnProcGone']
  sendRequest: CodexAppServerRunner['sendRequest']
  writeRaw: CodexAppServerRunner['writeRaw']
  isInlinePushProcLive: CodexAppServerRunner['isInlinePushProcLive']
  takePendingUserInput: CodexAppServerRunner['takePendingUserInput']
  settlePendingUserInputsForTurn: CodexAppServerRunner['settlePendingUserInputsForTurn']
  settleAllPendingUserInputs: CodexAppServerRunner['settleAllPendingUserInputs']
  clearPendingUserInputs: CodexAppServerRunner['clearPendingUserInputs']
  emitUserInputWaitStatus: CodexAppServerRunner['emitUserInputWaitStatus']
  clearPendingNativeCompaction: CodexAppServerRunner['clearPendingNativeCompaction']
  platformGoalSignature: CodexAppServerRunner['platformGoalSignature']
  _ensureSpawnedRemote: CodexAppServerRunner['_ensureSpawnedRemote']
  getSpawnFn(): typeof spawn
  getHostProcessEnv(): NodeJS.ProcessEnv
  buildCodexSpawnEnv(): NodeJS.ProcessEnv
  resolveChatgptRelayBaseUrl(): string | undefined
  onTransportProcessClose(
    proc: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
    remote: boolean,
  ): void
}

export function platformGoalSignature(this: CodexRpcTransportHost): string {
  const goal = this.platformGoal
  if (!goal || goal.status === 'cleared') return 'cleared'
  return JSON.stringify({
    goalId: goal.goalId,
    stateRevision: goal.stateRevision,
    objective: goal.objective,
    status: goal.status,
    tokenBudget: goal.tokenBudget,
  })
}

export async function syncPlatformGoal(this: CodexRpcTransportHost): Promise<void> {
  // thread/goal/set is outside the node's closed RPC grammar; goal cards stay container-side.
  // Advisor read-only processes disable `features.goals`, so syncing platform goals is invalid there.
  if (this.opts.remote || this.advisorReadOnly || this.spawnedAdvisorReadOnly) return
  if (!this.platformGoalInitialized || !this.threadId || !this.attached) return
  const signature = this.platformGoalSignature()
  if (signature === this.syncedPlatformGoalSignature) return
  const goal = this.platformGoal
  const cleared = !goal || goal.status === 'cleared'
  const previousSignature = this.syncedPlatformGoalSignature
  const previousGoal = this.syncedPlatformGoal
  this.syncedPlatformGoalSignature = signature
  this.syncedPlatformGoal = goal ? structuredClone(goal) : null
  try {
    await this.sendRequest('thread/goal/set', {
      threadId: this.threadId,
      objective: cleared ? null : goal.objective,
      status: cleared ? null : goal.status === 'completed' ? 'complete' : goal.status,
      tokenBudget: cleared ? null : goal.tokenBudget,
    })
  } catch (err) {
    if (cleared && isGoalAlreadyClearedError(err)) {
      log.info('codex thread/goal/set: no goal upstream — treating clear as no-op', {
        sessionKey: this.opts.sessionKey,
        threadId: this.threadId,
      })
      return
    }
    if (cleared && isGoalsFeatureDisabledError(err)) {
      log.info('codex thread/goal/set: goals feature disabled upstream — treating clear as no-op', {
        sessionKey: this.opts.sessionKey,
        threadId: this.threadId,
      })
      return
    }
    this.syncedPlatformGoalSignature = previousSignature
    this.syncedPlatformGoal = previousGoal
    throw err
  }
}

export function sendPermissionResponse(
  this: CodexRpcTransportHost,
  requestId: string,
  responseUnk: unknown,
): boolean {
  const pending = this.pendingUserInputs.get(requestId)
  if (!pending) return false

  const response = asRecord(responseUnk)
  if (pending.mcpApproval) {
    // Consume first: never resend an approval on a failed or ambiguous write.
    this.takePendingUserInput(requestId)
    const result = this.writeRaw(jsonRpcResult(pending.rpcId, mcpDecision(pending, response)))
    this.lastActivityAt = Date.now()
    this.emitUserInputWaitStatus()
    return result
  }
  const codexAnswers: Record<string, { answers: string[] }> = {}
  if (response.behavior === 'allow') {
    const updatedInput = asRecord(response.updatedInput)
    const answersByQuestionText = asRecord(updatedInput.answers)
    for (const question of pending.questions) {
      const answer = answersByQuestionText[question.question]
      if (typeof answer !== 'string' || answer.trim().length === 0) continue
      codexAnswers[question.id] = { answers: [answer] }
    }
  }

  const written = this.writeRaw(jsonRpcResult(pending.rpcId, { answers: codexAnswers }))
  if (!written) return false
  this.takePendingUserInput(requestId)
  this.lastActivityAt = Date.now()
  this.emitUserInputWaitStatus()
  return true
}

export function settlePendingUserInputsForTurn(
  this: CodexRpcTransportHost,
  turnId: string,
  reason: string,
): number {
  const requestIds = [...this.pendingUserInputs.entries()]
    .filter(([, pending]) => pending.turnId === turnId)
    .map(([requestId]) => requestId)
  for (const requestId of requestIds) {
    const pending = this.takePendingUserInput(requestId)
    if (!pending) continue
    this.writeRaw(jsonRpcResult(pending.rpcId, pending.mcpApproval ? MCP_DECLINED : { answers: {} }))
  }
  if (requestIds.length > 0) {
    this.emitUserInputWaitStatus()
    log.info('codex requestUserInput settled without browser answer', {
      sessionKey: this.opts.sessionKey,
      turnId,
      count: requestIds.length,
      reason,
    })
  }
  return requestIds.length
}

export function takePendingUserInput(
  this: CodexRpcTransportHost,
  requestId: string,
): PendingCodexUserInput | null {
  const pending = this.pendingUserInputs.get(requestId)
  if (!pending) return null
  this.pendingUserInputs.delete(requestId)
  this.pendingUserInputIdsByRpc.delete(pending.rpcKey)
  return pending
}

export async function compactCurrentThreadForHandoff(
  this: CodexRpcTransportHost,
): Promise<NativeModelHandoffArtifact> {
  if (!this.proc || !this.attached || !this.threadId) {
    throw new Error('CODEX_NATIVE_COMPACTION_SESSION_NOT_READY')
  }
  if (this.processing || this.currentTurnCompleter || this.pendingNativeCompaction) {
    throw new Error('CODEX_NATIVE_COMPACTION_BUSY')
  }
  const confirm = this.nativeContext.captureHandoff(this.threadId)
  const compactStartedAt = Date.now()
  const completed = new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      if (this.pendingNativeCompaction?.startedAt !== compactStartedAt) return
      this.pendingNativeCompaction = null
      rejectPromise(new Error('CODEX_NATIVE_COMPACTION_TIMEOUT'))
    }, NATIVE_COMPACTION_TIMEOUT_MS)
    timer.unref?.()
    this.pendingNativeCompaction = {
      startedAt: compactStartedAt,
      resolve: resolvePromise,
      reject: rejectPromise,
      timer,
    }
  })
  try {
    await this.sendRequest('thread/compact/start', { threadId: this.threadId })
    await completed
    const result = (await this.sendRequest('thread/read', {
      threadId: this.threadId,
      includeTurns: false,
    })) as { thread?: { path?: unknown } }
    const rolloutPath = result.thread?.path
    if (typeof rolloutPath !== 'string' || !rolloutPath) {
      throw new Error('CODEX_NATIVE_COMPACTION_PATH_MISSING')
    }
    const artifact = await readLatestCodexNativeHandoff(rolloutPath, compactStartedAt)
    // RPC acknowledgement alone is not a completed, readable summary.
    confirm()
    return artifact
  } catch (error) {
    this.clearPendingNativeCompaction(compactStartedAt)
    throw error
  }
}

export async function ensureLaunchOverrides(
  this: CodexRpcTransportHost,
  repoSnap: RepoSnapshot | null,
): Promise<CodexLaunchOverrides | null> {
  if (this.opts.hermeticNoTools) return null
  if (!this.opts.config) return null
  if (this.cachedOverrides && this.sessionDir) return this.cachedOverrides
  if (this.sessionDir) {
    try {
      rmSync(this.sessionDir, { recursive: true, force: true })
    } catch (err) {
      log.warn('codex app-server stale sessionDir cleanup failed', {
        sessionDir: this.sessionDir,
        err: (err as Error).message,
      })
    }
    this.sessionDir = null
  }
  const privacyGeneration = this._preheatGeneration
  const dir = mkdtempSync(join(tmpdir(), 'oc-codex-app-'))
  try {
    const overrides = await buildCodexLaunchOverrides({
      localShell: !this.opts.remote && !this.opts.hermeticNoTools,
      systemHelpContextFile: this.opts.systemHelpContextFile,
      promptPolicy: this.promptPolicy,
      agentId: this.opts.agentId,
      sessionKey: this.opts.sessionKey,
      persona: this.opts.persona,
      identityCompat: this.opts.identityCompat,
      provider: this.opts.agentProvider,
      model: this.opts.model,
      effortLevel: this.effortLevel,
      sessionDir: dir,
      claudeCodePath: this.opts.config.auth.claudeCodePath,
      gatewayPort: this.opts.config.gateway.port,
      gatewayToken: this.opts.config.gateway.accessToken,
      delegationDepth: this.opts.delegationDepth,
      repoSnapshot: repoSnap,
      sessionId: this.opts.sessionId,
      projectId: this.opts.projectId,
      runContext: this.opts.runContext,
      frozenProjectContext: this.opts.frozenProjectContext,
      cwd: this.opts.cwd,
      readOnly: this.advisorReadOnly,
      config: this.opts.config,
      agentToolsets: this.opts.agentToolsets,
      agentMcpServers: this.opts.agentMcpServers,
    })
    if (privacyGeneration !== this._preheatGeneration) throw new Error('PROMPT_PRIVACY_SPAWN_STALE')
    writeFileSync(overrides.instructionsFile, overrides.instructionsContent, 'utf8')
    if (overrides.collaborationIndex) {
      writeFileSync(overrides.collaborationIndex.file, overrides.collaborationIndex.content, { mode: 0o600 })
    }
    if (overrides.tokenFile && overrides.tokenContent !== null) {
      writeFileSync(overrides.tokenFile, overrides.tokenContent, { mode: 0o600 })
    }
    if (overrides.delegateContextFile && overrides.delegateContextContent !== null) {
      writeFileSync(overrides.delegateContextFile, overrides.delegateContextContent, {
        mode: 0o600,
      })
    }
    this._promptIntelligentUi = overrides.intelligentUiApplied
    this._promptPolicyFingerprint = overrides.promptPolicyFingerprint
    this.sessionDir = dir
    this.cachedOverrides = overrides
    return overrides
  } catch (err) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* swallow */
    }
    throw err
  }
}

export function cleanupLaunchOverrides(this: CodexRpcTransportHost): void {
  if (this.sessionDir) {
    try {
      rmSync(this.sessionDir, { recursive: true, force: true })
    } catch (err) {
      log.warn('codex app-server session dir cleanup failed', {
        sessionDir: this.sessionDir,
        err: (err as Error).message,
      })
    }
    this.sessionDir = null
  }
  this.cachedOverrides = null
}

export function cleanupHermeticDir(this: CodexRpcTransportHost): void {
  if (!this.hermeticDir) return
  try {
    rmSync(this.hermeticDir, { recursive: true, force: true })
  } catch (err) {
    log.warn('codex hermetic cwd cleanup failed', {
      sessionKey: this.opts.sessionKey,
      err: (err as Error).message,
    })
  }
  this.hermeticDir = null
}

export async function shutdown(
  this: CodexRpcTransportHost,
  opts?: { keepQueuedTurns?: boolean },
): Promise<void> {
  const preserveNativeUsage = this.nativeContext.running
  // Snapshot before shutdown clears pending RPCs. A queued turn can be
  // preparing its own replacement, but the old app-server must be idle.
  const endIdleInput = this.initialized && !this.shuttingDown && !preserveNativeUsage &&
    !this.pendingNativeCompaction && !this.pendingRetryAbort && !this.currentTurnCompleter &&
    !this.activeTurnId && !this.pending.size && !this.pendingUserInputs.size
  this.shuttingDown = true
  this.nativeContext.abort(new Error('Native context compaction interrupted'))
  this._preheatGeneration++
  this._preheatPromise = null
  this._preheatedSignature = null
  if (this._unannouncedPreheatThread) {
    this._unannouncedPreheatThread = false
    this.clearSessionId()
  }
  this._spawnPromise = null
  if (this.pendingRetryAbort) {
    this.pendingRetryAbort.abort('shutdown')
    this.pendingRetryAbort = null
  }
  for (const [, p] of this.pending) {
    p.reject(new Error('CodexAppServerRunner shutdown'))
  }
  this.pending.clear()
  if (!opts?.keepQueuedTurns) {
    const pendingQueue = this.queue
    this.queue = []
    for (const q of pendingQueue) q.reject(new Error('CodexAppServerRunner shutdown'))
  }
  if (this.pendingNativeCompaction) {
    const pending = this.pendingNativeCompaction
    this.pendingNativeCompaction = null
    clearTimeout(pending.timer)
    pending.reject(new Error('CODEX_NATIVE_COMPACTION_INTERRUPTED'))
  }
  this.settleAllPendingUserInputs('runner shutdown')
  const proc = this.proc
  let closed = true
  try {
    if (proc) {
      let resolveClose!: () => void
      const closePromise = new Promise<void>((resolve) => {
        resolveClose = resolve
      })
      const onClose = () => resolveClose()
      proc.once('close', onClose)
      if (proc.exitCode === null && proc.signalCode === null) {
        if (this.opts.remote) {
          void this.opts.remote.stop().catch((err: Error) => {
            log.warn('codex remote lane stop failed', { sessionKey: this.opts.sessionKey, err: err.message })
          })
          proc.kill()
        } else {
          killCodexProcessGroup(proc, 'SIGTERM')
          // Local stdio Codex may wait for EOF after TERM. Half-close only
          // its input; child close, output drain and escalation stay authoritative.
          if (endIdleInput && proc.stdin?.writable) {
            try { proc.stdin.end() } catch { /* keep waiting for close */ }
          }
        }
      }
      closed = await waitForCloseWithin(
        closePromise,
        runnerShutdownTimeoutMs(
          'OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS',
          RUNNER_SHUTDOWN_GRACE_DEFAULT_MS,
        ),
      )
      if (!closed) {
        killCodexProcessGroup(proc, 'SIGKILL')
        closed = await waitForCloseWithin(
          closePromise,
          runnerShutdownTimeoutMs(
            'OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS',
            RUNNER_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS,
          ),
        )
      }
      if (!closed) {
        proc.removeListener('close', onClose)
        detachChildStdio(proc)
        try {
          proc.unref?.()
        } catch {
          // Best-effort: stdio already detached so the event loop will not stay pinned.
        }
        log.error('codex app-server close did not arrive after process-group SIGKILL; detaching stdio and resetting runner', {
          sessionKey: this.opts.sessionKey,
          pid: proc.pid,
        })
      }
    }
  } finally {
    for (const [, p] of this.pending) {
      p.reject(new Error('CodexAppServerRunner shutdown'))
    }
    this.pending.clear()
    if (this.currentTurnCompleter) {
      this.currentTurnCompleter.reject(new Error('CodexAppServerRunner shutdown'))
      this.currentTurnCompleter = null
    }
    this.activeTurnId = null
    this.currentCollabAgentPolicy = undefined
    this.resetInitializedState()
    this.attached = false
    this.syncedPlatformGoalSignature = null
    this.syncedPlatformGoal = null
    if (this.proc === proc) this.proc = null
    if (!closed) {
      this.resolveOutputDrain?.()
      this.resolveOutputDrain = null
    }
    this.spawnedProviderSignature = null
    this.spawnedNativeMultiAgent = null
    this.spawnedAuthFingerprint = null
    this.stdoutBuf = ''
    this.nativeDelegation?.finish(this as unknown as import('./codexAppServerNotifications.js').CodexNotificationHost)
    settleDanglingCodexToolUses(this)
    this.emittedToolUseIds?.clear()
    this.emittedToolResultIds?.clear()
    if (!preserveNativeUsage) {
      this.activeTurnTotal = null
      this.currentTurnUsage = null
    }
    this.resetCallUsageAttribution()
    this.cleanupLaunchOverrides()
    this.cleanupHermeticDir()
    this.shuttingDown = false
  }
}

export async function ensureSpawnedInternal(
  this: CodexRpcTransportHost,
  repoSnap: RepoSnapshot | null,
  effectiveCwd: string,
): Promise<void> {
  let generation = this._preheatGeneration
  const turnCollabPolicy = this.currentCollabAgentPolicy
  if (this.proc && !this.proc.killed && this.initialized) return
  if (this.proc && !this.proc.killed && !this.initialized) {
    log.warn('codex app-server alive but uninitialized — replacing process', {
      sessionKey: this.opts.sessionKey,
    })
    await this.shutdown()
    if (this._preheatGeneration !== generation + 1) throw new Error('CODEX_SPAWN_STALE')
    generation = this._preheatGeneration
  }
  this.stdoutBuf = ''
  this.relayDeniedTracker.reset()
  if (this.opts.remote) return this._ensureSpawnedRemote()
  let argvOverrides: string[] = []
  let mcpTimeouts: CodexLaunchOverrides['mcpToolTimeoutsMs']
  try {
    if (this.opts.hermeticNoTools) {
      argvOverrides = [
        '-c',
        'mcp_servers={}',
        '-c',
        'features.shell_tool=false',
        '-c',
        'features.unified_exec=false',
        '-c',
        'features.apps=false',
        '-c',
        'features.plugins=false',
        '-c',
        'features.browser_use=false',
        '-c',
        'features.browser_use_external=false',
        '-c',
        'features.computer_use=false',
        '-c',
        'features.image_generation=false',
        '-c',
        'features.multi_agent=false',
        '-c',
        'features.multi_agent_v2=false',
      ]
    } else {
      const launchStartedAt = performance.now()
      const overrides = await this.ensureLaunchOverrides(repoSnap)
      log.info('codex_turn_timing', {
        traceId: this.opts.traceId,
        threadId: this.threadId,
        stage: 'launch_context_ready',
        durationMs: performance.now() - launchStartedAt,
      })
      if (overrides) {
        argvOverrides = overrides.argvOverrides
        mcpTimeouts = overrides.mcpToolTimeoutsMs
      }
    }
  } catch (err) {
    if (this.promptPolicy) throw err
    log.warn(
      'codex app-server launch overrides build failed; spawning without platform context',
      {
        sessionKey: this.opts.sessionKey,
        err: (err as Error).message,
      },
    )
  }
  const hostEnv = this.getHostProcessEnv()
  const providerSignature = this.codexRouteSignature()
  const providerArgs = buildCodexProviderConfigArgs(hostEnv, this.codexRouteConfig)
  const modelCatalogArgs = buildCodexModelCatalogArgs(this.opts.model)
  const longContextArgs = buildCodexLongContextArgs(this.opts.model)
  const effortArgs = codexReasoningEffortConfig(this.opts.model, this.effortLevel)
  const reasoningSummaryArgs = buildCodexReasoningSummaryArgs(this.opts.agentProvider, hostEnv)
  const managed = managedProcessFor(this)
  const nativeMultiAgent = !managed && allowsLocalUltraNativeMultiAgent({
    model: this.opts.model,
    ultra: isUltraTurn(turnCollabPolicy),
    remote: Boolean(this.opts.remote),
    readOnly: this.advisorReadOnly,
    hermeticNoTools: this.opts.hermeticNoTools,
    assistantOrchestrator: isRegisteredAssistantOrchestrator(this.opts.sessionKey),
    delegationDepth: this.opts.delegationDepth,
  })
  const platformOnly = !managed && !nativeMultiAgent && !this.opts.remote && supportsLocalUltra(this.opts.model)
  const multiAgentDisableArgs = managed
    ? ['features.hooks=true', 'agents.enabled=true', 'features.multi_agent=true',
        'features.multi_agent_v2=true', 'agents.max_depth=1', 'agents.max_threads=3']
        .flatMap(setting => ['-c', setting])
    : nativeMultiAgent
      ? [...CODEX_ULTRA_NATIVE_MULTI_AGENT_ARGS]
      : platformOnly ? [] : buildCodexMultiAgentDisableArgs(hostEnv)
  const requestUserInputArgs = this.opts.hermeticNoTools
    ? []
    : ['-c', 'features.default_mode_request_user_input=true']
  const applyPatchStreamingArgs = this.opts.hermeticNoTools
    ? []
    : ['-c', 'features.apply_patch_streaming_events=true']
  const chatgptRelayBaseUrl = this.resolveChatgptRelayBaseUrl()
  const telemetryArgs = buildCodexTelemetryHardeningArgs(chatgptRelayBaseUrl)
  const omitPlatformMcp = shouldOmitPlatformMcp(this.opts.agentId, this.opts.sessionKey)
  const stageAgentArgs = omitPlatformMcp
    ? ['-c', 'mcp_servers={}', '-c', 'features.apps=false', '-c', 'features.plugins=false']
    : []
  const args = [
    'app-server',
    ...(this.advisorReadOnly ? ['-c', 'mcp_servers={}'] : []),
    ...argvOverrides,
    ...providerArgs,
    ...modelCatalogArgs,
    ...longContextArgs,
    ...effortArgs,
    ...reasoningSummaryArgs,
    ...multiAgentDisableArgs,
    ...codexLeafRestrictions(this.opts.delegationDepth, platformOnly),
    ...requestUserInputArgs,
    ...applyPatchStreamingArgs,
    ...telemetryArgs,
    ...stageAgentArgs,
    ...(this.advisorReadOnly ? buildAdvisorReadOnlyArgs() : []),
    '--listen',
    'stdio://',
  ]
  if (generation !== this._preheatGeneration) throw new Error('CODEX_SPAWN_STALE')
  const env = this.buildCodexSpawnEnv()
  if (this.cachedOverrides?.collaborationIndex) {
    env.OC_COLLABORATORS_FILE = this.cachedOverrides.collaborationIndex.file
  }
  if (managed) env.OC_CODEX_ADMISSION_PUBLIC = managed.beforeSpawn()
  const authFingerprint = this.readCurrentAuthFingerprint()
  const proc = this.getSpawnFn()('codex', args, {
    cwd: effectiveCwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
    env,
  }) as ChildProcessWithoutNullStreams
  this.proc = proc
  // A hot config update invalidates cachedOverrides, not the process already running.
  this.spawnedMcpTimeoutsMs = mcpTimeouts
  this.recordSpawnedAuthFingerprint(authFingerprint)
  managed?.attach(proc)
  this.spawnedAdvisorReadOnly = this.advisorReadOnly
  this.spawnedNativeMultiAgent = nativeMultiAgent
  proc.stdin.on('error', (err: NodeJS.ErrnoException) => {
    if (this.proc !== proc) return
    log.warn('codex app-server stdin error', {
      sessionKey: this.opts.sessionKey,
      err: err.message,
      code: err.code,
    })
  })
  this.outputDrainPromise = new Promise<void>((resolve) => {
    this.resolveOutputDrain = resolve
  })
  this.spawnedProviderSignature = providerSignature
  proc.stdout.on('data', (chunk: Buffer) => {
    consumeCodexStdoutChunk(this, proc, chunk)
  })
  proc.stderr.on('data', (chunk: Buffer) => {
    this.handleStderrChunk(proc, chunk.toString('utf8'))
  })
  proc.on('error', (err) => {
    if (this.proc !== proc) {
      log.info('codex app-server stale proc error ignored', {
        sessionKey: this.opts.sessionKey,
        err: err.message,
      })
      return
    }
    log.error('codex app-server proc error', { err: err.message })
    this.emit('error', err)
    this.wakeRetryBackoffOnProcGone()
  })
  proc.on('close', (code, signal) => {
    this.onTransportProcessClose(proc, code, signal, false)
  })

  const initializeStartedAt = performance.now()
  try {
    const initialized = await this.sendRequest('initialize', this.buildInitializeParams())
    this.initializedPayload = initialized
    this.advisorReadOnlyConfig = await readAdvisorReadOnlyConfig(
      this.advisorReadOnly,
      initialized,
      () => this.sendRequest('config/read', { cwd: effectiveCwd, includeLayers: false }),
      this.cachedOverrides?.tokenFile != null,
      Boolean(this.cachedOverrides?.assistantOrchestrator),
    )
    log.info('codex_turn_timing', {
      traceId: this.opts.traceId,
      threadId: this.threadId,
      stage: 'initialize_ready',
      durationMs: performance.now() - initializeStartedAt,
    })
  } catch (err) {
    try {
      await this.shutdown()
    } catch {
      /* teardown is best-effort on a failed handshake */
    }
    throw err
  }
  this.initialized = true
}

export async function ensureSpawnedRemote(this: CodexRpcTransportHost): Promise<void> {
  const remote = this.opts.remote!
  await remote.ready()
  let platformPrompt = ''
  try {
    const overrides = await this.ensureLaunchOverrides(null)
    platformPrompt = overrides?.instructionsContent ?? ''
  } catch (err) {
    throw err instanceof Error ? err : new Error('CODEX_REMOTE_CONTEXT_UNAVAILABLE')
  }
  this.remoteInstructions = remote.instructions(platformPrompt)
  const proc = remote.child
  this.proc = proc
  this.spawnedProviderSignature = this.codexRouteSignature()
  this.spawnedAuthFingerprint = null
  this.outputDrainPromise = new Promise<void>((resolve) => {
    this.resolveOutputDrain = resolve
  })
  proc.stdout.on('data', (chunk: Buffer) => {
    consumeCodexStdoutChunk(this, proc, chunk)
  })
  proc.stderr.resume()
  proc.on('error', (err: Error) => {
    if (this.proc !== proc) return
    log.error('codex remote lane error', { sessionKey: this.opts.sessionKey, err: err.message })
    this.emit('error', err)
    this.wakeRetryBackoffOnProcGone()
  })
  proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    this.onTransportProcessClose(proc, code, signal, true)
  })
  try {
    this.initializedPayload = await this.sendRequest('initialize', this.buildInitializeParams())
  } catch (err) {
    try {
      await this.shutdown()
    } catch {
      /* teardown is best-effort on a failed handshake */
    }
    throw err
  }
  this.initialized = true
}

export function failAllPending(this: CodexRpcTransportHost, reason: string): void {
  this.nativeContext.abort(new Error(reason))
  for (const [, p] of this.pending) {
    p.reject(new Error(reason))
  }
  this.pending.clear()
  if (this.currentTurnCompleter) {
    this.currentTurnCompleter.reject(new Error(reason))
    this.currentTurnCompleter = null
  }
  this.clearPendingUserInputs()
}

export function writeRaw(this: CodexRpcTransportHost, line: string): boolean {
  if (!this.isInlinePushProcLive(this.proc)) return false
  try {
    this.proc!.stdin.write(`${line}\n`)
    return true
  } catch (err) {
    log.warn('codex app-server stdin write failed', {
      err: (err as Error).message,
    })
    return false
  }
}

export function sendRequest(
  this: CodexRpcTransportHost,
  method: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const managed = managedProcessFor(this)
  if (managed && (method === 'thread/start' || method === 'thread/resume' || method === 'turn/start')) {
    return managed.request(method, params, p => sendRawRequest.call(this, method, p, signal))
  }
  return sendRawRequest.call(this, method, params, signal)
}

function sendRawRequest(
  this: CodexRpcTransportHost,
  method: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) return Promise.reject(new Error(`codex request ${method} aborted`))
  const id = ++this.nextRequestId
  return new Promise((resolve, reject) => {
    const onAbort = signal
      ? () => {
          this.pending.delete(id)
          reject(new Error(`codex request ${method} aborted`))
        }
      : null
    const unlisten = () => {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
    }
    if (onAbort) signal?.addEventListener('abort', onAbort, { once: true })
    this.pending.set(id, {
      resolve: (v) => {
        unlisten()
        resolve(v)
      },
      reject: (e) => {
        unlisten()
        reject(e)
      },
      method,
    })
    this.writeRaw(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
  })
}

export function buildCompactResumeParams(
  sourceThread: string,
  cwd: string,
  model: string | undefined,
  instructionsContent: string | undefined,
): Record<string, unknown> {
  const transportModel = codexTransportModelId(model)
  return {
    ...(instructionsContent !== undefined ? { baseInstructions: instructionsContent } : {}),
    threadId: sourceThread,
    excludeTurns: true,
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    cwd,
    ...(transportModel ? { model: transportModel } : {}),
  }
}
