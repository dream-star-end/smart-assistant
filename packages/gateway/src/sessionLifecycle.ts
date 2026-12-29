import { claudeProjectsDirectory } from './settings/toolProcesses.js'
import { createLimitRegistry } from '@openclaude/kernel'
import {
  getEngineCapabilities,
  resolveNativeCompactMode,
} from './engine/engineAdapter.js'
import { runnerFailureRecorder } from './engine/failureEvidence.js'
import { engineFailureJournal } from './engine/failureJournal.js'
import { withFreshPromptPrivacy } from './engine/runnerPromptConsent.js'
import {
  type PreheatPreparation,
  reserveUnusedPreheat,
  armUnusedPreheat,
  consumeUnusedPreheat,
  clearUnusedPreheats,
  resolveMaxUnusedPreheats,
  resolveUnusedPreheatTtlMs,
  isRemotePreheatRunner,
  hasLiveLocalProcess,
  shouldSkipPreheatDebounce,
  recordPreheatAttempt,
} from './engine/preheatReservations.js'
/**
 * Session runner lifecycle: preheat, repo-change recycle, eviction loop, shutdown/destroy, idle drain, execution target and model switch
 *
 * Moved verbatim out of SessionManager (sessionManager.ts) — FINDINGS §7.6, OCV5-480. The class
 * keeps one-line forwarders that call these with the instance as `this`, so behaviour, closures and
 * `this.x` reads/writes are unchanged. SessionLifecycleHost lists exactly the SessionManager members this code
 * touches (typed from the class itself).
 */
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getEngineContextMessages, paths } from '@openclaude/storage'
import {
  estimateModelHistoryTokens,
} from '@openclaude/protocol'
import { cleanupSessionArtifacts } from './engine/sessionArtifacts.js'
import { safeSliceHead } from './contracts/previewSlice.js'
import {
  buildLegacyRollingCheckpointSummary,
  buildRollingCheckpointSummary,
  type RollingCheckpointSummaryMode,
  type RollingCheckpointSummaryOptions,
} from './sessionCheckpointAnchors.js'
import { contextCompactionsTotal } from './metrics.js'
import { enqueueContextEvalEvent } from './v3ToolFailureReporter.js'
import {
  clearPendingCheckpoint,
  isSessionCompacting,
  markSessionCompacting,
  peekPendingCheckpoint,
  savePendingCheckpoint,
  unmarkSessionCompacting,
} from './sessionCheckpointStore.js'
import {
  canRunLocalCcbNativeSlashCompact,
  clearSessionAutoCompactState,
  sessionAutoStates,
} from './session/autoCompactState.js'
import { runPeriodicBgCommandSweep } from './sessionBgCommands.js'
import { boxIdleLifecycle } from './boxIdleRecovery.js'
import { boxIdlePreExpiryMs, cancelIdlePreExpiry } from './engine/boxContextBudget.js'
import { decideEngineCwd } from './engineCwd.js'
import { type ExecutionTarget, RemoteTargetUnavailableError } from './contracts/remoteTarget.js'
import type { RepoSnapshot } from './sessionRepoWorkspace.js'
import { log } from './sessionManagerLog.js'
import { hasCcbLocalAgentPendingForSession } from './ccbLocalAgentCallback.js'
import { readCgroupMemoryUsage } from './engine/antigravitySwarmConcurrency.js'
import type { CgroupMemoryReading } from './engine/cgroupMemoryWatermarks.js'
import {
  memoryConstrained,
  overResidentCap,
  resolveMaxResidentRunners,
  resolveMemoryPressureThreshold,
} from './engine/residentRunnerPolicy.js'
import type { SessionHostPort as SessionManager } from './contracts/sessionHostPort.js'
import type { AgentSession } from './sessionTypes.js'
import type { PreheatOutcome, PromptQueueExecutionFence } from './session/types.js'
import { ENGINE_PREHEAT_DEADLINE_DEFAULT_MS } from './session/sessionUtils.js'
import { exportSessionCapsuleOnSafeBoundary } from './sessionAuthorityHook.js'
import { resolveOptionalGatewayPort } from './gatewayTypes.js'
import { armHostRuntimeRecycleDrain, retireHostRuntimeRecycleDrain } from './session/managerHelpers.js'
import { buildModelSwitchCheckpointHandoff, type PrepareModelSwitchOptions } from './session/modelSwitchCheckpointHandoff.js'

const fallbackIsTempSessionKey = (sessionKey: string): boolean =>
  sessionKey.includes(':cron:') ||
  sessionKey.includes(':task:') ||
  /^agent:[^:]+:taskboard:/.test(sessionKey)

export interface SessionLifecycleHost {
  readonly _turnServices: Pick<SessionManager['_turnServices'], 'retireRunnerPrompt'>
  _isTempSessionKey?: (sessionKey: string) => boolean
  _resolveEnginePreheatDeadlineMs?: () => number
  authorityStateRuntime?: SessionManager['authorityStateRuntime']
  capsuleRuntime?: SessionManager['capsuleRuntime']
  _enterSessionCreateGate?: SessionManager['_enterSessionCreateGate']
  _flushTailFolding: SessionManager['_flushTailFolding']
  flushSessionTailFolding: SessionManager['flushSessionTailFolding']
  _forgetResumeEntry?: SessionManager['_forgetResumeEntry']
  _getRepoSnapshot: SessionManager['_getRepoSnapshot']
  _maxResidentRunners?: number
  _memoryPressureThreshold?: number
  _preheatActive: SessionManager['_preheatActive']
  _preheatInFlight: SessionManager['_preheatInFlight']
  _promptQueueHolds: SessionManager['_promptQueueHolds']
  _pruneResumeMap: SessionManager['_pruneResumeMap']
  _readCgroupMemory?: () => Promise<CgroupMemoryReading | null>
  _remoteTargetController: SessionManager['_remoteTargetController']
  _resumeMap: SessionManager['_resumeMap']
  _resumeMapCostImprecise: SessionManager['_resumeMapCostImprecise']
  _resumeMapHistory: SessionManager['_resumeMapHistory']
  _resumeMapLastCost: SessionManager['_resumeMapLastCost']
  _resumeMapProvider: SessionManager['_resumeMapProvider']
  _resumeMapTimestamps: SessionManager['_resumeMapTimestamps']
  _resumeMapWrite: SessionManager['_resumeMapWrite']
  _runtimeRecycleDrainTimer: SessionManager['_runtimeRecycleDrainTimer']
  _runtimeRecycleDrainUntil: SessionManager['_runtimeRecycleDrainUntil']
  _runtimeRecycleRetired?: SessionManager['_runtimeRecycleRetired']
  _clearBootResumeHeads?: () => void
  _saveResumeMap: SessionManager['_saveResumeMap']
  _sessionIdToKey: SessionManager['_sessionIdToKey']
  awaitPendingPersistence: SessionManager['awaitPendingPersistence']
  finishIdleUnderLock: SessionManager['finishIdleUnderLock']
  markPlannedServiceRestart: SessionManager['markPlannedServiceRestart']
  maxIdleMsChat: SessionManager['maxIdleMsChat']
  maxIdleMsCron: SessionManager['maxIdleMsCron']
  onSessionDestroyed: SessionManager['onSessionDestroyed']
  releaseRuntimeRecycleDrain: SessionManager['releaseRuntimeRecycleDrain']
  retireKeepResume: SessionManager['retireKeepResume']
  scheduleIdleDrain: SessionManager['scheduleIdleDrain']
  sessions: SessionManager['sessions']
  submit: SessionManager['submit']
}

/** Background idle drain re-arms while proof stays pending (egress settling). */
const IDLE_DRAIN_RETRIES = 6

const IDLE_DRAIN_RETRY_MS = 30_000

const NATIVE_MODEL_HANDOFF_MAX_CHARS = 256_000

const NATIVE_MODEL_SWITCH_TTL_MS = 30 * 60_000

const PREHEAT_DEADLINE_CODE = 'PREHEAT_DEADLINE'

function forgetResumeEntryOnHost(host: SessionLifecycleHost, key: string): void {
  if (typeof host._forgetResumeEntry === 'function') {
    host._forgetResumeEntry(key)
    return
  }
  host._resumeMap.delete(key)
  host._resumeMapTimestamps.delete(key)
  host._resumeMapProvider.delete(key)
  host._resumeMapLastCost.delete(key)
  host._resumeMapCostImprecise.delete(key)
  host._resumeMapHistory.delete(key)
}

function withPreheatDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`engine preheat exceeded ${ms}ms deadline`)
      ;(err as Error & { code: string }).code = PREHEAT_DEADLINE_CODE
      reject(err)
    }, ms)
    timer.unref?.()
  })
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function isPreheatDeadline(err: unknown): boolean {
  return Boolean(
    err && typeof err === 'object' && (err as { code?: string }).code === PREHEAT_DEADLINE_CODE,
  )
}

export async function preheatRunner(
  this: SessionLifecycleHost,
  session: AgentSession,
  preparation?: PreheatPreparation,
): Promise<PreheatOutcome> {
  if (session._plannedTeardown || session._replacing) return 'skipped_teardown'
  const runner = session.runner
  const preheatable = runner as typeof runner & {
    preheat?: (opts?: { reason?: string; model?: string; effort?: string }) => Promise<string | void>
    warmUp?: (opts?: { reason?: string; model?: string; effort?: string }) => Promise<string | void>
    restartForConfigChange?: () => Promise<void>
    fenceReason?: string
  }
  const preheatFn =
    typeof preheatable.preheat === 'function'
      ? (opts?: { reason?: string; model?: string; effort?: string }) => preheatable.preheat!(opts)
      : typeof preheatable.warmUp === 'function'
        ? (opts?: { reason?: string; model?: string; effort?: string }) => preheatable.warmUp!(opts)
        : null
  if (!preheatFn) return 'skipped_engine'
  const isRemoteLane = isRemotePreheatRunner(runner)
  if (isRemoteLane && preheatable.fenceReason) return 'skipped_teardown'
  if (runner.isRunning) return 'already_running'
  if (
    (session._activeTurnCount ?? 0) > 0 ||
    (session._idleInternalTurns ?? 0) > 0 ||
    this._promptQueueHolds(session)
  ) {
    return 'skipped_busy'
  }
  const existing = this._preheatInFlight.get(session.sessionKey)
  if (existing) return existing
  const debounceModelKey = preparation?.model ?? runner.model ?? ''
  if (shouldSkipPreheatDebounce(this, session.sessionKey, debounceModelKey)) {
    return 'already_running'
  }
  const maxConcurrent = resolveMaxUnusedPreheats()
  if (this._preheatActive >= maxConcurrent) return 'skipped_cap'
  let memoryPressure = false
  if (!isRemoteLane) {
    // The real SessionManager does not supply the test reader. Use the same
    // cgroup/host fallback as idle eviction, outside the session lock.
    const readMem = this._readCgroupMemory ?? readCgroupMemoryUsage
    const reading = await readMem().catch(() => null)
    const pending = this._preheatInFlight.get(session.sessionKey)
    if (pending) return pending
    if (session.runner !== runner || session._replacing || session._plannedTeardown) return 'skipped_teardown'
    if (this._preheatActive >= maxConcurrent) return 'skipped_cap'
    if (shouldSkipPreheatDebounce(this, session.sessionKey, debounceModelKey)) return 'already_running'
    const threshold = this._memoryPressureThreshold ?? resolveMemoryPressureThreshold()
    if (memoryConstrained(reading, threshold, 'preheat')) {
      memoryPressure = true
    }
  }
  const reservation = reserveUnusedPreheat(this, session, {
    maxSlots: maxConcurrent,
    maxResidentRunners: this._maxResidentRunners,
    memoryPressure,
  })
  if (reservation !== 'reserved') return reservation
  this._preheatActive += 1
  let preserveUnused = false
  const startedAt = Date.now()
  const recordFailure = runnerFailureRecorder(runner, session.sessionKey, {
    expectedStop: () => Boolean(session._plannedTeardown || session._replacing || session.runner !== runner),
  })
  // `run` never rejects: concurrent callers share this promise via the map,
  // and a rejected shared promise would escape the first caller's handling.
  const run = (async (): Promise<PreheatOutcome> => {
    const prev = session.lock
    let release: () => void = () => {}
    session.lock = new Promise<void>((r) => (release = r))
    try {
      await prev
      // Re-check under the lock: a turn/teardown may have landed meanwhile.
      if (session._plannedTeardown || session._replacing || session.runner !== runner) return 'skipped_teardown'
      if (isRemoteLane && preheatable.fenceReason) return 'skipped_teardown'
      if (session.runner.isRunning) return 'already_running'
      if (
        (session._activeTurnCount ?? 0) > 0 ||
        (session._idleInternalTurns ?? 0) > 0 ||
        this._promptQueueHolds(session)
      ) {
        return 'skipped_busy'
      }
      if (preparation?.codexRoute) {
        const configurable = session.runner
        const resumeKind =
          configurable.capabilities?.resumeKind ??
          getEngineCapabilities(configurable.engineId)?.resumeKind
        if (resumeKind !== 'codex-thread' || configurable.model !== preparation.model ||
          ('effortLevel' in preparation && configurable.effortLevel !== preparation.effortLevel) ||
          typeof configurable.setCodexRoute !== 'function') return 'skipped_busy'
        configurable.setCodexRoute(preparation.codexRoute)
      } else if (preparation?.model && session.runner.model && session.runner.model !== preparation.model) {
        return 'skipped_busy'
      }
      const resolveDeadline =
        this._resolveEnginePreheatDeadlineMs ??
        resolveOptionalGatewayPort<SessionManager['_resolveEnginePreheatDeadlineMs']>(
          'resolveEnginePreheatDeadlineMs',
        )
      const deadlineMs = resolveDeadline?.() ?? ENGINE_PREHEAT_DEADLINE_DEFAULT_MS
      const preheatCallOpts = {
        ...(preparation?.reason ? { reason: preparation.reason } : {}),
        ...(preparation?.model ?? runner.model ? { model: preparation?.model ?? runner.model } : {}),
        ...(preparation?.effortLevel ?? runner.effortLevel
          ? { effort: preparation?.effortLevel ?? runner.effortLevel }
          : {}),
      }
      let rawOutcome: string | void
      try {
        rawOutcome = await withFreshPromptPrivacy(
          runner,
          session.peerId,
          () => withPreheatDeadline(preheatFn(preheatCallOpts), deadlineMs),
          {
            assertCurrent: () => {
              if (session._plannedTeardown || session._replacing || session.runner !== runner || this.sessions.get(session.sessionKey) !== session) throw new Error('SESSION_PREHEAT_PRIVACY_CANCELLED')
            },
            // Remote lanes MUST refresh privacy via non-destructive recycle instead of
            // calling shutdown(), which permanently stops the lane and unlinks relay.sock.
            ...(isRemoteLane
              ? {
                  shutdown: async () => {
                    if (typeof preheatable.restartForConfigChange === 'function') {
                      await preheatable.restartForConfigChange()
                    }
                  },
                }
              : {}),
          },
        )
      } catch (err) {
        if (!isPreheatDeadline(err)) throw err
        recordFailure({ stage: 'preheat', error: err })
        log.warn('engine_preheat', {
          sessionKey: session.sessionKey,
          engine: runner.engineId,
          outcome: 'timed_out',
          spawn_ms: Date.now() - startedAt,
          deadline_ms: deadlineMs,
          err: String(err),
        })
        if (!isRemoteLane) {
          try {
            await session.runner.shutdown()
          } catch (shutdownErr) {
            recordFailure({ stage: 'shutdown', error: shutdownErr })
            preserveUnused = true
            log.warn(
              'engine_preheat shutdown after deadline failed',
              {
                sessionKey: session.sessionKey,
              },
              shutdownErr,
            )
          }
        }
        return 'failed'
      }
      if (
        rawOutcome === 'already_running' ||
        rawOutcome === 'skipped_busy' ||
        rawOutcome === 'skipped_teardown' ||
        rawOutcome === 'skipped_engine' ||
        rawOutcome === 'skipped_cap'
      ) {
        return rawOutcome
      }
      session.lastUsedAt = Date.now()
      recordPreheatAttempt(this, session.sessionKey, debounceModelKey)
      if (isRemoteLane) {
        consumeUnusedPreheat(this, session)
      } else {
        armUnusedPreheat(this, session, resolveUnusedPreheatTtlMs())
      }
      log.info('engine_preheat', {
        sessionKey: session.sessionKey,
        engine: runner.engineId,
        outcome: 'started',
        spawn_ms: Date.now() - startedAt,
      })
      return 'started'
    } catch (err) {
      recordFailure({ stage: 'preheat', error: err })
      log.warn('engine_preheat', {
        sessionKey: session.sessionKey,
        engine: runner.engineId,
        outcome: 'failed',
        spawn_ms: Date.now() - startedAt,
        err: String(err),
      })
      if (!isRemoteLane) {
        if ((session._activeTurnCount ?? 0) === 0) {
          await session.runner.shutdown().catch((error) => {
            recordFailure({ stage: 'shutdown', error })
            preserveUnused = true
          })
        } else preserveUnused = true
      }
      return 'failed'
    } finally {
      release()
    }
  })()
  this._preheatInFlight.set(session.sessionKey, run)
  try {
    const result = await run
    if (result !== 'started') {
      if (preserveUnused) armUnusedPreheat(this, session, resolveUnusedPreheatTtlMs())
      else consumeUnusedPreheat(this, session)
    }
    return result
  } finally {
    this._preheatActive -= 1
    if (this._preheatInFlight.get(session.sessionKey) === run) {
      this._preheatInFlight.delete(session.sessionKey)
    }
  }
}

/**
 * Phase 5:repo selection 版本变化时 recycle 该 session 的 runner。
 * 决策表(配合 SubprocessRunner.getBoundRepoBinding):
 *   binding=null & snap=ready              → SHUTDOWN(让下次 spawn 拿 repo cwd)
 *   binding=null & snap=cloning|failed     → NOOP(addDir 始终 agentBaseDir)
 *   binding=v_x & snap=ready & x===snap.v  → NOOP
 *   binding=v_x & snap=ready & x!==snap.v  → SHUTDOWN
 *   binding=v_x & snap=cloning|failed      → NOOP(让 CCB 继续在旧 v_x dir 工作)
 *
 * lock 内进行,与 submit() 互斥。runner.shutdown 后下次 submit 自动 spawn,
 * 拿当时的 repo snapshot(getRepoSnapshot provider 取自 _repoWorkspace.states)。
 */
export async function recyclePeerForRepoChange(
  this: SessionLifecycleHost,
  sessionId: string,
  newSnapshot: RepoSnapshot | null,
): Promise<void> {
  const sessionKey = this._sessionIdToKey.get(sessionId)
  if (!sessionKey) return
  const session = this.sessions.get(sessionKey)
  if (!session) return

  // Phase 5 G.1:codex-native 哪怕 runner.isRunning=false 也不能短路 —
  //   CodexRunner 是 per-turn `codex exec`,turn 结束后子进程退出(isRunning=false),
  //   但 runner 仍保留 threadId、session 仍保留 ccbSessionId、_resumeMap*
  //   仍含上一轮 thread id;repo 变了下一轮 turn 必须重置否则 codex 会 attach
  //   到旧 repo 对应的 thread,污染 LLM 上下文(Plan v3 Codex Round 3 BLOCKER)。
  //   CCB(SubprocessRunner)是 long-running:!isRunning ⇒ 进程已死,
  //   下次 submit() 会读最新 snapshot 起一个新 spawn,无需重置任何 in-memory 状态。
  const isCodex = session.providerTag === 'codex'
  if (!hasLiveLocalProcess(session.runner) && !isCodex) {
    return // 没活进程且非 codex,下次 submit 会自然读最新 snapshot
  }

  const binding = session.runner.getBoundRepoBinding()
  let shouldRecycle = false
  if (newSnapshot === null) {
    // null 走 unbind 路径,不该到这里;safety only
    shouldRecycle = binding !== null
  } else if (newSnapshot.status === 'ready') {
    shouldRecycle = !binding || binding.selectionVersion !== newSnapshot.selectionVersion
  } else {
    // cloning / failed / pending → 让 runner 继续在旧 binding(若有)dir 工作
    shouldRecycle = false
  }

  if (!shouldRecycle) return

  log.info('recycle-for-repo-change triggered', {
    sessionKey: session.sessionKey,
    sessionId,
    providerTag: session.providerTag,
    isRunning: session.runner.isRunning,
    bindingVersion: binding?.selectionVersion ?? null,
    newSnapshotVersion:
      newSnapshot && newSnapshot.status === 'ready' ? newSnapshot.selectionVersion : null,
  })

  // 串行化 recycle:与 submit() 互斥,避免本 turn 中途被打断
  const prev = session.lock
  let release!: () => void
  session.lock = new Promise<void>((r) => (release = r))
  try {
    await prev
    // Phase 5 G.2:codex-native 必须在 shutdown 之前清掉所有 thread / resume 残留。
    //   原因:CodexRunner 即便 isRunning=false 也会保留 in-memory threadId,
    //   且 _saveResumeMap 会从 live session.ccbSessionId 反推回 _resumeMap —
    //   只清 _resumeMap 不够,必须同时清 session.ccbSessionId + 调 runner.clearSessionId
    //   再 _saveResumeMap()。setExecutionTarget 已经是这套模式(Codex Round 2 BLOCKER)。
    if (isCodex) {
      forgetResumeEntryOnHost(this, sessionKey)
      session.ccbSessionId = null
      session.runner.clearSessionId?.()
      this._saveResumeMap()
    }
    // shutdown 只在子进程实际存活时调;codex per-turn 在 turn 间 isRunning=false
    // 是常态,这里不应再 shutdown(否则 stop() 会试图 kill 一个不存在的 pid 浪费日志)。
    if (hasLiveLocalProcess(session.runner)) {
      try {
        await session.runner.shutdown()
      } catch (err) {
        log.warn(
          'recycle-for-repo-change shutdown failed',
          { sessionKey: session.sessionKey, sessionId },
          err,
        )
      }
    }
  } finally {
    release()
  }
}

/**
 * Phase 5:repo unbind(用户 DELETE selection / link revoke)时 recycle 该 session。
 * 调用前 caller(server.ts _handleSessionRepoUnbind)必须先 _repoWorkspace.unbind
 * (短锁内删 states[sessionId]),保证排队 submit 启动时 getRepoSnapshot 返 null。
 * 总是无条件 shutdown(若 isRunning):因为 unbind 后 addDir 必须切回 agentBaseDir。
 */
export async function recyclePeerForRepoUnbind(
  this: SessionLifecycleHost,
  sessionId: string,
): Promise<void> {
  const sessionKey = this._sessionIdToKey.get(sessionId)
  if (!sessionKey) return
  const session = this.sessions.get(sessionKey)
  if (!session) return
  if (!hasLiveLocalProcess(session.runner)) return

  const prev = session.lock
  let release!: () => void
  session.lock = new Promise<void>((r) => (release = r))
  try {
    await prev
    try {
      await session.runner.shutdown()
    } catch (err) {
      log.warn(
        'recycle-for-repo-unbind shutdown failed',
        { sessionKey: session.sessionKey, sessionId },
        err,
      )
    }
  } finally {
    release()
  }
}

function hasActiveModelSwitchTransition(session: AgentSession, now = Date.now()): boolean {
  const t = session._modelSwitchTransition
  if (!t) return false
  if (t.state === 'preparing' || t.state === 'consuming') return true
  if (t.state === 'prepared') {
    return t.expiresAt === undefined || t.expiresAt > now
  }
  return false
}

/**
 * True when a session has any active/in-flight turn, queued prompt, preheat,
 * internal idle drain, model-switch handoff transition, pending CCB/delegate
 * notification, or teardown/replacement in progress.
 * Pressure/idle eviction MUST NEVER evict a busy session.
 */
export function isSessionInFlightOrBusy(
  host: Pick<SessionLifecycleHost, '_preheatInFlight' | '_promptQueueHolds'>,
  session: AgentSession,
): boolean {
  return (
    (session._activeTurnCount ?? 0) > 0 ||
    (session._activeClientTurnCount ?? 0) > 0 ||
    (session._idleInternalTurns ?? 0) > 0 ||
    Boolean(session._idleRunning) ||
    Boolean(session._idlePreExpiryActive) ||
    Boolean(session._admittingClientMessageId) ||
    Boolean(session._runningClientMessageId) ||
    Boolean(session._externalTurnAbort) ||
    Boolean(session._replacing) ||
    Boolean(session._plannedTeardown) ||
    hasActiveModelSwitchTransition(session) ||
    Boolean(session._pendingAgentGroups?.length) ||
    hasCcbLocalAgentPendingForSession(session.sessionKey) ||
    host._preheatInFlight.has(session.sessionKey) ||
    host._promptQueueHolds(session)
  )
}

export interface EvictionPassResult {
  idleEvicted: number
  pressureRetired: number
  retiredKeys: string[]
}

/**
 * Single pass of session eviction:
 *  1. Idle TTL eviction (existing behavior; skips busy/in-flight sessions).
 *  2. OCV5-825 container memory watermark (>75% cgroup v2/v1; safe no-op if
 *     unreadable) + active resident runner cap (`OC_MAX_RESIDENT_RUNNERS`):
 *     retires LRU idle resident runners via `retireKeepResume` (preserving
 *     native resume-map) while strictly skipping any running/in-flight turn.
 */
export async function runEvictionPass(this: SessionLifecycleHost): Promise<EvictionPassResult> {
  const now = Date.now()
  const toEvict: string[] = []
  const isTempSessionKey =
    this._isTempSessionKey ??
    resolveOptionalGatewayPort<SessionManager['_isTempSessionKey']>('isTempSessionKey') ??
    fallbackIsTempSessionKey
  for (const [key, s] of this.sessions) {
    if (isSessionInFlightOrBusy(this, s)) continue
    const isTempSession = isTempSessionKey(key)
    const maxIdle = isTempSession ? this.maxIdleMsCron : this.maxIdleMsChat
    const lastActive = Math.max(s.lastUsedAt, s.runner.lastActivityAt)
    if (now - lastActive > maxIdle) {
      toEvict.push(key)
    }
  }
  let idleEvicted = 0
  for (const key of toEvict) {
    const s = this.sessions.get(key)
    if (!s || isSessionInFlightOrBusy(this, s)) continue
    // 先 await shutdown 完成(SIGTERM+SIGKILL 链走完),再清状态
    try {
      this.markPlannedServiceRestart(s)
      await s.runner.shutdown()
    } catch {}
    // A1:底座已停产出,flush 折叠 tail 的 pending 并清定时器/状态。
    await this._flushTailFolding(s)
    // 释放 remote mux refcount(若为 remote)—— 与 destroySession 语义一致
    if (s.executionTarget.kind === 'remote' && s.userId) {
      await this._remoteTargetController
        ?.releaseMux(key, s.userId, s.executionTarget.hostId)
        .catch((err) => log.warn('evict releaseMux failed', { key, err: String(err) }))
    }
    this.sessions.delete(key)
    // Phase 5:同步清 peer→sessionKey 反查索引(避免悬挂条目)。
    this._sessionIdToKey.delete(s.peerId)
    if (!key.includes(':webchat:')) {
      clearSessionAutoCompactState(key)
      this._resumeMap.delete(key)
      this._resumeMapTimestamps.delete(key)
      this._resumeMapLastCost.delete(key)
      this._resumeMapCostImprecise.delete(key)
      this._resumeMapProvider.delete(key)
      this._resumeMapHistory.delete(key)
    }
    // Medium#G1 + N11:shutdown 完才清 ring,保证不会有"runner 已死但 ring 还能
    // 接尾帧"的窗口。webchat 虽然 resume-map 留着等 reconnect,但 outboundRing
    // 没必要留(重连时会重走 hello,server 按 lastFrameSeq=0 重建)。
    try {
      this.onSessionDestroyed?.(key)
    } catch {}
    idleEvicted++
  }

  // OCV5-825: cgroup memory watermark (>75%) + resident runner cap guardrail
  const maxRunners = this._maxResidentRunners ?? resolveMaxResidentRunners()
  const memThreshold = this._memoryPressureThreshold ?? resolveMemoryPressureThreshold()
  const readMem = this._readCgroupMemory ?? readCgroupMemoryUsage

  const resident: AgentSession[] = []
  for (const s of this.sessions.values()) {
    if (hasLiveLocalProcess(s.runner)) resident.push(s)
  }
  let residentCount = resident.length
  const evictable = resident
    .filter((s) => !isSessionInFlightOrBusy(this, s))
    .sort(
      (a, b) =>
        Math.max(a.lastUsedAt, a.runner.lastActivityAt) -
        Math.max(b.lastUsedAt, b.runner.lastActivityAt),
    )

  let mem: CgroupMemoryReading | null = null
  if (evictable.length > 0) {
    try {
      mem = await readMem()
    } catch {
      mem = null
    }
  }

  let overCap = overResidentCap(residentCount, maxRunners)
  let overMem = memoryConstrained(mem, memThreshold, 'retire')
  let pressureRetired = 0
  const retiredKeys: string[] = []

  while (evictable.length > 0 && (overCap || overMem)) {
    const cand = evictable.shift()!
    const current = this.sessions.get(cand.sessionKey)
    // Re-check right before retiring so a newly started turn is never interrupted.
    if (!current || current !== cand || !hasLiveLocalProcess(current.runner) || isSessionInFlightOrBusy(this, current)) {
      continue
    }
    const reason = overCap && overMem ? 'memory+runner_cap' : overMem ? 'memory' : 'runner_cap'
    try {
      await this.retireKeepResume(current.sessionKey, {
        expectedSession: current,
        onlyIfIdle: true,
      })
    } catch (err) {
      log.warn('pressure retireKeepResume failed', { sessionKey: current.sessionKey, reason }, err)
      continue
    }
    if (this.sessions.get(current.sessionKey) === current) {
      // Skipped inside the admission gate because the session became busy meanwhile.
      continue
    }
    residentCount = Math.max(0, residentCount - 1)
    pressureRetired++
    retiredKeys.push(current.sessionKey)
    log.info('session_pressure_retired', {
      sessionKey: current.sessionKey,
      reason,
      residentRemaining: residentCount,
      maxRunners,
      ...(mem ? { memRatio: Number(mem.ratio.toFixed(3)), memVersion: mem.version } : {}),
    })
    overCap = overResidentCap(residentCount, maxRunners)
    if (overMem && evictable.length > 0) {
      try {
        mem = await readMem()
      } catch {
        mem = null
      }
      overMem = memoryConstrained(mem, memThreshold, 'retire')
    }
  }

  if (idleEvicted > 0 || pressureRetired > 0) this._saveResumeMap()
  this._pruneResumeMap()
  return { idleEvicted, pressureRetired, retiredKeys }
}

// 周期性 LRU 驱逐 — webchat sessions survive much longer than cron/task sessions
export function startEvictionLoop(this: SessionLifecycleHost, intervalMs = 60_000): () => void {
  let _inFlight = false
  const t = setInterval(() => {
    if (_inFlight) return
    _inFlight = true
    ;(async () => {
      try {
        await runEvictionPass.call(this)
        await runPeriodicBgCommandSweep(log)
      } finally {
        _inFlight = false
      }
    })()
  }, intervalMs)
  return () => clearInterval(t)
}

const capsuleLimits = createLimitRegistry()
const shutdownExports = 'gateway.capsule.shutdown_exports'
capsuleLimits.register({
  id: shutdownExports, domain: 'gateway.capsule', tier: 'L2_budget', owner: 'gateway-session',
  unit: 'sessions', value: 8, onHit: 'backpressure',
  rationale: 'Bound concurrent staging and uploads; do not start hundreds of RPC clocks behind synchronous file scans.',
})

/** Unlike isRunning, this proof survives stopping the writer. */
export function untouchedImageSession(s: AgentSession): boolean {
  return s.channel === 'webchat' && s.executionTarget.kind === 'local' &&
    s.providerTag === 'ccb' && s.turns === 0 && s.ccbSessionId === null &&
    s.runner.nativeWriterNeverStarted === true
}

export async function shutdownAll(this: SessionLifecycleHost, handoff?: 'verified-local-image'): Promise<void> {
  clearUnusedPreheats(this)
  const local = handoff === 'verified-local-image' && this._runtimeRecycleRetired === true
  // Persist resume map BEFORE killing subprocesses — ensures state survives restart
  // (runner.shutdown() sets shuttingDown=true so the exit handler won't call _saveResumeMap)
  this._saveResumeMap(local ? handoff : undefined)
  await this._resumeMapWrite
  // A missing relay socket is not proof of a stopped writer. Never let a
  // rejected (or synchronously throwing) runner open the shared sink barrier
  // while a sibling is still stopping. Keep the exact session identities.
  const batch = [...this.sessions.values()]
  const stops = await Promise.allSettled(batch.map(async s => {
    this.markPlannedServiceRestart(s)
    await s.runner.shutdown()
  }))
  const stopped = batch.filter((_, i) => stops[i]?.status === 'fulfilled')
  await Promise.allSettled(stopped.map(async s => {
    if (s.executionTarget.kind === 'remote' && s.userId) {
      await this._remoteTargetController?.releaseMux(s.sessionKey, s.userId, s.executionTarget.hostId)
    }
  }))
  // Flush pending tails even on an unconfirmed lane, but only destroy
  // folding state on confirmed stops. Observe all failures after persistence.
  const tails = await Promise.allSettled(batch.map(async (s, i) =>
    stops[i]?.status === 'fulfilled' ? this._flushTailFolding(s) : this.flushSessionTailFolding(s),
  ))
  // B7: Consistent stopped-runner boundary capsule export for planned shutdown.
  if (this.capsuleRuntime?.isEnabled) {
    const started = Date.now()
    // Boot pre-warming constructs adapters for old web chats without ever
    // starting the CLI. Their only head is already in the persisted resume
    // map. Never infer that from isRunning (false for ALL stopped writers).
    const pending = stopped.filter(s => !local || !untouchedImageSession(s))
    const width = capsuleLimits.resolve(shutdownExports)
    for (let i = 0; i < pending.length; i += width) {
      if (i > 0) await new Promise<void>(resolve => setImmediate(resolve))
      await Promise.allSettled(pending.slice(i, i + width).map((s) =>
        exportSessionCapsuleOnSafeBoundary({
          capsuleRuntime: this.capsuleRuntime,
          sessionKey: s.sessionKey,
          engine: s.providerTag,
          nativeSessionId: s.ccbSessionId ?? this._resumeMap.get(s.sessionKey),
          sourceCwd: (s.runner as { cwd?: string } | undefined)?.cwd,
        }),
      ))
    }
    log.info('shutdown capsule drain complete', {
      verifiedLocalImage: local, untouched: stopped.length - pending.length,
      unconfirmed: batch.length - stopped.length,
      candidates: pending.length, elapsedMs: Date.now() - started,
    })
  }
  // Drain server-authored persistence promises (turn-end fan-outs +
  // handleExit setTimeout-150ms partial flushes registered while the
  // runners were being torn down). Must complete before server.ts
  // clears the v3 sink singleton, otherwise late writes fall through
  // to the legacy local SQLite path that's permanently empty in v3.
  await this.awaitPendingPersistence()
  await engineFailureJournal.drain()
  for (const s of stopped) {
    const k = s.sessionKey
    if (this.sessions.get(k) !== s) continue
    this.sessions.delete(k)
    if (this._sessionIdToKey.get(s.peerId) === k) this._sessionIdToKey.delete(s.peerId)
    clearSessionAutoCompactState(k)
    try {
      this.onSessionDestroyed?.(k)
    } catch {}
  }
  const failure = stops.find(r => r.status === 'rejected') ?? tails.find(r => r.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
  this._clearBootResumeHeads?.()
}

/** Destroy a single session: kill subprocess + remove from map + clear resume mapping.
 *  Also clears resume-map even if the session was already evicted from memory. */
export async function destroySession(
  this: SessionLifecycleHost,
  sessionKey: string,
): Promise<void> {
  const s = this.sessions.get(sessionKey)
  if (s) {
    // (跨 turn stdout 路由收在 adapter 内:session 引用被删后 adapter → turn
    //  闭包链整体可 GC,无需再显式卸 'message' listener。)
    this.markPlannedServiceRestart(s)
    await s.runner.shutdown()
    // A1:底座已停产出,flush 折叠 tail 的 pending 并清定时器/状态(await 持久化链)。
    await this._flushTailFolding(s)
    // 释放 remote mux refcount —— destroy 是 session 终结态,refcount 必须归零,
    // 否则 mux 泄漏。release 幂等,失败只 warn 不抛(上游不关心)。
    if (s.executionTarget.kind === 'remote' && s.userId) {
      await this._remoteTargetController
        ?.releaseMux(sessionKey, s.userId, s.executionTarget.hostId)
        .catch((err) =>
          log.warn('destroySession releaseMux failed', { sessionKey, err: String(err) }),
        )
    }
    this.sessions.delete(sessionKey)
    // Phase 5:同步清 peer→sessionKey 反查索引(避免悬挂条目让后续 recycle 找到死 session)。
    this._sessionIdToKey.delete(s.peerId)
  }
  // OCV5-755: a destroyed conversation must not inherit the old prompt snapshot.
  this._turnServices.retireRunnerPrompt(paths.home, sessionKey, s)
  clearPendingCheckpoint(sessionKey)
  clearSessionAutoCompactState(sessionKey)
  // OCV5-840 (B4): clean up ONLY artifacts and context references owned by this exact full sessionKey.
  {
    const candidateDirs = new Set<string>()
    const peerFromKey = s?.peerId || sessionKey.split(':').slice(4).join(':')
    if (peerFromKey) {
      const slug = peerFromKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80)
      if (slug) candidateDirs.add(join(paths.home, 'workspace', 'sessions', slug))
    }
    candidateDirs.add(join(paths.home, 'workspace', 'delegate-artifacts'))
    candidateDirs.add(join(paths.home, 'workspace', 'web-context'))
    const runnerCwd = (s?.runner as { cwd?: unknown } | undefined)?.cwd
    if (typeof runnerCwd === 'string' && runnerCwd.trim()) {
      candidateDirs.add(runnerCwd.trim())
    }
    for (const dir of candidateDirs) {
      await cleanupSessionArtifacts(dir, sessionKey).catch(() => {})
    }
  }
  // Always clear resume-map (handles both live, evicted, and remote-only authority pointers)
  if (this._resumeMap.has(sessionKey) || this.authorityStateRuntime?.isRemoteEnabled) {
    forgetResumeEntryOnHost(this, sessionKey)
    this._saveResumeMap()
  }
  // Medium#G1:让 server.ts 的 outboundRing 也清掉这个 key(两个 server.ts
  // 里现存的 destroySession 调用点已经显式 clear 过,这里再调一次是幂等;
  // 未来若有遗漏的路径,callback 能兜住)
  try {
    this.onSessionDestroyed?.(sessionKey)
  } catch {}
}

export interface RetireKeepResumeOptions {
  /** Only retire if the live map entry is still this exact object identity. */
  expectedSession?: AgentSession
  /** Re-check `isSessionInFlightOrBusy` inside the per-key admission gate. */
  onlyIfIdle?: boolean
}

/**
 * Stop the warm runner and drop the live session, but keep resume-map so a
 * later getOrCreate(sessionKey) can native-resume. Serialized with same-key
 * getOrCreate via `_enterSessionCreateGate` so concurrent admission can never
 * observe a half-retired session or have its successor deleted from maps.
 */
export async function retireKeepResume(
  this: SessionLifecycleHost,
  sessionKey: string,
  opts?: RetireKeepResumeOptions,
): Promise<void> {
  const runUnderGate = async (): Promise<void> => {
    const s = this.sessions.get(sessionKey)
    if (opts?.expectedSession !== undefined && s !== opts.expectedSession) {
      return
    }
    if (opts?.onlyIfIdle && s && isSessionInFlightOrBusy(this, s)) {
      return
    }
    if (s) {
      try {
        this.markPlannedServiceRestart(s)
        await s.runner.shutdown()
      } catch (err) {
        log.warn('retireKeepResume shutdown failed', { sessionKey }, err)
      }
      try {
        await this._flushTailFolding(s)
      } catch (err) {
        log.warn('retireKeepResume flush failed', { sessionKey }, err)
      }
      // B7: Export native engine state capsule on consistent stopped-runner boundary.
      if (this.capsuleRuntime?.isEnabled) {
        await exportSessionCapsuleOnSafeBoundary({
          capsuleRuntime: this.capsuleRuntime,
          sessionKey,
          engine: s.providerTag,
          nativeSessionId: s.ccbSessionId ?? this._resumeMap.get(sessionKey),
          sourceCwd: (s.runner as { cwd?: string } | undefined)?.cwd,
        })
      }
      if (s.executionTarget.kind === 'remote' && s.userId) {
        await this._remoteTargetController
          ?.releaseMux(sessionKey, s.userId, s.executionTarget.hostId)
          .catch((err) =>
            log.warn('retireKeepResume releaseMux failed', { sessionKey, err: String(err) }),
          )
      }
      if (this.sessions.get(sessionKey) === s) {
        this.sessions.delete(sessionKey)
      }
      if (this._sessionIdToKey.get(s.peerId) === sessionKey && !this.sessions.has(sessionKey)) {
        this._sessionIdToKey.delete(s.peerId)
      }
    }
    if (!this.sessions.has(sessionKey)) {
      try {
        this.onSessionDestroyed?.(sessionKey)
      } catch {}
    }
  }
  if (this._enterSessionCreateGate) {
    await this._enterSessionCreateGate(sessionKey, runUnderGate)
  } else {
    await runUnderGate()
  }
}

/**
 * Run durable idle work after the user turn released session.lock. Queued
 * behind the lock like recycle; from scheduling to release it is counted as
 * an internal turn (not a client turn and not _activeTurnCount, so the
 * prompt-queue admission invariant is untouched). Rereads disk state under
 * the lock, so a submit that took the lock first has already handled or
 * superseded it.
 */
export function scheduleIdleDrain(
  this: SessionLifecycleHost,
  session: AgentSession,
  attempt = 0,
): void {
  // Counted from the moment the drain joins the lock chain (like submit()
  // counts _activeTurnCount before `await prev`) until it releases, so
  // recycle / model switch / preheat never see this runner as idle while a
  // drain is waiting, reading proof, or running the idle turn.
  session._idleInternalTurns = (session._idleInternalTurns ?? 0) + 1
  void (async () => {
    const prev = session.lock
    let release!: () => void
    session.lock = new Promise<void>((resolve) => (release = resolve))
    let again = false
    try {
      await prev
      if (
        this.sessions.get(session.sessionKey) !== session ||
        session._plannedTeardown ||
        session._replacing
      )
        return
      const source = boxIdleLifecycle.currentIdleSource(paths.home, session.sessionKey)
      if (!source) return
      const outcome = await this.finishIdleUnderLock(session, source)
      if (outcome === 'deferred') armIdlePreExpiry(this, session, source)
      again = boxIdleLifecycle.currentIdleSource(paths.home, session.sessionKey) !== undefined
    } catch (err) {
      again = true
      if (!boxIdleLifecycle.isRejected(err)) {
        log.warn('idle background drain failed', { sessionKey: session.sessionKey }, err)
      }
    } finally {
      session._idleInternalTurns = Math.max(0, (session._idleInternalTurns ?? 0) - 1)
      if (!session._idleWaiters?.size && !session._idleInternalTurns) session._idleDeadline = undefined
      release()
    }
    if (again && attempt < IDLE_DRAIN_RETRIES) {
      const timer = setTimeout(
        () => this.scheduleIdleDrain(session, attempt + 1),
        IDLE_DRAIN_RETRY_MS,
      )
      timer.unref?.()
    }
  })()
}

/** Operator exit (requestIdleReset): replace the native session, then
 * abandon this session's unfinished idle work. Caller owns session.lock. */
export async function applyIdleResetIfRequested(
  this: SessionLifecycleHost,
  session: AgentSession,
): Promise<void> {
  const marker = boxIdleLifecycle.readIdleReset(paths.home, session.sessionKey)
  if (!marker) return
  if (marker === 'corrupt') {
    log.error('box idle reset marker invalid; ignored', { sessionKey: session.sessionKey })
    return
  }
  if (session.runner.isRunning) await session.runner.shutdown().catch(() => {})
  const sessionKey = session.sessionKey
  this._turnServices.retireRunnerPrompt(paths.home, sessionKey, session)
  forgetResumeEntryOnHost(this, sessionKey)
  session.ccbSessionId = null
  session.runner.clearSessionId?.()
  this._saveResumeMap()
  const abandoned = boxIdleLifecycle.completeReset(paths.home, sessionKey)
  log.warn('box idle reset applied: native session replaced', { sessionKey, abandoned })
}

/** Whether a CCB session's JSONL file exists somewhere under
 *  `$CLAUDE_CONFIG_DIR/projects/*`. We don't try to replicate CCB's
 *  sanitizePath(cwd) projection — worktree switches, EnterWorktreeTool
 *  and the gap between CCB process cwd (= ccbDir) vs agent.cwd (=
 *  --add-dir) each rearrange where the file actually lands. Instead we
 *  scan every project directory under CLAUDE_CONFIG_DIR/projects and
 *  look for `<id>.jsonl` with non-zero size. In v3 containers this dir
 *  typically has ≤5 subdirs so the scan is cheap.
 *
 *  Conservative by design: errors, missing CLAUDE_CONFIG_DIR, or missing
 *  projects/ dir all return `true` (skip validation) — we'd rather let
 *  the old parser stale-detection fire than incorrectly evict a live
 *  resume entry. */
export function _ccbJsonlExists(this: SessionLifecycleHost, resumeId: string): boolean {
  try {
    const projectsDir = claudeProjectsDirectory()
    if (!projectsDir || !existsSync(projectsDir)) return true
    const entries = readdirSync(projectsDir, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      const candidate = join(projectsDir, ent.name, `${resumeId}.jsonl`)
      try {
        const st = statSync(candidate)
        if (st.isFile() && st.size > 0) return true
      } catch {
        // ENOENT / permission denied — treat as not-here, keep scanning
      }
    }
    return false
  } catch {
    return true
  }
}

/** Same cwd projection CursorAdapter.spawnTurn uses: repo workspace when
 *  ready, otherwise the agent base dir. Wrapper --workspace is pwd -P of
 *  that cwd, so realpath when the path exists. */
export function _cursorWorkspacePath(
  this: SessionLifecycleHost,
  agentBaseDir: string,
  repoSessionId?: string,
  projectBound?: boolean,
): string {
  const snap = repoSessionId && this._getRepoSnapshot ? this._getRepoSnapshot(repoSessionId) : null
  const cwd = decideEngineCwd({
    agentBaseDir,
    repoSnapshot: snap,
    projectBound,
  }).cwd
  try {
    return realpathSync(cwd)
  } catch {
    return cwd
  }
}

/**
 * 切换 session 的执行目标 (local ⇄ remote)。
 *
 * 语义(与 boss 对齐):
 *   - 切换意味着**清空上下文** —— shutdown 当前 runner + 清 resume-map。用户
 *     在进入切换时已被 UI 明确告知此行为(前端侧)。
 *   - lock chain 保护:integrated 进 session.lock,跟 submit 相互串行,
 *     保证不会在 in-flight turn 中途偷偷换掉 target。
 *   - 切入 remote 先 acquireMux 成功再 swap,失败路径不碰 runner;切走 remote
 *     在 swap 成功后才 release 旧 mux(outside lock,避免持锁做 IO)。
 *   - 幂等:target.kind 与当前相同且(remote 时)hostId 相同 → noop 返回。
 *
 * 失败:
 *   - controller 未注入但 target.kind='remote' → RemoteTargetUnavailableError
 *   - session 不存在 → throw
 *   - session.userId 缺失(cron / 历史路径) → throw(remote 必须绑 user)
 *   - acquireMux 抛 → rethrow(已回滚,runner 未动)
 */
export async function setExecutionTarget(
  this: SessionLifecycleHost,
  sessionKey: string,
  target: { kind: 'local' } | { kind: 'remote'; hostId: string },
): Promise<void> {
  const session = this.sessions.get(sessionKey)
  if (!session) throw new Error(`session not found: ${sessionKey}`)

  const prev = session.lock
  let release!: () => void
  session.lock = new Promise<void>((r) => (release = r))
  try {
    await prev

    const current = session.executionTarget
    // 幂等短路:target 未变(remote 需 hostId 相同)
    if (current.kind === target.kind) {
      if (current.kind === 'local') return
      if (current.kind === 'remote' && target.kind === 'remote' && current.hostId === target.hostId)
        return
    }

    // 切入 remote 的前置校验
    let newTarget: ExecutionTarget
    if (target.kind === 'remote') {
      const ctrl = this._remoteTargetController
      if (!ctrl) throw new RemoteTargetUnavailableError('controller not injected')
      if (!session.userId) {
        // remote 必须绑 userId,做跨用户隔离;cron 风格 session 不允许远程执行
        throw new Error('session not switchable to remote: userId missing')
      }
      const userId = session.userId
      // 先 acquire,失败抛异常由外层 rethrow,不动 runner
      const handle = await ctrl.acquireMux(sessionKey, userId, target.hostId)
      newTarget = { kind: 'remote', hostId: target.hostId, hostMeta: handle }
    } else {
      newTarget = { kind: 'local' }
    }

    // Swap:到这里新目标资源已就绪(local 无资源,remote 已 hold mux)。
    // 下面做"清上下文 + 改 runner 配置":
    //   1. runner.shutdown 优雅停 CCB(graceful,in-flight turn 会被打断,
    //      但 session.crashed 不会触发 —— shuttingDown 标志位让 exit 归类
    //      为预期退出)。
    //   2. 清 resume-map 四张平行表 + session.ccbSessionId + runner sessionId
    //      —— 下次 submit 就会用新 env spawn 一个全新 CCB。
    //   3. runner.setExecutionTarget 在重启前就位,新 spawn 读到新 env。
    //
    // 任何一步抛 → release 新 mux 做 rollback;session.executionTarget 不提交。
    try {
      await session.runner.shutdown()
      forgetResumeEntryOnHost(this, sessionKey)
      session.ccbSessionId = null
      session.runner.clearSessionId?.()
      this._saveResumeMap()
      await session.runner.setExecutionTarget(newTarget)
    } catch (err) {
      if (newTarget.kind === 'remote' && session.userId) {
        await this._remoteTargetController
          ?.releaseMux(sessionKey, session.userId, newTarget.hostId)
          .catch((e) => log.warn('rollback releaseMux failed', { sessionKey, err: String(e) }))
      }
      throw err
    }

    // 提交新 target。旧 mux(若之前是 remote)在锁外异步 release,别让 IO
    // 阻塞 lock chain;release 幂等,失败只告警。
    const oldTarget = session.executionTarget
    session.executionTarget = newTarget
    if (oldTarget.kind === 'remote' && session.userId) {
      const uid = session.userId
      const oldHostId = oldTarget.hostId
      queueMicrotask(() => {
        this._remoteTargetController
          ?.releaseMux(sessionKey, uid, oldHostId)
          .catch((err) =>
            log.warn('release old mux failed', { sessionKey, oldHostId, err: String(err) }),
          )
      })
    }
    log.info('execution target switched', {
      sessionKey,
      from: oldTarget.kind,
      to: newTarget.kind,
      hostId: newTarget.kind === 'remote' ? newTarget.hostId : undefined,
    })
  } finally {
    release()
  }
}

export async function prepareModelSwitch(
  this: SessionLifecycleHost,
  session: AgentSession,
  expectedSourceModel: string,
  targetModel: string,
  switchId: string,
  opts?: PrepareModelSwitchOptions,
): Promise<{ sourceModel: string; targetModel: string }> {
  if (!/^[A-Za-z0-9:_-]{8,128}$/.test(switchId)) throw new Error('MODEL_SWITCH_ID_INVALID')
  if (
    (session._activeTurnCount ?? 0) > 0 ||
    (session._activeClientTurnCount ?? 0) > 0 ||
    (session._idleInternalTurns ?? 0) > 0
  ) {
    throw new Error('MODEL_SWITCH_SESSION_BUSY')
  }
  const sourceModel = session.model ?? session.runner.model
  if (!sourceModel) throw new Error('MODEL_SWITCH_SOURCE_UNKNOWN')
  if (sourceModel !== expectedSourceModel) throw new Error('MODEL_SWITCH_SOURCE_CHANGED')
  if (sourceModel === targetModel) return { sourceModel, targetModel }
  if (session._modelSwitchTransition?.state === 'preparing') {
    throw new Error('MODEL_SWITCH_ALREADY_PREPARING')
  }
  const transition: NonNullable<AgentSession['_modelSwitchTransition']> = {
    id: switchId,
    sourceModel,
    targetModel,
    sourceEngine: session.providerTag,
    state: 'preparing',
  }
  session._modelSwitchTransition = transition
  try {
    let artifact: { summaryText?: string } | undefined
    const engine = session.providerTag || session.runner.engineId || 'unknown'
    const compactMode = resolveNativeCompactMode(session.runner.capabilities, engine)
    const supportsNativeCompact =
      session.runner.capabilities?.supportsNativeCompact ?? getEngineCapabilities(engine)?.supportsNativeCompact ?? false
    if (session.runner.compactForHandoff) {
      artifact = await session.runner.compactForHandoff()
    } else if (compactMode === 'slash_compact' || typeof session.runner.readCompactionHandoffSince === 'function') {
      const compactStartedAt = Date.now()
      session._lastNativeCompactionSummary = undefined
      await this.submit(
        session,
        '/compact preserve the user goal, decisions, constraints, current work, files, errors, and next steps',
        () => {},
        undefined, undefined, undefined, undefined, undefined,
        { modelSwitchInternal: switchId },
      )
      artifact =
        typeof session.runner.readCompactionHandoffSince === 'function'
          ? await session.runner.readCompactionHandoffSince(compactStartedAt)
          : session._lastNativeCompactionSummary
            ? { summaryText: session._lastNativeCompactionSummary }
            : undefined
    } else if (!supportsNativeCompact || compactMode === 'none') {
      artifact = await buildModelSwitchCheckpointHandoff(session, engine, opts)
    }
    if (!artifact?.summaryText?.trim())
      throw new Error('MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE')
    if (artifact.summaryText.length > NATIVE_MODEL_HANDOFF_MAX_CHARS) {
      throw new Error('MODEL_SWITCH_NATIVE_COMPACTION_TOO_LARGE')
    }
    if (session._modelSwitchTransition !== transition) throw new Error('MODEL_SWITCH_SUPERSEDED')
    transition.summaryText = artifact.summaryText.trim()
    transition.expiresAt = Date.now() + NATIVE_MODEL_SWITCH_TTL_MS
    transition.state = 'prepared'
    return { sourceModel, targetModel }
  } catch (error) {
    if (session._modelSwitchTransition === transition) {
      if (!session._plannedTeardown) {
        runnerFailureRecorder(session.runner, session.sessionKey)({ stage: 'handoff', error })
      }
      session._modelSwitchTransition = undefined
    }
    throw error
  }
}

export interface SessionCompactOptions {
  instructions?: string
  requestId?: string
  /** 'manual' (default, user/WS initiated) or 'auto' (seamless background auto-compact). */
  mode?: 'manual' | 'auto'
  /** B3: Caller already holds its own single inbound clientTurn (allow _activeClientTurnCount <= 1, still reject >= 2). */
  allowSingleSelfClientTurn?: boolean
  /** B3: Active prompt-queue execution fence owned by caller so inner local CCB `/compact` shares the same owner. */
  queueExecutionFence?: PromptQueueExecutionFence
  /** Caller already holds `session.lock` (used ONLY by in-turn universal overflow auto-recovery). */
  skipLock?: boolean
  /** Force durable Rolling Checkpoint Reset regardless of engine native compact support. */
  forceCheckpointReset?: boolean
  /** Optional test seam / override for loading persisted session history. */
  loadHistoryMessages?: () => Promise<unknown[] | null>
  /** Optional test seam / override for checkpoint persistence directory. */
  checkpointDir?: string
}

export interface SessionCompactOutcome {
  ok: boolean
  supported: boolean
  engine: string
  strategy?: 'native_summary' | 'checkpoint_reset'
  beforeTokens?: number
  afterTokens?: number
  beforeBytes?: number
  afterBytes?: number
  droppedEntries?: number
  summaryPreview?: string
  error?: string
}

export {
  buildLegacyRollingCheckpointSummary,
  buildRollingCheckpointSummary,
  isSessionCompacting,
  type RollingCheckpointSummaryMode,
  type RollingCheckpointSummaryOptions,
}

/** Backward-compatible test/diagnostic helpers backed by durable checkpoint store (B7). */
export function setPendingCheckpointSummary(session: AgentSession, summary: string): void {
  const trimmed = summary.trim()
  if (!trimmed) {
    clearPendingCheckpoint(session.sessionKey)
    return
  }
  savePendingCheckpoint(session.sessionKey, trimmed)
}

export function consumePendingCheckpointSummary(session: AgentSession): string | null {
  const rec = peekPendingCheckpoint(session.sessionKey)
  if (!rec) return null
  clearPendingCheckpoint(session.sessionKey)
  return rec.summary
}

export function peekPendingCheckpointSummary(session: AgentSession): string | null {
  return peekPendingCheckpoint(session.sessionKey)?.summary ?? null
}

// Snapshot the same context estimate used by pre-turn pressure before the
// native call can replace it. Lifetime input is not a context measurement.
function nativeCompactWatermark(sessionKey: string): number | undefined {
  const used = sessionAutoStates.get(sessionKey)?.watermark.usedTokens
  return used !== undefined && Number.isSafeInteger(used) && used > 0 ? used : undefined
}

/**
 * Unified cross-engine session compaction (OCV5-840 B3/B6/B7/B8):
 * - Shared per-session compaction mutex + `session.lock` coordination (`try/finally` release).
 * - Local CCB (only when `supportsNativeCompact === true` and no remote `executionBackend`):
 *   real native `/compact` with strict completion confirmation (never treats `compacting` status
 *   or an errored turn as success).
 * - Local Codex (`supportsNativeCompact === true`, non-remote): direct JSON-RPC
 *   `thread/compact/start` via `compactForHandoff()`.
 * - Antigravity / Native Cursor / CursorSand / Remote Codex / Remote CCB:
 *   zero-model-call Durable Rolling Checkpoint Reset (persist 0600 checkpoint BEFORE resetting
 *   thread/resume handles; remote Codex uses non-terminal `restartForConfigChange()` /
 *   `clearSessionId()` and NEVER calls terminal `shutdown()` that closes the remote lane).
 */
export async function compactSession(
  this: SessionLifecycleHost,
  session: AgentSession,
  opts: SessionCompactOptions = {},
): Promise<SessionCompactOutcome> {
  const engine = session.providerTag || session.runner.engineId || 'unknown'
  if (isSessionCompacting(session.sessionKey)) {
    return { ok: false, supported: true, engine, error: 'SESSION_COMPACT_IN_PROGRESS' }
  }
  const maxAllowedClientTurns = opts.allowSingleSelfClientTurn ? 1 : 0
  if (
    !opts.skipLock &&
    ((session._activeTurnCount ?? 0) > 0 ||
      (session._activeClientTurnCount ?? 0) > maxAllowedClientTurns ||
      (session._idleInternalTurns ?? 0) > 0)
  ) {
    return { ok: false, supported: true, engine, error: 'SESSION_BUSY' }
  }
  if (!markSessionCompacting(session.sessionKey, opts.mode === 'auto' ? 'auto' : 'manual')) {
    return { ok: false, supported: true, engine, error: 'SESSION_COMPACT_IN_PROGRESS' }
  }
  try {
    const instructions = opts.instructions?.trim()
    const runnerAny = session.runner as unknown as {
      executionBackend?: { kind?: string }
      restartForConfigChange?: () => Promise<void>
    }
    const isNonTerminalRemoteReset =
      runnerAny.executionBackend?.kind === 'codex-app-server-v1' ||
      typeof runnerAny.restartForConfigChange === 'function'
    const hasRemoteBackend = Boolean(runnerAny.executionBackend?.kind)
    const compactMode = resolveNativeCompactMode(session.runner.capabilities, engine)

    // 1. Local native `/compact` for engines declaring `nativeCompactMode === 'slash_compact'`
    //    when native conversation history is already held by the engine.
    if (
      canRunLocalCcbNativeSlashCompact(
        session,
        compactMode === 'slash_compact',
        hasRemoteBackend,
        opts,
      )
    ) {
      const beforeTokens = nativeCompactWatermark(session.sessionKey)
      const compactStartedAt = Date.now()
      session._lastNativeCompactionSummary = undefined
      let sawCompactedCompletion = false
      let sawTurnError = false
      const prompt = instructions
        ? `/compact ${instructions}`
        : '/compact preserve the user goal, decisions, constraints, current work, files, errors, and next steps'
      await this.submit(
        session,
        prompt,
        (e) => {
          // B6: NEVER treat `turn_status === 'compacting'` progress or transport `file_reference`
          // as native compaction completion! Only accept `strategy === 'native_summary'`.
          if (e.kind === 'context_compacted' && e.compaction?.strategy === 'native_summary') {
            sawCompactedCompletion = true
          }
          if (e.kind === 'error') sawTurnError = true
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          serviceTier: null,
          _internalCompact: true,
          ...(opts.queueExecutionFence ? { queueExecutionFence: opts.queueExecutionFence } : {}),
        },
      )
      let summary = (session._lastNativeCompactionSummary as string | undefined)?.trim() ?? ''
      if (
        !sawTurnError &&
        !sawCompactedCompletion &&
        !summary &&
        typeof session.runner.readCompactionHandoffSince === 'function'
      ) {
        const handoff = await session.runner
          .readCompactionHandoffSince(compactStartedAt)
          .catch(() => undefined)
        if (handoff?.summaryText?.trim()) {
          summary = handoff.summaryText.trim()
          sawCompactedCompletion = true
        }
      }
      if (sawTurnError || (!sawCompactedCompletion && !summary)) {
        contextCompactionsTotal.inc({ engine, strategy: 'native_summary', outcome: 'unconfirmed' })
        return {
          ok: false,
          supported: true,
          engine,
          strategy: 'native_summary',
          error: 'COMPACTION_NOT_CONFIRMED',
        }
      }
      const afterTokens = summary ? estimateModelHistoryTokens(summary) : undefined
      const afterBytes = summary ? Buffer.byteLength(summary, 'utf8') : undefined
      contextCompactionsTotal.inc({ engine, strategy: 'native_summary', outcome: 'ok' })
      enqueueContextEvalEvent({
        eventKind: 'context_compacted',
        sessionKey: session.sessionKey,
        agentId: session.agentId || 'main',
        turnIndex: session.turns > 0 ? session.turns : undefined,
        engine,
        model: session.model,
        compactionScope: 'session',
        compactionStrategy: 'native_summary',
        ...(beforeTokens !== undefined ? { beforeTokens } : {}),
        ...(afterTokens !== undefined ? { afterTokens } : {}),
        ...(afterBytes !== undefined ? { afterBytes } : {}),
      })
      return {
        ok: true,
        supported: true,
        engine,
        strategy: 'native_summary',
        ...(beforeTokens !== undefined ? { beforeTokens } : {}),
        ...(afterTokens !== undefined ? { afterTokens } : {}),
        ...(afterBytes !== undefined ? { afterBytes } : {}),
        ...(summary ? { summaryPreview: safeSliceHead(summary, 280) } : {}),
      }
    }

    // Non-CCB paths share `session.lock` with normal `submit()` (B3) so in-flight turns settle
    // first and concurrent submits cannot race with history read + runner reset.
    let releaseLock: () => void = () => {}
    if (!opts.skipLock) {
      const prevLock = session.lock ?? Promise.resolve()
      session.lock = new Promise<void>((r) => {
        releaseLock = r
      })
      await prevLock
    }
    try {
      if (
        !opts.skipLock &&
        ((session._activeTurnCount ?? 0) > 0 ||
          (session._activeClientTurnCount ?? 0) > maxAllowedClientTurns ||
          (session._idleInternalTurns ?? 0) > 0)
      ) {
        return { ok: false, supported: true, engine, error: 'SESSION_BUSY' }
      }

      // 2. Local RPC handoff compact (e.g. Codex `thread/compact/start`) driven by EngineCapabilities.
      if (
        !opts.forceCheckpointReset &&
        !hasRemoteBackend &&
        !isNonTerminalRemoteReset &&
        compactMode === 'rpc_handoff' &&
        typeof session.runner.compactForHandoff === 'function'
      ) {
        const beforeTokens = nativeCompactWatermark(session.sessionKey)
        const artifact = await session.runner.compactForHandoff()
        const summary = artifact?.summaryText?.trim() ?? ''
        const afterTokens = summary ? estimateModelHistoryTokens(summary) : undefined
        const afterBytes = summary ? Buffer.byteLength(summary, 'utf8') : undefined
        contextCompactionsTotal.inc({ engine, strategy: 'native_summary', outcome: 'ok' })
        enqueueContextEvalEvent({
          eventKind: 'context_compacted',
          sessionKey: session.sessionKey,
          agentId: session.agentId || 'main',
          turnIndex: session.turns > 0 ? session.turns : undefined,
          engine,
          model: session.model,
          compactionScope: 'session',
          compactionStrategy: 'native_summary',
          ...(beforeTokens !== undefined ? { beforeTokens } : {}),
          ...(afterTokens !== undefined ? { afterTokens } : {}),
          ...(afterBytes !== undefined ? { afterBytes } : {}),
        })
        return {
          ok: true,
          supported: true,
          engine,
          strategy: 'native_summary',
          ...(beforeTokens !== undefined ? { beforeTokens } : {}),
          ...(afterTokens !== undefined ? { afterTokens } : {}),
          ...(afterBytes !== undefined ? { afterBytes } : {}),
          ...(summary ? { summaryPreview: safeSliceHead(summary, 280) } : {}),
        }
      }

      // 3. Antigravity / Native Cursor / CursorSand / Remote Codex / Remote CCB:
      //    Zero-model-call Durable Rolling Checkpoint Reset (B6/B7/B8).
      let messages: unknown[] | null
      try {
        if (opts.loadHistoryMessages) {
          messages = await opts.loadHistoryMessages()
        } else {
          messages = await getEngineContextMessages(session.peerId, session.userId ?? 'default', {
            engine,
            currentUserText: '',
          })
        }
      } catch (err) {
        // B6: Never swallow history read errors as empty success, and never reset runner on error.
        log.warn('checkpoint reset history load failed; aborting compaction', { sessionKey: session.sessionKey }, err)
        return {
          ok: false,
          supported: true,
          engine,
          strategy: 'checkpoint_reset',
          error: 'HISTORY_UNAVAILABLE',
        }
      }

      if (messages === null || messages === undefined) {
        return {
          ok: false,
          supported: true,
          engine,
          strategy: 'checkpoint_reset',
          error: 'HISTORY_UNAVAILABLE',
        }
      }

      const checkpoint = buildRollingCheckpointSummary(messages, instructions)
      if (checkpoint.beforeBytes === 0) {
        // B6: Distinguish unreadable/master-owned history from genuinely empty sessions;
        // never fabricate ok:true or emit sys.context_compacted when nothing was compacted.
        const likelyExternalHistory =
          Boolean(session.ccbSessionId) ||
          this._resumeMap.has(session.sessionKey) ||
          (session.turns ?? 0) > 0
        return {
          ok: false,
          supported: true,
          engine,
          strategy: 'checkpoint_reset',
          error: likelyExternalHistory ? 'HISTORY_UNAVAILABLE' : 'NO_HISTORY_TO_COMPACT',
        }
      }

      // B7: Persist durable checkpoint (0600) atomically BEFORE clearing native resume handles.
      try {
        savePendingCheckpoint(session.sessionKey, checkpoint.summary, {
          instructions,
          baseDir: opts.checkpointDir,
        })
      } catch (err) {
        log.error('checkpoint reset failed to persist checkpoint; aborting reset', { sessionKey: session.sessionKey }, err)
        return {
          ok: false,
          supported: true,
          engine,
          strategy: 'checkpoint_reset',
          error: 'CHECKPOINT_PERSIST_FAILED',
        }
      }

      // B8: Reset native runner handle safely.
      // Remote Codex lanes MUST NOT call terminal `shutdown()` (which triggers `stopLane()`
      // and causes `CODEX_LANE_CLOSED` on the next turn).
      if (isNonTerminalRemoteReset) {
        if (typeof runnerAny.restartForConfigChange === 'function') {
          await runnerAny.restartForConfigChange().catch(() => {})
        }
      } else if (session.runner.isRunning) {
        await session.runner.shutdown().catch(() => {})
      }

      const key = session.sessionKey
      forgetResumeEntryOnHost(this, key)
      session.ccbSessionId = null
      session.runner.clearSessionId?.()
      this._saveResumeMap()
      session._historicalContextInjected = false
      session._historicalContextInjectedKey = undefined
      session._forceHistoricalContextOnFirstTurn = true
      session._contextRebuildNotice = undefined
      contextCompactionsTotal.inc({ engine, strategy: 'checkpoint_reset', outcome: 'ok' })
      enqueueContextEvalEvent({
        eventKind: 'context_compacted',
        sessionKey: session.sessionKey,
        agentId: session.agentId || 'main',
        turnIndex: session.turns > 0 ? session.turns : undefined,
        engine,
        model: session.model,
        compactionScope: 'session',
        compactionStrategy: 'checkpoint_reset',
        beforeBytes: checkpoint.beforeBytes,
        afterBytes: checkpoint.afterBytes,
        beforeTokens: checkpoint.beforeTokens,
        afterTokens: checkpoint.afterTokens,
        droppedEntries: checkpoint.droppedEntries,
      })
      return {
        ok: true,
        supported: true,
        engine,
        strategy: 'checkpoint_reset',
        beforeBytes: checkpoint.beforeBytes,
        afterBytes: checkpoint.afterBytes,
        beforeTokens: checkpoint.beforeTokens,
        afterTokens: checkpoint.afterTokens,
        droppedEntries: checkpoint.droppedEntries,
        summaryPreview: safeSliceHead(checkpoint.summary, 280),
      }
    } finally {
      releaseLock()
    }
  } catch (err) {
    if (!session._plannedTeardown) {
      runnerFailureRecorder(session.runner, session.sessionKey, { requestId: opts.requestId })({
        stage: 'compact', error: err,
      })
    }
    contextCompactionsTotal.inc({ engine, strategy: 'failed', outcome: 'error' })
    throw err
  } finally {
    unmarkSessionCompacting(session.sessionKey)
  }
}

export function armRuntimeRecycleDrain(
  this: SessionLifecycleHost,
  ttlMs: number,
): { accepted: boolean; activeTurns: number } {
  return armHostRuntimeRecycleDrain(this, ttlMs)
}

export function retireRuntimeRecycleDrain(
  this: SessionLifecycleHost,
): { accepted: boolean; activeTurns: number } {
  return retireHostRuntimeRecycleDrain(this)
}


/**
 * OCV5-755: compact an idle Box session shortly before its 1h prompt cache
 * expires, while the summary request can still read the cached prefix. Only
 * the newest source counts; any submit in between cancels the timer. Best
 * effort: a gateway restart drops it (nothing is durable before it fires).
 */
function armIdlePreExpiry(
  host: SessionLifecycleHost,
  session: AgentSession,
  source: { sessionId: string; turnKey: string },
): void {
  cancelIdlePreExpiry(session)
  const delay = boxIdlePreExpiryMs(paths.home)
  if (delay <= 0) return
  session._idlePreExpirySource = source
  const timer = setTimeout(() => runIdlePreExpiry(host, session, source), delay)
  timer.unref?.()
  session._idlePreExpiryTimer = timer
  log.info('box_idle_pre_expiry_armed', { sessionKey: session.sessionKey, delayMin: Math.round(delay / 60_000) })
}

function runIdlePreExpiry(
  host: SessionLifecycleHost,
  session: AgentSession,
  source: { sessionId: string; turnKey: string },
): void {
  if (session._idlePreExpirySource !== source) return
  session._idlePreExpiryTimer = undefined
  session._idleInternalTurns = (session._idleInternalTurns ?? 0) + 1
  void (async () => {
    const prev = session.lock
    let release!: () => void
    session.lock = new Promise<void>((resolve) => (release = resolve))
    const startedAt = Date.now()
    let outcome = 'skipped'
    let wroteCandidate = false
    try {
      await prev
      if (
        session._idlePreExpirySource !== source ||
        host.sessions.get(session.sessionKey) !== session ||
        session._plannedTeardown ||
        session._replacing ||
        (session._activeTurnCount ?? 0) > 0 ||
        // An external turn, reset or new native session replaced what this op would summarize.
        session.runner.nativeSessionId !== source.sessionId ||
        boxIdleLifecycle.currentIdleSource(paths.home, session.sessionKey)
      )
        return
      session._idlePreExpirySource = undefined
      session._idlePreExpiryActive = true
      wroteCandidate = true
      boxIdleLifecycle.writeIdleCandidate(paths.home, {
        v: 1,
        sessionKey: session.sessionKey,
        sessionId: source.sessionId,
        turnKey: source.turnKey,
        createdAt: Date.now(),
      })
      await host.finishIdleUnderLock(session, source, paths.home, 'pre_expiry')
      outcome = boxIdleLifecycle.hasPending(paths.home, session.sessionKey) ? 'pending' : 'settled'
    } catch (err) {
      outcome = 'failed'
      if (!boxIdleLifecycle.isRejected(err)) {
        log.warn('box idle pre-expiry compaction failed', { sessionKey: session.sessionKey }, err)
      }
    } finally {
      // Proof not ready, or a throw before the op existed: the candidate written
      // above must not outlive this attempt, or the next user turn would be
      // refused with IDLE_HISTORY_PENDING. An op that does exist settles normally.
      if (wroteCandidate) {
        try {
          boxIdleLifecycle.clearUnclaimedCandidate(paths.home, session.sessionKey)
        } catch (err) {
          log.warn('box idle pre-expiry candidate cleanup failed', { sessionKey: session.sessionKey }, err)
        }
      }
      session._idlePreExpiryActive = false
      session._idleInternalTurns = Math.max(0, (session._idleInternalTurns ?? 0) - 1)
      release()
      log.info('box_idle_pre_expiry', {
        sessionKey: session.sessionKey,
        outcome,
        elapsedMs: Date.now() - startedAt,
      })
    }
    // A pending op settles on the next drain or submit, same as after-turn idle work.
    if (outcome === 'pending') host.scheduleIdleDrain(session)
  })()
}
