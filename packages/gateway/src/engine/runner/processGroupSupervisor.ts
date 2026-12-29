/**
 * Cohesive Subprocess Process-Group Lifecycle, Crash-Loop Backoff & Bounded Drain Supervisor
 * (OCV5-1185 P2-1C).
 *
 * Extracted from `subprocessRunner.ts` (zero `process.env`, zero `syncIo`, zero `emptyCatch`, zero `typeEscape`).
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { log } from '../../logger.js'
import {
  killProcessGroup as killRunnerProcessGroup,
  shutdownTimeoutMs as runnerShutdownTimeoutMs,
  waitForCloseWithin,
} from '../../processGroupShutdown.js'
import { MAX_STDERR_BUF_BYTES, appendCrashStderrTail } from '../../subprocessSpawnConfig.js'

export const RUNNER_SHUTDOWN_GRACE_DEFAULT_MS = 3_000
export const RUNNER_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS = 3_000
export const RUNNER_BACKOFF_BASE_MS = 500
export const RUNNER_BACKOFF_MAX_MS = 30_000
export const RUNNER_STABLE_UPTIME_MS = 5 * 60_000

export interface RunnerExitInfo {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly crashed: boolean
}

export interface CrashBackoffTrackerState {
  consecutiveCrashes: number
  backoffUntil: number
  lastStartAt: number
}

/**
 * Compact caller chain for `shutdown()` diagnostics: strip the Error header
 * and `subprocessRunner` / `processGroupSupervisor` frames, keeping up to `max` `at …` tokens.
 */
export function _shutdownOriginFrames(stack: string | undefined, max = 6): string[] {
  if (!stack) return []
  const out: string[] = []
  for (const raw of stack.split('\n').slice(1)) {
    const line = raw.trim()
    if (!line.startsWith('at ')) continue
    if (/(?:subprocessRunner|processGroupSupervisor)\.[cm]?[jt]s/.test(line)) continue
    const m = /^at (?:async )?(.*?) \(?(?:file:\/\/)?([^()]*?):(\d+):\d+\)?$/.exec(line)
    const token = m
      ? `${m[1] || '<anonymous>'} (${(m[2] ?? '').split('/').slice(-2).join('/')}:${m[3]})`
      : line.slice(3)
    out.push(token)
    if (out.length >= max) break
  }
  return out
}

export function _isExpectedOfficialClaudeAbortExit(args: {
  harness: 'ccb' | 'official-cc'
  code: number | null
  signal: NodeJS.Signals | null
  abortResultObserved: boolean
}): boolean {
  return (
    args.harness === 'official-cc' &&
    args.code === 1 &&
    args.signal == null &&
    args.abortResultObserved
  )
}

export function _boxCcOneShotExitSkipsCrashLoop(args: {
  boxResidentCc: boolean
  code: number | null
  signal: NodeJS.Signals | null
}): boolean {
  return args.boxResidentCc && args.code === 0 && args.signal == null
}

export function assertCrashBackoffGateOpen(
  state: Readonly<CrashBackoffTrackerState>,
  nowMs = Date.now(),
): void {
  if (nowMs < state.backoffUntil) {
    const waitSeconds = Math.ceil((state.backoffUntil - nowMs) / 1000)
    throw new Error(
      `CCB subprocess is crash-looping; please wait ${waitSeconds}s before retrying (${state.consecutiveCrashes} consecutive crashes)`,
    )
  }
}

export function advanceCrashBackoffState(
  state: CrashBackoffTrackerState,
  nowMs = Date.now(),
  cfg: {
    readonly baseMs?: number
    readonly maxMs?: number
    readonly stableUptimeMs?: number
  } = {},
): { readonly consecutiveCrashes: number; readonly backoffMs: number } {
  const baseMs = cfg.baseMs ?? RUNNER_BACKOFF_BASE_MS
  const maxMs = cfg.maxMs ?? RUNNER_BACKOFF_MAX_MS
  const stableUptimeMs = cfg.stableUptimeMs ?? RUNNER_STABLE_UPTIME_MS
  if (state.lastStartAt > 0 && nowMs - state.lastStartAt >= stableUptimeMs) {
    state.consecutiveCrashes = 0
  }
  state.consecutiveCrashes += 1
  const expBackoff = baseMs * 2 ** (state.consecutiveCrashes - 1)
  const backoffMs = Math.min(expBackoff, maxMs)
  state.backoffUntil = nowMs + backoffMs
  state.lastStartAt = 0
  return { consecutiveCrashes: state.consecutiveCrashes, backoffMs }
}

export function evaluateStderrDataChunk(input: {
  readonly chunk: string
  readonly prevTail: string
  readonly prevBufBytes: number
}): {
  readonly nextTail: string
  readonly nextBufBytes: number
  readonly overflowSize: number | null
} {
  const nextTail = appendCrashStderrTail(input.prevTail, input.chunk)
  const accumulated = input.prevBufBytes + Buffer.byteLength(input.chunk, 'utf8')
  if (accumulated > MAX_STDERR_BUF_BYTES) {
    return { nextTail, nextBufBytes: 0, overflowSize: accumulated }
  }
  const nextBufBytes = input.chunk.includes('\n') ? 0 : accumulated
  return { nextTail, nextBufBytes, overflowSize: null }
}

export function classifySubprocessExitOutcome(input: {
  readonly harness: 'ccb' | 'official-cc'
  readonly boxResidentCc: boolean
  readonly shuttingDown: boolean
  readonly abortResultObserved: boolean
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}): { readonly crashed: boolean; readonly skipCrashLoop: boolean } {
  const expectedOfficialAbortExit = _isExpectedOfficialClaudeAbortExit({
    harness: input.harness,
    code: input.code,
    signal: input.signal,
    abortResultObserved: input.abortResultObserved,
  })
  const skipCrashLoop = _boxCcOneShotExitSkipsCrashLoop({
    boxResidentCc: input.boxResidentCc,
    code: input.code,
    signal: input.signal,
  })
  const crashed = !input.shuttingDown && !expectedOfficialAbortExit
  return { crashed, skipCrashLoop }
}

export async function drainProcessGroupWithBoundedSigkill(
  proc: ChildProcessWithoutNullStreams,
): Promise<boolean> {
  let resolveClose!: () => void
  const closePromise = new Promise<void>((resolve) => {
    resolveClose = resolve
  })
  const onClose = () => resolveClose()
  proc.once('close', onClose)
  try {
    proc.stdin.end()
  } catch {
    // A peer may have exited first. The bounded close barrier remains authoritative.
    if (!proc.stdin.destroyed) log.warn('subprocess stdin end failed; awaiting close', { pid: proc.pid })
  }
  let closed = await waitForCloseWithin(
    closePromise,
    runnerShutdownTimeoutMs('OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS', RUNNER_SHUTDOWN_GRACE_DEFAULT_MS),
  )
  if (!closed) {
    killRunnerProcessGroup(proc, 'SIGKILL')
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
  }
  return closed
}
