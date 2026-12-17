/** 与 gateway taskboard/domain.ts 同步的 DTO 和枚举，时间戳为 epoch 毫秒。 */
import type { RecordedCostAmounts } from '@openclaude/protocol/runCost'

// ── 与 domain.ts 锁步的枚举 / 标签 ─────────────────────────────────────────

import type { TicketType } from './taskboardFeature'
export { TICKET_TYPES, type TicketType, syncTicketApprovalFromTicket } from './taskboardFeature'

export const TICKET_TYPE_LABEL: Record<TicketType, string> = {
  bug: '问题单',
  feature: '需求单',
  spike: '调研单',
  chore: '杂务单',
}

export const TICKET_STATUSES = [
  'backlog',
  'ready',
  'running',
  'waiting_human',
  'blocked',
  'done',
  'canceled',
] as const
export type TicketStatus = (typeof TICKET_STATUSES)[number]

/**
 * 状态的唯一权威文案。列头 / 卡片徽章 / 列表 / 新建表单 / 空态都从这里取：
 * 审计 T-08 之前 `backlog` 在列头叫「积压」、徽章叫「待立项」，`waiting_human` 列头叫「待确认」、
 * 徽章叫「等我确认」，同一状态两套叫法。统一取列头那套 —— 「积压」更贴合「AI 不碰」的语义，
 * 「待确认」与「通过 / 打回」这对动作同轴。
 */
export const TICKET_STATUS_LABEL: Record<TicketStatus, string> = {
  backlog: '积压',
  ready: '待执行',
  running: '执行中',
  waiting_human: '待确认',
  blocked: '受阻',
  done: '已完成',
  canceled: '已取消',
}

export const TERMINAL_STATUSES: ReadonlySet<TicketStatus> = new Set<TicketStatus>([
  'done',
  'canceled',
])

export type Actor = 'human' | 'agent' | 'system'

export const TICKET_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const
export type TicketPriority = (typeof TICKET_PRIORITIES)[number]

export const TICKET_SEVERITIES = ['critical', 'major', 'minor', 'trivial'] as const
export type TicketSeverity = (typeof TICKET_SEVERITIES)[number]

export const TICKET_SOURCES = ['chat', 'manual', 'webhook', 'cron', 'patrol'] as const
export type TicketSource = (typeof TICKET_SOURCES)[number]

export const STAGE_KINDS = ['ai', 'human', 'gate'] as const
export type StageKind = (typeof STAGE_KINDS)[number]

export const STAGE_KIND_LABEL: Record<StageKind, string> = {
  ai: 'AI 阶段',
  human: '人工阶段',
  gate: '闸门',
}

export const ON_SUCCESS_ACTIONS = ['advance', 'wait_human', 'stay'] as const
export type OnSuccessAction = (typeof ON_SUCCESS_ACTIONS)[number]

export const ON_SUCCESS_LABEL: Record<OnSuccessAction, string> = {
  advance: '进入下一站',
  wait_human: '转待我确认',
  stay: '留在本站',
}

export const ON_FAILURE_ACTIONS = ['block', 'retry', 'wait_human'] as const
export type OnFailureAction = (typeof ON_FAILURE_ACTIONS)[number]

export const ON_FAILURE_LABEL: Record<OnFailureAction, string> = {
  block: '标记受阻',
  retry: '重试',
  wait_human: '转待我确认',
}

export const STAGE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type StageEffort = (typeof STAGE_EFFORTS)[number]

export const STAGE_EFFORT_LABEL: Record<StageEffort, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
}

/** 与 gateway `DELEGATE_IDLE_TIMEOUT_MAX_SEC` / stage 校验锁步。 */
export const DELEGATE_IDLE_TIMEOUT_MAX_SEC = 45 * 60

/** 与 gateway `PROJECT_KEY_RE` 锁步：2–12 位大写字母或数字，且以字母开头。 */
export const PROJECT_KEY_RE = /^[A-Z][A-Z0-9]{1,11}$/

export const RUN_TRIGGERS = ['patrol', 'manual', 'transition', 'webhook', 'retry'] as const
export type RunTrigger = (typeof RUN_TRIGGERS)[number]

export const RUN_STATUSES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'timeout',
  'skipped',
] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

export const RUN_SKIP_REASONS = [
  'blocked_by_dependency',
  'daily_quota',
  'outside_window',
  'lease_held',
  'entry_condition',
  'concurrency_full',
  'budget_exhausted',
  'circuit_open',
  'loop_guard',
  'patrol_disabled',
  'idle_backoff',
  'ticket_closed',
] as const
export type RunSkipReason = (typeof RUN_SKIP_REASONS)[number]

export const RELATION_KINDS = ['parent', 'blocks', 'related'] as const
export type RelationKind = (typeof RELATION_KINDS)[number]

export const AUTHOR_KINDS = ['human', 'agent', 'system'] as const
export type AuthorKind = (typeof AUTHOR_KINDS)[number]

// ── 实体（camelCase，时间戳 number）────────────────────────────────────────

export interface Project {
  id: string
  key: string
  name: string
  description: string | null
  workspace: string | null
  workspaceSpec?: { kind: 'default' | 'isolated' | 'container_path'; path?: string } | null
  contextVersion?: number
  labels: string[]
  archivedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface Ticket {
  id: string
  identifier: string
  projectId: string
  type: TicketType
  title: string
  body: string
  status: TicketStatus
  stageId: string | null
  pipelineId: string | null
  priority: TicketPriority
  severity: TicketSeverity | null
  labels: string[]
  assignee: string | null
  reporter: string
  source: TicketSource
  originSessionKey: string | null
  dueDate: number | null
  startDate: number | null
  version: number
  blockedReason: string | null
  stageLoopCount: number
  createdAt: number
  updatedAt: number
  closedAt: number | null
  /** 最近一次 backlog→ready 的批准人。未批准为 null；旧响应可缺席。 */
  approvedBy?: string | null
  approvedAt?: number | null
  /** board 接口装饰；列表接口可能没有。合法落点一律以它为准，前端不重算。 */
  allowedMoves?: AllowedMove[]
}

export const MOVE_ACTIONS = [
  'promote',
  'promote_at_stage',
  'ack_advance',
  'skip_forward',
  'send_back',
  'return_to_backlog',
  'reopen',
] as const
export type MoveAction = (typeof MOVE_ACTIONS)[number]

export interface AllowedMove {
  toStageId: string | null
  action: MoveAction
  label: string
  requiresReason: boolean
  requiresConfirm: boolean
  warning?: string
  skippedStages?: Array<{ id: string; name: string; kind: StageKind }>
  abandonedStage?: { id: string; name: string; kind: StageKind }
}

export interface TicketMoveInput {
  toStageId: string | null
  expectedVersion: number
  reason?: string
  confirmSkippedStages?: boolean
  cancelRunningRun?: boolean
}

export interface TicketMoveInfo {
  action: MoveAction | 'noop'
  label: string
  fromStageId: string | null
  toStageId: string | null
  skippedStages?: Array<{ id: string; name: string; kind: StageKind }>
  abandonedStage?: { id: string; name: string; kind: StageKind } | null
  commentId?: string | null
}

export interface TicketMoveResult {
  ticket: Ticket
  move: TicketMoveInfo
}

export interface MoveBlocker {
  id: string
  identifier: string
  title: string
  status: TicketStatus
}

export interface Pipeline {
  id: string
  projectId: string
  name: string
  ticketType: TicketType | null
  isDefault: boolean
  createdAt: number
  updatedAt: number
}

export interface PipelineStage {
  id: string
  pipelineId: string
  ordinal: number
  name: string
  kind: StageKind
  agentId: string | null
  /** null = 沿用 agent 默认模型。 */
  model: string | null
  promptTemplate: string | null
  toolsets: string[] | null
  effort: string | null
  patrolCron: string | null
  patrolEnabled: boolean
  patrolTimezone: string
  quietHoursStart: number | null
  quietHoursEnd: number | null
  maxRunsPerDay: number
  timeoutSec: number
  maxRetries: number
  circuitBreakerThreshold: number
  onSuccess: OnSuccessAction
  onFailure: OnFailureAction
  autoClose: boolean
  entryCondition: string | null
  exitChecklist: string | null
  requireHumanAck: boolean
  createdAt: number
  updatedAt: number
}

export interface TicketRun {
  /** Read-only response projection from actual usage/live runner; never persisted. */
  actualModels?: string[]
  stopRequested?: boolean
  /** The owning promise tree is still settling, even after lease reaping. */
  settling?: boolean
  preview?: { text: string; toolNames: string[]; lastActivityAt: number | null }
  id: string
  ticketId: string
  stageId: string
  agentId: string | null
  trigger: RunTrigger
  sessionKey: string | null
  status: RunStatus
  skipReason: RunSkipReason | null
  leaseOwner: string | null
  leaseExpiresAt: number | null
  startedAt: number | null
  finishedAt: number | null
  durationMs: number | null
  tokensIn: number | null
  tokensOut: number | null
  costUsd: number | null
  /** 补价因缺 agent 倍率字段而 fail-closed。旧响应可缺席。 */
  costImprecise?: boolean | null
  summary: string | null
  outputMd: string | null
  error: string | null
  createdAt: number
  contextSnapshotId?: string | null
  contextSha256?: string | null
  contextVersion?: number | null
}

export interface TicketRelation {
  id: string
  fromTicketId: string
  toTicketId: string
  kind: RelationKind
  createdAt: number
}

export interface TicketComment {
  id: string
  ticketId: string
  authorKind: AuthorKind
  author: string
  body: string
  runId: string | null
  createdAt: number
}

export interface TicketActivity {
  id: string
  ticketId: string
  actor: Actor
  actorId: string
  action: string
  field: string | null
  fromValue: string | null
  toValue: string | null
  createdAt: number
}

export interface BoardColumn {
  stage: PipelineStage
  tickets: Ticket[]
}

export interface BoardSnapshot {
  project: Project
  pipeline: Pipeline
  ticketType: TicketType
  columns: BoardColumn[]
  inbox: Ticket[]
  /** 当前 ticketType 的积压票，不在 columns 里。 */
  backlog: { tickets: Ticket[] }
}

export interface BoardAgent {
  id: string
  name: string
  model?: string
  description?: string
}

export interface TicketListQuery {
  projectId?: string
  status?: string
  type?: string
  priority?: string
  assignee?: string
  stageId?: string
  label?: string
  q?: string
  limit?: number
  offset?: number
}

export interface TicketCreateInput {
  projectId: string
  type: TicketType
  title: string
  body?: string
  priority?: TicketPriority
  severity?: TicketSeverity | null
  labels?: string[]
  assignee?: string | null
  reporter?: string
  source?: TicketSource
  originSessionKey?: string | null
  dueDate?: number | null
  startDate?: number | null
  pipelineId?: string | null
  stageId?: string | null
  /** 省略 = 服务端默认 backlog；human 可传 ready 直接开工。 */
  status?: 'backlog' | 'ready'
}

export interface TicketPatchInput {
  expectedVersion: number
  title?: string
  body?: string
  priority?: TicketPriority
  severity?: TicketSeverity | null
  labels?: string[]
  assignee?: string | null
  dueDate?: number | null
  startDate?: number | null
  blockedReason?: string | null
}

export interface ProjectCreateInput {
  key: string
  name: string
  description?: string | null
  workspace?: string | null
  workspaceSpec?: { kind: 'default' | 'isolated' | 'container_path'; path?: string } | null
  labels?: string[]
  /** 省略 = 种四条内置线；`[]` = 不种；非空 = 按 id 套用。 */
  templateIds?: string[]
  executionAgentId?: string | null
}

export interface ProjectPatchInput {
  name?: string
  description?: string | null
  workspace?: string | null
  workspaceSpec?: { kind: 'default' | 'isolated' | 'container_path'; path?: string } | null
  labels?: string[]
  archivedAt?: number | null
}

export interface PipelineCreateInput {
  projectId: string
  name: string
  ticketType?: TicketType | null
  isDefault?: boolean
}

export interface PipelinePatchInput {
  name?: string
  ticketType?: TicketType | null
  isDefault?: boolean
}

export interface StageCreateInput {
  name: string
  kind: StageKind
  ordinal?: number
  agentId?: string | null
  model?: string | null
  promptTemplate?: string | null
  toolsets?: string[] | null
  effort?: string | null
  patrolCron?: string | null
  patrolEnabled?: boolean
  patrolTimezone?: string
  quietHoursStart?: number | null
  quietHoursEnd?: number | null
  maxRunsPerDay?: number
  timeoutSec?: number
  maxRetries?: number
  circuitBreakerThreshold?: number
  onSuccess?: OnSuccessAction
  onFailure?: OnFailureAction
  entryCondition?: string | null
  exitChecklist?: string | null
  requireHumanAck?: boolean
  autoClose?: boolean
}

export type StagePatchInput = Partial<StageCreateInput>

export interface ListPage<T> {
  items: T[]
  total: number
}

export interface TaskboardSettings {
  maxConcurrentRuns: number
  maxRunsPerDay: number
  maxCostPerDayUsd: number | null
  quietHoursStart: number
  quietHoursEnd: number
  circuitBreakerThreshold: number
  maxStageLoops: number
  maxRunsPerTick: number
  patrolPaused: boolean
}

export interface TaskboardUsage {
  runsToday: number
  costTodayUsd: number
  referenceCostsToday?: CostTotals
  activeRuns: number
  /** 今日 token>0 且 cost 为 0/null 的 run 数。美元顶开启时用于失败关闭。 */
  unpricedRunsToday?: number
}

export type TaskboardSettingsSnapshot = TaskboardSettings & {
  usage: TaskboardUsage
}

export type TimelineItem =
  | { kind: 'activity'; createdAt: number; activity: TicketActivity }
  | { kind: 'run'; createdAt: number; run: TicketRun }
  | { kind: 'comment'; createdAt: number; comment: TicketComment }

export interface TicketDetail {
  ticket: Ticket
  execution?: TicketRun | null
  pipeline?: Pipeline | null
  stage?: PipelineStage | null
}

// ── M4：成本 / 模板 / 周报（与 gateway 响应锁步）────────────────────────────

export const COST_GROUP_BY = ['day', 'project', 'ticket', 'stage'] as const
export type CostGroupBy = (typeof COST_GROUP_BY)[number]

export const COST_GROUP_BY_LABEL: Record<CostGroupBy, string> = {
  day: '按日',
  project: '按项目',
  ticket: '按单据',
  stage: '按阶段',
}

export const COST_COVERAGES = ['full', 'partial', 'unpriced_only', 'none'] as const
export type CostCoverage = (typeof COST_COVERAGES)[number]

export interface CostSlice {
  runCount: number
  tokensIn: number
  tokensOut: number
  costUsd: number
}

export interface CostTotals extends CostSlice {
  /** Optional for older servers; absent composition is unverified, never exact. */
  amounts?: RecordedCostAmounts
  priced: CostSlice
  unpriced: CostSlice
  unknownRunCount: number
  coverage: CostCoverage
}

export interface CostBucket extends CostTotals {
  key: string
  label: string
  projectId?: string
  ticketId?: string
  stageId?: string
  identifier?: string
}

export interface CostStatsQuery {
  from?: string
  to?: string
  projectId?: string
  ticketId?: string
  stageId?: string
  groupBy?: CostGroupBy
  timeZone?: string
}

export interface CostStatsResult {
  from: string
  to: string
  timeZone: string
  groupBy: CostGroupBy | null
  totals: CostTotals
  buckets: CostBucket[]
}

export interface WeeklyPeriod {
  week: string
  fromYmd: string
  toYmd: string
  fromMs: number
  toMs: number
  timeZone: string
}

export interface TicketFlow {
  created: number
  completed: number
  canceled: number
  waitingHuman: number
  blockedNow: number
  statusTransitions: { from: string; to: string; count: number }[]
}

export interface StageSpend {
  stageId: string
  stageName: string
  runCount: number
  succeeded: number
  failed: number
  timeout: number
  totalDurationMs: number
  avgDurationMs: number
}

export interface BlockedItem {
  identifier: string
  title: string
  blockedReason: string | null
}

export interface FailedRunItem {
  runId: string
  identifier: string
  stageName: string | null
  status: string
  error: string | null
  createdAt: number
}

export interface WeeklyReport {
  period: WeeklyPeriod
  projectId: string | null
  flow: TicketFlow
  stages: StageSpend[]
  cost: CostTotals
  blocked: BlockedItem[]
  failedRuns: FailedRunItem[]
}

export interface WeeklyReportQuery {
  week?: string
  from?: string
  to?: string
  projectId?: string
  timeZone?: string
}

export const TEMPLATE_SOURCES = ['builtin', 'custom'] as const
export type TemplateSource = (typeof TEMPLATE_SOURCES)[number]

export interface TemplateStageSnapshot {
  ordinal: number
  name: string
  kind: StageKind
  agentId: string | null
  model: string | null
  promptTemplate: string | null
  toolsets: string[] | null
  effort: string | null
  patrolCron: string | null
  patrolEnabled: boolean
  patrolTimezone: string
  quietHoursStart: number | null
  quietHoursEnd: number | null
  maxRunsPerDay: number
  timeoutSec: number
  maxRetries: number
  circuitBreakerThreshold: number
  onSuccess: OnSuccessAction
  onFailure: OnFailureAction
  entryCondition: string | null
  exitChecklist: string | null
  requireHumanAck: boolean
  autoClose: boolean
}

export interface PipelineTemplate {
  id: string
  slug: string
  name: string
  ticketType: TicketType | null
  source: TemplateSource
  stages: TemplateStageSnapshot[]
  createdAt: number
  updatedAt: number
}

export const BUILTIN_TEMPLATE_OPTIONS: ReadonlyArray<{
  id: string
  name: string
  ticketType: TicketType
}> = [
  { id: 'builtin:bug', name: '问题单默认流水线', ticketType: 'bug' },
  { id: 'builtin:feature', name: '需求单默认流水线', ticketType: 'feature' },
  { id: 'builtin:spike', name: '调研单默认流水线', ticketType: 'spike' },
  { id: 'builtin:chore', name: '杂务单默认流水线', ticketType: 'chore' },
]

export interface ApplyTemplateResult {
  ok: boolean
  template: PipelineTemplate
  pipeline: Pipeline | null
  createdPipelines: number
  createdStages: number
  skippedPipelines: number
  skippedStages: number
}

export interface ProjectWorkspaceEntry {
  name: string
  type: 'dir' | 'file' | 'link' | 'other'
  size: number | null
  mtime: number | null
}

export interface ProjectWorkspaceListing {
  kind: 'default' | 'isolated' | 'container_path'
  /** 共用默认工作区：别的项目也在这里干活。 */
  shared: boolean
  path: string
  entries: ProjectWorkspaceEntry[]
  truncated: boolean
}

export interface ProjectMemoryItem {
  id?: string
  projectId: string
  slug: string
  file?: string
  contentSha256: string
  status?: string
  version: number
  content?: string | null
  tampered?: boolean
  deprecated?: boolean
  expires?: string | null
  sourceAgent?: string | null
  sourceSession?: string | null
  sourceTicket?: string | null
  supersedes?: string | null
}
