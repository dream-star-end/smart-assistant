import type { ClusterNode } from '@openclaude/protocol'
import { advanceSlot } from './clusterDuty.js'
import { DEFAULT_TZ_OFFSET_MINUTES, HOUR_MS } from './clusterStoreHelpers.js'

/** Use the same signed UTC offset and fallback as the store's wakesDayKey. */
export function nextLocalMidnight(nowMs: number, timezoneOffsetMinutes: number): number {
  const offset = Number.isFinite(timezoneOffsetMinutes)
    ? timezoneOffsetMinutes
    : DEFAULT_TZ_OFFSET_MINUTES
  const shift = offset * 60_000
  const day = 24 * HOUR_MS
  return (Math.floor((nowMs + shift) / day) + 1) * day - shift
}

/** Count planned wakes, not available quota. Only unclaimed slots need a reservation. */
export function reservedIntervalSlots(
  node: ClusterNode,
  nowMs: number,
  timezoneOffsetMinutes: number,
): number {
  if (node.scheduleMode !== 'interval' || node.status === 'paused' || node.nextRunAt === null)
    return 0
  const end = nextLocalMidnight(nowMs, timezoneOffsetMinutes)
  // The scheduler collapses missed slots into one wake; a retry may be off-grid.
  const first = Math.max(nowMs, node.nextRunAt)
  if (first >= end) return 0
  const following = advanceSlot(node.scheduleAnchor ?? node.nextRunAt, node.intervalHours, first)
  return 1 + Math.max(0, Math.ceil((end - following) / (node.intervalHours * HOUR_MS)))
}
