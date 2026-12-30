// Shared taskboard wire data only. Times are epoch milliseconds.
// Local status labels, state transitions and authorization stay with each consumer.

// ── 单据类型 ────────────────────────────────────────────────────────────────

/** 单据类型。决定默认流水线,是一等公民字段(不用标签凑)。 */
export const TICKET_TYPES = ['bug', 'feature', 'spike', 'chore'] as const
export type TicketType = (typeof TICKET_TYPES)[number]

/** 类型的中文显示名(前端与 CLI 共用,避免各写一份)。 */
export const TICKET_TYPE_LABEL: Record<TicketType, string> = {
  bug: '问题单',
  feature: '需求单',
  spike: '调研单',
  chore: '杂务单',
}

// ── 状态机 ──────────────────────────────────────────────────────────────────

/**
 * 单据状态。语义是「现在卡在谁那里」:
 *   backlog       待立项  —— 未批准,不许认领;人/agent 可显式批准(必须留痕),禁止自动批准
 *   ready         待执行  —— 已批准,等当前 stage 的 agent 认领
 *   running       执行中  —— 某个 run 持有 lease
 *   waiting_human 等人确认 —— AI 做完了,等人拍板(主界面第一泳道)
 *   blocked       受阻    —— 依赖未完成 / 连续失败 / agent 主动求助
 *   done          完成
 *   canceled      取消
 */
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

/** 终态:不再参与巡检调度。 */
export const TERMINAL_STATUSES: ReadonlySet<TicketStatus> = new Set<TicketStatus>([
  'done',
  'canceled',
])

/** 转移发起方。服务端据此强制权限表,越权 403(不是只写在 skill 里的君子协定)。 */
export type Actor = 'human' | 'agent' | 'system'

export const TICKET_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const
export type TicketPriority = (typeof TICKET_PRIORITIES)[number]

/** 仅 bug 使用。 */
export const TICKET_SEVERITIES = ['critical', 'major', 'minor', 'trivial'] as const
export type TicketSeverity = (typeof TICKET_SEVERITIES)[number]

/** 单据从哪来。 */
export const TICKET_SOURCES = ['chat', 'manual', 'webhook', 'cron', 'patrol'] as const
export type TicketSource = (typeof TICKET_SOURCES)[number]

// ── 流水线 ──────────────────────────────────────────────────────────────────

/**
 * 阶段类型:
 *   ai    —— 绑定 agent 自动干
 *   human —— 等人干(不参与巡检)
 *   gate  —— 纯条件判断,满足即自动过站,不消耗 agent
 */
export const STAGE_KINDS = ['ai', 'human', 'gate'] as const
export type StageKind = (typeof STAGE_KINDS)[number]

/** 阶段成功后的去向。 */
export const ON_SUCCESS_ACTIONS = ['advance', 'wait_human', 'stay'] as const
export type OnSuccessAction = (typeof ON_SUCCESS_ACTIONS)[number]

/** 阶段失败后的去向。 */
export const ON_FAILURE_ACTIONS = ['block', 'retry', 'wait_human'] as const
export type OnFailureAction = (typeof ON_FAILURE_ACTIONS)[number]

// ── 执行记录 ────────────────────────────────────────────────────────────────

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

/** run 被跳过的原因。用于「为什么这卡没动」的可解释性,前端直接展示。 */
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
  /** 该 stage 的 patrolEnabled 被关掉(人工关闭或熔断自动关闭)。 */
  'patrol_disabled',
  /** 连续空转触发降频,本轮不到重试点。与 outside_window 区分,便于解释「为什么变慢了」。 */
  'idle_backoff',
  /** 认领后、启动 agent 前单据已被关闭 / 受阻(OCV5-414),本 run 不派活。 */
  'ticket_closed',
] as const
export type RunSkipReason = (typeof RUN_SKIP_REASONS)[number]

// ── 关系与时间线 ────────────────────────────────────────────────────────────

/** parent 单父防环;blocks 有向;related 无向去重。三者均禁止跨项目。 */
export const RELATION_KINDS = ['parent', 'blocks', 'related'] as const
export type RelationKind = (typeof RELATION_KINDS)[number]

export const AUTHOR_KINDS = ['human', 'agent', 'system'] as const
export type AuthorKind = (typeof AUTHOR_KINDS)[number]

// ── 实体 ────────────────────────────────────────────────────────────────────

/** Chat project instructions and their bound PROJECT.md copy use the same UTF-16 length. */
export const PROJECT_INSTRUCTIONS_MAX_CHARS = 12_000

export interface Project {
  id: string
  /** 大写前缀,如 OCV5。创建后冻结,identifier 用它。 */
  key: string
  name: string
  description: string | null
  /** 关联代码路径 / 远程主机,可选。 */
  workspace: string | null
  /** Structured cwd spec. Authority for agent cwd; never the projects/ data dir. */
  workspaceSpec?: { kind: 'default' | 'isolated' | 'container_path'; path?: string } | null
  contextVersion?: number
  labels: string[]
  archivedAt: number | null
  createdAt: number
  updatedAt: number
}

/** The gateway requires approval fields; older web responses can omit them. */
export interface TicketFields {
  id: string
  /** 形如 `OCV5-42`。服务端生成,客户端**禁止推导**(服务端强制校验)。 */
  identifier: string
  projectId: string
  type: TicketType
  title: string
  /** Markdown。 */
  body: string
  status: TicketStatus
  /** 当前所处流水线阶段;终态或未入线时为 null。 */
  stageId: string | null
  pipelineId: string | null
  priority: TicketPriority
  /** 仅 type='bug' 有意义。 */
  severity: TicketSeverity | null
  labels: string[]
  /** `user:<id>` | `agent:<agentId>` | null。 */
  assignee: string | null
  reporter: string
  source: TicketSource
  /** 从哪个对话建的,可点回去。 */
  originSessionKey: string | null
  dueDate: number | null
  startDate: number | null
  /** 乐观锁。每次写 +1;客户端带旧值即 409。 */
  version: number
  blockedReason: string | null
  /** 同一卡在同一 stage 反复 running→ready 的次数,用于循环熔断。 */
  stageLoopCount: number
  createdAt: number
  updatedAt: number
  closedAt: number | null
}

export interface Pipeline {
  id: string
  projectId: string
  name: string
  /** 该流水线服务于哪种单据类型;null = 通用兜底。 */
  ticketType: TicketType | null
  isDefault: boolean
  createdAt: number
  updatedAt: number
}

export interface PipelineStage {
  id: string
  pipelineId: string
  /** 站序,从 0 开始,同一 pipeline 内唯一。 */
  ordinal: number
  name: string
  kind: StageKind
  /** kind='ai' 时必填。 */
  agentId: string | null
  /**
   * 覆盖该阶段 agent 的默认模型。null = 沿用 agent.model。
   * 非空必须是当前 model catalog 投影里存在且 available 的 id。
   */
  model: string | null
  /**
   * 提示词模板。占位符:{{ticket.identifier}} {{ticket.title}} {{ticket.body}}
   * {{last_run.summary}} {{last_run.output}} {{comments}} {{stage.exit_checklist}}。
   */
  promptTemplate: string | null
  /** 该阶段允许的工具集;null = 用 agent 默认。 */
  toolsets: string[] | null
  /** 推理档位;null = 用 agent 默认。 */
  effort: string | null
  /** 5 字段 crontab,如 `*​/30 9-19 * * 1-5`。null = 不巡检。 */
  patrolCron: string | null
  patrolEnabled: boolean
  /** IANA 时区,用于解释 patrolCron 与静默时段。 */
  patrolTimezone: string
  /** 静默时段起止(0-23 小时)。落在区间内不巡检。null = 用全局默认。 */
  quietHoursStart: number | null
  quietHoursEnd: number | null
  /** 该阶段每卡每日执行上限。 */
  maxRunsPerDay: number
  /** 连续无活动超时(秒)。真实输出/工具活动会续租，不是总执行时长。 */
  timeoutSec: number
  maxRetries: number
  /** 连续失败达到该值 → 熔断(冷却后半开试探,不再永久关掉 patrolEnabled)。 */
  circuitBreakerThreshold: number
  onSuccess: OnSuccessAction
  onFailure: OnFailureAction
  /**
   * 本阶段成功后允许 agent 直接关单(`* → done`)。默认 false —— `done` 永远属于人。
   * 设计文档 §3 写「除非 stage 显式配了 auto_close」,这就是那个显式开关:不要靠
   * 「最后一站且 !requireHumanAck」去猜,那种推断在流水线被改序后会静默失效。
   */
  autoClose: boolean
  /** 准入条件表达式(如「必须有复现步骤」「必须无未完成 blocks」)。 */
  entryCondition: string | null
  /** 产出要求。写进提示词,也用于自检。 */
  exitChecklist: string | null
  /** 本阶段完成后是否必须人点确认。 */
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
  /** `agent:<agentId>:taskboard:<ticketId>:<stageId>:<runId>`,可点进去看全过程。 */
  sessionKey: string | null
  status: RunStatus
  skipReason: RunSkipReason | null
  /** 防重入租约；长 run 由 PatrolEngine 周期续租。 */
  leaseOwner: string | null
  leaseExpiresAt: number | null
  startedAt: number | null
  finishedAt: number | null
  durationMs: number | null
  /** 巡检收尾从 delegate 同步抄数,缺则从 usage_log 按 sessionKey 回填;失败保持 null。 */
  tokensIn: number | null
  tokensOut: number | null
  costUsd: number | null
  /**
   * 补价因没拿到 master 的 agent_cost_overrides 字段而 fail-closed。
   * null = 旧行 / 未判定;true = 成本不精确(保持 0);false = 已按复合倍率对齐。
   */
  costImprecise?: boolean | null
  /** agent 的结论摘要,写进卡片时间线。 */
  summary: string | null
  /** 完整产出。 */
  outputMd: string | null
  error: string | null
  createdAt: number
  /** Spawn-time snapshot file id (safe run segment). Old runs stay null. */
  contextSnapshotId?: string | null
  contextSha256?: string | null
  contextVersion?: number | null
}

export interface TicketRelation {
  id: string
  /** 有向:from → to。related 存一条并在写入时归一化(小 id 在前)。 */
  fromTicketId: string
  toTicketId: string
  kind: RelationKind
  createdAt: number
}

export interface TicketComment {
  id: string
  ticketId: string
  authorKind: AuthorKind
  /** `user:<id>` | `agent:<agentId>` | `system`。 */
  author: string
  body: string
  /** 由哪次 run 产生;人工评论为 null。 */
  runId: string | null
  createdAt: number
}

export interface TicketActivity {
  id: string
  ticketId: string
  actor: Actor
  /** `user:<id>` | `agent:<agentId>` | `system`。 */
  actorId: string
  /** 如 `status_changed` / `stage_advanced` / `field_updated` / `relation_added`。 */
  action: string
  field: string | null
  fromValue: string | null
  toValue: string | null
  createdAt: number
}

/** Local dates are inclusive; the timestamp range is [fromMs, toMs). */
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

/** Gateway sends cost.amounts; Web also accepts reports from older servers without it. */
export interface WeeklyReportPayload<TCost> {
  period: WeeklyPeriod
  projectId: string | null
  flow: TicketFlow
  stages: StageSpend[]
  cost: TCost
  blocked: BlockedItem[]
  failedRuns: FailedRunItem[]
}

/** Explicit allow-list: a saved template must not acquire stage IDs, timestamps
 * or new runtime-only stage properties when the live stage schema evolves. */
export type TemplateStageSnapshot = Pick<PipelineStage,
  | 'ordinal' | 'name' | 'kind' | 'agentId' | 'model' | 'promptTemplate' | 'toolsets' | 'effort'
  | 'patrolCron' | 'patrolEnabled' | 'patrolTimezone' | 'quietHoursStart' | 'quietHoursEnd'
  | 'maxRunsPerDay' | 'timeoutSec' | 'maxRetries' | 'circuitBreakerThreshold'
  | 'onSuccess' | 'onFailure' | 'entryCondition' | 'exitChecklist' | 'requireHumanAck' | 'autoClose'
>

export interface PipelineTemplate {
  id: string
  slug: string
  name: string
  ticketType: TicketType | null
  source: 'builtin' | 'custom'
  stages: TemplateStageSnapshot[]
  createdAt: number
  updatedAt: number
}
