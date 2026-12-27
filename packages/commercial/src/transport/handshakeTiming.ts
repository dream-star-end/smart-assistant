import { createConnection } from 'node:net'
import { performance } from 'node:perf_hooks'
import { createLimitRegistry } from '@openclaude/kernel'

const limits = createLimitRegistry()
limits.register({
  id: 'commercial.readiness.sample_timeout_ms',
  value: 2_000, tier: 'L2_budget', unit: 'ms', owner: 'compute-pool',
  domain: 'commercial.readiness', onHit: 'fail_loud',
  rationale: 'Bound the wait for one transport latency sample when the peer is unavailable',
})
export const DEFAULT_SAMPLE_TIMEOUT_MS = limits.resolve('commercial.readiness.sample_timeout_ms')

/**
 * Single non-destructive TCP handshake RTT probe to `sshHost:sshPort` (1 network RTT).
 * Avoids cold SSH auth, forced-command `guard.py` restrictions, Python boot, and CLI startup.
 */
export function measureTcpHandshakeOnce(
  host: string,
  port: number,
  timeoutMs = DEFAULT_SAMPLE_TIMEOUT_MS,
): Promise<number | null> {
  if (!host || !Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    return Promise.resolve(null)
  }
  return new Promise<number | null>((resolve) => {
    let settled = false
    const started = performance.now()
    const socket = createConnection({ host, port })
    const finish = (value: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), Math.max(100, timeoutMs))
    timer.unref()
    socket.once('connect', () => {
      const elapsed = Math.max(1, Math.round(performance.now() - started))
      finish(elapsed)
    })
    socket.once('error', () => finish(null))
  })
}
