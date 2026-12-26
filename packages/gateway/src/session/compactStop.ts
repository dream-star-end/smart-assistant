import type { SessionDispatchContext } from './types.js'
import { preStartStopKey } from './sessionUtils.js'

// A waiting turn cannot borrow the active /compact's AbortController. Wake
// only the matching subscriber; the fence / durable row remains authoritative.
interface Subscriber {
  owner: object
  stopKey?: string
  dispatch?: SessionDispatchContext
  stop(): void
  controller: AbortController
}
const waiting = new Set<Subscriber>()

export function watchCompactStop(
  owner: { consumePreStartStop?(peerId: string, clientMessageId: string): boolean },
  peerId: string,
  clientMessageId?: string,
  dispatch?: SessionDispatchContext,
  lease?: AbortSignal,
) {
  const controller = new AbortController()
  const stopKey = clientMessageId ? preStartStopKey(peerId, clientMessageId) : undefined
  let stoppedClient: string | undefined
  const stop = () => {
    if (clientMessageId && owner.consumePreStartStop?.(peerId, clientMessageId)) {
      stoppedClient = clientMessageId
      controller.abort()
    }
  }
  const entry = { owner, stopKey, dispatch, controller, stop }
  stop()
  waiting.add(entry)
  return {
    get stoppedClient() { return stoppedClient },
    signal: lease ? AbortSignal.any([controller.signal, lease]) : controller.signal,
    dispose() { waiting.delete(entry) },
  }
}

export function wakeCompactStop(owner: object, peerId: string, clientMessageId: string): void {
  const key = preStartStopKey(peerId, clientMessageId)
  for (const entry of waiting) {
    if (entry.owner === owner && entry.stopKey === key) entry.stop()
  }
}

export function wakeCompactRejection(target: SessionDispatchContext): void {
  for (const { dispatch, controller } of waiting) {
    if (dispatch && dispatch.userId === target.userId && dispatch.sessionId === target.sessionId &&
        dispatch.clientMessageId === target.clientMessageId && dispatch.dispatchId === target.dispatchId &&
        dispatch.attemptNo === target.attemptNo) controller.abort()
  }
}
