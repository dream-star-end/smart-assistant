import type { SocketCoreCtx } from './types'

// Keep unsent items in the normal client outbox. No second queue, no synthetic
// acknowledgement, no change to streaming/controls or the admission watchdog.
type Lease = {
  socket: SocketCoreCtx['ws']
  id: number
  until: number
  timer: ReturnType<typeof setTimeout>
}
const leases = new WeakMap<SocketCoreCtx, Lease>()

export function yieldingToRuntime(ctx: SocketCoreCtx): boolean {
  const lease = leases.get(ctx)
  return !!lease && lease.socket === ctx.ws && lease.id === ctx.relayContainerId &&
    lease.until > Date.now()
}

export function acceptRuntimeYield(
  ctx: SocketCoreCtx, id: number | undefined, waitMs: number, ready = false,
): void {
  const old = leases.get(ctx)
  if (ready && old) {
    clearTimeout(old.timer)
    leases.delete(ctx)
  }
  if (!ctx.ws || !ctx.relayReady || !id || !Number.isSafeInteger(id) || id <= 0 ||
      id !== ctx.relayContainerId || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 10_000) return
  if (!waitMs) {
    if (!ready && old?.socket === ctx.ws && old.id === id) {
      clearTimeout(old.timer)
      leases.delete(ctx)
      ctx.kickDispatchPump()
    }
    return
  }
  // Do not slide the deadline on duplicate frames, even across a repeated
  // relay_ready on the same endpoint.
  const now = Date.now()
  const until = old?.socket === ctx.ws && old.id === id
    ? Math.min(old.until, now + waitMs) : now + waitMs
  if (old) clearTimeout(old.timer)
  const lease: Lease = {
    socket: ctx.ws, id, until,
    timer: setTimeout(() => {
      if (leases.get(ctx) !== lease) return
      leases.delete(ctx)
      if (ctx.ws === lease.socket && ctx.relayContainerId === id) ctx.kickDispatchPump()
    }, Math.max(0, until - now)),
  }
  leases.set(ctx, lease)
}
