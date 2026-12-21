/**
 * Wave 3 persistent Antigravity CLI process & Warm CLI Pool (OCV5-1133).
 *
 * Eliminates the ~4.2–5.8s per-turn CLI + MCP cold-start tax by keeping an
 * interactive `--input-format stream-json --output-format stream-json` process
 * warm across turns on the same `(launchHome, cliBin, cliModel, cwd, projection, conversationId)`.
 *
 * Key invariants:
 * - Enabled by default (`OC_ANTIGRAVITY_PERSISTENT_PROCESS=off|0|false` disables back to one-shot spawn).
 * - Per-process private loopback route-switcher proxy (`127.0.0.1:0`, `/r/<secret>`) lets each turn
 *   seamlessly switch to its newly-admitted `route.baseUrl` / `routeToken` without restarting the CLI
 *   or MCP servers, while refusing requests (`503`) during idle periods between turns.
 * - Idle eviction timer (`OC_ANTIGRAVITY_PERSISTENT_IDLE_MS`, default 20 min) gracefully closes stdin,
 *   persists summary cache, and cleans up `launchHome`.
 * - While idle between turns, the child process, stdio pipes, proxy server, and timer are `.unref()`'d
 *   so idle warm processes never block graceful Node shutdown or test exits; a `process.once('exit')`
 *   hook cleans up any surviving process groups on parent exit.
 * - Pre-output crash / EOF / stdin write failure on a reused warm process triggers a zero-regression
 *   transparent fallback to reliable single-turn spawn.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { createLogger } from '../../logger.js'
import {
  detachChildStdio,
  killProcessTreeAsync,
  shutdownTimeoutMs,
  waitForCloseWithin,
  type ProcessTreeSnapshot,
} from '../../processGroupShutdown.js'
import {
  cleanupAntigravityLaunch,
  type AntigravityPlatformInput,
  type AntigravityPlatformProjection,
} from '../antigravityPlatform.js'
import {
  awaitPendingTurnSettlement,
  scheduleAbnormalExitProcessTreeReap,
  seedSpawnedTurnProcessIdentity,
} from '../antigravityDeadlockGuard.js'
import {
  AUTH_PROMPT_RE,
  CONVERSATION_ID_RE,
  SHUTDOWN_FINAL_DRAIN_DEFAULT_MS,
  SHUTDOWN_GRACE_DEFAULT_MS,
  STDERR_MAX_CHARS,
  asText,
  type AntigravityRouteOverride,
  type TurnContext,
} from './types.js'
import {
  ensureToolBackfiller,
  finishAntigravityError,
  handleAntigravityLine,
  settleAntigravityResult,
} from './streamProtocol.js'
import {
  cleanupAntigravityTurnLaunch,
  ensureAntigravityKeepalive,
  ensureSwarmWatcher,
  ensureThinkingWatcher,
  maybePersistPromptState,
  stopAntigravityKeepalive,
  stopThinkingWatcher,
  type AntigravityLifecycleHost,
} from './turnLifecycle.js'
import { AntigravityLocalRouteProxy } from './localRouteProxy.js'
import { updateAntigravityProjectionForTurn } from './projectionReuse.js'

export { AntigravityLocalRouteProxy }

const log = createLogger({ module: 'antigravityPersistent' })

export type AntigravityPersistentMode = 'on' | 'off'

export const DEFAULT_PERSISTENT_IDLE_MS = 20 * 60_000
const MIN_PERSISTENT_IDLE_MS = 50
const MAX_PERSISTENT_IDLE_MS = 4 * 60 * 60_000

export function resolveAntigravityPersistentMode(
  env: NodeJS.ProcessEnv = process.env,
): AntigravityPersistentMode {
  const raw = env.OC_ANTIGRAVITY_PERSISTENT_PROCESS?.trim().toLowerCase()
  if (raw === 'off' || raw === '0' || raw === 'false') return 'off'
  return 'on'
}

export function resolveAntigravityPersistentIdleMs(
  overrideMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs >= MIN_PERSISTENT_IDLE_MS) {
    return Math.min(Math.floor(overrideMs), MAX_PERSISTENT_IDLE_MS)
  }
  const raw = env.OC_ANTIGRAVITY_PERSISTENT_IDLE_MS?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= MIN_PERSISTENT_IDLE_MS) {
      return Math.min(Math.floor(parsed), MAX_PERSISTENT_IDLE_MS)
    }
  }
  return DEFAULT_PERSISTENT_IDLE_MS
}

const livePersistentProcesses = new Set<AntigravityPersistentProcess>()
let exitHookRegistered = false

function ensureProcessExitCleanupHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    for (const proc of livePersistentProcesses) {
      proc.emergencyKillSync()
    }
    livePersistentProcesses.clear()
  })
}

function setStreamRefState(stream: unknown, ref: boolean): void {
  const s = stream as { ref?: () => void; unref?: () => void } | null | undefined
  if (!s) return
  try {
    if (ref) s.ref?.()
    else s.unref?.()
  } catch {
    /* ignore */
  }
}

interface ActivePersistentTurn {
  readonly ctx: TurnContext
  readonly host: AntigravityLifecycleHost
  readonly isReusedTurn: boolean
  fallbackTriggered: boolean
  readonly onPreOutputFallback: (reason: string) => void
}

export interface PersistentSpawnOptions {
  readonly bin: string
  readonly args: string[]
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly projection: AntigravityPlatformProjection
  readonly routeProxy: AntigravityLocalRouteProxy
  readonly fingerprint: string
  readonly initialResumeId: string | null
  readonly sessionKey: string
  readonly turnReapTag: string
  readonly idleMs: number
  readonly onDetached: (instance: AntigravityPersistentProcess) => void
}

export interface PersistentDispatchOptions {
  readonly line: string
  readonly route: AntigravityRouteOverride
  readonly platformInput: AntigravityPlatformInput
  readonly host: AntigravityLifecycleHost
  readonly onPreOutputFallback: (reason: string) => void
}

export class AntigravityPersistentProcess {
  readonly proc: ChildProcessByStdio<Writable, Readable, Readable>
  readonly projection: AntigravityPlatformProjection
  readonly routeProxy: AntigravityLocalRouteProxy
  readonly fingerprint: string
  readonly cliBin: string
  readonly initialResumeId: string | null
  readonly spawnedAt: number
  readonly turnReapTag: string

  private readonly sessionKey: string
  private readonly idleMs: number
  private readonly onDetached: (instance: AntigravityPersistentProcess) => void

  private activeTurn: ActivePersistentTurn | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private stdoutBuffer = ''
  private boundConversationId: string | null
  private turnsCompleted = 0
  private lastMaxStepIndex: number | null = null
  private lastCleanSuccess = false
  private closed = false
  private retired = false
  private processTreeSnapshot: ProcessTreeSnapshot | null = null
  private closePromise: Promise<void>
  private resolveClose!: () => void
  lastUsedAt: number

  constructor(opts: PersistentSpawnOptions) {
    ensureProcessExitCleanupHook()
    this.projection = opts.projection
    this.routeProxy = opts.routeProxy
    this.fingerprint = opts.fingerprint
    this.cliBin = opts.bin
    this.initialResumeId = opts.initialResumeId
    this.boundConversationId = opts.initialResumeId
    this.sessionKey = opts.sessionKey
    this.idleMs = opts.idleMs
    this.onDetached = opts.onDetached
    this.spawnedAt = Date.now()
    this.lastUsedAt = this.spawnedAt
    this.turnReapTag = opts.turnReapTag
    this.closePromise = new Promise<void>((resolve) => { this.resolveClose = resolve })

    const spawnEnv: NodeJS.ProcessEnv = {
      ...opts.env,
      CLOUD_CODE_URL: opts.routeProxy.baseUrl,
    }
    this.proc = spawn(opts.bin, opts.args, {
      cwd: opts.cwd,
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
    seedSpawnedTurnProcessIdentity(this.proc, this.turnReapTag, (s) => {
      if (!this.processTreeSnapshot) this.processTreeSnapshot = s
    })
    livePersistentProcesses.add(this)
    this.attachProcessListeners()
  }

  get pid(): number | undefined { return this.proc.pid }
  get conversationId(): string | null { return this.boundConversationId }
  get completedTurns(): number { return this.turnsCompleted }
  get isAlive(): boolean {
    return (
      !this.closed &&
      !this.retired &&
      !this.proc.killed &&
      this.proc.exitCode === null &&
      !this.proc.stdin.destroyed &&
      this.proc.stdin.writable
    )
  }
  get isBusy(): boolean { return this.activeTurn !== null }

  canServe(fingerprint: string, requestedConversationId: string | null): boolean {
    if (!this.isAlive || this.isBusy) return false
    if (this.fingerprint !== fingerprint) return false
    if (this.turnsCompleted === 0) {
      // Preheated process with zero turns dispatched yet: must match fresh vs specific resumed ID.
      return this.initialResumeId === (requestedConversationId ?? null)
    }
    // Already executed >=1 turn: can only continue the exact bound conversation.
    return Boolean(requestedConversationId && this.boundConversationId === requestedConversationId)
  }

  /** Put a newly preheated process into idle warm state with unref'd handles and idle timer. */
  enterPreheatedIdle(): void {
    if (this.closed || this.retired || this.activeTurn) return
    this.setIdleHandles(true)
    this.armIdleTimer()
  }

  private setIdleHandles(idle: boolean): void {
    this.routeProxy.setIdle(idle)
    setStreamRefState(this.proc, !idle)
    setStreamRefState(this.proc.stdin, !idle)
    setStreamRefState(this.proc.stdout, !idle)
    setStreamRefState(this.proc.stderr, !idle)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.closed || this.retired || this.activeTurn) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (!this.activeTurn && !this.closed) {
        log.info('antigravity_persistent_idle_evict', {
          sessionKey: this.sessionKey,
          pid: this.proc.pid,
          turnsCompleted: this.turnsCompleted,
          idleMs: this.idleMs,
        })
        void this.retireAndShutdown('idle_timeout')
      }
    }, this.idleMs)
    this.idleTimer.unref()
  }

  private attachProcessListeners(): void {
    const proc = this.proc
    proc.stdin.on('error', (err) => {
      const turn = this.activeTurn
      if (turn && turn.isReusedTurn && !turn.fallbackTriggered && !turn.ctx.sawOutput && !turn.ctx.terminal && !turn.ctx.interrupted && !turn.ctx.abandoned) {
        this.triggerPreOutputFallback(turn, `stdin_error:${String((err as Error)?.message ?? err)}`)
        return
      }
      void err
    })

    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => {
      const turn = this.activeTurn
      if (turn) {
        if (turn.ctx.abandoned) return
        if (chunk.length > 0) turn.ctx.timing.once('first_stdout')
        turn.host.markActivity()
      }
      this.stdoutBuffer += chunk
      for (;;) {
        const newline = this.stdoutBuffer.indexOf('\n')
        if (newline < 0) break
        const text = this.stdoutBuffer.slice(0, newline).trim()
        this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
        if (!text) continue
        const current = this.activeTurn
        if (current) {
          handleAntigravityLine(current.ctx, text, current.host)
          if (current.ctx.conversationId && !this.boundConversationId) {
            this.boundConversationId = current.ctx.conversationId
          }
        } else {
          this.handleIdleStdoutLine(text)
        }
      }
    })

    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk: string) => {
      const turn = this.activeTurn
      if (!turn || turn.ctx.abandoned) return
      const ctx = turn.ctx
      if (ctx.stderr.length < STDERR_MAX_CHARS) {
        ctx.stderr += chunk.slice(0, STDERR_MAX_CHARS - ctx.stderr.length)
      }
      if (!ctx.terminal && AUTH_PROMPT_RE.test(ctx.stderr)) {
        ctx.errorDetail = 'ANTIGRAVITY_AUTH_REQUIRED: CLI fell back to interactive Google sign-in'
        this.detachFromPool('auth_prompt')
        void killProcessTreeAsync(proc, 'SIGKILL', { snapshot: ctx.processTreeSnapshot ?? this.processTreeSnapshot, turnReapTag: this.turnReapTag })
          .then((s) => {
            if (ctx.proc === proc) ctx.processTreeSnapshot = s
            this.processTreeSnapshot = s
          })
      }
    })

    proc.once('error', (err) => {
      this.detachFromPool('spawn_error')
      const turn = this.activeTurn
      if (turn && turn.isReusedTurn && !turn.fallbackTriggered && !turn.ctx.sawOutput && !turn.ctx.terminal && !turn.ctx.interrupted && !turn.ctx.abandoned) {
        this.triggerPreOutputFallback(turn, `proc_error:${String((err as Error)?.message ?? err)}`)
        return
      }
      if (turn) {
        const { ctx, host } = turn
        this.activeTurn = null
        stopAntigravityKeepalive(ctx)
        stopThinkingWatcher(ctx)
        void cleanupAntigravityTurnLaunch(ctx, host.sessionKey, { timingHooks: host.getTimingHooks() })
        if (!ctx.abandoned) {
          if (!ctx.terminal) finishAntigravityError(ctx, String(err), host)
          host.emitAdapterEvent('error', err)
        }
      } else {
        this.cleanupIdleResources()
      }
    })

    proc.once('exit', (code, signal) => {
      const turn = this.activeTurn
      if (!turn) return
      const { ctx, host } = turn
      if (code === 0 && signal === null && !ctx.interrupted && !ctx.deadlockTerminating) return
      const hooks = host.getTimingHooks()
      scheduleAbnormalExitProcessTreeReap({
        proc,
        isClosed: () => this.closed,
        getSnapshot: () => (ctx.proc === proc ? ctx.processTreeSnapshot : null) ?? this.processTreeSnapshot,
        setSnapshot: (s) => {
          if (ctx.proc === proc) ctx.processTreeSnapshot = s
          this.processTreeSnapshot = s
        },
        getReapPromise: () => ctx.deadlockReapDone,
        setReapPromise: (p) => { ctx.deadlockReapDone = p },
        turnReapTag: this.turnReapTag,
        termGraceMs: hooks?.deadlockTermGraceMs,
        killGraceMs: hooks?.deadlockKillGraceMs,
      })
    })

    proc.once('close', (code, signal) => {
      void this.handleProcessClose(code, signal)
    })
  }

  private handleIdleStdoutLine(line: string): void {
    try {
      const parsed = JSON.parse(line) as { event?: unknown; conversation_id?: unknown }
      if (parsed.event === 'init') {
        const cid = asText(parsed.conversation_id)
        if (CONVERSATION_ID_RE.test(cid) && !this.boundConversationId) {
          this.boundConversationId = cid
        }
      }
    } catch {
      /* ignore non-JSON lines during idle preheat */
    }
  }

  private detachFromPool(reason: string): void {
    this.clearIdleTimer()
    if (!this.retired) {
      this.retired = true
      log.debug('antigravity_persistent_detached', {
        sessionKey: this.sessionKey,
        pid: this.proc.pid,
        reason,
        turnsCompleted: this.turnsCompleted,
      })
      this.onDetached(this)
    }
  }

  private triggerPreOutputFallback(turn: ActivePersistentTurn, reason: string): void {
    if (turn.fallbackTriggered) return
    turn.fallbackTriggered = true
    this.activeTurn = null
    this.detachFromPool(reason)
    const { ctx } = turn
    stopAntigravityKeepalive(ctx)
    stopThinkingWatcher(ctx)
    ctx.toolBackfiller?.dispose()
    ctx.toolBackfiller = null
    ctx.proc = null
    ctx.persistentTurn = false
    ctx.persistentRelease = null
    ctx.persistentRetire = null
    ctx.projection = null
    // The old child's exit handler may still be scanning for tagged descendants.
    // The fallback owns a separate process tree, even though it resumes the same
    // conversation. Its own abnormal exit must also be able to schedule a reap.
    ctx.turnReapTag = randomUUID()
    ctx.processTreeSnapshot = null
    ctx.deadlockReapDone = null
    // Tear down dead child asynchronously without touching the fallback turn's context.
    this.cleanupIdleResources()
    log.warn('antigravity_persistent_fallback_single_turn', {
      sessionKey: this.sessionKey,
      pid: this.proc.pid,
      reason,
      turnsCompleted: this.turnsCompleted,
    })
    turn.onPreOutputFallback(reason)
  }

  private safeCleanupProjection(persistSummaryCache: boolean): void {
    try {
      cleanupAntigravityLaunch(this.projection, { persistSummaryCache })
    } catch {
      // best-effort: the projection may already have been removed on process close
    }
  }

  private cleanupIdleResources(): void {
    this.clearIdleTimer()
    this.routeProxy.close()
    livePersistentProcesses.delete(this)
    try {
      if (!this.closed && !this.proc.killed && this.proc.exitCode === null) {
        try { this.proc.stdin.end() } catch { /* best-effort: stdin may already be closed during retirement */ }
      }
    } catch { /* best-effort: a reaped child may no longer expose its streams */ }
    if (this.closed) {
      this.safeCleanupProjection(this.lastCleanSuccess)
    }
  }

  private async handleProcessClose(code: number | null, signal: string | null): Promise<void> {
    this.closed = true
    this.clearIdleTimer()
    livePersistentProcesses.delete(this)
    this.detachFromPool('process_closed')

    const turn = this.activeTurn
    if (turn && turn.isReusedTurn && !turn.fallbackTriggered && !turn.ctx.sawOutput && !turn.ctx.terminal && !turn.ctx.interrupted && !turn.ctx.abandoned && !turn.ctx.sawResult) {
      this.triggerPreOutputFallback(turn, `unexpected_close:${String(code)}:${String(signal)}`)
      this.routeProxy.close()
      this.safeCleanupProjection(this.lastCleanSuccess)
      this.resolveClose()
      return
    }

    if (!turn) {
      this.routeProxy.close()
      this.safeCleanupProjection(this.lastCleanSuccess)
      this.resolveClose()
      return
    }

    this.activeTurn = null
    const { ctx, host } = turn
    stopAntigravityKeepalive(ctx)
    stopThinkingWatcher(ctx)
    ctx.procClosed = true
    ctx.exitCode = code
    try {
      if (ctx.abandoned) return
      if (this.stdoutBuffer.trim()) {
        handleAntigravityLine(ctx, this.stdoutBuffer.trim(), host)
        this.stdoutBuffer = ''
      }
      if (ctx.pendingResult) await settleAntigravityResult(ctx, host)
      await awaitPendingTurnSettlement(ctx, host.getTimingHooks()?.reapSettlementBudgetMs ?? 5_000)
      if (!ctx.terminal && !ctx.settling) {
        const detail = ctx.errorDetail || ctx.stderr.trim() || `antigravity exited with code ${String(code)}`
        finishAntigravityError(ctx, detail, host)
      }
    } catch {
      if (!ctx.abandoned) {
        finishAntigravityError(ctx, 'ANTIGRAVITY_DELIVERY_FAILED: terminal delivery could not be verified', host)
      }
    } finally {
      this.routeProxy.close()
      const cleanSuccess =
        ctx.deliveredSuccess && code === 0 && !ctx.interrupted && !ctx.abandoned && ctx.errorDetail === null
      const persistSummaryCache = ctx.params.readOnly !== true && (cleanSuccess || this.lastCleanSuccess)
      maybePersistPromptState(ctx, host.sessionKey, cleanSuccess)
      await cleanupAntigravityTurnLaunch(ctx, host.sessionKey, {
        persistSummaryCache,
        timingHooks: host.getTimingHooks(),
      })
      ctx.resolveDrain?.()
      ctx.resolveDrain = null
      host.emitAdapterEvent('exit', { code, signal, crashed: !ctx.interrupted && code !== 0 })
      host.clearActiveIf(ctx)
      this.resolveClose()
    }
  }

  dispatchTurn(
    ctx: TurnContext,
    opts: PersistentDispatchOptions,
    isReusedTurn: boolean,
  ): { dispatched: true } | { dispatched: false; reason: string; retirement?: Promise<void> } {
    // Turn preparation borrowed the warm HOME to read the native baseline.
    // Only hand it back below after a successful refresh. A rejected dispatch
    // must not let the single-turn fallback inherit a dead or busy child's HOME.
    if (isReusedTurn && ctx.projection === this.projection) ctx.projection = null
    if (!this.isAlive || this.isBusy) {
      return { dispatched: false, reason: 'process_unavailable' }
    }
    this.clearIdleTimer()
    this.setIdleHandles(false)
    this.routeProxy.setTarget(opts.route.baseUrl)
    if (isReusedTurn) {
      const updated = updateAntigravityProjectionForTurn(this.projection, opts.platformInput)
      if (!updated) {
        const reason = 'projection_refresh_failed'
        return { dispatched: false, reason, retirement: this.retireAndShutdown(reason) }
      }
    }

    ctx.projection = this.projection
    ctx.proc = this.proc
    ctx.turnReapTag = this.turnReapTag
    ctx.processTreeSnapshot = this.processTreeSnapshot
    ctx.persistentTurn = true
    ctx.resumedLaunch = this.initialResumeId !== null || this.turnsCompleted > 0
    ctx.inputBytes = Buffer.byteLength(opts.line, 'utf8')
    if (this.boundConversationId) {
      ctx.initConversationId = this.boundConversationId
      ctx.conversationId = this.boundConversationId
    }
    if (this.turnsCompleted > 0 && this.lastMaxStepIndex !== null) {
      const prevBaseline = ctx.nativeBinding?.baseline
      const floorBaseline =
        typeof prevBaseline === 'number' && Number.isSafeInteger(prevBaseline)
          ? Math.max(prevBaseline, this.lastMaxStepIndex)
          : this.lastMaxStepIndex
      ctx.nativeBinding = Object.freeze({
        baseline: floorBaseline,
        binaryVerified: ctx.nativeBinding?.binaryVerified ?? false,
        ...(ctx.nativeBinding?.reason ? { reason: ctx.nativeBinding.reason } : {}),
      })
    }

    const turnRecord: ActivePersistentTurn = {
      ctx,
      host: opts.host,
      isReusedTurn,
      fallbackTriggered: false,
      onPreOutputFallback: opts.onPreOutputFallback,
    }
    this.activeTurn = turnRecord

    ctx.persistentRelease = ({ cleanSuccess, conversationId, maxStepIndex }) => {
      this.releaseAfterCleanTurn(turnRecord, { cleanSuccess, conversationId, maxStepIndex })
    }
    ctx.persistentRetire = (reason: string) => {
      this.detachFromPool(reason)
    }

    const knownConvId = ctx.conversationId ?? ctx.requestedConversationId
    if (knownConvId) {
      ensureSwarmWatcher(ctx, knownConvId, opts.host)
      ensureThinkingWatcher(ctx, knownConvId, opts.host)
      ensureToolBackfiller(ctx)?.captureStartOffset()
    }

    ctx.timing.once(isReusedTurn ? 'process_reused' : 'process_cold')
    ctx.timing.once('spawn_requested')
    ctx.timing.once('spawned')
    ensureAntigravityKeepalive(ctx, opts.host)

    try {
      ctx.timing.once('prompt_requested')
      this.proc.stdin.write(opts.line)
    } catch (err) {
      if (isReusedTurn) {
        this.triggerPreOutputFallback(turnRecord, `stdin_write_throw:${String((err as Error)?.message ?? err)}`)
        return { dispatched: false, reason: 'stdin_write_failed' }
      }
      this.detachFromPool('stdin_write_failed')
      throw err
    }

    this.lastUsedAt = Date.now()
    return { dispatched: true }
  }

  private releaseAfterCleanTurn(
    turn: ActivePersistentTurn,
    info: { cleanSuccess: boolean; conversationId: string | null; maxStepIndex: number | null },
  ): void {
    if (this.activeTurn !== turn) return
    const { ctx, host } = turn
    this.activeTurn = null
    this.turnsCompleted += 1
    this.lastCleanSuccess = this.lastCleanSuccess || info.cleanSuccess
    if (info.conversationId && CONVERSATION_ID_RE.test(info.conversationId)) {
      this.boundConversationId = info.conversationId
    }
    if (info.maxStepIndex !== null) {
      this.lastMaxStepIndex = this.lastMaxStepIndex === null
        ? info.maxStepIndex
        : Math.max(this.lastMaxStepIndex, info.maxStepIndex)
    }
    this.lastUsedAt = Date.now()
    maybePersistPromptState(ctx, host.sessionKey, info.cleanSuccess)
    void cleanupAntigravityTurnLaunch(ctx, host.sessionKey, {
      preserveProjection: true,
      timingHooks: host.getTimingHooks(),
    })
    ctx.persistentRelease = null
    ctx.persistentRetire = null
    ctx.proc = null
    this.routeProxy.setTarget(null)
    this.setIdleHandles(true)
    this.armIdleTimer()
    ctx.resolveDrain?.()
    ctx.resolveDrain = null
    host.clearActiveIf(ctx)
  }

  async retireAndShutdown(reason: string): Promise<void> {
    this.detachFromPool(reason)
    if (this.closed) {
      this.routeProxy.close()
      this.safeCleanupProjection(reason === 'projection_refresh_failed' ? false : this.lastCleanSuccess)
      return
    }
    const grace = Math.min(
      shutdownTimeoutMs('OPENCLAUDE_ANTIGRAVITY_SHUTDOWN_GRACE_MS', SHUTDOWN_GRACE_DEFAULT_MS),
      2_000,
    )
    try {
      this.proc.stdin.end()
    } catch {
      // best-effort: continue to the bounded shutdown sequence if stdin is closed
    }
    if (await waitForCloseWithin(this.closePromise, Math.min(grace, 500))) {
      return
    }
    this.processTreeSnapshot = await killProcessTreeAsync(this.proc, 'SIGTERM', {
      snapshot: this.processTreeSnapshot,
      turnReapTag: this.turnReapTag,
    })
    if (await waitForCloseWithin(this.closePromise, grace)) {
      return
    }
    this.processTreeSnapshot = await killProcessTreeAsync(this.proc, 'SIGKILL', {
      snapshot: this.processTreeSnapshot,
      turnReapTag: this.turnReapTag,
    })
    const finalDrain = Math.min(
      shutdownTimeoutMs('OPENCLAUDE_ANTIGRAVITY_SHUTDOWN_FINAL_DRAIN_MS', SHUTDOWN_FINAL_DRAIN_DEFAULT_MS),
      1_500,
    )
    if (await waitForCloseWithin(this.closePromise, finalDrain)) {
      return
    }
    // Fail-safe detach if child never exited after SIGKILL.
    detachChildStdio(this.proc)
    this.routeProxy.close()
    this.safeCleanupProjection(reason === 'projection_refresh_failed' ? false : this.lastCleanSuccess)
    livePersistentProcesses.delete(this)
    try { this.proc.unref() } catch { /* best-effort: stdio is already detached and the process may be reaped */ }
  }

  emergencyKillSync(): void {
    this.clearIdleTimer()
    this.routeProxy.close()
    const pid = this.proc.pid
    if (!this.closed && pid && pid > 0) {
      try { process.kill(-pid, 'SIGKILL') } catch {
        // best-effort: fall back to the child PID when the process group is gone
        try { process.kill(pid, 'SIGKILL') } catch { /* best-effort: the child may have exited during the group kill */ }
      }
    }
    this.safeCleanupProjection(false)
  }
}

export async function shutdownAllPersistentAntigravityProcessesForTests(): Promise<void> {
  const procs = [...livePersistentProcesses]
  await Promise.all(procs.map((p) => p.retireAndShutdown('test_cleanup')))
}
