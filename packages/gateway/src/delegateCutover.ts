import type { DelegateJobSnapshot, DelegateJobStore } from './delegateJobs.js'

export {
  type BeginCutoverOptions,
  type BeginCutoverResult,
  type EndCutoverResult,
  DELEGATE_CUTOVER_FREEZE_MS,
  beginDelegateCutover,
  cutoverFreezeHolder,
  endDelegateCutover,
  resolveDelegateCutoverFreezeMs,
} from './cutover/delegateFreeze.js'

/**
 * Production idle proof: only a current-fence quiesce ACK is idle. Missing
 * runner (hydrated row), fence mismatch, or live attached writer is never
 * idle. Session turn counters are negative evidence only — missing session
 * or zero turns cannot prove quiesce.
 */
export function isDelegateRunnerIdle(
  job: DelegateJobSnapshot,
  store: Pick<DelegateJobStore, 'isRunnerIdle'>,
  sessionTurns?: { activeTurnCount: number; activeClientTurnCount: number } | null,
): boolean {
  if (!store.isRunnerIdle(job)) return false
  if (sessionTurns) {
    const turns =
      Math.max(0, sessionTurns.activeTurnCount) + Math.max(0, sessionTurns.activeClientTurnCount)
    if (turns > 0) return false
  }
  return true
}
