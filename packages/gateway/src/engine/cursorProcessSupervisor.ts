import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { createLogger } from '../logger.js'
import {
  killProcessGroup,
  shutdownTimeoutMs,
  waitForCloseWithin,
} from '../processGroupShutdown.js'
import type { EngineEvent } from './engineEvents.js'
import {
  tryGetCursorNativeHostDeps,
  type CursorPendingKeepaliveProgressSignal,
  type CursorPendingKeepaliveTestHooks,
  type CursorTranscriptFingerprint,
} from './cursorResumeId.js'
import {
  readKeepaliveTranscriptFingerprintAsync,
  readProcTreeCpuTicksAsync,
} from './cursorKeepaliveProbes.js'
import {
  fallbackPendingToolProgress,
  isBlockingOcMemoryDelegateTool,
} from './cursorToolNormalizer.js'

const log = createLogger({ module: 'cursorProcessSupervisor' })

export const CURSOR_SHUTDOWN_GRACE_DEFAULT_MS = 3_000
export const CURSOR_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS = 3_000

export const PENDING_KEEPALIVE_INTERVAL_DEFAULT_MS = 30_000
export const PENDING_KEEPALIVE_INTERVAL_MIN_MS = 5_000
export const PENDING_KEEPALIVE_INTERVAL_MAX_MS = 120_000
export const PENDING_KEEPALIVE_MAX_DEFAULT_MS = 2 * 60 * 60_000
export const PENDING_KEEPALIVE_MAX_MIN_MS = 5 * 60_000
export const PENDING_KEEPALIVE_MAX_MAX_MS = 6 * 60 * 60_000
export const PENDING_KEEPALIVE_STALL_DEFAULT_MS = 10 * 60_000
export const PENDING_KEEPALIVE_STALL_MIN_MS = 2 * 60_000
export const PENDING_KEEPALIVE_STALL_MAX_MS = 60 * 60_000
export const PENDING_KEEPALIVE_MIN_CPU_TICKS_DEFAULT = 2
export const PENDING_KEEPALIVE_MIN_CPU_TICKS_MIN = 1
export const PENDING_KEEPALIVE_MIN_CPU_TICKS_MAX = 50

let pendingKeepaliveTestHooks: CursorPendingKeepaliveTestHooks | null = null

export function setPendingKeepaliveTestHooks(
  hooks: CursorPendingKeepaliveTestHooks | null,
): void {
  pendingKeepaliveTestHooks = hooks
}

export function parseClampedPositiveMs(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

export function keepaliveNow(): number {
  return pendingKeepaliveTestHooks?.now?.() ?? Date.now()
}

export function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function transcriptFingerprintGrew(
  prev: CursorTranscriptFingerprint | null,
  next: CursorTranscriptFingerprint | null,
): boolean {
  if (!next) return false
  if (!prev) return Object.keys(next.files).length > 0
  for (const [path, stamp] of Object.entries(next.files)) {
    const old = prev.files[path]
    if (!old) return true
    if (stamp.size > old.size || stamp.mtimeMs > old.mtimeMs) return true
  }
  return false
}

export interface KeepaliveActiveTurn {
  readonly terminal: boolean
  readonly abandoned: boolean
  readonly startedAt: number
  readonly proc: ChildProcessByStdio<null, Readable, Readable> | null
  readonly pending: ReadonlySet<string>
  readonly startedTools: ReadonlyMap<string, number>
  readonly tools: ReadonlyMap<string, { toolName: string; inputJson?: unknown; inputPreview?: string }>
  readonly onEvent: (event: EngineEvent) => void
}

interface ProgressSample {
  establishing: boolean
  prevFingerprint: CursorTranscriptFingerprint | null
  fingerprint: CursorTranscriptFingerprint | null
  transcriptGrew: boolean
  cpuDeltaTicks: number | undefined
  progressSignal: CursorPendingKeepaliveProgressSignal
  progressing: boolean
}

function resolvedKeepaliveConfig(): {
  intervalMs: number
  maxMs: number
  stallMs: number
  minCpuDeltaTicks: number
} {
  const hostCfg = tryGetCursorNativeHostDeps()?.readKeepaliveEnvConfig()
  return {
    intervalMs:
      pendingKeepaliveTestHooks?.intervalMs ??
      hostCfg?.intervalMs ??
      PENDING_KEEPALIVE_INTERVAL_DEFAULT_MS,
    maxMs:
      pendingKeepaliveTestHooks?.maxMs ?? hostCfg?.maxMs ?? PENDING_KEEPALIVE_MAX_DEFAULT_MS,
    stallMs:
      pendingKeepaliveTestHooks?.stallMs ??
      hostCfg?.stallMs ??
      PENDING_KEEPALIVE_STALL_DEFAULT_MS,
    minCpuDeltaTicks:
      pendingKeepaliveTestHooks?.minCpuDeltaTicks ??
      hostCfg?.minCpuDeltaTicks ??
      PENDING_KEEPALIVE_MIN_CPU_TICKS_DEFAULT,
  }
}

function findOldestPendingTool(ctx: KeepaliveActiveTurn): {
  oldestId: string | null
  oldestStarted: number
} {
  let oldestId: string | null = null
  let oldestStarted = Number.POSITIVE_INFINITY
  for (const id of ctx.pending) {
    const started = ctx.startedTools.get(id) ?? ctx.startedAt
    if (started < oldestStarted) {
      oldestStarted = started
      oldestId = id
    }
  }
  return { oldestId, oldestStarted }
}

function classifyProgressSignal(
  establishing: boolean,
  transcriptGrew: boolean,
  cpuGrew: boolean,
): CursorPendingKeepaliveProgressSignal {
  if (establishing) return 'init'
  if (transcriptGrew && cpuGrew) return 'both'
  if (transcriptGrew) return 'transcript'
  if (cpuGrew) return 'cpu'
  return 'none'
}

function safeCallSyncHook<T>(fn: () => T): T | null {
  try {
    return fn()
  } catch (err) {
    void err
    return null
  }
}

export class CursorPendingKeepaliveSupervisor {
  private timer: ReturnType<typeof setInterval> | null = null
  private tickInFlight = false
  private generation = 0
  private overBudgetLogged = false
  private stalledLogged = false
  private stallSince: number | null = null
  private lastCpuTicks: number | null = null
  private lastTranscriptFingerprint: CursorTranscriptFingerprint | null = null
  private cachedTranscriptsDir: string | null = null

  constructor(
    private readonly sessionKey: string,
    private readonly getActiveTurn: () => KeepaliveActiveTurn | null,
    private readonly onActivity: () => void,
  ) {}

  stop(): void {
    this.generation += 1
    this.tickInFlight = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.resetObservation()
  }

  ensureStarted(): void {
    if (this.timer) return
    const ctx = this.getActiveTurn()
    if (!ctx || ctx.terminal || ctx.abandoned || ctx.pending.size === 0) return
    const { intervalMs } = resolvedKeepaliveConfig()
    if (intervalMs <= 0) return
    this.resetObservation()
    this.timer = setInterval(() => {
      this.tick()
    }, intervalMs)
    this.timer.unref()
  }

  private resetObservation(): void {
    this.lastCpuTicks = null
    this.lastTranscriptFingerprint = null
    this.cachedTranscriptsDir = null
    this.stallSince = null
    this.stalledLogged = false
    this.overBudgetLogged = false
  }

  private emitPendingToolProgress(
    ctx: KeepaliveActiveTurn,
    args: {
      oldestToolName: string
      oldestTool?: { toolName?: string; inputJson?: unknown; inputPreview?: string }
      transcriptGrew: boolean
      prevFingerprint: CursorTranscriptFingerprint | null
      fingerprint: CursorTranscriptFingerprint | null
    },
  ): void {
    let detail: string | undefined
    const blockingDelegate = isBlockingOcMemoryDelegateTool(args.oldestTool)
    if (!blockingDelegate && args.transcriptGrew && this.cachedTranscriptsDir) {
      detail =
        tryGetCursorNativeHostDeps()?.summarizeGrownTranscriptProgress(
          this.cachedTranscriptsDir,
          args.prevFingerprint,
          args.fingerprint,
        ) ?? undefined
    }
    if (!detail && !blockingDelegate) detail = fallbackPendingToolProgress(args.oldestToolName)
    try {
      ctx.onEvent({ kind: 'turn_status', status: { status: 'working', detail } })
    } catch (err) {
      void err
    }
  }

  private updateBudgetLog(
    pendingCount: number,
    oldestToolName: string,
    oldestElapsedSec: number,
    elapsedMs: number,
    maxMs: number,
  ): void {
    if (elapsedMs > maxMs) {
      if (this.overBudgetLogged) return
      this.overBudgetLogged = true
      log.info('cursor pending-tool keepalive exhausted', {
        sessionKey: this.sessionKey, pendingCount, oldestToolName, oldestElapsedSec, maxMs,
      })
      return
    }
    if (!this.overBudgetLogged) return
    this.overBudgetLogged = false
    log.info('cursor pending-tool keepalive resumed', {
      sessionKey: this.sessionKey, pendingCount, oldestToolName, oldestElapsedSec, maxMs,
    })
  }

  private buildProgressSample(
    fingerprint: CursorTranscriptFingerprint | null,
    cpuTicks: number | null,
    minCpuDelta: number,
  ): ProgressSample {
    const establishing = this.lastCpuTicks === null && this.lastTranscriptFingerprint === null
    const prevFingerprint = this.lastTranscriptFingerprint
    const transcriptGrew = transcriptFingerprintGrew(prevFingerprint, fingerprint)
    let cpuDeltaTicks: number | undefined
    let cpuGrew = false
    if (cpuTicks === null) {
      this.lastCpuTicks = null
    } else {
      if (this.lastCpuTicks !== null) {
        cpuDeltaTicks = cpuTicks - this.lastCpuTicks
        cpuGrew = cpuDeltaTicks >= minCpuDelta
      }
      this.lastCpuTicks = cpuTicks
    }
    this.lastTranscriptFingerprint = fingerprint
    const progressSignal = classifyProgressSignal(establishing, transcriptGrew, cpuGrew)
    const progressing = !establishing && (transcriptGrew || cpuGrew)
    return {
      establishing, prevFingerprint, fingerprint, transcriptGrew,
      cpuDeltaTicks, progressSignal, progressing,
    }
  }

  private handleStallAndProgress(
    ctx: KeepaliveActiveTurn,
    meta: {
      oldestToolName: string
      oldestTool?: { toolName?: string; inputJson?: unknown; inputPreview?: string }
      oldestElapsedSec: number
      now: number
      stallWindowMs: number
    },
    sample: ProgressSample,
  ): number {
    if (sample.progressing) {
      if (this.stalledLogged) {
        log.info('cursor pending-tool keepalive recovered', {
          sessionKey: this.sessionKey, pendingCount: ctx.pending.size,
          oldestToolName: meta.oldestToolName, oldestElapsedSec: meta.oldestElapsedSec,
          progressSignal: sample.progressSignal,
        })
      }
      this.stallSince = null
      this.stalledLogged = false
      this.emitPendingToolProgress(ctx, {
        oldestToolName: meta.oldestToolName, oldestTool: meta.oldestTool,
        transcriptGrew: sample.transcriptGrew, prevFingerprint: sample.prevFingerprint,
        fingerprint: sample.fingerprint,
      })
      return 0
    }
    if (sample.establishing) return 0
    if (this.stallSince === null) this.stallSince = meta.now
    const stallForMs = meta.now - this.stallSince
    if (stallForMs >= meta.stallWindowMs && !this.stalledLogged) {
      this.stalledLogged = true
      log.info('cursor pending-tool keepalive stalled', {
        sessionKey: this.sessionKey, pendingCount: ctx.pending.size,
        oldestToolName: meta.oldestToolName, oldestElapsedSec: meta.oldestElapsedSec,
        stallMs: meta.stallWindowMs, stallForMs, progressSignal: sample.progressSignal,
      })
    }
    return stallForMs
  }

  private finishTickSample(
    ctx: KeepaliveActiveTurn,
    meta: {
      oldestToolName: string
      oldestTool?: { toolName?: string; inputJson?: unknown; inputPreview?: string }
      oldestElapsedSec: number
      now: number
      stallMs: number
      minCpuDeltaTicks: number
    },
    fingerprint: CursorTranscriptFingerprint | null,
    cpuTicks: number | null,
  ): void {
    const sample = this.buildProgressSample(fingerprint, cpuTicks, meta.minCpuDeltaTicks)
    const stallForMs = this.handleStallAndProgress(
      ctx,
      {
        oldestToolName: meta.oldestToolName, oldestTool: meta.oldestTool,
        oldestElapsedSec: meta.oldestElapsedSec, now: meta.now, stallWindowMs: meta.stallMs,
      },
      sample,
    )
    log.info('cursor pending-tool keepalive', {
      sessionKey: this.sessionKey,
      pendingCount: ctx.pending.size,
      oldestToolName: meta.oldestToolName,
      oldestElapsedSec: meta.oldestElapsedSec,
      progressing: sample.progressing,
      progressSignal: sample.progressSignal,
      stallForMs: sample.progressing || sample.establishing ? 0 : stallForMs,
      ...(sample.cpuDeltaTicks !== undefined ? { cpuDeltaTicks: sample.cpuDeltaTicks } : {}),
    })
  }

  private async runAsyncProbes(
    gen: number,
    pid: number,
    ctx: KeepaliveActiveTurn,
    meta: {
      oldestToolName: string
      oldestTool?: { toolName?: string; inputJson?: unknown; inputPreview?: string }
      oldestElapsedSec: number
      now: number
      stallMs: number
      minCpuDeltaTicks: number
    },
  ): Promise<void> {
    this.tickInFlight = true
    try {
      const hooks = pendingKeepaliveTestHooks
      const cachedDir = { value: this.cachedTranscriptsDir }
      const [fingerprint, cpuTicks] = await Promise.all([
        hooks?.readTranscriptFingerprint
          ? Promise.resolve(safeCallSyncHook(() => hooks.readTranscriptFingerprint!(pid)))
          : readKeepaliveTranscriptFingerprintAsync(pid, cachedDir),
        hooks?.readCpuTicks
          ? Promise.resolve(safeCallSyncHook(() => hooks.readCpuTicks!(pid)))
          : readProcTreeCpuTicksAsync(pid),
      ])
      if (this.generation !== gen) return
      const live = this.getActiveTurn()
      if (!live || live !== ctx || live.terminal || live.abandoned || live.pending.size === 0) return
      this.cachedTranscriptsDir = cachedDir.value
      this.finishTickSample(ctx, meta, fingerprint, cpuTicks)
    } catch (err) {
      void err
    } finally {
      if (this.generation === gen) this.tickInFlight = false
    }
  }

  private tick(): void {
    try {
      if (this.tickInFlight) return
      const ctx = this.getActiveTurn()
      if (!ctx || ctx.terminal || ctx.abandoned || ctx.pending.size === 0) {
        this.stop()
        return
      }
      const pid = ctx.proc?.pid
      if (!isPidAlive(pid) || typeof pid !== 'number') {
        this.stop()
        return
      }
      const { oldestId, oldestStarted } = findOldestPendingTool(ctx)
      const now = keepaliveNow()
      const elapsedMs = now - oldestStarted
      const { maxMs, stallMs, minCpuDeltaTicks } = resolvedKeepaliveConfig()
      const oldestTool = oldestId ? ctx.tools.get(oldestId) : undefined
      const oldestToolName = oldestTool?.toolName ?? 'unknown'
      const oldestElapsedSec = Math.round(elapsedMs / 1000)

      this.onActivity()
      this.updateBudgetLog(ctx.pending.size, oldestToolName, oldestElapsedSec, elapsedMs, maxMs)
      const meta = { oldestToolName, oldestTool, oldestElapsedSec, now, stallMs, minCpuDeltaTicks }

      const hooks = pendingKeepaliveTestHooks
      if (hooks?.readTranscriptFingerprint && hooks?.readCpuTicks) {
        const fp = safeCallSyncHook(() => hooks.readTranscriptFingerprint!(pid))
        const cpu = safeCallSyncHook(() => hooks.readCpuTicks!(pid))
        this.finishTickSample(ctx, meta, fp, cpu)
        return
      }
      void this.runAsyncProbes(this.generation, pid, ctx, meta)
    } catch (err) {
      void err
    }
  }
}

export async function shutdownCursorProcess(opts: {
  sessionKey: string
  closeBarrier: Promise<void>
  getProc: () => ChildProcessByStdio<null, Readable, Readable> | null
  abandonTurn: (
    proc: ChildProcessByStdio<null, Readable, Readable> | null,
    detail: string,
  ) => void
}): Promise<void> {
  const grace = shutdownTimeoutMs(
    'OPENCLAUDE_CURSOR_SHUTDOWN_GRACE_MS',
    CURSOR_SHUTDOWN_GRACE_DEFAULT_MS,
  )
  let proc = opts.getProc()
  if (!proc) {
    if (await waitForCloseWithin(opts.closeBarrier, grace)) return
    proc = opts.getProc()
    if (!proc) {
      log.error('cursor turn never spawned a child before shutdown', { sessionKey: opts.sessionKey })
      opts.abandonTurn(null, 'Cursor CLI never started')
      return
    }
  }
  killProcessGroup(proc, 'SIGTERM')
  let closed = await waitForCloseWithin(opts.closeBarrier, grace)
  if (!closed) {
    killProcessGroup(proc, 'SIGKILL')
    closed = await waitForCloseWithin(
      opts.closeBarrier,
      shutdownTimeoutMs(
        'OPENCLAUDE_CURSOR_SHUTDOWN_FINAL_DRAIN_MS',
        CURSOR_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS,
      ),
    )
  }
  if (closed) return
  log.error('cursor stdout never closed after process-group SIGKILL', {
    sessionKey: opts.sessionKey,
    pid: proc.pid,
  })
  opts.abandonTurn(proc, 'Cursor CLI did not exit after SIGKILL')
}
