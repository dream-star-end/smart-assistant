/**
 * Pure types, constants, error class, and side-effect-free classification
 * helpers shared across the `gateway-cron` modules.
 *
 * Leaf module: must not import runtime code from any other `cron*.ts` module.
 */

import { createHash } from 'node:crypto'
import type { CronDeliverValue } from './cronChannels.js'
import type { LocalExecutionRejectCode } from './modelCatalogClient.js'

export type { CronDeliverValue }

export function cronDeliveryId(jobId: string, dueMinuteKey: number): string {
  return `cron.${createHash('sha256').update(`${jobId}\0${dueMinuteKey}`).digest('hex')}`
}

export const MAX_RUN_HISTORY_PER_JOB = 20
export const MAX_RUN_SUMMARY_CHARS = 240

// 连续「余额不足」失败自动暂停阈值。余额不足是**持续性**失败(用户不充值不会自愈),
// 放任任务按 schedule 空转 = 每次产出同一段 "API Error: 402…"(线上事故:每 5 分钟
// 一次的任务 35 小时给用户刷了 424 条同文站内信)。3 次给足偶发误判余量(如充值与
// 扣费的竞态),又保证 5 分钟粒度的任务最迟 15 分钟内熔断。rate_limited / upstream
// 等瞬时错误**不**计入 —— 平台侧故障不该替用户关任务。
export const CREDIT_FAIL_PAUSE_THRESHOLD = 3

export const CRON_MAX_ATTEMPTS = 4
export const CRON_RETRY_DELAYS_MS = [60_000, 120_000, 300_000] as const

/** Max trimmed length for HEARTBEAT_OK silence (OCV5-11). Longer reports that
 *  happen to end with OK must still be delivered. */
export const HEARTBEAT_OK_SILENT_MAX_CHARS = 200

export type CronRunStatus = 'succeeded' | 'silent' | 'failed'
export type CronRunTrigger = 'scheduled' | 'manual'

export interface CronRunRecord {
  id: string
  jobId: string
  trigger: CronRunTrigger
  status: CronRunStatus
  startedAt: number
  finishedAt: number
  durationMs: number
  summary?: string | null
  error?: string | null
  code?: string | null
  delivered?: boolean
  outputFile?: string | null
}

export interface CronRunCapture {
  summary?: string | null
  error?: string | null
  outputFile?: string | null
  delivered?: boolean
  skipAutoDisable?: boolean
}

export type CronOccurrenceState =
  | 'prepared'
  | 'executing'
  | 'completed'
  | 'delivery_pending'
  | 'delivered'
  | 'delivery_terminal'
  | 'execution_terminal'
  | 'needs_confirmation'

export interface CronOccurrenceRecord {
  version: 1
  deliveryId: string
  jobId: string
  dueMinuteKey: number
  schedule: string
  state: CronOccurrenceState
  sessionKey: string
  tapeEvents: number
  outputFile?: string
  updatedAt: number
  /** OCV5-22 B3: projection of the unique Enqueue job. */
  delegateJobId?: string
  /** Fence captured at claimQueued for this occurrence; never re-read from the live job. */
  delegateClaimToken?: string
  delegateFencingEpoch?: number
  callbackEpoch?: number
}

export type CronRunOutcome =
  | { kind: 'completed' }
  | { kind: 'silent' }
  | { kind: 'terminal_failure'; code: string }
  | {
      kind: 'retryable_failure'
      code: string
      retry?: { phase: 'execution' } | { phase: 'delivery'; outputFile: string }
    }

export interface CronRetryEntry {
  dueMinuteKey: number
  schedule: string
  failures: number
  nextAttemptAt: number
  code: string
  phase: 'execution' | 'delivery'
  outputFile?: string
  /** Stable sink idempotency key for this exact owned occurrence. */
  deliveryId?: string
}

export interface CronDeliveryContext {
  dueMinuteKey: number
  deliveryId: string
  callbackEpoch?: number
}

export interface CronRunDurabilityHooks {
  /** Persist the owned due occurrence before submit can execute tools. */
  consumeOccurrence(): Promise<void>
  /** Cross the fail-closed boundary immediately before submit can run tools. */
  markSubmitStarted?(): Promise<void>
  /**
   * Start the execution-scope lease heartbeat. Must run immediately before
   * the local `sessions.submit` call, never from claim/persist. Throws when
   * the scheduler is already stopped so the caller cannot submit.
   */
  beginExecutionHeartbeat?(): void
  /** Stop the execution-scope heartbeat. Sync; call before destroy/archive. */
  endExecutionHeartbeat?(): void
  /** Append-only, fsynced observation tape. */
  recordEvent?(event: unknown): void
  /** Persist the immutable archived result before delivery. */
  markCompleted?(outputFile: string): Promise<void>
  markDelivered?(): Promise<void>
  markDeliveryTerminal?(): Promise<void>
  /** Persist the archived delivery payload before the first channel send. */
  stageDelivery(outputFile: string): Promise<void>
  /** Convert an executing occurrence back to prepared only when its fsynced
   * tool tape proves full read-only completion. */
  recoverInterruptedExecution?(): Promise<boolean>
}

export interface CronJob {
  id: string
  schedule: string
  agent: string
  prompt: string
  deliver?: CronDeliverValue
  deliverTarget?: { channel?: string; peerId?: string }
  enabled?: boolean
  oneshot?: boolean // fire once then auto-disable
  label?: string // human-readable label (for reminders)
  // Marks the job as a proactive "heartbeat check" — purely a UI/delivery
  // hint (frontend uses it to style the push and skip the "system cron"
  // badge). Execution uses an isolated session just like any other cron job.
  heartbeat?: boolean
  // Epoch ms when the job was created (stamped by every creation entry point:
  // POST /api/cron + the CCB CronCreate bridge). Optional so legacy jobs and
  // personal DEFAULT_JOBS (no field on disk) still load. Used by bounded
  // catch-up to refuse re-firing a scheduled minute that predates creation.
  createdAt?: number
  // origin-session: fire by injecting a new inbound turn into the conversation
  // that created the job. Default / omitted = isolated cron session (legacy).
  // sourceSessionKey / sourceUserId are gateway-stamped; never accept them
  // from model tool args.
  resume?: 'isolated' | 'origin-session'
  sourceSessionKey?: string
  sourceUserId?: string
  /** Missing = follow_session (legacy jobs). */
  projectMode?: 'follow_session' | 'fixed'
  /** Set only when projectMode=fixed. Snapshot of tb_project.id at create. */
  boardProjectId?: string | null
  /** Explicit model slug for this cron job (optional; legacy JSON without this field inherits agent/default). */
  model?: string
  /** Explicit reasoning effort level for this cron job (optional; omitted uses model default). */
  effort?: string
}

export interface CronFile {
  jobs: CronJob[]
}

export type CronDelegateHeartbeat = {
  /** Stop beating. Idempotent; safe from any `finally`. */
  stop: () => void
  /** Test/observability seam: beats actually delivered so far. */
  beats: () => number
}

export interface CronLastActiveEntry {
  channel: string
  peerId: string
  sessionKey: string
  userId: string
  at: number
}

/** Thrown when local execution must not start (stopped scheduler or lost fence). */
export class CronExecutionRejectedError extends Error {
  readonly code: 'SCHEDULER_STOPPED' | 'FENCE_REJECTED'
  constructor(
    message = 'cron scheduler is stopped',
    code: 'SCHEDULER_STOPPED' | 'FENCE_REJECTED' = 'SCHEDULER_STOPPED',
  ) {
    super(message)
    this.name = 'CronExecutionRejectedError'
    this.code = code
  }
}

export function summarizeCronOutput(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= MAX_RUN_SUMMARY_CHARS) return compact
  return `${compact.slice(0, MAX_RUN_SUMMARY_CHARS).trimEnd()}…`
}

export function humanizeCronErrorCode(
  code: string | undefined | null,
  fallback?: string | null,
): string {
  if (fallback?.trim()) return fallback.trim()
  switch (code) {
    case 'AGENT_NOT_FOUND':
      return '找不到对应的执行助手'
    case 'HIDDEN_SYSTEM_AGENT':
      return '系统内部助手不可执行此任务'
    case 'EMPTY_OUTPUT':
      return '智能体未返回任何内容'
    case 'INSUFFICIENT_CREDITS':
      return '积分余额不足，执行中止'
    case 'FIXED_PROJECT_ARCHIVED':
      return '所绑定的工作项目已归档'
    case 'FIXED_PROJECT_MISSING':
      return '所绑定的工作项目不存在'
    case 'CRON_ORIGIN_MODEL_CONFLICT':
      return '续跑原对话模式不支持覆盖模型或思考深度'
    case 'SESSION_CREATE_FAILED':
      return '创建执行会话失败'
    case 'RETRY_EXHAUSTED':
      return '多次重试后仍执行失败'
    default:
      return code ? `执行失败（${code}）` : '执行失败'
  }
}

export function stableCronErrorClass(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string' && /^[A-Z0-9_]{1,48}$/.test(code)) return code
    if (err instanceof Error && err.name === 'AbortError') return 'AbortError'
    if (err instanceof Error) return 'Error'
  }
  return typeof err
}

export function catalogRejectOutcome(code: LocalExecutionRejectCode): CronRunOutcome {
  return code === 'MODEL_CATALOG_UNAVAILABLE'
    ? { kind: 'retryable_failure', code }
    : { kind: 'terminal_failure', code }
}

/**
 * 用户发起的提醒/定时任务 vs 系统自省 job 的判定。
 *
 * 用户 cron 入口(都该可推送到微信):
 *   - `POST /api/cron`  → `remind-<ts>-<rand>`(server.ts)
 *   - CronCreate tool_use bridge → `ccb-<ts>-<rand>`(sessionManager)
 * 系统自省 job(personal DEFAULT_JOBS;commercial OC_SEED_DEFAULT_CRON=0 不 seed,绝不外发到微信):
 *   - heartbeat(job.heartbeat=true)
 *   - daily-reflection / weekly-curation / skill-check 及任何含 reflection/skill 的变体
 *
 * 采用「反向排除系统」而非「白名单用户前缀」:任何新增的用户 cron 入口都自动获得微信投递,
 * 不会像 startsWith('ccb-') 那样漏掉 remind-(本类 bug 的根因)。系统 job 是封闭已知集。
 */
export function isUserInitiatedCronJob(job: Pick<CronJob, 'id' | 'heartbeat'>): boolean {
  if (job.heartbeat) return false
  const id = job.id
  if (id === 'daily-reflection' || id === 'weekly-curation' || id === 'skill-check') return false
  if (id.includes('reflection') || id.includes('skill')) return false
  return true
}
