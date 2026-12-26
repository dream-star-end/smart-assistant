import {
  type EngineWait,
  IDLE_CHECK_INTERVAL_MS,
  isEngineWaitProtected,
  validWaitDeadline,
} from '../engine/engineIdleTimeouts.js'
import type { AgentSession } from '../sessionTypes.js'

// A delegate can be running in the background long after its caller has left.
// Scope the link to one live parent attempt, not just a reusable session key.
type Attempt = NonNullable<AgentSession['_persistActiveTurn']>
type Link = { child: AgentSession; traceId: string; pollUntil: number }
const children = new WeakMap<Attempt, Map<string, Link>>()

export function bindDelegateWait(
  parent: AgentSession | undefined,
  child: AgentSession,
  input: { backgroundJobId?: string; parentTraceId?: string; traceId?: string },
): (() => void) | undefined {
  const attempt = parent?._persistActiveTurn
  const { backgroundJobId: jobId, parentTraceId, traceId } = input
  if (!attempt || !jobId || !traceId || !parentTraceId || parent?._currentTurnTraceId !== parentTraceId) return
  const links = children.get(attempt) ?? new Map<string, Link>()
  const link = { child, traceId, pollUntil: 0 }
  links.set(jobId, link)
  children.set(attempt, links)
  return () => {
    if (links.get(jobId) === link) links.delete(jobId)
    if (!links.size && children.get(attempt) === links) children.delete(attempt)
  }
}

/** A signed, clamped long poll proves attachment, NOT progress. No activity
 * events or changes to the caller's idle clock. A detached job gets no hold. */
export function noteDelegatePoll(
  parent: AgentSession | undefined,
  traceId: string,
  jobId: string,
  waitMs: number,
): void {
  if (!parent?._persistActiveTurn || parent._currentTurnTraceId !== traceId) return
  const link = children.get(parent._persistActiveTurn)?.get(jobId)
  if (link) link.pollUntil = Date.now() + waitMs
}

export function readTurnWait(session: AgentSession, now = Date.now(), depth = 0): EngineWait {
  const { runner, _persistActiveTurn: attempt } = session
  const wait = {
    waitingForUserInput: runner.waitingForUserInput === true,
    restingUntil: validWaitDeadline(runner.restingUntil),
    toolWaitUntil: validWaitDeadline(runner.toolWaitUntil),
  }
  const links = attempt && children.get(attempt)
  // Never override an engine-owned stall clock (e.g. AGY bounded file tools).
  if (!links || depth >= 5 || !runner.pendingToolCalls || runner.idleWatchdogActivityAt !== undefined) return wait
  for (const { child, traceId, pollUntil } of links.values()) {
    if (pollUntil <= 0 || now - pollUntil >= IDLE_CHECK_INTERVAL_MS ||
        child._currentTurnTraceId !== traceId || !child._persistActiveTurn) continue
    const nested = readTurnWait(child, now, depth + 1)
    if (!nested.waitingForUserInput && isEngineWaitProtected(nested, now)) {
      wait.toolWaitUntil = Math.max(wait.toolWaitUntil ?? 0, pollUntil)
    }
  }
  return wait
}
