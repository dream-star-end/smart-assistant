import { armDispatchAdmissionWatchdog, clearDispatchAdmissionTimer, dispatchTimerKey } from '../socket/dispatchWatchdog'
import type { OfflineItem, SocketCoreCtx } from './types'

// Ordinary producer hints only delay queued work. A real bridge hold can also
// catch a frame that crossed the wire before the hint reached the browser.
type Lease = {
  socket: SocketCoreCtx['ws']
  id: number
  until: number
  timer: ReturnType<typeof setTimeout>
  paused?: OfflineItem[]
}
const leases = new WeakMap<SocketCoreCtx, Lease>()

export function yieldingToRuntime(ctx: SocketCoreCtx): boolean {
  const lease = leases.get(ctx)
  return !!lease && lease.socket === ctx.ws && lease.id === ctx.relayContainerId &&
    lease.until > Date.now()
}

function pauseAdmission(ctx: SocketCoreCtx): OfflineItem[] {
  const paused = ctx.offlineQueue.filter(item => item.state === 'awaiting_admission' &&
    ctx.dispatchAdmissionTimers.has(dispatchTimerKey(item.sessId, item.msgId)))
  for (const item of paused) clearDispatchAdmissionTimer(ctx, item.sessId, item.msgId)
  return paused
}

function finish(ctx: SocketCoreCtx, lease: Lease) {
  if (leases.get(ctx) !== lease) return
  clearTimeout(lease.timer)
  leases.delete(ctx)
  if (ctx.ws !== lease.socket || !ctx.relayReady) return
  // The bridge forwards the original frame. Do not resend it here or turn
  // relay_ready into an ACK. A real ACK/stop may already have won the race.
  for (const item of lease.paused ?? []) {
    if (item.state === 'awaiting_admission' && ctx.offlineQueue.includes(item) &&
        !ctx.dispatchAdmissionTimers.has(dispatchTimerKey(item.sessId, item.msgId))) {
      armDispatchAdmissionWatchdog(ctx, item)
    }
  }
}

export function acceptRuntimeYield(
  ctx: SocketCoreCtx, id: number | undefined, waitMs: number, ready = false, holdMs?: number,
): void {
  const old = leases.get(ctx)
  const same = old?.socket === ctx.ws && old?.id === id
  if (ready && old && !same) finish(ctx, old)
  if (!ctx.ws || !ctx.relayReady || !id || !Number.isSafeInteger(id) || id <= 0 ||
      id !== ctx.relayContainerId || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 10_000) return
  if (holdMs !== undefined && (!Number.isSafeInteger(holdMs) || holdMs < 1 || holdMs > 45_000 || !waitMs)) return
  // Only rollback (explicit zero), replacement or the original hard deadline
  // ends a hold. An old relay_ready or a second hint cannot renew it.
  if (same && old?.paused && (ready || waitMs > 0)) return
  if (!waitMs) {
    if (same && old) {
      finish(ctx, old)
      if (!ready) ctx.kickDispatchPump()
    }
    return
  }
  const now = Date.now()
  const until = holdMs !== undefined ? now + holdMs :
    same && old ? Math.min(old.until, now + waitMs) : now + waitMs
  if (old) clearTimeout(old.timer)
  const lease: Lease = {
    socket: ctx.ws, id, until,
    paused: holdMs !== undefined ? pauseAdmission(ctx) : undefined,
    timer: setTimeout(() => {
      if (leases.get(ctx) !== lease) return
      finish(ctx, lease)
      if (ctx.ws === lease.socket && ctx.relayContainerId === id) ctx.kickDispatchPump()
    }, Math.max(0, until - now)),
  }
  leases.set(ctx, lease)
}
