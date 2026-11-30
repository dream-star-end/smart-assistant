/**
 * Bounded CLI process-tree reaper and deferred FIFO swarm-slot drain guard.
 *
 * Separates turn drain completion (bounded timeout so user turns never hang)
 * from swarm concurrency slot release (held in background until residual
 * turn-tagged processes actually exit).
 */

import type { ChildProcess } from 'node:child_process'
import { createLogger } from '../logger.js'
import {
  detachChildStdio,
  killProcessTreeAsync,
  snapshotDescendantProcessGroupsAsync,
  type KillProcessTreeOpts,
  type ProcessTreeSnapshot,
} from '../processGroupShutdown.js'

const log = createLogger({ module: 'processTreeReaper' })

export const DEFAULT_MAX_DEFERRED_SWARM_SLOT_RELEASE_ATTEMPTS = 30
export const DEFAULT_MAX_DEFERRED_SWARM_SLOT_RELEASE_MS = 30_000

export function isProcessGroupAlive(
  pid: number | undefined,
  killFn: (pid: number, signal?: NodeJS.Signals | number) => boolean = process.kill.bind(process),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (typeof pid !== 'number' || pid <= 1 || platform === 'win32') return false
  try {
    killFn(-pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM'
  }
}

export function hasAnyTrackedProcessGroupAlive(
  pid: number | undefined,
  snapshot: ProcessTreeSnapshot | null | undefined,
  killFn: (pid: number, signal?: NodeJS.Signals | number) => boolean = process.kill.bind(process),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (snapshot?.rootAlive !== false && isProcessGroupAlive(pid, killFn, platform)) return true
  if (!snapshot) return false
  for (const pgid of snapshot.descendantPgids) {
    if (isProcessGroupAlive(pgid, killFn, platform)) return true
  }
  return false
}

function waitUntilProcessTreeReaped(
  proc: ChildProcess,
  isClosed: () => boolean,
  isReaped: () => boolean,
  ms: number,
  pollIntervalMs: number,
): Promise<boolean> {
  if (isReaped()) return Promise.resolve(true)
  if (ms <= 0) return Promise.resolve(false)
  return new Promise<boolean>((resolveWait) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(poller)
      proc.removeListener('close', check)
      resolveWait(ok)
    }
    const check = () => {
      if (isReaped()) finish(true)
    }
    const timer = setTimeout(() => finish(isReaped()), ms)
    const poller = setInterval(check, Math.min(pollIntervalMs, ms))
    poller.unref()
    if (!isClosed()) proc.once('close', check)
  })
}

async function refreshSnapshotIfPidValid(
  pid: number | undefined,
  prev: ProcessTreeSnapshot | null,
  treeOpts: KillProcessTreeOpts | undefined,
): Promise<ProcessTreeSnapshot | null> {
  if (typeof pid !== 'number' || pid <= 1) return prev
  return snapshotDescendantProcessGroupsAsync(pid, { ...treeOpts, prevSnapshot: prev })
}

function isSnapshotFullyDrained(isReaped: () => boolean, snapshot: ProcessTreeSnapshot | null): boolean {
  if (snapshot?.scanIncomplete) return false
  return isReaped() && (snapshot?.descendantPgids.length ?? 0) === 0
}

async function runSingleReapSignalPass(input: {
  proc: ChildProcess
  pid: number | undefined
  snapshot: ProcessTreeSnapshot | null
  isClosed: () => boolean
  isReaped: () => boolean
  treeOpts: KillProcessTreeOpts | undefined
  termGraceMs: number
  killGraceMs: number
  pollIntervalMs: number
}): Promise<{ snapshot: ProcessTreeSnapshot | null; reaped: boolean; retryNewOrphans: boolean }> {
  let snapshot: ProcessTreeSnapshot | null = await killProcessTreeAsync(input.proc, 'SIGTERM', {
    ...input.treeOpts,
    snapshot: input.snapshot,
  })
  if (await waitUntilProcessTreeReaped(input.proc, input.isClosed, input.isReaped, input.termGraceMs, input.pollIntervalMs)) {
    snapshot = await refreshSnapshotIfPidValid(input.pid, snapshot, input.treeOpts)
    const done = isSnapshotFullyDrained(input.isReaped, snapshot)
    return { snapshot, reaped: done, retryNewOrphans: !done }
  }
  snapshot = await killProcessTreeAsync(input.proc, 'SIGKILL', { ...input.treeOpts, snapshot })
  if (await waitUntilProcessTreeReaped(input.proc, input.isClosed, input.isReaped, input.killGraceMs, input.pollIntervalMs)) {
    snapshot = await refreshSnapshotIfPidValid(input.pid, snapshot, input.treeOpts)
    const done = isSnapshotFullyDrained(input.isReaped, snapshot)
    return { snapshot, reaped: done, retryNewOrphans: !done }
  }
  return { snapshot, reaped: false, retryNewOrphans: false }
}

export interface ReapCliOptions {
  naturalExitGraceMs?: number
  termGraceMs?: number
  killGraceMs?: number
  pollIntervalMs?: number
  snapshot?: ProcessTreeSnapshot | null
  treeOpts?: KillProcessTreeOpts
  onTimeout?: () => void
}

function resolveReapTimings(opts: ReapCliOptions | undefined): {
  naturalExitGraceMs: number
  termGraceMs: number
  killGraceMs: number
  pollIntervalMs: number
} {
  return {
    naturalExitGraceMs: Math.max(0, opts?.naturalExitGraceMs ?? 150),
    termGraceMs: Math.max(20, opts?.termGraceMs ?? 800),
    killGraceMs: Math.max(20, opts?.killGraceMs ?? 400),
    pollIntervalMs: Math.max(10, opts?.pollIntervalMs ?? 25),
  }
}

async function reapLingeringCliProcessGroupDetailed(
  proc: ChildProcess | null,
  isClosed: () => boolean,
  opts?: ReapCliOptions,
): Promise<{ reaped: boolean; snapshot: ProcessTreeSnapshot | null }> {
  if (!proc) return { reaped: true, snapshot: opts?.snapshot ?? null }
  const pid = proc.pid
  const treeOpts = opts?.treeOpts
  const killFn = treeOpts?.kill ?? process.kill.bind(process)
  const platform = treeOpts?.platform ?? process.platform

  let snapshot: ProcessTreeSnapshot | null = opts?.snapshot ?? null
  const isReaped = (): boolean =>
    isClosed() && !hasAnyTrackedProcessGroupAlive(pid, snapshot, killFn, platform)

  if (!treeOpts?.turnReapTag && isReaped()) return { reaped: true, snapshot }
  snapshot = await refreshSnapshotIfPidValid(pid, snapshot, treeOpts)
  if (isSnapshotFullyDrained(isReaped, snapshot)) return { reaped: true, snapshot }

  const timings = resolveReapTimings(opts)
  if (
    timings.naturalExitGraceMs > 0 &&
    (await waitUntilProcessTreeReaped(proc, isClosed, isReaped, timings.naturalExitGraceMs, timings.pollIntervalMs))
  ) {
    snapshot = await refreshSnapshotIfPidValid(pid, snapshot, treeOpts)
    if (isSnapshotFullyDrained(isReaped, snapshot)) return { reaped: true, snapshot }
  }

  for (let pass = 0; pass < 3; pass += 1) {
    const step = await runSingleReapSignalPass({
      proc,
      pid,
      snapshot,
      isClosed,
      isReaped,
      treeOpts,
      ...timings,
    })
    snapshot = step.snapshot
    if (step.reaped) return { reaped: true, snapshot }
    if (!step.retryNewOrphans) break
  }

  snapshot = await refreshSnapshotIfPidValid(pid, snapshot, treeOpts)
  if (isSnapshotFullyDrained(isReaped, snapshot)) return { reaped: true, snapshot }
  if (!isClosed()) detachChildStdio(proc)
  opts?.onTimeout?.()
  return { reaped: false, snapshot }
}

export async function reapLingeringCliProcessGroup(
  proc: ChildProcess | null,
  isClosed: () => boolean,
  opts?: ReapCliOptions,
): Promise<boolean> {
  const res = await reapLingeringCliProcessGroupDetailed(proc, isClosed, opts)
  return res.reaped
}

interface DeferredReleaseSharedOpts {
  proc: ChildProcess
  isClosed: () => boolean
  settleClean: () => boolean
  forceSettle: (snapshot: ProcessTreeSnapshot | null, attempts: number) => void
  isSettled: () => boolean
  initialSnapshot: ProcessTreeSnapshot | null
  treeOpts: KillProcessTreeOpts | undefined
  retryIntervalMs: number
  passivePollIntervalMs: number
  maxKillAttempts: number
  maxDeferredReleaseAttempts: number
  enforceAttemptCap: boolean
  maxDeferredReleaseMs: number
  now?: () => number
}

async function runDeferredReleaseAttempt(ctx: {
  input: DeferredReleaseSharedOpts
  pid: number | undefined
  attempts: number
  startedAt: number
  nowFn: () => number
  snapshot: ProcessTreeSnapshot | null
  isReaped: () => boolean
}): Promise<{ snapshot: ProcessTreeSnapshot | null; outcome: 'settled' | 'clean' | 'forced' | 'retry'; nextDelayMs: number }> {
  let snapshot = ctx.snapshot
  if (ctx.attempts <= ctx.input.maxKillAttempts) {
    snapshot = await killProcessTreeAsync(ctx.input.proc, 'SIGKILL', { ...ctx.input.treeOpts, snapshot })
  }
  if (ctx.input.isSettled()) return { snapshot, outcome: 'settled', nextDelayMs: 0 }
  snapshot = await refreshSnapshotIfPidValid(ctx.pid, snapshot, ctx.input.treeOpts)
  if (ctx.input.isSettled()) return { snapshot, outcome: 'settled', nextDelayMs: 0 }
  if (isSnapshotFullyDrained(ctx.isReaped, snapshot)) {
    return { snapshot, outcome: 'clean', nextDelayMs: 0 }
  }
  const elapsedMs = Math.max(0, ctx.nowFn() - ctx.startedAt)
  const exceededCap =
    (ctx.input.enforceAttemptCap && ctx.attempts >= ctx.input.maxDeferredReleaseAttempts) ||
    elapsedMs >= ctx.input.maxDeferredReleaseMs
  if (exceededCap) return { snapshot, outcome: 'forced', nextDelayMs: 0 }
  const baseDelay =
    ctx.attempts < ctx.input.maxKillAttempts ? ctx.input.retryIntervalMs : ctx.input.passivePollIntervalMs
  const remainingMs = Math.max(10, ctx.input.maxDeferredReleaseMs - elapsedMs)
  return { snapshot, outcome: 'retry', nextDelayMs: Math.min(baseDelay, remainingMs) }
}

function scheduleDeferredSwarmSlotRelease(input: DeferredReleaseSharedOpts): void {
  const pid = input.proc.pid
  const killFn = input.treeOpts?.kill ?? process.kill.bind(process)
  const platform = input.treeOpts?.platform ?? process.platform
  const nowFn = input.now ?? Date.now
  const startedAt = nowFn()
  let snapshot = input.initialSnapshot
  const isReaped = (): boolean =>
    input.isClosed() && !hasAnyTrackedProcessGroupAlive(pid, snapshot, killFn, platform)

  let attempts = 0
  let busy = false
  let nextTimer: NodeJS.Timeout | null = null
  const clearNext = () => {
    if (nextTimer) { clearTimeout(nextTimer); nextTimer = null }
  }
  // B12: Independent one-shot hard deadline registered immediately on takeover so a
  // hung async `/proc` scan Promise can NEVER prevent 30s slot release or double-release later.
  const hardDeadlineTimer = setTimeout(() => {
    clearNext()
    input.forceSettle(snapshot, attempts)
  }, Math.max(10, input.maxDeferredReleaseMs))
  hardDeadlineTimer.unref()

  const scheduleNext = (delayMs: number) => {
    if (input.isSettled()) return
    clearNext()
    nextTimer = setTimeout(tick, Math.max(10, delayMs))
    nextTimer.unref()
  }

  const tick = () => {
    nextTimer = null
    if (input.isSettled() || busy) return
    busy = true
    attempts += 1
    void runDeferredReleaseAttempt({ input, pid, attempts, startedAt, nowFn, snapshot, isReaped })
      .then((step) => {
        snapshot = step.snapshot
        if (step.outcome === 'clean') {
          clearTimeout(hardDeadlineTimer); clearNext(); input.settleClean()
        } else if (step.outcome === 'forced') {
          clearTimeout(hardDeadlineTimer); clearNext(); input.forceSettle(snapshot, attempts)
        } else if (step.outcome === 'retry') {
          scheduleNext(step.nextDelayMs)
        }
      })
      .catch((err) => {
        void err
        if (input.isSettled()) return
        const elapsedMs = Math.max(0, nowFn() - startedAt)
        if (elapsedMs >= input.maxDeferredReleaseMs) {
          clearTimeout(hardDeadlineTimer); clearNext(); input.forceSettle(snapshot, attempts)
        } else {
          scheduleNext(Math.min(input.retryIntervalMs, Math.max(10, input.maxDeferredReleaseMs - elapsedMs)))
        }
      })
      .finally(() => { busy = false })
  }

  scheduleNext(Math.min(input.retryIntervalMs, input.maxDeferredReleaseMs))
}

function raceReapWithInitialDeadline(
  reapPromise: Promise<{ reaped: boolean; snapshot: ProcessTreeSnapshot | null }>,
  fallbackSnapshot: ProcessTreeSnapshot | null,
  budgetMs: number,
  onTimeout?: () => void,
): Promise<{ reaped: boolean; snapshot: ProcessTreeSnapshot | null }> {
  return new Promise((resolveRace) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      onTimeout?.()
      resolveRace({ reaped: false, snapshot: fallbackSnapshot })
    }, Math.max(20, budgetMs))
    reapPromise.then(
      (res) => { if (!done) { done = true; clearTimeout(timer); resolveRace(res) } },
      () => { if (!done) { done = true; clearTimeout(timer); resolveRace({ reaped: false, snapshot: fallbackSnapshot }) } },
    )
  })
}

export async function reapCliProcessGroupWithDeadline(
  proc: ChildProcess | null,
  isClosed: () => boolean,
  budgetMs: number,
  opts?: ReapCliOptions,
): Promise<boolean> {
  if (!proc) return true
  const res = await raceReapWithInitialDeadline(
    reapLingeringCliProcessGroupDetailed(proc, isClosed, opts),
    opts?.snapshot ?? null,
    budgetMs,
    opts?.onTimeout,
  )
  return res.reaped
}

export interface BoundedSlotReleaseOpts {
  naturalExitGraceMs?: number
  termGraceMs?: number
  killGraceMs?: number
  initialReapBudgetMs?: number
  backgroundRetryIntervalMs?: number
  passivePollIntervalMs?: number
  maxBackgroundAttempts?: number
  maxDeferredReleaseAttempts?: number
  maxDeferredReleaseMs?: number
  now?: () => number
  onForcedRelease?: (info: { pid: number | undefined; attempts: number; elapsedMs: number }) => void
  snapshot?: ProcessTreeSnapshot | null
  treeOpts?: KillProcessTreeOpts
  onTimeout?: () => void
}

function logAndInvokeForcedRelease(input: {
  pid: number | undefined
  attempts: number
  elapsedMs: number
  maxAttempts: number
  maxElapsedMs: number
  snap: ProcessTreeSnapshot | null
  turnReapTag: string | undefined
  onForcedRelease?: BoundedSlotReleaseOpts['onForcedRelease']
  release: () => void
}): void {
  log.warn('swarm_slot_deferred_release_forced', {
    pid: input.pid,
    attempts: input.attempts,
    elapsedMs: input.elapsedMs,
    maxAttempts: input.maxAttempts,
    maxElapsedMs: input.maxElapsedMs,
    scanIncomplete: Boolean(input.snap?.scanIncomplete),
    descendantPgids: input.snap?.descendantPgids ?? [],
    ...(input.turnReapTag ? { turnReapTag: input.turnReapTag } : {}),
  })
  input.onForcedRelease?.({ pid: input.pid, attempts: input.attempts, elapsedMs: input.elapsedMs })
  input.release()
}

/**
 * Release a local swarm FIFO slot ONLY after the CLI process group (and any
 * captured or turn-tagged escaped descendant PGIDs) is confirmed reaped.
 * If the bounded reap times out (`false`), the caller's wait completes promptly
 * while bounded SIGKILL retries + an independent one-shot hard deadline hold the
 * concurrency slot up to `maxDeferredReleaseMs` before force-releasing exactly once.
 */
export async function releaseSwarmSlotAfterBoundedReap(
  proc: ChildProcess | null,
  isClosed: () => boolean,
  release: (() => void) | null,
  opts?: BoundedSlotReleaseOpts,
): Promise<boolean> {
  if (!release) return true
  const nowFn = opts?.now ?? Date.now
  const takeoverStartedAt = nowFn()
  let settled = false
  const settleClean = (): boolean => {
    if (settled) return false
    settled = true
    release()
    return true
  }
  if (!proc || (isClosed() && !opts?.treeOpts?.turnReapTag && !hasAnyTrackedProcessGroupAlive(proc.pid, opts?.snapshot))) {
    settleClean()
    return true
  }

  const naturalGrace = Math.max(0, opts?.naturalExitGraceMs ?? 0)
  const termGrace = Math.max(20, opts?.termGraceMs ?? 800)
  const killGrace = Math.max(20, opts?.killGraceMs ?? 400)
  const maxDeferredReleaseMs = Math.max(20, opts?.maxDeferredReleaseMs ?? DEFAULT_MAX_DEFERRED_SWARM_SLOT_RELEASE_MS)
  const maxDeferredReleaseAttempts = Math.max(1, opts?.maxDeferredReleaseAttempts ?? DEFAULT_MAX_DEFERRED_SWARM_SLOT_RELEASE_ATTEMPTS)
  const forceSettle = (snap: ProcessTreeSnapshot | null, attempts: number) => {
    if (settled) return
    settled = true
    logAndInvokeForcedRelease({
      pid: proc.pid, attempts, elapsedMs: Math.max(0, nowFn() - takeoverStartedAt),
      maxAttempts: maxDeferredReleaseAttempts, maxElapsedMs: maxDeferredReleaseMs,
      snap, turnReapTag: opts?.treeOpts?.turnReapTag, onForcedRelease: opts?.onForcedRelease, release,
    })
  }

  const takeoverDeadlineTimer = setTimeout(() => forceSettle(opts?.snapshot ?? null, 0), maxDeferredReleaseMs)
  takeoverDeadlineTimer.unref()
  const defaultBudget = Math.min(5_000, naturalGrace + 3 * (termGrace + killGrace) + 400)
  const initialBudgetMs = Math.min(
    maxDeferredReleaseMs,
    opts?.initialReapBudgetMs !== undefined ? Math.max(20, opts.initialReapBudgetMs) : defaultBudget,
  )
  const { reaped, snapshot } = await raceReapWithInitialDeadline(
    reapLingeringCliProcessGroupDetailed(proc, isClosed, {
      naturalExitGraceMs: naturalGrace, termGraceMs: termGrace, killGraceMs: killGrace,
      snapshot: opts?.snapshot, treeOpts: opts?.treeOpts, onTimeout: opts?.onTimeout,
    }),
    opts?.snapshot ?? null, initialBudgetMs, opts?.onTimeout,
  )
  clearTimeout(takeoverDeadlineTimer)
  if (settled) return false
  if (reaped) { settleClean(); return true }
  const remainingMs = maxDeferredReleaseMs - Math.max(0, nowFn() - takeoverStartedAt)
  if (remainingMs <= 0) { forceSettle(snapshot, 0); return false }
  const retryIntervalMs = Math.max(15, opts?.backgroundRetryIntervalMs ?? 250)
  scheduleDeferredSwarmSlotRelease({
    proc, isClosed, settleClean, forceSettle, isSettled: () => settled, initialSnapshot: snapshot,
    treeOpts: opts?.treeOpts, retryIntervalMs, passivePollIntervalMs: Math.max(retryIntervalMs, opts?.passivePollIntervalMs ?? 1_000),
    maxKillAttempts: Math.max(1, opts?.maxBackgroundAttempts ?? 240), maxDeferredReleaseAttempts,
    enforceAttemptCap: opts?.maxDeferredReleaseAttempts !== undefined, maxDeferredReleaseMs: remainingMs, now: nowFn,
  })
  return false
}
