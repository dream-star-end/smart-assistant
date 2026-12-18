import type { PersistentLimits } from '@openclaude/protocol'
import type { SessionStreamEvent } from '../engine/engineEvents.js'
import { LogicalTurnInterruptError, type RetryLoopCancelContext } from '../sessionTurnCancel.js'

type BudgetOwner = Pick<RetryLoopCancelContext, 'session' | 'turnKey' | 'logicalTurnSignal'> & {
  host: Pick<RetryLoopCancelContext['host'], '_trackPersistence'>
}

/** One wall clock across the whole logical request, including clock.sleep and
 * retry backoff. Codex publishes cumulative per-attempt usage, not deltas.
 * Interrupt at the first crossing report, without estimating or changing billing. */
export function persistentBudget(owner: BudgetOwner, limits: PersistentLimits) {
  const { session, turnKey, logicalTurnSignal } = owner
  let disposed = false
  let spent = 0
  let attemptIndex = 0
  const stop = (limit: string) => {
    const controller = session._externalTurnAbort
    if (disposed || controller?.signal.aborted || controller?.signal !== logicalTurnSignal ||
        session._currentTurnKey !== turnKey) return
    dispose()
    const reason = `持续模式达到 ${limit}，本轮已停止。已完成的调用按实际用量结算。`
    // Same abort, partial persistence, grace and escalation path as manual Stop.
    const persist = session._persistActiveTurn
    controller?.abort(new LogicalTurnInterruptError('system', reason))
    if (persist) owner.host._trackPersistence(persist('interrupted', reason, 'SYSTEM_INTERRUPT'))
  }
  const deadline = setTimeout(() => stop(`${limits.minutes} 分钟时限`), limits.minutes * 60_000)
  function dispose() {
    disposed = true
    clearTimeout(deadline)
  }
  return {
    dispose,
    attempt(forward: (event: SessionStreamEvent) => void) {
      const epoch = ++attemptIndex
      const previous = spent
      return (event: SessionStreamEvent) => {
        if (!disposed && epoch === attemptIndex && event.kind === 'usage') {
          spent = Math.max(spent, previous + event.usage.totalTokens)
          if (spent >= limits.tokens) stop(`${limits.tokens} Token 预算`)
        }
        forward(event)
      }
    },
  }
}
