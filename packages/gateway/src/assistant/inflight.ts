import type {
  AssistantInflightItem, AssistantInflightResponse, InflightDelegateSurface,
} from '@openclaude/protocol'
import type { AssistantRoutesIo } from '../routes/assistant.js'
import { parseOriginWebchatSessionKey } from '../cronOriginSession.js'

export function fromSurface(row: InflightDelegateSurface): AssistantInflightItem {
  return {
    id: row.jobId, jobId: row.jobId, kind: 'worker', agentId: row.agentId,
    parentSessionId: parseOriginWebchatSessionKey(row.parentSessionKey)?.peerId,
    state: row.state === 'killed_by_cutover' ? 'failed' : row.state === 'paused_for_cutover' ? 'queued' : row.state,
    title: row.goal.slice(0, 100), liveHint: row.liveHint.slice(0, 240),
    startedAt: row.updatedAt, updatedAt: row.updatedAt,
  }
}

export async function inflight(io: AssistantRoutesIo, userId: string, url: URL): Promise<AssistantInflightResponse> {
  const rows = new Map<string, AssistantInflightItem>()
  let health: AssistantInflightResponse['health'] = 'ok'
  let unreadCompletedCount = 0
  const jobId = url.searchParams.get('jobId')
  try {
    const surface = await io.workers(userId)
    if (surface.degraded) health = 'degraded'
    for (const row of surface.items) rows.set(row.id, row)
  } catch (error) {
    health = 'degraded'
    io.warn(error)
  }
  try {
    const recent = io.inbox.listRecentItems(userId)
    unreadCompletedCount = io.inbox.countUnread(userId)
    const seen = new Set<string>()
    for (const item of recent) {
      if (seen.has(item.jobId)) continue
      seen.add(item.jobId)
      const current = rows.get(item.jobId)
      const p = item.payload
      const error = typeof p.error === 'string' && p.error
      rows.set(item.jobId, {
        id: item.jobId, jobId: item.jobId, kind: 'worker',
        parentSessionId: parseOriginWebchatSessionKey(item.originSessionKey)?.peerId,
        agentId: String(p.agentId ?? current?.agentId ?? 'main'),
        title: String(p.goal ?? current?.title ?? '后台任务').slice(0, 100),
        state: current?.state === 'cancelled' ? 'cancelled' : error ? 'failed' : 'completed',
        liveHint: String(error || p.output || '').slice(0, 240), notifyPolicy: item.notifyPolicy,
        startedAt: current?.startedAt ?? item.createdAt, updatedAt: item.createdAt,
      })
    }
    if (url.searchParams.get('includeCompleted') !== 'false')
      io.delivery?.acknowledgeQuiet(recent.filter(item => !jobId || item.jobId === jobId))
  } catch (error) {
    health = 'degraded'
    io.warn(error)
  }
  const all = [...rows.values()]
  const active = (row: AssistantInflightItem) => row.state === 'running' || row.state === 'queued'
  const items = all.filter(row => (!jobId || row.jobId === jobId) &&
    (url.searchParams.get('includeCompleted') !== 'false' || active(row) || row.state === 'needs_user'))
  return {
    ok: true, health, runningCount: all.filter(active).length,
    needsUserCount: all.filter(row => row.state === 'needs_user').length, unreadCompletedCount,
    items: items.sort((a,b) => b.updatedAt - a.updatedAt), updatedAt: Date.now(),
  }
}
