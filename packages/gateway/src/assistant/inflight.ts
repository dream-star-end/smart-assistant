import type {
  AssistantInflightItem, AssistantInflightItemState, AssistantInflightResponse, InflightDelegateSurface,
} from '@openclaude/protocol'
import type { AssistantRoutesIo } from '../routes/assistant.js'
import { parseOriginWebchatSessionKey } from '../cronOriginSession.js'

export function inferWorkerPhase(
  agentId: string,
  liveHint: string,
  state: AssistantInflightItemState,
): string {
  if (state === 'queued') return '排队等待中'
  if (state === 'needs_user') return '等待你的确认'
  if (state === 'completed') return '已完成'
  if (state === 'failed') return '执行失败'
  if (state === 'cancelled') return '已取消'

  const hint = liveHint.trim()
  if (
    /测试|test|验证|核验|check|audit|review|审|tsc|lint|回归/i.test(hint) ||
    agentId === 'qa-automation-engineer' ||
    agentId === 'auditor' ||
    agentId === 'security-architect'
  ) {
    return '核验结果中'
  }
  if (
    /检索|搜索|search|fetch|调研|文献|read|读取|查询|web|browser|网页/i.test(hint) ||
    agentId === 'research-assistant' ||
    agentId === 'explorer' ||
    agentId === 'business-research-analyst'
  ) {
    return '检索资料中'
  }
  if (
    /写|编|code|edit|implement|build|重构|修复|fix|开发|设计|页面|site/i.test(hint) ||
    agentId === 'coding-assistant' ||
    agentId === 'frontend-site-builder'
  ) {
    return '编写实现中'
  }
  if (/分析|计算|图表|报表|数据|bi/i.test(hint) || agentId === 'data-bi-analyst') {
    return '数据分析中'
  }
  if (
    /文档|ppt|docx|报告|撰写|整理/i.test(hint) ||
    agentId === 'office-assistant' ||
    agentId === 'deep-writer-knowledge'
  ) {
    return '整理交付中'
  }
  return '处理中'
}

export function fromSurface(row: InflightDelegateSurface): AssistantInflightItem {
  const state: AssistantInflightItemState =
    row.state === 'killed_by_cutover' ? 'failed' : row.state === 'paused_for_cutover' ? 'queued' : row.state
  const liveHint = row.liveHint.slice(0, 240)
  return {
    id: row.jobId, jobId: row.jobId, kind: 'worker', agentId: row.agentId,
    parentSessionId: parseOriginWebchatSessionKey(row.parentSessionKey)?.peerId,
    state,
    title: row.goal.slice(0, 100), liveHint,
    phase: inferWorkerPhase(row.agentId, liveHint, state),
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
    for (const row of surface.items) {
      rows.set(row.id, {
        ...row,
        phase: row.phase ?? inferWorkerPhase(row.agentId, row.liveHint, row.state),
      })
    }
  } catch (error) {
    health = 'degraded'
    io.warn(error)
  }
  try {
    const unreadItems = io.inbox.listUnreadCompleted(userId)
    const recent = io.inbox.listRecentItems(userId)
    unreadCompletedCount = io.inbox.countUnread(userId)
    const mergedInbox = [...unreadItems, ...recent]
    const seen = new Set<string>()
    for (const item of mergedInbox) {
      if (seen.has(item.jobId)) continue
      seen.add(item.jobId)
      const current = rows.get(item.jobId)
      const op = io.inbox.byJob(item.jobId)
      const p = item.payload
      const error = typeof p.error === 'string' && p.error.trim()
      const output = typeof p.output === 'string' && p.output.trim()
      const agentId = String(p.agentId ?? current?.agentId ?? op?.agentId ?? 'main')
      const state: AssistantInflightItemState =
        current?.state === 'cancelled' || p.cancelled === true ? 'cancelled' : error ? 'failed' : 'completed'
      const summaryText = String(error || output || '').trim()
      const liveHint = summaryText.slice(0, 240)
      const riskAlert = Boolean(op?.routeDecision?.riskAlert || op?.routeDecision?.injectionRisk || p.riskAlert === true)
      rows.set(item.jobId, {
        id: item.jobId, jobId: item.jobId, kind: 'worker',
        parentSessionId: parseOriginWebchatSessionKey(item.originSessionKey)?.peerId,
        agentId,
        title: String(p.goal ?? current?.title ?? '后台任务').slice(0, 100),
        state,
        liveHint,
        phase: inferWorkerPhase(agentId, liveHint, state),
        notifyPolicy: item.notifyPolicy,
        unread: item.state !== 'read',
        completedAt: item.createdAt,
        ...(summaryText ? { resultSummary: liveHint } : {}),
        ...(riskAlert ? { riskAlert: true } : {}),
        startedAt: current?.startedAt ?? op?.createdAt ?? item.createdAt,
        updatedAt: item.createdAt,
      })
    }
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
