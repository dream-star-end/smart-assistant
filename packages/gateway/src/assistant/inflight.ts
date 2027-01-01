import type {
  AssistantInflightItem,
  AssistantInflightItemState,
  AssistantInflightResponse,
  InflightDelegateSurface,
} from '@openclaude/protocol'
import type { AssistantRoutesIo } from '../routes/assistant.js'
import { parseOriginWebchatSessionKey } from '../contracts/originWebchatSession.js'
import { normalizeStoredArtifacts } from './artifacts.js'
import type { CallbackItem, ConfirmationRecord } from './callbackInbox.js'

const NON_RUNNING_PHASES: Readonly<Partial<Record<AssistantInflightItemState, string>>> = {
  queued: '排队等待中',
  needs_user: '等待你的确认',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
}

const RUNNING_PHASE_RULES: ReadonlyArray<{
  readonly phase: string
  readonly pattern: RegExp
  readonly agents: ReadonlySet<string>
}> = [
  {
    phase: '核验结果中',
    pattern: /测试|test|验证|核验|check|audit|review|审|tsc|lint|回归/i,
    agents: new Set(['qa-automation-engineer', 'auditor', 'security-architect']),
  },
  {
    phase: '检索资料中',
    pattern: /检索|搜索|search|fetch|调研|文献|read|读取|查询|web|browser|网页/i,
    agents: new Set(['research-assistant', 'explorer', 'business-research-analyst']),
  },
  {
    phase: '编写实现中',
    pattern: /写|编|code|edit|implement|build|重构|修复|fix|开发|设计|页面|site/i,
    agents: new Set(['coding-assistant', 'frontend-site-builder']),
  },
  {
    phase: '数据分析中',
    pattern: /分析|计算|图表|报表|数据|bi/i,
    agents: new Set(['data-bi-analyst']),
  },
  {
    phase: '整理交付中',
    pattern: /文档|ppt|docx|报告|撰写|整理/i,
    agents: new Set(['office-assistant', 'deep-writer-knowledge']),
  },
]

export function inferWorkerPhase(
  agentId: string,
  liveHint: string,
  state: AssistantInflightItemState,
): string {
  const fixed = NON_RUNNING_PHASES[state]
  if (fixed) return fixed
  const hint = liveHint.trim()
  const matched = RUNNING_PHASE_RULES.find(r => r.pattern.test(hint) || r.agents.has(agentId))
  return matched ? matched.phase : '处理中'
}

// Extract a real goal before truncation; a worktree preamble alone can be
// longer than the entire title budget. Leave the execution contract untouched.
export function workerTitle(goal: string): string {
  const prefix = goal.slice(0,4096).trim()
  if (!/^(?:work only\b|you are working in\b|(?:working directory|worktree|cwd|工作目录|工作路径)\s*[:：])/i.test(prefix)) return prefix.slice(0,100)
  const objective = /(?:^|[\n；;。]\s*|\.\s+)(?:目标|任务|goal|task)\s*[:：]\s*([^\r\n]+)/im.exec(prefix)?.[1]
  const next = prefix.split(/\r?\n/).slice(1).find(line=>/^[\u4e00-\u9fff]/.test(line.trim()) && !/^(?:仅在|路径|目录|不得|禁止)/.test(line.trim()))
  return (objective || next || '后台任务').trim().slice(0,100)
}

export function fromSurface(row: InflightDelegateSurface): AssistantInflightItem {
  const state: AssistantInflightItemState =
    row.state === 'killed_by_cutover' ? 'failed' : row.state === 'paused_for_cutover' ? 'queued' : row.state
  const liveHint = row.liveHint.slice(0, 240)
  return {
    id: row.jobId,
    jobId: row.jobId,
    kind: 'worker',
    agentId: row.agentId,
    parentSessionId: parseOriginWebchatSessionKey(row.parentSessionKey)?.peerId,
    state,
    title: workerTitle(row.goal),
    liveHint,
    phase: inferWorkerPhase(row.agentId, liveHint, state),
    startedAt: row.updatedAt,
    updatedAt: row.updatedAt,
  }
}

function confirmationToInflightItem(c: ConfirmationRecord): AssistantInflightItem {
  return {
    id: c.confirmationId,
    kind: 'worker',
    parentSessionId: parseOriginWebchatSessionKey(c.parentSessionKey)?.peerId,
    agentId: c.routeDecision.targetAgentId || c.request.targetAgentId || 'main',
    title: String(c.request.goal || '待确认操作').slice(0, 100),
    state: 'needs_user',
    liveHint: c.reason.slice(0, 240),
    phase: '等待你的确认',
    confirmationId: c.confirmationId,
    confirmationKind: c.confirmationKind,
    needsUserReason: c.reason,
    notifyPolicy: 'immediate',
    riskAlert: c.confirmationKind !== 'budget' && (c.riskAlert || c.injectionRisk),
    startedAt: c.createdAt,
    updatedAt: c.updatedAt,
  }
}

function resolveInboxItemDetails(
  item: CallbackItem,
  current: AssistantInflightItem | undefined,
  op: ReturnType<AssistantRoutesIo['inbox']['byJob']>,
) {
  const p = item.payload
  const error = typeof p.error === 'string' && p.error.trim() ? p.error.trim() : ''
  const output = typeof p.output === 'string' && p.output.trim() ? p.output.trim() : ''
  const state: AssistantInflightItemState =
    current?.state === 'cancelled' || p.cancelled === true ? 'cancelled' : error ? 'failed' : 'completed'
  const summaryText = error || output
  const agentId = String(p.agentId ?? current?.agentId ?? op?.agentId ?? 'main')
  const riskAlert = Boolean(op?.routeDecision?.riskAlert || op?.routeDecision?.injectionRisk || p.riskAlert === true)
  const modelUsed = typeof p.modelUsed === 'string' ? p.modelUsed : current?.modelUsed
  return {
    agentId,
    state,
    summaryText,
    liveHint: summaryText.slice(0, 240),
    riskAlert,
    modelUsed,
    artifacts: normalizeStoredArtifacts(p.artifacts),
    title: workerTitle(String(p.goal ?? current?.title ?? '后台任务')),
  }
}

function inboxItemToInflightItem(
  io: AssistantRoutesIo,
  item: CallbackItem,
  current: AssistantInflightItem | undefined,
  detail = false,
): AssistantInflightItem {
  const op = io.inbox.byJob(item.jobId)
  const d = resolveInboxItemDetails(item, current, op)
  const retryableState = d.state === 'failed' || d.state === 'cancelled'
  return {
    id: item.jobId,
    jobId: item.jobId,
    kind: 'worker',
    parentSessionId: parseOriginWebchatSessionKey(item.originSessionKey)?.peerId,
    agentId: d.agentId,
    title: d.title,
    state: d.state,
    liveHint: d.liveHint,
    phase: item.payload.deliveryFailed === 1 ? '未送达对话 · 已保留'
      : item.payload.clusterDirect === true ? '岗位直报 · 站内收件箱'
      : item.payload.office && d.state === 'completed' ? '复查回报' : inferWorkerPhase(d.agentId, d.liveHint, d.state),
    notifyPolicy: item.notifyPolicy,
    unread: item.state !== 'read' && !item.readAt,
    ...(d.summaryText.length > 240 ? { hasFullResult: true } : {}),
    ...(item.payload.office === true ? { reviewReport: true } : {}),
    completedAt: item.createdAt,
    ...(d.summaryText ? { resultSummary: detail ? d.summaryText : d.liveHint } : {}),
    ...(d.artifacts.length > 0 ? { artifacts: d.artifacts } : {}),
    ...(retryableState ? { canRetry: Boolean(op?.request) && !item.payload.unknownReceipt } : {}),
    ...(d.modelUsed ? { modelUsed: d.modelUsed } : {}),
    ...(d.riskAlert ? { riskAlert: true } : {}),
    startedAt: current?.startedAt ?? op?.createdAt ?? item.createdAt,
    updatedAt: item.createdAt,
  }
}

export async function inflight(io: AssistantRoutesIo, userId: string, url: URL): Promise<AssistantInflightResponse> {
  if (url.searchParams.get('history') === '1') {
    const before = Number(url.searchParams.get('beforeId') ?? Number.MAX_SAFE_INTEGER)
    const page = io.inbox.history(userId, Number.isSafeInteger(before) && before > 0 ? before : 0)
    return {
      ok: true, health: 'ok', runningCount: 0, needsUserCount: 0,
      unreadCompletedCount: io.inbox.countUnread(userId), updatedAt: Date.now(),
      ...(page.length > 50 ? { nextBeforeId: page[49].id } : {}),
      items: page.slice(0, 50).map(item => inboxItemToInflightItem(io, item, undefined)),
    }
  }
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
    const pendingConfirmations = io.inbox.listPendingConfirmations(userId)
    for (const confirmation of pendingConfirmations) {
      rows.set(confirmation.confirmationId, confirmationToInflightItem(confirmation))
    }
    const selected = jobId ? io.inbox.callbackForJob(userId, jobId) : undefined
    const unreadItems = io.inbox.listUnreadCompleted(userId)
    const recent = io.inbox.listRecentUpdates(userId)
    unreadCompletedCount = io.inbox.countUnread(userId)
    const seen = new Set<string>()
    for (const item of [...(selected ? [selected] : []), ...unreadItems, ...recent]) {
      if (seen.has(item.jobId)) continue
      seen.add(item.jobId)
      rows.set(item.jobId, inboxItemToInflightItem(io, item, rows.get(item.jobId), item === selected))
    }
  } catch (error) {
    health = 'degraded'
    io.warn(error)
  }
  const all = [...rows.values()]
  const active = (row: AssistantInflightItem) => row.state === 'running' || row.state === 'queued'
  const items = all.filter(
    row =>
      (!jobId || row.jobId === jobId) &&
      (url.searchParams.get('includeCompleted') !== 'false' || active(row) || row.state === 'needs_user'),
  )
  return {
    ok: true,
    health,
    runningCount: all.filter(active).length,
    needsUserCount: all.filter(row => row.state === 'needs_user').length,
    unreadCompletedCount,
    items: items.sort((a, b) => b.updatedAt - a.updatedAt),
    updatedAt: Date.now(),
  }
}
