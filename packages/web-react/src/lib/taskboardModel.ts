/** 共用 taskboard 数据契约，保留 Web 专属投影和文案，时间戳为 epoch 毫秒。 */
import type { RecordedCostAmounts } from '@openclaude/protocol/runCost'

// ── 与 domain.ts 锁步的枚举 / 标签 ─────────────────────────────────────────

import type { TicketType } from './taskboardFeature'
export { TICKET_TYPES, type TicketType, syncTicketApprovalFromTicket } from './taskboardFeature'

import type {
  TicketFields, TicketStatus, TicketPriority, TicketSeverity, TicketSource, StageKind,
  OnSuccessAction, OnFailureAction, Project, Pipeline, PipelineStage, TicketRun, TicketComment, TicketActivity,
} from '@openclaude/protocol/taskboardTypes'

export {
  TICKET_TYPE_LABEL, TICKET_STATUSES, TERMINAL_STATUSES, TICKET_PRIORITIES, TICKET_SEVERITIES,
  TICKET_SOURCES, STAGE_KINDS, ON_SUCCESS_ACTIONS, ON_FAILURE_ACTIONS,
  RUN_TRIGGERS, RUN_STATUSES, RUN_SKIP_REASONS, RELATION_KINDS, AUTHOR_KINDS,
  type TicketStatus, type Actor, type TicketPriority, type TicketSeverity, type TicketSource,
  type StageKind, type OnSuccessAction, type OnFailureAction, type RunTrigger, type RunStatus,
  type RunSkipReason, type RelationKind, type AuthorKind, type Project, type Pipeline, type PipelineStage,
  type TicketRun, type TicketRelation, type TicketComment, type TicketActivity,
} from '@openclaude/protocol/taskboardTypes'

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

export const STAGE_KIND_LABEL: Record<StageKind, string> = {
  ai: 'AI 阶段',
  human: '人工阶段',
  gate: '闸门',
}

export const ON_SUCCESS_LABEL: Record<OnSuccessAction, string> = {
  advance: '进入下一站',
  wait_human: '转待我确认',
  stay: '留在本站',
}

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

export interface Ticket extends TicketFields {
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
