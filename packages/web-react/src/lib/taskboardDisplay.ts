import { classifyRecordedRunCost, RECORDED_COST_LABELS, formatRecordedCostTotal } from '@openclaude/protocol/runCost'
import { ApiError, apiErrorMessage } from './api'
import {
  type TicketStatus,
  TICKET_STATUS_LABEL,
  type TicketPriority,
  DELEGATE_IDLE_TIMEOUT_MAX_SEC,
  type RunTrigger,
  type RunStatus,
  RUN_SKIP_REASONS,
  type RunSkipReason,
  type Ticket,
  type PipelineStage,
  type TicketRun,
  type TicketComment,
  type TicketActivity,
  type BoardColumn,
  type TicketListQuery,
  type TaskboardUsage,
  type TimelineItem,
  type CostSlice,
  type CostTotals,
  type TicketType,
} from './taskboardModel'

// ── 错误码映射 ─────────────────────────────────────────────────────────────

function extractBodyCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined
  const rec = body as Record<string, unknown>
  if (typeof rec.code === 'string') return rec.code
  const err = rec.error
  if (err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code
  }
  return undefined
}

export function boardErrorCode(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) return undefined
  return err.code ?? extractBodyCode(err.body)
}

export function isVersionConflict(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false
  const code = boardErrorCode(err)
  // /move 的 409 还可能是 running_run_active，有明确 code 时只认 version_conflict。
  if (code) return code === 'version_conflict'
  return err.status === 409
}

export function isLeaseHeld(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false
  return err.status === 423 || boardErrorCode(err) === 'lease_held'
}

export function isForbidden(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false
  return err.status === 403 || boardErrorCode(err) === 'forbidden'
}

export function isConcurrencyFull(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false
  return err.status === 429 || boardErrorCode(err) === 'concurrency_full'
}

/** gateway `/move` 信封 `{ error, code, detail? }` 的 detail。 */
export function boardErrorDetail(err: unknown): Record<string, unknown> | undefined {
  if (!(err instanceof ApiError) || !err.body || typeof err.body !== 'object') return undefined
  const rec = err.body as Record<string, unknown>
  if (rec.detail && typeof rec.detail === 'object' && !Array.isArray(rec.detail)) {
    return rec.detail as Record<string, unknown>
  }
  return undefined
}

export function boardErrorWhy(err: unknown): string | undefined {
  const detail = boardErrorDetail(err)
  if (typeof detail?.why === 'string' && detail.why.trim()) return detail.why
  if (err instanceof ApiError && err.message.trim()) return err.message
  return undefined
}

const VALIDATION_ZH: Array<{ test: (msg: string) => boolean; zh: string }> = [
  {
    test: (m) => /project key already exists|duplicate.*project.*key|tb_project\.key/i.test(m),
    zh: '该项目标识已被占用，请在「高级设置」中更换标识后重试',
  },
  {
    test: (m) => /invalid project key/i.test(m),
    zh: '项目标识须为 2–12 位大写英文字母或数字，且以字母开头',
  },
  { test: (m) => /key and name are required/i.test(m), zh: '请填写项目名称和标识' },
  { test: (m) => /projectId and name are required/i.test(m), zh: '请填写流水线名称' },
  { test: (m) => /projectId is required/i.test(m), zh: '请先选择项目' },
  { test: (m) => /name and kind are required/i.test(m), zh: '请填写阶段名称和类型' },
  { test: (m) => /agentId is required for ai stages/i.test(m), zh: 'AI 阶段必须绑定 agent' },
  {
    test: (m) => /promptTemplate is required for ai stages/i.test(m),
    zh: 'AI 阶段必须填写提示词模板',
  },
  {
    test: (m) => /hidden-reviewer cannot be bound/i.test(m),
    zh: '不能把阶段绑定到隐藏 agent',
  },
  {
    test: (m) => /human stages cannot enable patrol/i.test(m),
    zh: '人工阶段不能开启巡检',
  },
  {
    test: (m) => /timeoutSec must be/i.test(m),
    zh: `无活动超时不能超过 ${DELEGATE_IDLE_TIMEOUT_MAX_SEC} 秒（45 分钟）`,
  },
  { test: (m) => /invalid kind/i.test(m), zh: '阶段类型只能是 AI、人工或闸门' },
  {
    test: (m) => /model not available/i.test(m),
    zh: '该模型当前不可用，请换一个或留空用 agent 默认',
  },
  { test: (m) => /model catalog unavailable/i.test(m), zh: '模型目录暂时不可用，稍后再改模型覆盖' },
  { test: (m) => /invalid ticketType/i.test(m), zh: '单据类型无效' },
  { test: (m) => /cannot delete builtin template/i.test(m), zh: '内置模板不能删除' },
  {
    test: (m) => /pipeline has no stages to snapshot/i.test(m),
    zh: '这条流水线还没有阶段，无法存为模板',
  },
  {
    test: (m) => /slug must not start with builtin/i.test(m),
    zh: '自定义模板标识不能以 builtin 开头',
  },
  { test: (m) => /template slug .+ already exists/i.test(m), zh: '该模板标识已被占用' },
]

function rawErrorText(err: unknown): string {
  if (err instanceof ApiError) return err.message
  if (err instanceof Error) return err.message
  return ''
}

/**
 * 把 409 / 423 / 403 / 429 / 常见校验英文收成可读中文；其余走 `apiErrorMessage`。
 * 上层 toast 只吃这一处，不要自己再翻一遍 status。
 */
export function taskboardErrorMessage(err: unknown, fallback: string): string {
  const raw = rawErrorText(err)
  for (const row of VALIDATION_ZH) {
    if (row.test(raw)) return row.zh
  }
  if (isVersionConflict(err)) return '单据已被其他人更新，已刷新最新内容'
  if (isLeaseHeld(err)) return '该单据正在执行中，请稍后再试'
  if (isForbidden(err)) return '当前身份无权执行此操作'
  if (isConcurrencyFull(err)) return '巡检并发已满，请稍后再试'
  return apiErrorMessage(err, fallback)
}

// ── 展示辅助 ───────────────────────────────────────────────────────────────

export type TicketTypeTone = 'danger' | 'info' | 'accent' | 'neutral'

export const TICKET_TYPE_TONE: Record<TicketType, TicketTypeTone> = {
  bug: 'danger',
  feature: 'info',
  spike: 'accent',
  chore: 'neutral',
}

export const TICKET_PRIORITY_TONE: Record<TicketPriority, TicketTypeTone | 'warning'> = {
  P0: 'danger',
  P1: 'warning',
  P2: 'info',
  P3: 'neutral',
}

export function assigneeLabel(assignee: string | null): string | null {
  if (!assignee) return null
  if (assignee.startsWith('agent:')) return assignee.slice('agent:'.length)
  if (assignee.startsWith('user:')) return assignee.slice('user:'.length)
  return assignee
}

export function latestRunHint(
  status: TicketStatus,
  latestRunStatus?: RunStatus | null,
): 'running' | 'failed' | null {
  if (latestRunStatus === 'running' || status === 'running') return 'running'
  if (latestRunStatus === 'failed' || latestRunStatus === 'timeout') return 'failed'
  return null
}

export const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  queued: '排队中',
  running: '执行中',
  succeeded: '成功',
  failed: '失败',
  timeout: '超时',
  skipped: '已跳过',
}

export const RUN_TRIGGER_LABEL: Record<RunTrigger, string> = {
  patrol: '定时巡检',
  manual: '手动巡检',
  transition: '状态转移',
  webhook: '外部触发',
  retry: '重试',
}

export const RUN_SKIP_REASON_LABEL: Record<RunSkipReason, string> = {
  blocked_by_dependency: '被依赖单据挡住',
  daily_quota: '已达每日巡检上限',
  outside_window: '当前处于静默时段',
  lease_held: '该单据正在执行中',
  entry_condition: '未满足进入条件',
  concurrency_full: '巡检并发已满',
  budget_exhausted: '今日成本预算已用尽',
  circuit_open: '连续失败已熔断',
  loop_guard: '同阶段循环次数过多',
  patrol_disabled: '巡检已暂停',
  idle_backoff: '空转降频中',
  ticket_closed: '派活前单据已关闭或受阻',
}

const ACTIVITY_ACTION_LABEL: Record<string, string> = {
  ticket_created: '创建了单据',
  ticket_approved: '批准了开工',
  status_changed: '变更了状态',
  stage_advanced: '推进了阶段',
  field_updated: '更新了字段',
  relation_added: '添加了关联',
  close_audit: '记录了关单审计',
  block_audit: '记录了受阻审计',
  cancel_audit: '记录了取消审计',
}

/** 网页对话 sessionKey：`agent:<agentId>:webchat:dm:<peerId>`，peerId = 侧栏 Session.id。 */
const WEBCHAT_SESSION_KEY = /^agent:[^:]+:webchat:dm:([A-Za-z0-9_-]{8,50})$/
const CLIENT_SESSION_ID = /^[A-Za-z0-9_-]{8,50}$/

/**
 * 从单据 `originSessionKey` 抽出侧栏可用的 Session.id。
 * 抽不出（巡检 key、带冒号的裸 key、非法形状）一律返回 null，调用方不得把原 key 当 id。
 */
export function sessionIdFromOriginKey(originSessionKey: string | null | undefined): string | null {
  if (!originSessionKey) return null
  const web = WEBCHAT_SESSION_KEY.exec(originSessionKey)
  if (web) return web[1]
  if (!originSessionKey.includes(':') && CLIENT_SESSION_ID.test(originSessionKey)) {
    return originSessionKey
  }
  return null
}

/**
 * 在侧栏会话列表里按 id 对账。映射不到就返回 null，禁止硬推 `/s/agent:…`。
 */
export function resolveOriginSessionId(
  originSessionKey: string | null | undefined,
  sessionIds: readonly string[],
): string | null {
  const id = sessionIdFromOriginKey(originSessionKey)
  if (!id || id.includes(':')) return null
  return sessionIds.includes(id) ? id : null
}

export function sortTimelineDesc(items: TimelineItem[]): TimelineItem[] {
  return [...items].sort((a, b) => b.createdAt - a.createdAt || b.kind.localeCompare(a.kind))
}

/** 讨论/系统活动默认按时间正序（旧→新），同刻按 kind 稳定排序。 */
export function sortTimelineAsc(items: TimelineItem[]): TimelineItem[] {
  return [...items].sort((a, b) => a.createdAt - b.createdAt || a.kind.localeCompare(b.kind))
}

export const LONG_COMMENT_CHARS = 280
export const LONG_COMMENT_LINES = 6

export function isLongComment(body: string): boolean {
  if (body.length > LONG_COMMENT_CHARS) return true
  return body.split('\n').length > LONG_COMMENT_LINES
}

export type DiscussionItem = Extract<TimelineItem, { kind: 'comment' }>
export type SystemTimelineItem = Exclude<TimelineItem, { kind: 'comment' }>

export function partitionTimeline(items: TimelineItem[]): {
  discussion: DiscussionItem[]
  system: SystemTimelineItem[]
} {
  const discussion: DiscussionItem[] = []
  const system: SystemTimelineItem[] = []
  for (const item of sortTimelineAsc(items)) {
    if (item.kind === 'comment') discussion.push(item)
    else system.push(item)
  }
  return { discussion, system }
}

export function mergeTimelineSources(input: {
  activities?: TicketActivity[]
  runs?: TicketRun[]
  comments?: TicketComment[]
}): TimelineItem[] {
  const items: TimelineItem[] = [
    ...(input.activities ?? []).map((activity) => ({
      kind: 'activity' as const,
      createdAt: activity.createdAt,
      activity,
    })),
    ...(input.runs ?? []).map((run) => ({ kind: 'run' as const, createdAt: run.createdAt, run })),
    ...(input.comments ?? []).map((comment) => ({
      kind: 'comment' as const,
      createdAt: comment.createdAt,
      comment,
    })),
  ]
  return sortTimelineAsc(items)
}

export function formatDurationMs(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return `${Math.round(ms)} 毫秒`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  if (min < 60) return rem ? `${min} 分 ${rem} 秒` : `${min} 分`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin ? `${hr} 小时 ${remMin} 分` : `${hr} 小时`
}

export function formatRunCostUsd(cost: number | null | undefined): string | null {
  if (cost == null || !Number.isFinite(cost)) return null
  return `$${cost.toFixed(4)}`
}

/** 千分位，固定英文逗号，避免测试/界面随运行环境 locale 抖动。 */
export function formatCount(n: number): string {
  const sign = n < 0 ? '-' : ''
  const abs = Math.round(Math.abs(n))
  return sign + String(abs).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function formatTokenUsage(tokensIn: number, tokensOut: number): string {
  const total = tokensIn + tokensOut
  return `${formatCount(total)} token（入 ${formatCount(tokensIn)} / 出 ${formatCount(tokensOut)}）`
}

/** partial 覆盖时钉死的提示原文。 */
export function formatUnpricedNote(unpriced: CostSlice): string {
  const tokens = unpriced.tokensIn + unpriced.tokensOut
  return `另有 ${formatCount(unpriced.runCount)} 次共 ${formatCount(tokens)} token 无单价，未计入`
}

/** unpriced_only 覆盖时钉死的提示原文。绝不能写成 $0。 */
export const UNPRICED_ONLY_COPY = '本区间全部无单价，仅有 token 数据'

/**
 * 美元行文案。永远不要在 unpriced_only 下返回 $0。
 * full 直接给金额；partial 金额后附缺单价说明；none 返回 null。
 */
export function formatCostMoneyLine(totals: CostTotals): string | null {
  // Old servers called unknown-only aggregates "full". Counts, not that label,
  // tell us whether the sum contains an actual recorded amount (including zero).
  if (totals.priced.runCount === 0) {
    if (totals.unpriced.runCount > 0) return `${UNPRICED_ONLY_COPY}${totals.unknownRunCount > 0 ? `；${formatCount(totals.unknownRunCount)} 次费用未记录` : ''}`
    return totals.runCount > 0 ? '参考费用未记录（不代表免费）' : null
  }
  const amount = formatRecordedCostTotal(totals.costUsd, totals.amounts)
  const notes: string[] = []
  if (totals.unpriced.runCount > 0) notes.push(formatUnpricedNote(totals.unpriced))
  if (totals.unknownRunCount > 0) notes.push(`${formatCount(totals.unknownRunCount)} 次费用未记录`)
  return notes.length ? `${amount}（${notes.join('；')}）` : amount
}

export function formatUsageReferenceCost(usage: TaskboardUsage): string | null {
  if (usage.referenceCostsToday) return formatCostMoneyLine(usage.referenceCostsToday)
  const unpriced = usage.unpricedRunsToday ?? 0
  if (unpriced > 0) {
    const note = `${formatCount(unpriced)} 次有用量但无金额`
    if (usage.costTodayUsd === 0) return `参考费用未计价（${note}，不代表免费）`
    return `${formatRecordedCostTotal(usage.costTodayUsd)}；${note}，未计入`
  }
  return formatRecordedCostTotal(usage.costTodayUsd)
}

export function emptyCostSlice(): CostSlice {
  return { runCount: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 }
}

/** 列表默认只看在途，终态要显式筛选。 */
export const ACTIVE_LIST_STATUSES = 'backlog,ready,running,waiting_human,blocked'

export const LAST_PROJECT_STORAGE_KEY = 'oc-taskboard.lastProjectId'

/** 冒烟/E2E 项目不当默认落点。 */
export const SMOKE_PROJECT_KEYS = new Set(['E2E'])

export function readLastProjectId(): string | null {
  try {
    return localStorage.getItem(LAST_PROJECT_STORAGE_KEY)
  } catch {
    return null
  }
}

export function writeLastProjectId(id: string): void {
  try {
    localStorage.setItem(LAST_PROJECT_STORAGE_KEY, id)
  } catch {
    /* private mode / 无 storage */
  }
}

export function pickInitialProject<
  T extends { id: string; key: string; archivedAt: number | null },
>(projects: T[], rememberedId: string | null): T | undefined {
  const live = projects.filter((p) => !p.archivedAt)
  if (rememberedId) {
    const hit = live.find((p) => p.id === rememberedId)
    if (hit) return hit
  }
  return live.find((p) => !SMOKE_PROJECT_KEYS.has(p.key)) ?? live[0]
}

/** 看板阶段列里的在办状态。积压/待确认/终态走自己的桶。 */
export function isStageColumnStatus(status: string): boolean {
  return (
    status !== 'backlog' && status !== 'waiting_human' && status !== 'done' && status !== 'canceled'
  )
}

export function stageColumnTickets<T extends { status: string }>(tickets: T[] | null | undefined): T[] {
  return (tickets ?? []).filter((t) => isStageColumnStatus(t.status))
}

/** inbox 与阶段列里的 waiting_human 并集，避免旧 API 只停在 AI 列时人找不到。 */
export function collectInboxTickets<T extends { id: string; status: string }>(board: {
  inbox?: T[] | null
  columns?: Array<{ tickets?: T[] | null } | null | undefined> | null
}): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  const push = (ticket: T) => {
    if (ticket.status !== 'waiting_human' || seen.has(ticket.id)) return
    seen.add(ticket.id)
    out.push(ticket)
  }
  for (const ticket of board.inbox ?? []) push(ticket)
  for (const col of board.columns ?? []) {
    for (const ticket of col?.tickets ?? []) push(ticket)
  }
  return out
}

export function emptyCostTotals(): CostTotals {
  return {
    runCount: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    priced: emptyCostSlice(),
    unpriced: emptyCostSlice(),
    unknownRunCount: 0,
    coverage: 'none',
  }
}

export function skipReasonLabel(reason: string | null | undefined): string | null {
  if (!reason) return null
  if ((RUN_SKIP_REASONS as readonly string[]).includes(reason)) {
    return RUN_SKIP_REASON_LABEL[reason as RunSkipReason]
  }
  return reason
}

export function activityActionLabel(action: string): string {
  return ACTIVITY_ACTION_LABEL[action] ?? action
}

function formatTicketStatusOrRaw(value: string | undefined): string {
  if (!value) return '空'
  return TICKET_STATUS_LABEL[value as TicketStatus] ?? value
}

function parseAuditPayload(
  raw: string | null | undefined,
): { from?: string; to?: string; reason?: string } | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    const from = typeof rec.from === 'string' && rec.from.trim() ? rec.from.trim() : undefined
    const to = typeof rec.to === 'string' && rec.to.trim() ? rec.to.trim() : undefined
    const reason =
      typeof rec.reason === 'string' && rec.reason.trim() ? rec.reason.trim() : undefined
    if (!from && !to && !reason) return null
    return { from, to, reason }
  } catch {
    return null
  }
}

export function formatActivityLine(activity: TicketActivity): string {
  const who = assigneeLabel(activity.actorId) ?? activity.actor
  const verb = activityActionLabel(activity.action)
  if (activity.field === 'audit') {
    const parsed = parseAuditPayload(activity.toValue)
    if (parsed) {
      const fromLabel = formatTicketStatusOrRaw(parsed.from)
      const toLabel = formatTicketStatusOrRaw(parsed.to)
      return `${who} ${verb}：${fromLabel} → ${toLabel}${parsed.reason ? `（理由：${parsed.reason}）` : ''}`
    }
    return `${who} ${verb}`
  }
  if (activity.field && (activity.fromValue || activity.toValue)) {
    const from =
      activity.field === 'status' && activity.fromValue
        ? (TICKET_STATUS_LABEL[activity.fromValue as TicketStatus] ?? activity.fromValue)
        : (activity.fromValue ?? '空')
    const to =
      activity.field === 'status' && activity.toValue
        ? (TICKET_STATUS_LABEL[activity.toValue as TicketStatus] ?? activity.toValue)
        : (activity.toValue ?? '空')
    return `${who} ${verb}：${from} → ${to}`
  }
  return `${who} ${verb}`
}

export function groupTicketsByStage(tickets: Ticket[], stages: PipelineStage[]): BoardColumn[] {
  const sorted = [...stages].sort((a, b) => a.ordinal - b.ordinal)
  return sorted.map((stage) => ({
    stage,
    tickets: tickets.filter((t) => t.stageId === stage.id),
  }))
}

export function filterTickets(tickets: Ticket[], query: TicketListQuery): Ticket[] {
  return tickets.filter((t) => {
    if (query.projectId && t.projectId !== query.projectId) return false
    if (query.status) {
      const set = new Set(
        query.status
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      if (set.size && !set.has(t.status)) return false
    }
    if (query.type) {
      const set = new Set(
        query.type
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      if (set.size && !set.has(t.type)) return false
    }
    if (query.priority && t.priority !== query.priority) return false
    if (query.assignee && t.assignee !== query.assignee) return false
    if (query.stageId && t.stageId !== query.stageId) return false
    if (query.label && !t.labels.includes(query.label)) return false
    if (query.q) {
      const q = query.q.toLowerCase()
      const hay = `${t.title} ${t.identifier} ${t.body}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

export function formatRunReferenceCost(run: Pick<TicketRun, 'tokensIn' | 'tokensOut' | 'costUsd' | 'costImprecise'>): string {
  const kind = classifyRecordedRunCost(run.tokensIn, run.tokensOut, run.costUsd, run.costImprecise)
  if (kind === 'unpriced' || kind === 'unknown') return RECORDED_COST_LABELS[kind]
  return `参考费用 ${formatRunCostUsd(run.costUsd)}（${RECORDED_COST_LABELS[kind]}）`
}
