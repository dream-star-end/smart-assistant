import type { MemoryTurnPolicyDecision, memoryTurnPolicyRecords } from '@openclaude/storage'

type Records = typeof memoryTurnPolicyRecords

interface LeaseDeps {
  write?: Records['write']
  clear?: Records['clear']
  setInterval?: typeof globalThis.setInterval
  clearInterval?: typeof globalThis.clearInterval
}

export interface MemoryTurnLeaseInput {
  sessionKey: string
  decision: MemoryTurnPolicyDecision
  logicalTurnAbort: AbortController
  interrupt: () => unknown
  onRefreshFailure: (err: unknown) => void
  deps?: LeaseDeps
}

/** This lease owns a single turn, never the process or the next session. */
export async function acquireMemoryTurnLease(
  records: Records,
  args: MemoryTurnLeaseInput,
): Promise<{ stop: () => Promise<void> }> {
  const write = args.deps?.write ?? records.write
  const clear = args.deps?.clear ?? records.clear
  const setTimer = args.deps?.setInterval ?? globalThis.setInterval
  const cancelTimer = args.deps?.clearInterval ?? globalThis.clearInterval
  await write(args.sessionKey, args.decision)

  let active = true
  let pending = Promise.resolve()
  const failed = (err: unknown) => {
    if (!active) return
    active = false
    args.logicalTurnAbort.abort(Object.assign(new Error('memory turn policy refresh failed'), { cause: err }))
    try {
      args.interrupt()
    } catch {
      // Report the original storage failure, not an interrupt exception.
      args.onRefreshFailure(err)
      return
    }
    args.onRefreshFailure(err)
  }
  const renew = () => {
    if (!active) return
    // Check again when this tick reaches the front of the queue. An earlier
    // pending write may have failed, or the owner may have stopped meanwhile.
    pending = pending.then(() => {
      if (active) return write(args.sessionKey, args.decision)
    }).catch(failed)
  }
  const timer = setTimer(renew, records.refreshMs)
  timer.unref?.()
  let closing: Promise<void> | undefined
  async function close() {
    active = false
    cancelTimer(timer)
    try {
      await pending
    } finally {
      // A failed unlink must not leave a stale allow. Always try unlink even
      // if persisting the explicit deny itself failed.
      await write(args.sessionKey, { allowed: false, reason: 'clean_default' }).catch(() => undefined)
      await clear(args.sessionKey)
    }
  }
  return { stop: () => closing ??= close() }
}
