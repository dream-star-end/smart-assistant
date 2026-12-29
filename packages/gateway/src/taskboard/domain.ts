// Taskboard — 领域类型契约（冻结层）。
//
// 本文件是 taskboard 子系统所有分层（db / stateMachine / http / patrol / cli / mcp）
// 共享的唯一类型来源。它复用 protocol 的纯数据契约,不做任何 I/O,
// 因此可以被纯逻辑模块和 DAO 同时安全引用。
//
// 命名冻结(不得改,理由见 notes/CORRECTIONS.md §0):
//   - 子系统名 `taskboard`,禁止用 `task`(`channel:'task'` 与 `/api/tasks` 已被旧定时
//     任务子系统占用)
//   - HTTP 前缀 `/api/board`
//   - 巡检 sessionKey 形状 `agent:<agentId>:taskboard:<ticketId>:<stageId>:<runId>`
//
// status 与 stage 是**正交**的两个维度:status 说「卡在谁那里」,stage 说「走到哪一站」。

import {
  TICKET_TYPES, TICKET_STATUSES, TICKET_PRIORITIES, TICKET_SEVERITIES,
  type TicketFields, type TicketType, type TicketStatus, type TicketPriority, type TicketSeverity,
} from '@openclaude/protocol/taskboardTypes'

export {
  TICKET_TYPES, type TicketType,
  TICKET_TYPE_LABEL, TICKET_STATUSES, TERMINAL_STATUSES, TICKET_PRIORITIES, TICKET_SEVERITIES,
  TICKET_SOURCES, STAGE_KINDS, ON_SUCCESS_ACTIONS, ON_FAILURE_ACTIONS,
  RUN_TRIGGERS, RUN_STATUSES, RUN_SKIP_REASONS, RELATION_KINDS, AUTHOR_KINDS,
  type TicketStatus, type Actor, type TicketPriority, type TicketSeverity, type TicketSource,
  type StageKind, type OnSuccessAction, type OnFailureAction, type RunTrigger, type RunStatus,
  type RunSkipReason, type RelationKind, type AuthorKind, type Project, type Pipeline, type PipelineStage,
  type TicketRun, type TicketRelation, type TicketComment, type TicketActivity,
} from '@openclaude/protocol/taskboardTypes'

/** 状态的中文显示名(CLI 与网关时间线，Web 泳道使用自己的文案)。 */
export const TICKET_STATUS_LABEL: Record<TicketStatus, string> = {
  backlog: '待立项',
  ready: '待执行',
  running: '执行中',
  waiting_human: '等我确认',
  blocked: '受阻',
  done: '完成',
  canceled: '取消',
}

export const TICKET_STATUS_ALIASES: Readonly<Record<string, TicketStatus>> = {
  in_progress: 'running',
  'in-progress': 'running',
  wip: 'running',
  cancelled: 'canceled',
}

export const TICKET_TYPE_ALIASES: Readonly<Record<string, TicketType>> = {
  task: 'chore',
}

type NormalizedEnum<T extends string> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string }

function parseBoardEnum<T extends string>(
  raw: string,
  field: string,
  allowed: readonly T[],
  upper: boolean,
  aliases?: Readonly<Record<string, T>>,
  aliasNote?: string,
): NormalizedEnum<T> {
  const trimmed = raw.trim()
  const key = upper ? trimmed.toUpperCase() : trimmed.toLowerCase()
  if ((allowed as readonly string[]).includes(key)) return { ok: true, value: key as T }
  const mapped = aliases?.[key]
  if (mapped) return { ok: true, value: mapped }
  return {
    ok: false,
    message: `invalid ${field}: "${trimmed}". Allowed values: ${allowed.join(', ')}${aliasNote ? ` (${aliasNote})` : ''}`,
  }
}

export function normalizeTicketStatus(raw: string): NormalizedEnum<TicketStatus> {
  return parseBoardEnum(
    raw,
    'status',
    TICKET_STATUSES,
    false,
    TICKET_STATUS_ALIASES,
    'aliases: in_progress/in-progress/wip -> running, cancelled -> canceled',
  )
}

export function normalizeTicketType(raw: string): NormalizedEnum<TicketType> {
  return parseBoardEnum(raw, 'type', TICKET_TYPES, false, TICKET_TYPE_ALIASES, 'alias: task -> chore')
}

export function normalizeTicketPriority(raw: string): NormalizedEnum<TicketPriority> {
  return parseBoardEnum(raw, 'priority', TICKET_PRIORITIES, true)
}

export function normalizeTicketSeverity(raw: string): NormalizedEnum<TicketSeverity> {
  return parseBoardEnum(raw, 'severity', TICKET_SEVERITIES, false)
}

function parseBoardEnumCsv<T extends string>(
  raw: string,
  fn: (item: string) => NormalizedEnum<T>,
): { readonly ok: true; readonly values: T[] } | { readonly ok: false; readonly message: string } {
  const values: T[] = []
  const seen = new Set<T>()
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const res = fn(part)
    if (!res.ok) return res
    if (!seen.has(res.value)) {
      seen.add(res.value)
      values.push(res.value)
    }
  }
  return { ok: true, values }
}

export function normalizeTicketStatusCsv(raw: string) {
  return parseBoardEnumCsv(raw, normalizeTicketStatus)
}

export function normalizeTicketTypeCsv(raw: string) {
  return parseBoardEnumCsv(raw, normalizeTicketType)
}

export interface Ticket extends TicketFields {
  /** 最近一次 backlog→ready 的批准人,`user:<id>` 或 `agent:<id>`。未批准为 null。 */
  approvedBy: string | null
  /** 最近一次批准的 epoch 毫秒。未批准为 null。 */
  approvedAt: number | null
}

// ── 护栏默认值 ──────────────────────────────────────────────────────────────

/**
 * 护栏默认值。全部可被 stage 或全局配置覆盖。
 * 这些数字的取值理由见 notes/CORRECTIONS.md §2。
 */
export const GUARDRAIL_DEFAULTS = {
  /** taskboard 独立并发槽。现网 delegate 全局 4 槽,必须自建计数器不与对话抢。 */
  maxConcurrentRuns: 2,
  /** 全局每日 run 上限,触顶自动暂停并通知。 */
  maxRunsPerDay: 200,
  /** 全局每日成本上限(美元);null = 不限。 */
  maxCostPerDayUsd: null as number | null,
  /** 默认静默时段(本地时区小时)。23:00–08:00 不巡检。 */
  quietHoursStart: 23,
  quietHoursEnd: 8,
  /** 同一 stage 连续失败达到该值 → 熔断(半开:冷却后试探一次)。 */
  circuitBreakerThreshold: 3,
  /**
   * 熔断冷却(毫秒)。跳闸后这段时间内不派新 run;到期允许 1 次半开试探。
   * 成功则闭合,失败则重新计时。可用环境变量
   * OPENCLAUDE_TASKBOARD_CIRCUIT_COOLDOWN_MS 覆盖。默认 10 分钟 ——
   * 与空转降频同一量级,够上游 4xx/5xx 抖过去,又不让单据隔夜假死。
   */
  circuitCooldownMs: 10 * 60 * 1000,
  /** 同一卡在同一 stage 反复循环超过该值 → 强制 blocked。 */
  maxStageLoops: 5,
  /** 单轮 tick 最多启动的 run 数。 */
  maxRunsPerTick: 2,
  /** tick 间隔(毫秒)。 */
  tickIntervalMs: 60_000,
  /** lease 时长(毫秒)。活跃 run 会在到期前续租；进程崩溃后自然回收。 */
  leaseTtlMs: 50 * 60 * 1000,
  /** lease 续租间隔(毫秒)。 */
  leaseRenewIntervalMs: 10 * 60 * 1000,
  /** 单次 run 默认连续无活动超时(秒)。 */
  defaultTimeoutSec: 40 * 60,
  /** 某 stage 连续空转轮数达到该值 → 降频。 */
  idleBackoffAfterTicks: 10,
  /** 降频后的巡检间隔(毫秒)。 */
  idleBackoffIntervalMs: 10 * 60 * 1000,
} as const

/**
 * claim 与 renew 共用的有效租约 TTL。
 * min(引擎上限, max(60s, timeoutSec + 一次续租间隔)),避免短 timeout 阶段
 * 首次对齐后被 renew 写回默认 50 分钟。
 */
export function alignedLeaseTtlMs(
  stageTimeoutSec: number,
  engineLeaseTtlMs: number = GUARDRAIL_DEFAULTS.leaseTtlMs,
  renewIntervalMs: number = GUARDRAIL_DEFAULTS.leaseRenewIntervalMs,
): number {
  const aligned = Math.max(60_000, stageTimeoutSec * 1000 + renewIntervalMs)
  return Math.min(engineLeaseTtlMs, aligned)
}

export { buildPatrolSessionKey, isPatrolSessionKey } from '../contracts/patrolSessionKey.js'
