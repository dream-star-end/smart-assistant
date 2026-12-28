import { boxTurnSettings } from './settings/sessionPolicy.js'
import type { EngineAdapter, EngineTurnRun, TurnParams } from './engine/engineAdapter.js'
import { runnerFailureRecorder } from './engine/failureEvidence.js'
import type { TurnSummary } from './engine/engineEvents.js'

/** Default wall-clock budget for one internal idle compact turn. */
export const BOX_IDLE_TURN_TIMEOUT_MS = 180_000
/** After interrupt, how long the child may take to stop before it is shut down. */
export const BOX_IDLE_TURN_KILL_GRACE_MS = 5_000

/** The idle turn ran out of time. The CCB child is always shut down after
 * the interrupt grace, so `killed` is true once shutdown() returned: the
 * child can no longer send a compact request. Timeout never proves a result. */
export class IdleTurnTimeoutError extends Error {
  constructor(readonly killed: boolean) {
    super('IDLE_TURN_TIMEOUT')
    this.name = 'IdleTurnTimeoutError'
  }
}

export interface IdleTurnLimits {
  timeoutMs?: number
  killGraceMs?: number
}

const TIMEOUT = Symbol('timeout')

export function withinIdleBudget<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<typeof TIMEOUT>((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), ms) }),
  ]).finally(() => clearTimeout(timer))
}

export function boxIdleTurnTimeoutMs(env: NodeJS.ProcessEnv = boxTurnSettings()): number {
  const raw = Number(env.OC_BOX_IDLE_TURN_TIMEOUT_MS)
  return Number.isSafeInteger(raw) && raw >= 10_000 && raw <= 900_000 ? raw : BOX_IDLE_TURN_TIMEOUT_MS
}

/** Internal idle turns own the same end-on-failure duty as ordinary turns.
 * CCB exit is already stdout-drained; no model retry belongs here. A hung
 * turn is bounded: interrupt, then shut the child down, so session.lock is
 * always released. */
export async function runBoxIdleTurn(runner: EngineAdapter, params: TurnParams,
  limits: IdleTurnLimits = {}): Promise<TurnSummary> {
  const timeoutMs = limits.timeoutMs ?? boxIdleTurnTimeoutMs()
  const killGraceMs = limits.killGraceMs ?? BOX_IDLE_TURN_KILL_GRACE_MS
  const record = params.onEngineFailure ?? runnerFailureRecorder(runner, undefined, {
    traceId: params.traceId, turnKey: params.turnKey, requestId: params.requestId,
    timingDispatch: params.timingDispatch, engineAttempt: params.engineAttempt,
  })
  let run: EngineTurnRun | undefined
  let closed = false
  let plannedExit = false
  let failure: Error | undefined
  let earlyFailure: Error | undefined
  const fail = (error: unknown): void => {
    if (closed || failure || run?.finalized) return
    const reason = error instanceof Error ? error : new Error(String(error))
    // submitTurn may emit synchronously, before returning its scoped handle.
    if (!run) { earlyFailure ??= reason; return }
    failure = reason
    run.end()
  }
  const onExit = (info: { code: number | null; signal: string | null; crashed: boolean }): void => {
    // Model/route lifecycle replacement can precede submission to a new child.
    if (!info.crashed && info.code === 0 && info.signal == null) return
    plannedExit = !info.crashed || info.signal === 'SIGTERM'
    if (!closed && !run?.finalized && !plannedExit) {
      record({ stage: 'exit', exitCode: info.code, signal: info.signal })
    }
    fail(new Error(`IDLE_TURN_EXIT: ${info.signal ?? info.code ?? 'unknown'}`))
  }
  const onParse = (p: { err?: unknown; error?: unknown }) =>
    record({ stage: 'parse', error: p.err ?? p.error })
  const onOverflow = (p: { size?: number }) => record({ stage: 'overflow', bytes: p.size })
  runner.on('parse_error', onParse)
  runner.on('overflow', onOverflow)
  runner.on('error', fail)
  runner.on('exit', onExit)
  try {
    run = runner.submitTurn({ ...params, onEngineFailure: record })
    // Always consume rejection, including a late rejection after completion.
    void run.submitted.catch(fail)
    // A real result finalized synchronously wins over a following exit, but
    // our own end() never manufactures success: failure is claimed first.
    if (earlyFailure) fail(earlyFailure)
    const first = await withinIdleBudget(run.summary, timeoutMs)
    if (first === TIMEOUT) {
      record({ stage: 'idle_timeout' })
      runner.interrupt('system')
      await withinIdleBudget(run.summary, killGraceMs)
      // A turn that stopped on interrupt is not proof the child stopped
      // sending: shut it down unconditionally before reporting.
      const killed = await shutdownIdleRunner(runner, killGraceMs)
      // An interrupted or late result is never treated as the compact result;
      // an exit caused by the shutdown is reported as this timeout.
      throw new IdleTurnTimeoutError(killed)
    }
    const summary = first
    if (failure) throw failure
    if (!summary) throw new Error('IDLE_TURN_NO_RESULT')
    if (summary.isError && summary.stopReason !== 'interrupted') {
      record({ stage: 'summary', code: summary.errorClass, error: summary.errorDetail })
    }
    return summary
  } catch (error) {
    if (!plannedExit) record({ stage: 'idle_failure', error })
    throw error
  } finally {
    closed = true
    runner.off('parse_error', onParse)
    runner.off('overflow', onOverflow)
    runner.off('error', fail)
    runner.off('exit', onExit)
    run?.end()
  }
}

export async function shutdownIdleRunner(runner: EngineAdapter, ms = BOX_IDLE_TURN_KILL_GRACE_MS): Promise<boolean> {
  if (typeof runner.shutdown !== 'function') return false
  const stopped = Promise.resolve().then(() => runner.shutdown()).then(() => {
    // SubprocessRunner.shutdown can return after its final drain deadline while
    // retaining the child. Resolution alone is NOT a quiescence receipt.
    if (runner.isRunning !== false) return false
    const assertStopped = (runner as EngineAdapter & { assertPromptPrivacyStopped?: () => void }).assertPromptPrivacyStopped
    assertStopped?.call(runner) // CCB checks retained proc ownership, not only isRunning.
    return true
  }).catch(() => false)
  return await withinIdleBudget(stopped, Math.max(0, ms)) === true
}

/** Internal turn adapter. The timeout identity and child-stop semantics travel
 * together, including for independently invoked idle work. */
export const boxIdleTurnDriver = Object.freeze({
  BOX_IDLE_TURN_TIMEOUT_MS,
  boxIdleTurnTimeoutMs,
  runBoxIdleTurn,
  shutdownIdleRunner,
  createIdleTurnTimeoutError: (killed: boolean) => new IdleTurnTimeoutError(killed),
  isIdleTurnTimeoutError: (err: unknown): err is IdleTurnTimeoutError => err instanceof IdleTurnTimeoutError,
})
