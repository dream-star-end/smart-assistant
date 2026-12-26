import { createLimitRegistry } from '@openclaude/kernel'
import type { CodexNotificationHost } from './codexAppServerNotifications.js'
import { asRecord } from './codexAppServerProtocol.js'

// codex-rs 0.177.3 core/src/tools/handlers/sleep.rs: a single clock.sleep
// can request up to 12h. A steer can complete it immediately. No other
// tool name, arguments, subprocess output or prose can extend liveness.
const limits = createLimitRegistry()
const sleepLimit = limits.register({
  id: 'gateway.codex.max_sleep_ms', domain: 'gateway.codex', owner: 'gateway',
  tier: 'L1_protocol', unit: 'ms', value: 12 * 60 * 60_000, onHit: 'fail_loud',
  rationale: 'Codex 0.177.3 clock.sleep single call upper bound; longer requests cannot exempt liveness checks',
})
const MAX_SLEEP_MS = limits.resolve(sleepLimit.id)

export function handleClockSleep(
  host: CodexNotificationHost,
  method: string,
  p: Record<string, unknown>,
): boolean {
  // Native waits also occur outside Persistent (e.g. Ultra). Effort controls
  // turn admission, not whether the active thread actually went to sleep.
  if (method !== 'item/started' && method !== 'item/completed') return false
  const item = asRecord(p.item)
  if (item.type !== 'sleep') return false
  const { id, durationMs } = item
  if (!host.currentTurnCompleter || !host.threadId || p.threadId !== host.threadId ||
      !host.activeTurnId || p.turnId !== host.activeTurnId || typeof id !== 'string' || !id) return true

  if (method === 'item/completed') {
    host.emit('clock_sleep', id, undefined)
    host.emitToolResult(id, '休眠已结束', false, { name: 'codex:sleep', input: item })
    return true
  }
  if (host.emittedToolUseIds.has(id) || typeof durationMs !== 'number' ||
      !Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > MAX_SLEEP_MS) return true
  const startedAt = p.startedAtMs ?? item.startedAtMs
  if (typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt <= 0) return true
  const until = Math.min(Date.now(), startedAt) + durationMs
  host.emit('clock_sleep', id, until)
  host.emitAssistantToolUse(id, 'codex:sleep', item)
  return true
}
