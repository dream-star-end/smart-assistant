import type { ClusterNode, PatchClusterNodeRequest } from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import { HOUR_MS, resolvePatchNodeValues } from './clusterStoreHelpers.js'

/** Advance by whole periods, never relative to completion or transport latency. */
export function advanceSlot(anchor: number, hours: number, now: number): number {
  const period = hours * HOUR_MS
  return anchor + Math.max(0, Math.floor((now - anchor) / period) + 1) * period
}

export function resolveDutyPatch(node: ClusterNode, patch: PatchClusterNodeRequest, now: number, group: boolean) {
  if (patch.archived !== undefined) {
    if (typeof patch.archived !== 'boolean' || node.isHub ||
        Object.entries(patch).some(([key, v]) => key !== 'archived' && v !== undefined)) {
      throw new AssistantError(400, 'INVALID_ARCHIVE')
    }
    if (node.activeJobId || node.status === 'running') throw new AssistantError(409, 'CLUSTER_NODE_BUSY')
    if (!patch.archived && node.pauseSource !== 'archive') throw new AssistantError(409, 'CLUSTER_NOT_ARCHIVED')
    // Keep the original identity, graph, history and quota. Never auto-start a restored job.
    return { ...resolvePatchNodeValues(node, { paused: true }, now),
      pauseSource: patch.archived ? 'archive' : null, scheduleAnchor: node.scheduleAnchor ?? node.nextRunAt }
  }
  if (node.pauseSource === 'archive') throw new AssistantError(409, 'CLUSTER_NODE_ARCHIVED')
  const next = resolvePatchNodeValues(node, patch, now)
  const pauseSource = patch.paused === undefined ? node.pauseSource ?? null : group && patch.paused ? 'group' : null
  const reset = next.scheduleMode !== node.scheduleMode || next.intervalHours !== node.intervalHours
  const anchor = patch.scheduleAnchor === undefined
    ? reset ? null : node.scheduleAnchor ?? node.nextRunAt
    : patch.scheduleAnchor
  const scheduled = next.scheduleMode === 'interval'
  const scheduleAnchor = scheduled ? anchor ?? now + next.intervalHours * HOUR_MS : null
  const nextRunAt = scheduleAnchor === null || next.status === 'paused' ? null
    : reset || patch.scheduleAnchor !== undefined || !node.nextRunAt
      ? advanceSlot(scheduleAnchor, next.intervalHours, now) : node.nextRunAt
  return { ...next, pauseSource, scheduleAnchor, nextRunAt }
}
