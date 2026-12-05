import { resolveRuntimeExecutionAgent } from '@openclaude/storage'
// Cron — periodic self-reflection jobs for the learning loop.
//
// Jobs are defined in ~/.openclaude/cron.yaml:
//
//   jobs:
//     - id: daily-reflection
//       schedule: "0 3 * * *"          # crontab syntax
//       agent: main                    # which agent runs it
//       prompt: |
//         回顾最近 24 小时所有对话...
//       deliver: local                 # local | webchat | registered adapter name
//       deliverTarget: {}              # optional { channel, peerId } for non-local
//
// The scheduler runs every 60 seconds. If the current minute matches a cron
// expression AND the job hasn't run in that minute, it fires.
//
// Bounded catch-up (OC_CRON_CATCHUP_MIN, default 15, 0=off): when the current
// minute does not match but the container was asleep/evicted across a scheduled
// minute, the tick scans backwards up to N minutes for the MOST RECENT missed
// match M and fires it once (only that one — multiple missed fires collapse to
// one, same semantics as Claude Code). Guarded by lastRun (cross-restart
// idempotent, last-run.json rides the volume) and job.createdAt (never re-fire
// a schedule point that predates the job's creation). This is what lets a
// master-woken container actually run a "9am daily" job it slept through, while
// staying bounded so a long sleep never replays a full backlog.
//
// Last-run times are persisted to ~/.openclaude/cron/last-run.json.
//
// Job output: run_id + timestamp written to ~/.openclaude/cron/outputs/<id>-<ts>.md.
// If the agent's final text starts with [SILENT], output is archived but not delivered.
// HEARTBEAT_OK: exact trimmed match is silent for all jobs (baseline).
// Relaxed last-line/suffix + 200-char match is heartbeat-only (OCV5-11).

import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { type AgentDef, type OpenClaudeConfig, gcCronOccurrenceTapes, paths, readAgentsConfig } from '@openclaude/storage'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { createLogger } from './logger.js'
import type { SessionManager } from './sessionManager.js'
import { isHiddenSystemAgentId } from './agentVisibility.js'
import {
  formatCronProjectFailClosedNotice,
  normalizeCronProject,
  resolveCronFireProject,
  type CronProjectPorts,
  type CronProjectResolution,
} from './cronProject.js'
import { createRunContextDescriptor } from './runContextPersist.js'
import {
  isAllowedCronDeliverValue,
  type CronDeliverValue,
} from './cronChannels.js'
// 引擎 API 错误识别的单一权威(delegate 输出错误同款):CCB 把上游失败以
// "API Error: …" 文本块流出而不抛,cron 侧必须把这类"产出"当失败而非结果。
import { classifyDelegateOutputError } from './errorClassify.js'
// 显式模型与 effort 解析(OCV5-825):严禁黑盒静默将 Codex 等强模型降级为其他模型。
// 优先采用 job.model / job.effort;不支持后台合成计费且未豁免的引擎返回显式可读错误。
import { localExecutionOverride } from './server.js'
import {
  checkCronOriginModelConflict,
  normalizeCronEffortField,
  normalizeCronModelField,
  resolveCronJobExecution,
} from './cronModelPolicy.js'
import type { LocalExecutionRejectCode } from './modelCatalogClient.js'
import {
  claimCronDelegateExecution,
  enqueueCronOccurrenceJob,
  isCronDelegateClaimDenied,
  settleCronDelegateJob,
} from './delegateCronIdempotency.js'
import { cronDelegateIdempotencyKey, delegateNotifyId } from '@openclaude/protocol'
import { isDelegateNotifierEffective, isDelegateSmEnabled } from './delegateSmFlag.js'
import { DELEGATE_LEASE_HEARTBEAT_MS, NOTIFY_MAX_CALLBACK_EPOCH, type DelegateJobStore } from './delegateJobs.js'
import { fireCronOriginWithEpochBump } from './cronOriginEpochHelper.js'
import {
  postCronIndex,
  readV3CronIndexConfig,
  type CronIndexPayload,
} from './v3CronIndexPush.js'
import type { V3WechatOutboundConfig } from './v3WechatOutbound.js'
import {
  buildCronContinuationEnvelope,
  buildCronOriginResumeText,
  CRON_CALLBACK_LEGACY_LANE,
  isLegacyCronOriginLane,
  parseOriginWebchatSessionKey,
  type CronOriginFireResult,
} from './cronOriginSession.js'

export type { CronDeliverValue }

const logger = createLogger({ module: 'cron' })

const LAST_RUN_FILE = join(paths.home, 'cron', 'last-run.json')
const RETRY_STATE_FILE = join(paths.home, 'cron', 'retry-state.json')
const RUN_HISTORY_FILE = join(paths.home, 'cron', 'run-history.json')
const OCCURRENCE_DIR = join(paths.home, 'cron', 'occurrences')
const OCCURRENCE_SETTLED_DIR = join(paths.home, 'cron', 'occurrences-settled')
const OCCURRENCE_TAPE_DIR = join(paths.home, 'cron', 'occurrence-tapes')

const MAX_RUN_HISTORY_PER_JOB = 20
const MAX_RUN_SUMMARY_CHARS = 240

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

interface CronRunCapture {
  summary?: string | null
  error?: string | null
  outputFile?: string | null
  delivered?: boolean
  skipAutoDisable?: boolean
}

function summarizeCronOutput(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= MAX_RUN_SUMMARY_CHARS) return compact
  return `${compact.slice(0, MAX_RUN_SUMMARY_CHARS).trimEnd()}…`
}

function humanizeCronErrorCode(code: string | undefined | null, fallback?: string | null): string {
  if (fallback && fallback.trim()) return fallback.trim()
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

type CronOccurrenceState =
  | 'prepared'
  | 'executing'
  | 'completed'
  | 'delivery_pending'
  | 'delivered'
  | 'delivery_terminal'
  | 'execution_terminal'
  | 'needs_confirmation'

interface CronOccurrenceRecord {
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

export function classifyCronOccurrenceRecovery(
  record: Pick<CronOccurrenceRecord, 'state'> & Partial<Pick<CronOccurrenceRecord, 'tapeEvents' | 'outputFile'>>,
  executionTape: readonly unknown[] = [],
): 'rerun' | 'deliver_only' | 'done' | 'unknown' {
  if (record.state === 'prepared') return 'rerun'
  if (record.state === 'executing' && cronExecutionTapeIsReplaySafe(executionTape)) return 'rerun'
  if (
    (record.state === 'completed' || record.state === 'delivery_pending') &&
    typeof record.outputFile === 'string'
  ) return 'deliver_only'
  if (
    record.state === 'delivered' ||
    record.state === 'delivery_terminal' ||
    record.state === 'execution_terminal' ||
    record.state === 'needs_confirmation'
  ) return 'done'
  // Once submit_started is durable, even an empty tape cannot prove that no
  // tool ran immediately before the process died. Safe-tool replay remains
  // fail-closed until the complete exposed tool set can be proven read-only.
  return 'unknown'
}

const CRON_RECOVERY_READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep'])

/** A post-submit retry is allowed only when the fsynced tape proves that at
 * least one tool ran, every tool is in the exact read-only registry, and every
 * observed use has its matching terminal result. Empty/partial/unknown tapes
 * deliberately require confirmation rather than repeating effects. */
export function cronExecutionTapeIsReplaySafe(events: readonly unknown[]): boolean {
  const pending = new Map<string, string>()
  let observedTool = false
  for (const value of events) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const event = value as Record<string, unknown>
    if (event.kind === 'permission_request') return false
    if (event.kind === 'tool_use_detected') {
      const tool = event.tool
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return false
      const row = tool as Record<string, unknown>
      if (
        typeof row.id !== 'string' || !row.id ||
        typeof row.name !== 'string' || !CRON_RECOVERY_READ_ONLY_TOOLS.has(row.name)
      ) return false
      observedTool = true
      pending.set(row.id, row.name)
    }
    if (event.kind === 'block') {
      const block = event.block
      if (!block || typeof block !== 'object' || Array.isArray(block)) return false
      const row = block as Record<string, unknown>
      if (row.kind === 'tool_use') {
        if (
          typeof row.blockId !== 'string' || !row.blockId ||
          typeof row.toolName !== 'string' || !CRON_RECOVERY_READ_ONLY_TOOLS.has(row.toolName)
        ) return false
        observedTool = true
        pending.set(row.blockId, row.toolName)
      } else if (row.kind === 'tool_result') {
        if (
          typeof row.toolUseBlockId !== 'string' ||
          typeof row.toolName !== 'string' ||
          pending.get(row.toolUseBlockId) !== row.toolName
        ) return false
        pending.delete(row.toolUseBlockId)
      }
    }
    if (event.kind === 'tool_result_detected') {
      const result = event.result
      if (!result || typeof result !== 'object' || Array.isArray(result)) return false
      const row = result as Record<string, unknown>
      if (
        typeof row.toolUseId !== 'string' ||
        typeof row.toolName !== 'string' ||
        pending.get(row.toolUseId) !== row.toolName
      ) return false
      pending.delete(row.toolUseId)
    }
  }
  return observedTool && pending.size === 0
}

function occurrencePath(deliveryId: string): string {
  return join(OCCURRENCE_DIR, `${deliveryId}.json`)
}

function durableJsonWrite(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${++_writeCounter}.tmp`
  const fd = openSync(temporary, 'w', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, path)
  const dir = openSync(dirname(path), 'r')
  try { fsyncSync(dir) } finally { closeSync(dir) }
}

function writeOccurrence(record: CronOccurrenceRecord): void {
  durableJsonWrite(occurrencePath(record.deliveryId), record)
}

function settleOccurrence(
  record: CronOccurrenceRecord,
  state: 'delivered' | 'delivery_terminal' | 'execution_terminal' | 'needs_confirmation' = 'delivered',
): void {
  writeOccurrence({ ...record, state, updatedAt: Date.now() })
  mkdirSync(OCCURRENCE_SETTLED_DIR, { recursive: true })
  renameSync(
    occurrencePath(record.deliveryId),
    join(OCCURRENCE_SETTLED_DIR, `${record.deliveryId}.json`),
  )
  for (const directory of [OCCURRENCE_DIR, OCCURRENCE_SETTLED_DIR]) {
    const fd = openSync(directory, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
}

function readOccurrence(deliveryId: string): CronOccurrenceRecord | null {
  try {
    const raw = JSON.parse(readFileSync(occurrencePath(deliveryId), 'utf8')) as CronOccurrenceRecord
    return raw?.version === 1 && raw.deliveryId === deliveryId ? raw : null
  } catch {
    return null
  }
}

function appendOccurrenceTape(deliveryId: string, event: unknown): number {
  mkdirSync(OCCURRENCE_TAPE_DIR, { recursive: true })
  const path = join(OCCURRENCE_TAPE_DIR, `${deliveryId}.jsonl`)
  const fd = openSync(path, 'a', 0o600)
  try {
    appendFileSync(fd, `${JSON.stringify({ observedAt: Date.now(), event })}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  const record = readOccurrence(deliveryId)
  return (record?.tapeEvents ?? 0) + 1
}

function readOccurrenceTape(deliveryId: string): unknown[] {
  try {
    return readFileSync(join(OCCURRENCE_TAPE_DIR, `${deliveryId}.jsonl`), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: unknown })
      .map((row) => row.event)
  } catch {
    return []
  }
}

// 连续「余额不足」失败自动暂停阈值。余额不足是**持续性**失败(用户不充值不会自愈),
// 放任任务按 schedule 空转 = 每次产出同一段 "API Error: 402…"(线上事故:每 5 分钟
// 一次的任务 35 小时给用户刷了 424 条同文站内信)。3 次给足偶发误判余量(如充值与
// 扣费的竞态),又保证 5 分钟粒度的任务最迟 15 分钟内熔断。rate_limited / upstream
// 等瞬时错误**不**计入 —— 平台侧故障不该替用户关任务。
// (行注释而非 docblock:注释里出现 crontab 星号斜杠写法会截断 docblock,历史炸过套件。)
const CREDIT_FAIL_PAUSE_THRESHOLD = 3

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

export function cronDeliveryId(jobId: string, dueMinuteKey: number): string {
  return `cron.${createHash('sha256').update(`${jobId}\0${dueMinuteKey}`).digest('hex')}`
}

/** Production adapter boundary: completion means the adapter promise resolved;
 * rejection must propagate to the durable cron delivery outbox. */
export async function deliverCronViaAdapter<T>(
  adapter: { send(value: T): Promise<void> },
  value: T,
): Promise<void> {
  await adapter.send(value)
}

interface CronRunDurabilityHooks {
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

export const CRON_MAX_ATTEMPTS = 4
const CRON_RETRY_DELAYS_MS = [60_000, 120_000, 300_000] as const

export function planCronRetry(
  previous: CronRetryEntry | undefined,
  args: {
    dueMinuteKey: number
    schedule: string
    nowEpoch: number
    code: string
    phase?: 'execution' | 'delivery'
    outputFile?: string
    deliveryId?: string
  },
): { kind: 'retry'; entry: CronRetryEntry; delayMs: number } | { kind: 'exhausted'; attempts: number } {
  const phase = args.phase ?? 'execution'
  const samePhase = previous?.phase === phase && (
    phase !== 'delivery' || previous.outputFile === args.outputFile
  )
  const failures = previous?.dueMinuteKey === args.dueMinuteKey && previous.schedule === args.schedule && samePhase
    ? previous.failures + 1
    : 1
  if (phase !== 'delivery' && failures >= CRON_MAX_ATTEMPTS)
    return { kind: 'exhausted', attempts: failures }
  const delayMs = CRON_RETRY_DELAYS_MS[Math.min(failures - 1, CRON_RETRY_DELAYS_MS.length - 1)]
  return {
    kind: 'retry',
    delayMs,
    entry: {
      dueMinuteKey: args.dueMinuteKey,
      schedule: args.schedule,
      failures,
      nextAttemptAt: args.nowEpoch + delayMs,
      code: args.code,
      phase,
      ...(phase === 'delivery' && args.outputFile ? { outputFile: args.outputFile } : {}),
      ...(args.deliveryId ? { deliveryId: args.deliveryId } : {}),
    },
  }
}

function stableCronErrorClass(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string' && /^[A-Z0-9_]{1,48}$/.test(code)) return code
    if (err instanceof Error && err.name === 'AbortError') return 'AbortError'
    if (err instanceof Error) return 'Error'
  }
  return typeof err
}

/** Unknown delivery exceptions are transient by default. A delivery adapter
 * may explicitly tag a stable code with retryable=false for a permanent target
 * rejection. Transient delivery retries retain the immutable archived payload
 * and back off indefinitely; they never re-run the Agent. */
export function deliveryFailureOutcome(err: unknown):
  | { kind: 'terminal_failure'; code: string }
  | { kind: 'retryable_failure'; code: string } {
  const tagged = typeof err === 'object' && err !== null
    ? err as { code?: unknown; retryable?: unknown }
    : null
  const code = typeof tagged?.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(tagged.code)
    ? tagged.code
    : 'DELIVERY_TRANSIENT'
  return tagged?.retryable === false
    ? { kind: 'terminal_failure', code }
    : { kind: 'retryable_failure', code }
}

export function catalogRejectOutcome(code: LocalExecutionRejectCode): CronRunOutcome {
  return code === 'MODEL_CATALOG_UNAVAILABLE'
    ? { kind: 'retryable_failure', code }
    : { kind: 'terminal_failure', code }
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
  // catch-up to refuse re-firing a scheduled minute that predates creation —
  // otherwise a job created at 09:03 whose schedule is "0 9 * * *" would be
  // falsely "caught up" for the 09:00 tick it never missed. Legacy jobs
  // without createdAt are only bounded by the catch-up window itself.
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

/** Max trimmed length for HEARTBEAT_OK silence (OCV5-11). Longer reports that
 *  happen to end with OK must still be delivered. */
export const HEARTBEAT_OK_SILENT_MAX_CHARS = 200

/**
 * Silent cron output: archived but not delivered.
 * - `[SILENT]` prefix on full output or final text segment (all jobs)
 * - Standalone `[SILENT]` line at the end of full output (all jobs)
 * - HEARTBEAT_OK exact trimmed match (all jobs, baseline)
 * - Relaxed last-line / token-boundary suffix + ≤200 chars: **heartbeat only**
 *   (evaluated on full output and, when provided, final text segment).
 *   Non-heartbeat jobs must not swallow `检查已完成。HEARTBEAT_OK`.
 */
export function classifySilentCronOutput(
  output: string,
  opts?: { heartbeat?: boolean; finalSegment?: string },
): {
  silent: boolean
  reason?: 'silent' | 'heartbeat_ok'
} {
  const trimmed = output.trim()
  if (!trimmed) return { silent: false }
  if (trimmed.startsWith('[SILENT]')) return { silent: true, reason: 'silent' }
  if (opts?.heartbeat === true) {
    if (isHeartbeatOkSilent(trimmed)) return { silent: true, reason: 'heartbeat_ok' }
  } else if (trimmed === 'HEARTBEAT_OK') {
    return { silent: true, reason: 'heartbeat_ok' }
  }
  const finalTrimmed = opts?.finalSegment?.trim()
  if (finalTrimmed) {
    if (finalTrimmed.startsWith('[SILENT]')) return { silent: true, reason: 'silent' }
    if (opts?.heartbeat === true && isHeartbeatOkSilent(finalTrimmed)) {
      return { silent: true, reason: 'heartbeat_ok' }
    }
  }
  const lastLine = trimmed.split(/\r?\n/).pop()!.trim()
  if (/^\[SILENT\](?:\s|$)/.test(lastLine)) {
    return { silent: true, reason: 'silent' }
  }
  return { silent: false }
}

function isHeartbeatOkSilent(trimmed: string): boolean {
  if (trimmed.length > HEARTBEAT_OK_SILENT_MAX_CHARS) return false
  const lastLine = trimmed.split(/\r?\n/).pop()!.trim()
  if (lastLine === 'HEARTBEAT_OK') return true
  return /(?:^|[^A-Za-z0-9_])HEARTBEAT_OK$/.test(lastLine)
}

export interface CronFile {
  jobs: CronJob[]
}

const DEFAULT_JOBS: CronJob[] = [
  {
    id: 'daily-reflection',
    schedule: '17 3 * * *', // 3:17 AM user local time (Asia/Shanghai by default)
    agent: 'main',
    enabled: true,
    deliver: 'local',
    prompt: `You are doing a DAILY REFLECTION pass. It is currently early morning.

1. Run \`oc-memory session-search "<query>"\` in the shell with query terms that cover yesterday's activity (e.g. the current date, common topics).
2. Review the last 5-10 turns you find.
3. Extract durable facts, user preferences, and patterns that should persist across sessions.
4. Save anything worth keeping as Core memory the memdir way (see the \`# Memory\` section of your system prompt): use Write to create a \`memory/<slug>.md\` file with frontmatter (name / description / type = user|feedback|project|reference), then use Edit to append one index line \`- [标题](memory/<slug>.md) — 钩子\` to \`MEMORY.md\`. Prefer updating an existing file over creating a near-duplicate. Be selective — only things that will actually help next time.
5. If you notice a pattern of tasks that could be reused, use \`skill_save\` to distill it into a reusable skill.
6. IMPORTANT: 重点检查今天是否有超过 3 次工具调用的复杂任务。如果有且没有对应 skill,立即用 skill_save 创建。
7. 如果某条 \`memory/<slug>.md\` 正文过于冗长,先用 \`oc-memory archival-add "..."\` 迁到归档记忆,再删掉该文件并同步移除 \`MEMORY.md\` 里对应那一行。
8. Write a SHORT summary of what you learned today (max 200 words).
9. If you learned nothing significant, reply with exactly "[SILENT]" and nothing else.`,
  },
  {
    id: 'weekly-curation',
    schedule: '31 4 * * 0',
    agent: 'main',
    enabled: true,
    deliver: 'local',
    prompt: `You are doing a WEEKLY CURATION pass.

1. Read \`MEMORY.md\` (the Core memory index) and open the \`memory/<slug>.md\` files it points at with Read to see everything currently stored; also Read the shared \`user.md\` user profile.
2. Call \`skill_list()\` to see accumulated skills.
3. Run \`oc-memory archival-search "*"\` to review archival memory entries.
4. Look for:
   - Duplicate or contradictory memory files → Edit one file to consolidate, delete the redundant \`memory/<slug>.md\`, and sync \`MEMORY.md\` (remove its index line).
   - Obsolete facts (outdated preferences, stale technical details) → delete the stale \`memory/<slug>.md\` and remove its \`MEMORY.md\` index line.
   - Index lines pointing at files that no longer exist, or files missing from the index → fix \`MEMORY.md\` so index and files agree.
   - Skills that are too narrow/specific → consider deleting with \`skill_delete\`.
   - Skills with updated_at 超过 30 天 → 检查是否需要刷新或删除。
   - Archival 中过时的知识 → \`oc-memory archival-delete <id>\`。
5. Write a SHORT summary of curation actions taken (max 200 words).
6. If no curation was needed, reply with exactly "[SILENT]".`,
  },
  {
    id: 'skill-check',
    schedule: '47 */6 * * *',
    agent: 'main',
    enabled: true,
    deliver: 'local',
    prompt: `Quick skill extraction pass (every 6 hours). Use the current local time to search.

1. \`oc-memory session-search "<query>"\` with today's date or recent keywords to find conversations from the last 6 hours.
2. If no results, try broader search terms (e.g. common topics the user discusses).
3. For any multi-step task found (3+ tool calls), check \`skill_list()\` for existing coverage.
4. If a useful new skill pattern is found, \`skill_save\` immediately with concrete steps and commands.
5. Also skim \`MEMORY.md\` and open any relevant \`memory/<slug>.md\` — if an entry is stale or incorrect, Edit the file (or delete it and remove its index line).
6. If genuinely nothing new to extract or update, reply with exactly "[SILENT]".`,
  },
  {
    id: 'heartbeat',
    schedule: '13 */4 * * *',
    agent: 'main',
    enabled: true,
    deliver: 'webchat',
    heartbeat: true, // UI hint only — execution is isolated like other cron jobs
    prompt: `Periodic heartbeat check (every 4 hours). You are proactively checking on the user's standing items.

1. Read \`MEMORY.md\` and open any \`memory/<slug>.md\` it points at — scan for time-sensitive items, deadlines, or follow-ups.
2. \`oc-memory archival-search "pending OR reminder OR TODO OR deadline"\` — check for stored reminders/tasks.
3. \`oc-memory session-search "<query>"\` with the current date or recent keywords — look for conversations where the user said "later", "tomorrow", or "remind me".
4. If you find something actionable (missed deadline, pending follow-up, stale reminder), compose a SHORT proactive update for the user.
5. If everything is normal and nothing to report, reply with exactly "HEARTBEAT_OK".
6. DO NOT report that you checked and found nothing — that's what HEARTBEAT_OK is for.`,
  },
]

function canonicalCronSeedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalCronSeedValue)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalCronSeedValue(child)]),
    )
  }
  return value
}

function cronSeedFingerprint(job: CronJob): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalCronSeedValue(job)))
    .digest('hex')
}

/** Every exact personal DEFAULT_JOBS semantic fingerprint that existed in
 * repository history and could have reached a persistent commercial volume.
 * Generated from the full git history of this file; groups are current/memdir
 * (147a14e8), oc-memory CLI (80697968), original MCP defaults (948f69ab and
 * earlier), plus the two older heartbeat prompt revisions. Do not replace this
 * allowlist with fuzzy id/name matching. */
const KNOWN_DEFAULT_CRON_SEED_FINGERPRINTS = new Set([
  // 147a14e8+
  '1080714f0958de174435357d007ecc2bff95cad6272f8415ff677b37f2b7e81c',
  '4290bc62d5dac58463c532212843042224d97f91dda84f54d563b3018e3711f7',
  'ada7d700379a8de7813cd7f1e94ac4087741f7da85da509696e204e1b00fb0b3',
  '367fb7b20f1a6e56555f52e49ddeb89bef295fd00c633c5c4f1396fcb26dd624',
  // 80697968
  'bc694c21d0d73bc7f5eb3e529ebd8582ad8c3f8f0c93cdf8a7efc0dace5ba0ea',
  '86a297d04726ef85ad3628e84a03eab60ed6f662e1326491df3d190bc1bc76cf',
  'b9f396f9279c17a57a42fe79bf35602cf94bcef24ad963477a6e0c156e2c8e6d',
  'f8d1b45da9c29e8c9fa0d8b07917d32200fba468dbf2bc48573e7573ab3c7332',
  // 948f69ab and earlier production defaults
  '10645f9c4032d6bd43d54463b51ff5f0cef515fb3aa2c989607130fdb9c2c66f',
  '33dd9c4010e3ce17e8ea8f4ffe74e4de1e5c980a1a05e1a05c669a9d88914741',
  '3e732d9b8413b60f618288545674c54fe1678a6f5024a1e7953318c7759099c4',
  'faffde435d553e2b6b637e4c7c87afb1f8a3263c6eedfd718619ffcd59efd88e',
  '98192ae8724857e481c1e961d2082fedeac9ef6bb4155c5d97ab8bcd5d5bc311',
  'f50a77b27538aa330348cf2e88489447abf5249e9a438e4195a3ec342f5bba34',
])

/** Exact legacy seed fingerprint. Commercial containers may remove only an
 * untouched known personal default. Any top-level/nested field addition or
 * edit changes the canonical fingerprint and preserves the user's job. */
export function isUntouchedDefaultCronJob(job: CronJob): boolean {
  return KNOWN_DEFAULT_CRON_SEED_FINGERPRINTS.has(cronSeedFingerprint(job))
}

export async function ensureCronFile(): Promise<CronFile> {
  const path = paths.cronYaml
  if (!existsSync(path)) {
    await mkdir(dirname(path), { recursive: true })
    // Controls first-time bootstrap. Existing commercial files are also
    // scrubbed below, but only for exact untouched legacy seed fingerprints.
    // Set OC_SEED_DEFAULT_CRON=0 in v3 commercial containers to skip seeding
    // the personal-version self-reflection jobs (they would burn user credits).
    const seedDefaults = process.env.OC_SEED_DEFAULT_CRON !== '0'
    const initialJobs = seedDefaults ? DEFAULT_JOBS : []
    await atomicWriteYaml(path, { jobs: initialJobs })
    return { jobs: initialJobs }
  }
  try {
    const raw = await readFile(path, 'utf-8')
    const file = parseYaml(raw) as CronFile
    // Commercial images historically inherited the personal seed before
    // OC_SEED_DEFAULT_CRON=0 was introduced. Remove only byte-for-byte semantic
    // defaults; modified or user-created jobs remain untouched.
    if (process.env.OC_SEED_DEFAULT_CRON === '0' && Array.isArray(file.jobs)) {
      const kept = file.jobs.filter((job) => !isUntouchedDefaultCronJob(job))
      if (kept.length !== file.jobs.length) {
        file.jobs = kept
        await atomicWriteYaml(path, file)
      }
    }
    return file
  } catch {
    return { jobs: [] }
  }
}

async function loadLastRun(): Promise<Record<string, number>> {
  if (!existsSync(LAST_RUN_FILE)) return {}
  try {
    return JSON.parse(await readFile(LAST_RUN_FILE, 'utf-8'))
  } catch {
    return {}
  }
}
let _writeCounter = 0
async function saveLastRun(map: Record<string, number>): Promise<void> {
  await mkdir(dirname(LAST_RUN_FILE), { recursive: true })
  const tmp = LAST_RUN_FILE + `.${process.pid}.${++_writeCounter}.tmp`
  await writeFile(tmp, JSON.stringify(map, null, 2))
  await rename(tmp, LAST_RUN_FILE)
}

async function loadRunHistory(): Promise<Record<string, CronRunRecord[]>> {
  if (!existsSync(RUN_HISTORY_FILE)) return {}
  try {
    const parsed = JSON.parse(await readFile(RUN_HISTORY_FILE, 'utf-8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, CronRunRecord[]> = {}
    for (const [jobId, rows] of Object.entries(parsed)) {
      if (!Array.isArray(rows)) continue
      out[jobId] = rows.filter(
        (r): r is CronRunRecord =>
          typeof r === 'object' &&
          r !== null &&
          typeof (r as CronRunRecord).id === 'string' &&
          typeof (r as CronRunRecord).startedAt === 'number' &&
          typeof (r as CronRunRecord).finishedAt === 'number',
      )
    }
    return out
  } catch {
    return {}
  }
}

async function saveRunHistory(map: Record<string, CronRunRecord[]>): Promise<void> {
  await mkdir(dirname(RUN_HISTORY_FILE), { recursive: true })
  const tmp = RUN_HISTORY_FILE + `.${process.pid}.${++_writeCounter}.tmp`
  await writeFile(tmp, JSON.stringify(map, null, 2))
  await rename(tmp, RUN_HISTORY_FILE)
}

async function appendRunHistory(record: CronRunRecord): Promise<void> {
  try {
    const history = await loadRunHistory()
    const prev = history[record.jobId] ?? []
    history[record.jobId] = [record, ...prev].slice(0, MAX_RUN_HISTORY_PER_JOB)
    await saveRunHistory(history)
  } catch (err) {
    logger.warn(`appendRunHistory failed for ${record.jobId}`, {
      jobId: record.jobId,
      errorClass: stableCronErrorClass(err),
    })
  }
}

async function loadRetryState(): Promise<Map<string, CronRetryEntry>> {
  if (!existsSync(RETRY_STATE_FILE)) return new Map()
  try {
    const parsed = JSON.parse(await readFile(RETRY_STATE_FILE, 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return new Map()
    const out = new Map<string, CronRetryEntry>()
    for (const [jobId, value] of Object.entries(parsed)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const row = value as Partial<CronRetryEntry>
      const phase = row.phase === 'delivery' ? 'delivery' : 'execution'
      const validOutput = phase === 'execution' || (
        typeof row.outputFile === 'string' &&
        row.outputFile === basename(row.outputFile) &&
        row.outputFile.length >= 1 && row.outputFile.length <= 240
      )
      const deliveryId = typeof row.deliveryId === 'string' && /^[A-Za-z0-9._:-]{8,128}$/.test(row.deliveryId)
        ? row.deliveryId
        : cronDeliveryId(jobId, Number(row.dueMinuteKey))
      if (
        Number.isSafeInteger(row.dueMinuteKey) &&
        typeof row.schedule === 'string' && row.schedule.length <= 128 &&
        Number.isSafeInteger(row.failures) &&
        Number(row.failures) >= (phase === 'delivery' ? 0 : 1) &&
        (phase === 'delivery' || Number(row.failures) < CRON_MAX_ATTEMPTS) &&
        Number.isSafeInteger(row.nextAttemptAt) && Number(row.nextAttemptAt) >= 0 &&
        typeof row.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(row.code) &&
        validOutput
      ) {
        out.set(jobId, {
          dueMinuteKey: row.dueMinuteKey!, schedule: row.schedule!, failures: row.failures!,
          nextAttemptAt: row.nextAttemptAt!, code: row.code!, phase,
          ...(phase === 'delivery' ? { outputFile: row.outputFile! } : {}),
          deliveryId,
        })
      }
    }
    return out
  } catch {
    return new Map()
  }
}

async function saveRetryState(map: Map<string, CronRetryEntry>): Promise<void> {
  await mkdir(dirname(RETRY_STATE_FILE), { recursive: true })
  const tmp = RETRY_STATE_FILE + `.${process.pid}.${++_writeCounter}.tmp`
  await writeFile(tmp, JSON.stringify(Object.fromEntries(map), null, 2))
  await rename(tmp, RETRY_STATE_FILE)
}

/**
 * Stage 1: fill occurrence.delegateJobId from the durable job UNIQUE key when
 * Enqueue succeeded and the JSON projection crashed before write.
 */
export function backfillCronOccurrenceDelegateJobs(
  store: DelegateJobStore,
  occurrenceDir: string = OCCURRENCE_DIR,
): number {
  if (!existsSync(occurrenceDir)) return 0
  let n = 0
  let names: string[]
  try {
    names = readdirSync(occurrenceDir)
  } catch {
    return 0
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const filePath = join(occurrenceDir, name)
    let row: CronOccurrenceRecord
    try {
      row = JSON.parse(readFileSync(filePath, 'utf8')) as CronOccurrenceRecord
    } catch {
      continue
    }
    if (row?.version !== 1 || row.delegateJobId) continue
    if (typeof row.jobId !== 'string' || !Number.isSafeInteger(row.dueMinuteKey)) continue
    const key = cronDelegateIdempotencyKey(row.jobId, row.dueMinuteKey)
    const job = store.findByIdempotencyKey(key)
    if (!job) continue
    durableJsonWrite(filePath, { ...row, delegateJobId: job.id, updatedAt: Date.now() })
    n += 1
  }
  return n
}

export type CronDelegateHeartbeat = {
  /** Stop beating. Idempotent; safe from any `finally`. */
  stop: () => void
  /** Test/observability seam: beats actually delivered so far. */
  beats: () => number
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

/**
 * OCV5-164: real liveness heartbeat for a claimed cron occurrence.
 *
 * The heartbeat-timeout reaper judges `last_activity_at`, and a cron row has
 * no runner-attached 15s interval like `_runDelegateTaskCore` does. Protocol
 * events cannot stand in for one: `tool_use_detected` is consumed inside
 * sessionManager and never reaches `onEvent`, so a legitimate long tool call
 * (host/Bash/npm test) produces zero events for far longer than the 30min
 * timeout while the session's own stdout watchdog still considers it alive.
 * Beating on a timer keeps the durable row's liveness aligned with the
 * session-level idle policy instead of a weaker signal.
 *
 * A failed touch means the fence is gone or the row already went terminal
 * (e.g. the reaper won): stop beating and interrupt the child session, the
 * same closeout the delegate path performs on `casHeartbeat` failure — so we
 * never leave "ledger says failed, subprocess still running".
 */
export function startCronDelegateHeartbeat(args: {
  store: DelegateJobStore
  jobId: string
  fence: { claimToken: string; fencingEpoch: number }
  sessionKey?: string
  intervalMs?: number
  interrupt?: (sessionKey: string) => boolean | void
  log?: { warn: (msg: string, meta?: Record<string, unknown>) => void }
  setIntervalFn?: typeof setInterval
  clearIntervalFn?: typeof clearInterval
}): CronDelegateHeartbeat {
  const intervalMs = args.intervalMs ?? DELEGATE_LEASE_HEARTBEAT_MS
  const setIntervalFn = args.setIntervalFn ?? setInterval
  const clearIntervalFn = args.clearIntervalFn ?? clearInterval
  const capturedSessionKey = args.sessionKey
  let beats = 0
  let timer: ReturnType<typeof setInterval> | null = null
  let closed = false
  const stop = (): void => {
    if (closed) return
    closed = true
    if (timer) {
      clearIntervalFn(timer)
      timer = null
    }
  }
  const closeout = (reason: string): void => {
    if (closed) return
    stop()
    if (!capturedSessionKey) {
      args.log?.warn('cron delegate heartbeat lost fence; child sessionKey missing', {
        jobId: args.jobId,
        reason,
      })
      return
    }
    let interrupted: boolean | void = false
    try {
      interrupted = args.interrupt?.(capturedSessionKey)
    } catch (err) {
      args.log?.warn('cron delegate heartbeat interrupt failed', {
        jobId: args.jobId,
        sessionKey: capturedSessionKey,
        reason,
        errorClass: stableCronErrorClass(err),
      })
      return
    }
    args.log?.warn('cron delegate heartbeat lost fence; interrupted child session', {
      jobId: args.jobId,
      sessionKey: capturedSessionKey,
      reason,
      interrupted: interrupted === true,
    })
  }
  timer = setIntervalFn(() => {
    if (closed) return
    beats += 1
    let ok = false
    try {
      ok = args.store.touchActivity(args.jobId, args.fence)
    } catch {
      // A transient sqlite error must not kill a healthy occurrence; the next
      // beat retries and the reaper is still the backstop. Do not treat the
      // throw as a successful touch and do not close out as a fence reject.
      return
    }
    if (!ok) closeout('touch_activity_rejected')
  }, intervalMs)
  timer.unref?.()
  return { stop, beats: () => beats }
}

async function loadOccurrenceRecords(): Promise<CronOccurrenceRecord[]> {
  if (!existsSync(OCCURRENCE_DIR)) return []
  const records: CronOccurrenceRecord[] = []
  for (const name of await readdir(OCCURRENCE_DIR)) {
    if (!name.endsWith('.json')) continue
    try {
      const row = JSON.parse(await readFile(join(OCCURRENCE_DIR, name), 'utf8')) as CronOccurrenceRecord
      if (
        row?.version === 1 &&
        typeof row.deliveryId === 'string' &&
        name === `${row.deliveryId}.json` &&
        typeof row.jobId === 'string' &&
        Number.isSafeInteger(row.dueMinuteKey) &&
        typeof row.schedule === 'string' &&
        typeof row.sessionKey === 'string'
      ) records.push(row)
    } catch {
      // Invalid/torn records are fail-closed and never authorize execution.
    }
  }
  return records
}

/** Atomically write a YAML file by writing to a unique .tmp then renaming. */
async function atomicWriteYaml(filePath: string, data: unknown): Promise<void> {
  const tmp = filePath + `.${process.pid}.${++_writeCounter}.tmp`
  await writeFile(tmp, stringifyYaml(data))
  await rename(tmp, filePath)
}

// Minimal crontab matcher: 5 fields, supports *, */N, N, N,M, N-M
// Uses user's timezone (TZ env var or default Asia/Shanghai) instead of UTC
function getLocalDate(): Date {
  const tz = process.env.TZ || 'Asia/Shanghai'
  try {
    const str = new Date().toLocaleString('en-US', { timeZone: tz })
    return new Date(str)
  } catch {
    return new Date() // fallback to server local time
  }
}

export function cronMatches(expr: string, d?: Date): boolean {
  const local = d ?? getLocalDate()
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return false
  const vals = [
    local.getMinutes(),
    local.getHours(),
    local.getDate(),
    local.getMonth() + 1,
    local.getDay(),
  ]
  for (let i = 0; i < 5; i++) {
    if (!fieldMatches(fields[i], vals[i])) return false
  }
  return true
}

function fieldMatches(field: string, val: number): boolean {
  for (const part of field.split(',')) {
    if (matchPart(part, val)) return true
  }
  return false
}
function matchPart(part: string, val: number): boolean {
  if (part === '*') return true
  const stepMatch = part.match(/^(.+)\/(\d+)$/)
  if (stepMatch) {
    const base = stepMatch[1]
    const step = Number(stepMatch[2])
    if (base === '*') return val % step === 0
    const range = base.split('-')
    if (range.length === 2) {
      const start = Number(range[0])
      const end = Number(range[1])
      return val >= start && val <= end && (val - start) % step === 0
    }
    return false
  }
  const rangeMatch = part.match(/^(\d+)-(\d+)$/)
  if (rangeMatch) {
    const start = Number(rangeMatch[1])
    const end = Number(rangeMatch[2])
    return val >= start && val <= end
  }
  const n = Number(part)
  if (!Number.isNaN(n)) return n === val
  return false
}

/** 单字段的取值边界(matcher 语义:dow 用 getDay() 取 0-6,7 永不命中)。 */
interface CronFieldSpec {
  label: string
  min: number
  max: number
  /** dow=7 是"周日应写 0"的常见笔误,越界时追加提示。 */
  sundayHint?: boolean
}

const CRON_FIELDS: readonly CronFieldSpec[] = [
  { label: 'minute', min: 0, max: 59 },
  { label: 'hour', min: 0, max: 23 },
  { label: 'day-of-month', min: 1, max: 31 },
  { label: 'month', min: 1, max: 12 },
  { label: 'day-of-week', min: 0, max: 6, sundayHint: true },
]

function cronValueError(n: number, raw: string, spec: CronFieldSpec): string | null {
  if (n < spec.min || n > spec.max) {
    const hint = spec.sundayHint && n === 7 ? ' (use 0 for Sunday)' : ''
    return `${spec.label} field "${raw}" out of range ${spec.min}-${spec.max}${hint}`
  }
  return null
}

function cronRangeError(startStr: string, endStr: string, raw: string, spec: CronFieldSpec): string | null {
  return (
    cronValueError(Number(startStr), startStr, spec) ??
    cronValueError(Number(endStr), endStr, spec) ??
    (Number(startStr) > Number(endStr)
      ? `${spec.label} field "${raw}" has an inverted range (${startStr} > ${endStr})`
      : null)
  )
}

function cronPartError(part: string, spec: CronFieldSpec): string | null {
  const { label } = spec
  // 空 part:matcher 里 Number('')===0 会误匹配 0(尾逗号 / 连续逗号)——显式拒绝。
  if (part === '') return `${label} field has an empty part (stray or trailing comma)`
  if (part === '*') return null
  // step 形态 base/S:matcher 只认 base ∈ {*, N-M} 且 S 为正整数;数字底的 step
  // (如 5/2)matcher 恒 false,*/0 因 val%0===NaN 永不命中——都拒绝。
  const slash = part.indexOf('/')
  if (slash !== -1) {
    const base = part.slice(0, slash)
    const step = part.slice(slash + 1)
    if (!/^\d+$/.test(step) || Number(step) < 1) {
      return `${label} field "${part}" has invalid step "${step}" (step must be an integer >= 1)`
    }
    if (base === '*') return null
    const range = base.match(/^(\d+)-(\d+)$/)
    if (!range) {
      return `${label} field "${part}" has invalid step base "${base}" (only * or N-M can take a step)`
    }
    return cronRangeError(range[1], range[2], part, spec)
  }
  const range = part.match(/^(\d+)-(\d+)$/)
  if (range) return cronRangeError(range[1], range[2], part, spec)
  if (/^\d+$/.test(part)) return cronValueError(Number(part), part, spec)
  return `${label} field "${part}" is not a valid cron term`
}

/**
 * 校验 crontab 表达式的字段数与每字段的数值范围/形态。返回 null=合法,否则返回具体
 * 错误信息(英文,指明字段与非法值,如 `minute field "60" out of range 0-59`)。
 *
 * 与 matcher(cronMatches/matchPart)严格对齐——只接受 matcher 真正能命中的形态:
 * 星号、N、N-M(N<=M)、星号/S(S>=1)、N-M/S(S>=1)、以及以上的逗号列表。
 * (形态描述用"星号"是因为字面星号斜杠会终止本块注释。)
 * 纯字符正则(旧实现)拦不住越界与静默失效写法:AI 走 create_reminder 幻觉出的
 * `60 25 * * *` 能过旧校验却让 cronMatches 永不命中(落库即失效)。
 */
export function validateCronSchedule(expr: string): string | null {
  const trimmed = expr.trim()
  const fields = trimmed === '' ? [] : trimmed.split(/\s+/)
  if (fields.length !== 5) {
    return `expected 5 fields (minute hour dom month dow), got ${fields.length}`
  }
  for (let i = 0; i < 5; i++) {
    const spec = CRON_FIELDS[i]
    for (const part of fields[i].split(',')) {
      const err = cronPartError(part, spec)
      if (err) return err
    }
  }
  return null
}

// ── Bounded catch-up (see file header) ──────────────────────────────────────

/** Parse OC_CRON_CATCHUP_MIN. Default 15; "0" disables catch-up; invalid/negative
 *  → default (fail-safe: a garbage env never silently turns catch-up off). */
export function getCatchupMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_CATCHUP_MIN
  if (raw === undefined || raw.trim() === '') return 15
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return 15
  return Math.trunc(n)
}

/**
 * Decide, for a single job, which minute (if any) should fire on this tick, and
 * return the minuteKey to record into lastRun — or null if nothing is due.
 *
 * Pure & side-effect-free so it can be unit-tested without a live scheduler /
 * sessions. tick() layers agent-existence + hidden-agent checks on top and only
 * writes lastRun with the returned key.
 *
 * Two clocks, deliberately separated:
 *   - real epoch ms (nowEpoch, minute boundaries) → minuteKey / createdAt compare.
 *     Cross-restart idempotency lives here; must not drift with the TZ view.
 *   - wall-clock view (localNow, already TZ-shifted by getLocalDate) → cronMatches.
 *     Shifting it back k minutes with getTime()-k*60000 keeps the same TZ offset,
 *     so matching a past minute uses the same calendar fields the live tick would.
 *
 * Current minute wins over any catch-up. Catch-up scans k=1..catchupMin looking
 * for the MOST RECENT missed match and fires only that one; older misses are
 * intentionally dropped (collapse a long sleep to a single run). The most-recent
 * miss's guards (lastRun strictly behind it; its fire boundary >= createdAt)
 * subsume all older misses, so breaking at the first match loses nothing.
 */
export function resolveDueMinute(
  job: Pick<CronJob, 'id' | 'schedule' | 'createdAt'>,
  lastRun: Record<string, number>,
  nowEpoch: number,
  localNow: Date,
  catchupMin: number,
): number | null {
  const nowMinuteKey = Math.floor(nowEpoch / 60_000)
  const last = lastRun[job.id]
  // Current minute: exact same rule as the pre-catch-up scheduler.
  if (cronMatches(job.schedule, localNow) && (last === undefined || last < nowMinuteKey)) {
    return nowMinuteKey
  }
  if (catchupMin <= 0) return null
  for (let k = 1; k <= catchupMin; k++) {
    // Subtracting exact 60000-ms multiples preserves the sub-minute remainder,
    // so this minuteKey equals nowMinuteKey - k regardless of nowEpoch's offset.
    const missedMinuteKey = nowMinuteKey - k
    const localCandidate = new Date(localNow.getTime() - k * 60_000)
    if (!cronMatches(job.schedule, localCandidate)) continue
    // Most recent missed match. Fire once iff we have not already run at/after
    // this minute AND the schedule point is not older than the job's creation.
    // createdAt compared against the minute's fire boundary (missedMinuteKey*60000):
    // a cron nominally fires at the minute start, so a job created strictly after
    // that boundary never actually missed this fire — refuse it (false catch-up).
    const notYetRun = last === undefined || last < missedMinuteKey
    const afterCreation =
      job.createdAt === undefined || missedMinuteKey * 60_000 >= job.createdAt
    if (notYetRun && afterCreation) return missedMinuteKey
    // Most recent miss is stale (already run) or predates creation; all older
    // misses are even more so → stop, do not catch up further.
    return null
  }
  return null
}

/** Selects the exact occurrence owned by a job. A valid persisted retry takes
 * precedence over current/catch-up matches, so high-frequency schedules cannot
 * merge a newer occurrence into an older failed delivery. */
export function resolveCronOccurrence(
  job: Pick<CronJob, 'id' | 'schedule' | 'createdAt'>,
  lastRun: Record<string, number>,
  retry: CronRetryEntry | undefined,
  nowEpoch: number,
  localNow: Date,
  catchupMin: number,
): number | null {
  if (retry && retry.schedule === job.schedule) {
    // Execution retries are stale once the occurrence is consumed. Delivery
    // outbox entries are different: submit/tool execution was intentionally
    // consumed before the send, and the archived payload must still drain.
    if (
      retry.phase !== 'delivery' &&
      lastRun[job.id] !== undefined && lastRun[job.id]! >= retry.dueMinuteKey
    ) return null
    if (retry.nextAttemptAt > nowEpoch) return null
    return retry.dueMinuteKey
  }
  return resolveDueMinute(job, lastRun, nowEpoch, localNow, catchupMin)
}

// ── Runtime quotas (container API create/update paths only) ──────────────────

/** OC_CRON_MAX_JOBS: cap total jobs in cron.yaml. Default 50, "0"/invalid → 50.
 *  Only enforced on addJob (API/tool create), never on personal seed. */
export function getMaxJobs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_MAX_JOBS
  if (raw === undefined || raw.trim() === '') return 50
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 50
  return Math.trunc(n)
}

/** OC_CRON_MAX_PER_HOUR: cap how many minutes in an hour a schedule may hit.
 *  Default 12 (=every 5 minutes). "0"/invalid → 12. */
export function getMaxPerHour(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_CRON_MAX_PER_HOUR
  if (raw === undefined || raw.trim() === '') return 12
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 12
  return Math.trunc(n)
}

/**
 * Count how many of minutes 0-59 the schedule's minute field matches — i.e. the
 * per-hour firing frequency for schedules whose other fields let the hour run.
 * Uses the same matcher (fieldMatches) as execution so the quota can never
 * disagree with what actually fires. Returns 0 for an invalid expression
 * (validateCronSchedule already rejects those upstream).
 */
export function countMinuteHitsPerHour(schedule: string): number {
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) return 0
  const minuteField = fields[0]
  let hits = 0
  for (let m = 0; m <= 59; m++) {
    if (fieldMatches(minuteField, m)) hits++
  }
  return hits
}

/**
 * Return an English rejection message (透传给模型) when a schedule fires more
 * often than OC_CRON_MAX_PER_HOUR per hour, else null. Prefixed with
 * `Invalid cron schedule` so tool callers surface it consistently with the
 * range/shape validator; the message tells the model how to fix it (5-min floor).
 * (字面星号斜杠会终止本块注释,故文中用 "N-minute" 而非符号写法。)
 */
export function frequencyQuotaError(
  schedule: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const max = getMaxPerHour(env)
  const hits = countMinuteHitsPerHour(schedule)
  if (hits > max) {
    return (
      `Invalid cron schedule "${schedule}": fires ${hits} times per hour, ` +
      `exceeding the limit of ${max}. Use a coarser minute field ` +
      `(recommended minimum interval is 5 minutes) or raise OC_CRON_MAX_PER_HOUR.`
    )
  }
  return null
}

export class CronScheduler {
  /** OCV5-22 phase 0: optional shared job store. Unset = today's occurrence JSON is still the execution right. */
  public delegateJobs?: DelegateJobStore
  /**
   * OCV5-164 cron liveness heartbeat cadence. Production keeps the 15s lease
   * beat; tests shorten it so a real interval can be exercised without a
   * 15s wall-clock wait. Not an env knob — the reaper's timeout is.
   */
  public delegateHeartbeatMs: number = DELEGATE_LEASE_HEARTBEAT_MS
  /**
   * Test seam: injected clock for the execution heartbeat. Production keeps
   * the real timers. Not an env knob.
   */
  public heartbeatSetInterval: typeof setInterval = setInterval
  public heartbeatClearInterval: typeof clearInterval = clearInterval
  /**
   * Test seam: awaited after origin-session claim/ACK and before archive.
   * Production unset. Lets tests prove origin creates no local heartbeat
   * while archive is still pending.
   */
  public afterOriginClaim?: () => void | Promise<void>
  private timer: NodeJS.Timeout | null = null
  private bootTickTimer: NodeJS.Timeout | null = null
  private stopped = false
  private running = false
  private readonly activeHeartbeats = new Set<CronDelegateHeartbeat>()
  /** Reference to last-active-channel map for heartbeat session routing.
   *  Shape must stay in sync with Gateway's `lastActiveChannel` — the
   *  `userId` field was added so gateway can route heartbeats per-user. */
  public lastActiveChannel?: Map<
    string,
    {
      channel: string
      peerId: string
      sessionKey: string
      userId: string
      at: number
    }
  >
  /** Master wake-index push config; null on personal/dev (no master env) → every
   *  maybePushCronIndex is a cheap no-op. Read once in start() (env is fixed for
   *  the process lifetime), so a personal container never even computes the index. */
  private cronIndexCfg: V3WechatOutboundConfig | null = null
  /** Last (nextFireAt, enabledCount) actually reported to master. Push only when
   *  the value changes — avoids a POST every tick. Updated optimistically (before
   *  the fire-and-forget send resolves): a dropped push is recovered by master's
   *  periodic rescan, so we trade at-least-once for far fewer POSTs. */
  private lastCronIndex: CronIndexPayload | null = null
  /**
   * 与 Gateway.channels 同一权威来源。未接线时只接受 local/webchat
   * (内建通道),避免测试与个人版无 adapter 时误拒。
   */
  public getRegisteredDeliverChannels: () => Iterable<string> = () => []
  /** job.id → 连续「余额不足」失败次数(内存态,容器重启清零 —— 失败仍在就会重新累积,
   *  最多多试 CREDIT_FAIL_PAUSE_THRESHOLD 轮,可接受)。成功产出即清零。 */
  private creditFailStreak = new Map<string, number>()
  /** Retry state is persisted and bound to the exact due minute + schedule.
   * It survives catch-up expiry/restarts and cannot be mixed with a newer fire. */
  private retryState = new Map<string, CronRetryEntry>()
  /** Prevents overlapping manual "Run Now" triggers for the same job id. */
  private activeManualRuns = new Set<string>()

  private async persistRetryState(): Promise<void> {
    await saveRetryState(this.retryState)
  }

  private async persistLastRun(map: Record<string, number>): Promise<void> {
    await saveLastRun(map)
  }

  private async stageDeliveryOutbox(
    job: CronJob,
    dueMinuteKey: number,
    nowEpoch: number,
    outputFile: string,
  ): Promise<void> {
    const entry: CronRetryEntry = {
      dueMinuteKey,
      schedule: job.schedule,
      failures: 0,
      nextAttemptAt: nowEpoch,
      code: 'DELIVERY_PENDING',
      phase: 'delivery',
      outputFile,
      deliveryId: cronDeliveryId(job.id, dueMinuteKey),
    }
    this.retryState.set(job.id, entry)
    try {
      await this.persistRetryState()
    } catch (err) {
      this.retryState.delete(job.id)
      throw err
    }
  }

  constructor(
    private config: OpenClaudeConfig,
    private sessions: SessionManager,
    private onDeliver: (
      text: string,
      job: CronJob,
      delivery?: CronDeliveryContext,
    ) => void | Promise<void>,
    private onOriginSessionFire?: (
      job: CronJob,
      delivery: CronDeliveryContext,
    ) => Promise<CronOriginFireResult>,
    private projectPorts?: CronProjectPorts,
  ) {}

  setProjectPorts(ports: CronProjectPorts): void {
    this.projectPorts = ports
  }

  private async resolveJobProject(job: CronJob): Promise<CronProjectResolution> {
    if (this.projectPorts) return resolveCronFireProject(job, this.projectPorts)
    const norm = normalizeCronProject(job)
    if (norm.projectMode === 'fixed' && !norm.boardProjectId) {
      return { ok: false, mode: 'fixed', reason: 'fixed_project_missing' }
    }
    return {
      ok: true,
      boardProjectId: norm.boardProjectId,
      mode: norm.projectMode,
      source: norm.projectMode === 'fixed' ? 'job_fixed' : 'follow_no_ports',
    }
  }

  /**
   * Push the derived wake-index payload to master when it changed since the last
   * report. Fire-and-forget; no-op entirely when master env absent.
   */
  private maybePushCronIndex(file: CronFile): void {
    if (!this.cronIndexCfg) return
    const payload = deriveCronIndexPayload(file, new Date())
    if (
      this.lastCronIndex &&
      this.lastCronIndex.nextFireAt === payload.nextFireAt &&
      this.lastCronIndex.enabledCount === payload.enabledCount
    ) {
      return
    }
    this.lastCronIndex = payload
    void postCronIndex(payload, { config: this.cronIndexCfg }).catch(() => {})
  }

  async start(): Promise<void> {
    // Read wake-index config once (env fixed for process lifetime).
    this.cronIndexCfg = readV3CronIndexConfig()
    const initialFile = await ensureCronFile()
    // Seed master with the current index right after boot so a just-restarted
    // container advertises its next fire even before the first tick.
    this.maybePushCronIndex(initialFile)
    // Tick once per minute
    this.timer = setInterval(() => {
      if (this.stopped) return
      if (!this.running) this.tick().catch((err) => logger.error('tick failed', {
        errorClass: stableCronErrorClass(err),
      }))
    }, 60_000)
    // Fire an initial tick 10s after boot (not immediate, to avoid startup race).
    // Track the handle so stop() can cancel it during shutdown.
    this.bootTickTimer = setTimeout(() => {
      this.bootTickTimer = null
      if (this.stopped) return
      this.tick().catch(() => {})
    }, 10_000)
    logger.info('scheduler started')
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.bootTickTimer) clearTimeout(this.bootTickTimer)
    this.bootTickTimer = null
    this.stopExecutionHeartbeats()
  }

  /** Test/observability: how many execution heartbeats are currently armed. */
  get activeExecutionHeartbeatCount(): number {
    return this.activeHeartbeats.size
  }

  private registerExecutionHeartbeat(hb: CronDelegateHeartbeat): CronDelegateHeartbeat {
    this.activeHeartbeats.add(hb)
    return {
      stop: () => {
        hb.stop()
        this.activeHeartbeats.delete(hb)
      },
      beats: hb.beats,
    }
  }

  private stopExecutionHeartbeats(): void {
    for (const hb of [...this.activeHeartbeats]) {
      try {
        hb.stop()
      } catch {
        // Shutdown must still clear the set even if one stop throws.
      }
    }
    this.activeHeartbeats.clear()
  }

  private async tick(): Promise<void> {
    if (this.stopped) return
    this.running = true
    try {
      const file = await ensureCronFile()
      // Load lastRun once at the start of the tick — all updates accumulate in
      // memory and are flushed in a single write at the end, eliminating the
      // concurrent read-modify-write race condition.
      const lastRun = await loadLastRun()
      this.retryState = await loadRetryState()
      const now = new Date()
      const localNow = getLocalDate()
      const agentsConfig = await readAgentsConfig()
      const occurrenceRecords = await loadOccurrenceRecords()
      const pendingOccurrenceJobs = new Set(
        occurrenceRecords.filter((row) => row.state !== 'delivered').map((row) => row.jobId),
      )

      // Cleanup: remove completed oneshot jobs from yaml (require lastRun so manually paused unexecuted oneshots are preserved)
      const before = file.jobs.length
      file.jobs = file.jobs.filter((j) => !(
        j.oneshot && j.enabled === false && Boolean(lastRun[j.id]) && !this.retryState.has(j.id) &&
        !pendingOccurrenceJobs.has(j.id)
      ))
      if (file.jobs.length < before) {
        await atomicWriteYaml(paths.cronYaml, file)
      }

      // Cleanup: delete output files older than 7 days
      this._cleanupOldOutputs().catch(() => {})

      const catchupMin = getCatchupMinutes()
      let lastRunDirty = false
      let retryStateDirty = false
      const completedRetryIds = new Set<string>()
      const liveJobs = new Map(file.jobs.map((job) => [job.id, job]))
      for (const occurrence of occurrenceRecords) {
        const job = liveJobs.get(occurrence.jobId)
        if (!job || job.schedule !== occurrence.schedule) continue
        const recovery = classifyCronOccurrenceRecovery(
          occurrence,
          occurrence.state === 'executing' ? readOccurrenceTape(occurrence.deliveryId) : [],
        )
        if (
          job.resume === 'origin-session' &&
          (occurrence.state === 'executing' || occurrence.state === 'completed')
        ) {
          // executing/completed mean the inject durably happened (runOrigin-
          // SessionJob marks executing only after a successful inject). The
          // local-path inbound idempotency is in-memory, so at-most-once:
          // never re-dispatch across a restart. Consume lastRun so recurring
          // schedules cannot re-fire this same minute through catch-up.
          if (occurrence.state === 'executing') {
            settleOccurrence(occurrence, 'execution_terminal')
          } else {
            settleOccurrence(occurrence)
          }
          if (lastRun[job.id] === undefined || lastRun[job.id]! < occurrence.dueMinuteKey) {
            lastRun[job.id] = occurrence.dueMinuteKey
            lastRunDirty = true
          }
          completedRetryIds.add(job.id)
          continue
        }
        if (recovery === 'rerun') {
          if (occurrence.state === 'executing') {
            writeOccurrence({ ...occurrence, state: 'prepared', updatedAt: Date.now() })
          }
          const existing = this.retryState.get(job.id)
          if (!existing || existing.deliveryId !== occurrence.deliveryId) {
            this.retryState.set(job.id, {
              dueMinuteKey: occurrence.dueMinuteKey,
              schedule: occurrence.schedule,
              failures: 1,
              nextAttemptAt: 0,
              code: 'OCCURRENCE_PREPARED',
              phase: 'execution',
              deliveryId: occurrence.deliveryId,
            })
            retryStateDirty = true
          }
        } else if (recovery === 'deliver_only' && (job.deliver ?? 'local') === 'local') {
          // Execution and archive are already durable; local delivery is a
          // no-op, so a crash between markCompleted and markDelivered is done.
          settleOccurrence(occurrence)
        } else if (recovery === 'deliver_only') {
          const outputFile = occurrence.outputFile
          const existing = this.retryState.get(job.id)
          if (
            outputFile && outputFile === basename(outputFile) &&
            !(existing?.phase === 'delivery' && existing.deliveryId === occurrence.deliveryId)
          ) {
            this.retryState.set(job.id, {
              dueMinuteKey: occurrence.dueMinuteKey,
              schedule: occurrence.schedule,
              failures: 0,
              nextAttemptAt: 0,
              code: 'DELIVERY_PENDING',
              phase: 'delivery',
              outputFile,
              deliveryId: occurrence.deliveryId,
            })
            retryStateDirty = true
          }
        } else if (recovery === 'unknown') {
          if (lastRun[job.id] === undefined || lastRun[job.id]! < occurrence.dueMinuteKey) {
            lastRun[job.id] = occurrence.dueMinuteKey
            lastRunDirty = true
          }
          const existing = this.retryState.get(job.id)
          if (existing?.deliveryId === occurrence.deliveryId) {
            this.retryState.delete(job.id)
            retryStateDirty = true
          }
          job.enabled = false
          await atomicWriteYaml(paths.cronYaml, file)
          settleOccurrence(occurrence, 'needs_confirmation')
          if (isUserInitiatedCronJob(job)) {
            const label = job.label || job.id
            try {
              await this.onDeliver(
                `⏸️ 定时任务「${label}」上次执行中断，外部操作结果无法确认。` +
                  `为避免重复操作已自动暂停；请确认结果后再重新启用。`,
                (job.deliver ?? 'local') === 'local'
                  ? { ...job, deliver: 'webchat' }
                  : job,
                {
                  dueMinuteKey: occurrence.dueMinuteKey,
                  deliveryId: occurrence.deliveryId,
                },
              )
            } catch (err) {
              logger.warn(`needs-confirmation notice failed for ${job.id}`, {
                jobId: job.id,
                errorClass: stableCronErrorClass(err),
              })
            }
          }
        } else if (recovery === 'done') {
          settleOccurrence(occurrence)
        }
      }
      // A replaced/disabled job must not inherit an old occurrence. A retry
      // whose due minute was already durably consumed is stale after a crash
      // between last-run save and retry-file cleanup, so prune it without run.
      for (const [jobId, retry] of this.retryState) {
        const job = liveJobs.get(jobId)
        const consumed = lastRun[jobId] !== undefined && lastRun[jobId]! >= retry.dueMinuteKey
        const predatesCreation = job?.createdAt !== undefined && retry.dueMinuteKey * 60_000 < job.createdAt
        if (
          !job ||
          (job.enabled === false && !job.oneshot) ||
          job.schedule !== retry.schedule ||
          (consumed && retry.phase !== 'delivery') ||
          predatesCreation
        ) {
          this.retryState.delete(jobId)
          retryStateDirty = true
        }
      }
      try {
        for (const job of file.jobs ?? []) {
          if (this.stopped) break
          const existingRetry = this.retryState.get(job.id)
          if (job.enabled === false && !(job.oneshot && existingRetry)) continue
          // A persisted retry owns its original occurrence even after the
          // catch-up window expires. New high-frequency occurrences wait until
          // this one reaches success/permanent failure/exhaustion.
          const dueMinuteKey = resolveCronOccurrence(
            job, lastRun, existingRetry, now.getTime(), localNow, catchupMin,
          )
          if (dueMinuteKey === null) continue
          const deliveryContext: CronDeliveryContext = {
            dueMinuteKey,
            deliveryId: existingRetry?.deliveryId ?? cronDeliveryId(job.id, dueMinuteKey),
          }
          let cronClaimFence: { claimToken: string; fencingEpoch: number } | undefined
          let cronDelegateJobId: string | undefined
          let cronHeartbeat: CronDelegateHeartbeat | undefined
          const runStartedAt = Date.now()
          const runCapture: CronRunCapture = {}
          let outcome: CronRunOutcome
          if (existingRetry?.phase === 'delivery') {
            outcome = await this.retryArchivedDelivery(job, existingRetry)
          } else if (isHiddenSystemAgentId(job.agent)) {
            logger.warn(`job ${job.id}: hidden system agent rejected`, {
              jobId: job.id,
              agent: job.agent,
            })
            outcome = { kind: 'terminal_failure', code: 'HIDDEN_SYSTEM_AGENT' }
          } else {
            const agent = agentsConfig.agents.find((a) => a.id === job.agent)
            if (!agent) {
              logger.warn(`job ${job.id}: agent ${job.agent} not found`, {
                jobId: job.id,
                agent: job.agent,
              })
              outcome = { kind: 'terminal_failure', code: 'AGENT_NOT_FOUND' }
            } else {
              try {
                outcome = await this.runJob(job, agent, {
                  consumeOccurrence: async () => {
                    let delegateJobId: string | undefined
                    if (isDelegateSmEnabled() && this.delegateJobs) {
                      const origin =
                        job.resume === 'origin-session'
                          ? parseOriginWebchatSessionKey(job.sourceSessionKey || '')
                          : null
                      const enq = enqueueCronOccurrenceJob(this.delegateJobs, {
                        cronJobId: job.id,
                        dueMinuteKey,
                        agentId: agent.id,
                        sessionKey: `agent:${agent.id}:cron:dm:${job.id}:${deliveryContext.deliveryId}`,
                        parentSessionKey: origin?.sessionKey,
                        callbackOriginSessionKey: origin?.sessionKey,
                        callbackOriginUserId: job.sourceUserId,
                      })
                      if ('error' in enq) throw new Error('cron delegate enqueue capacity')
                      delegateJobId = enq.jobId
                      cronDelegateJobId = enq.jobId
                    }
                    const record: CronOccurrenceRecord = {
                      version: 1,
                      deliveryId: deliveryContext.deliveryId,
                      jobId: job.id,
                      dueMinuteKey,
                      schedule: job.schedule,
                      state: 'prepared',
                      sessionKey: `agent:${agent.id}:cron:dm:${job.id}:${deliveryContext.deliveryId}`,
                      tapeEvents: 0,
                      updatedAt: Date.now(),
                      ...(delegateJobId ? { delegateJobId } : {}),
                    }
                    const existing = readOccurrence(deliveryContext.deliveryId)
                    if (!existing) writeOccurrence(record)
                    this.retryState.set(job.id, {
                      dueMinuteKey,
                      schedule: job.schedule,
                      failures: Math.max(1, existingRetry?.failures ?? 1),
                      nextAttemptAt: 0,
                      code: 'OCCURRENCE_PREPARED',
                      phase: 'execution',
                      deliveryId: deliveryContext.deliveryId,
                    })
                    await this.persistRetryState()
                    retryStateDirty = false
                    if (job.oneshot && job.enabled !== false) {
                      job.enabled = false
                      await saveCronFile(await ensureCronFile(), job)
                    }
                  },
                  markSubmitStarted: async () => {
                    const record = readOccurrence(deliveryContext.deliveryId)
                    const isOrigin = job.resume === 'origin-session'
                    // origin-session settle retries re-enter after the inject
                    // already durably happened; the occurrence may legally be
                    // executing/completed for this same deliveryId. Never
                    // regress state, never throw on that re-entry.
                    const tolerated =
                      isOrigin &&
                      (record?.state === 'executing' || record?.state === 'completed')
                    if (!record || (record.state !== 'prepared' && !tolerated))
                      throw new Error('cron occurrence is not prepared')
                    if (isDelegateSmEnabled() && this.delegateJobs && record?.delegateJobId) {
                      const claimed = claimCronDelegateExecution(
                        this.delegateJobs,
                        record.delegateJobId,
                      )
                      cronClaimFence = claimed
                      const latest = readOccurrence(deliveryContext.deliveryId) ?? record
                      writeOccurrence({
                        ...latest,
                        state: latest.state === 'prepared' ? 'executing' : latest.state,
                        delegateClaimToken: claimed.claimToken,
                        delegateFencingEpoch: claimed.fencingEpoch,
                        updatedAt: Date.now(),
                      })
                    } else if (record.state === 'prepared') {
                      writeOccurrence({ ...record, state: 'executing', updatedAt: Date.now() })
                    }
                    if (!isOrigin) {
                      // origin-session must NOT consume lastRun here: settle
                      // failures after this point stay retryable, and
                      // resolveCronOccurrence treats lastRun >= dueMinuteKey
                      // as consumed. The loop tail / restart recovery records
                      // lastRun for origin outcomes instead.
                      lastRun[job.id] = dueMinuteKey
                      await this.persistLastRun(lastRun)
                      lastRunDirty = false
                    }
                  },
                  beginExecutionHeartbeat: () => {
                    if (this.stopped) {
                      throw new CronExecutionRejectedError()
                    }
                    if (!(isDelegateSmEnabled() && this.delegateJobs && cronClaimFence)) return
                    const record = readOccurrence(deliveryContext.deliveryId)
                    const jobId = record?.delegateJobId ?? cronDelegateJobId
                    if (!jobId) return
                    const sessionKey =
                      record?.sessionKey ??
                      `agent:${agent.id}:cron:dm:${job.id}:${deliveryContext.deliveryId}`
                    // Confirm the claim-time fence still owns the durable row
                    // immediately before submit. No await sits between this
                    // CAS and sessions.submit. A stale owner must not start
                    // work or interrupt the new owner's session.
                    let owned = false
                    try {
                      owned = this.delegateJobs.touchActivity(jobId, cronClaimFence)
                    } catch (err) {
                      logger.warn(`job ${job.id} execution fence touch failed`, {
                        jobId: job.id,
                        errorClass: stableCronErrorClass(err),
                      })
                      throw err
                    }
                    if (!owned) {
                      throw new CronExecutionRejectedError(
                        'cron execution fence is no longer valid',
                        'FENCE_REJECTED',
                      )
                    }
                    cronHeartbeat = this.registerExecutionHeartbeat(
                      startCronDelegateHeartbeat({
                        store: this.delegateJobs,
                        jobId,
                        fence: cronClaimFence,
                        sessionKey,
                        intervalMs: this.delegateHeartbeatMs,
                        interrupt: (key) => this.sessions.interrupt(key),
                        log: logger,
                        setIntervalFn: this.heartbeatSetInterval,
                        clearIntervalFn: this.heartbeatClearInterval,
                      }),
                    )
                  },
                  endExecutionHeartbeat: () => {
                    cronHeartbeat?.stop()
                    cronHeartbeat = undefined
                  },
                  recordEvent: (event) => {
                    const record = readOccurrence(deliveryContext.deliveryId)
                    if (!record || record.state !== 'executing') return
                    const tapeEvents = appendOccurrenceTape(deliveryContext.deliveryId, event)
                    writeOccurrence({ ...record, tapeEvents, updatedAt: Date.now() })
                  },
                  markCompleted: async (outputFile) => {
                    const record = readOccurrence(deliveryContext.deliveryId)
                    if (!record) throw new Error('cron occurrence record missing')
                    writeOccurrence({
                      ...record,
                      state: 'completed',
                      outputFile,
                      updatedAt: Date.now(),
                    })
                  },
                  markDelivered: async () => {
                    const record = readOccurrence(deliveryContext.deliveryId)
                    if (!record) return
                    settleOccurrence(record)
                  },
                  markDeliveryTerminal: async () => {
                    const record = readOccurrence(deliveryContext.deliveryId)
                    if (!record) return
                    settleOccurrence(record, 'delivery_terminal')
                  },
                  stageDelivery: async (outputFile) => {
                    await this.stageDeliveryOutbox(
                      job, dueMinuteKey, now.getTime(), outputFile,
                    )
                    const record = readOccurrence(deliveryContext.deliveryId)
                    if (record) writeOccurrence({
                      ...record,
                      state: 'delivery_pending',
                      outputFile,
                      updatedAt: Date.now(),
                    })
                    retryStateDirty = false
                  },
                  recoverInterruptedExecution: async () => {
                    const record = readOccurrence(deliveryContext.deliveryId)
                    if (!record || record.state !== 'executing') return false
                    if (!cronExecutionTapeIsReplaySafe(readOccurrenceTape(record.deliveryId))) {
                      return false
                    }
                    writeOccurrence({ ...record, state: 'prepared', updatedAt: Date.now() })
                    return true
                  },
                }, deliveryContext, runCapture)
              } catch (err) {
                logger.error(`job ${job.id} execution failed`, {
                  jobId: job.id,
                  errorClass: stableCronErrorClass(err),
                })
                // Unknown exceptions are conservative terminal failures. Once
                // submit may have started, replaying a fresh isolated session
                // can duplicate non-idempotent tool side effects.
                outcome = { kind: 'terminal_failure', code: 'EXECUTION_ERROR' }
              } finally {
                // OCV5-164: execution is over on every path (success, throw,
                // terminal failure). Stop beating before settle so the row's
                // liveness cannot outlive the work it represents.
                cronHeartbeat?.stop()
                cronHeartbeat = undefined
              }
            }
          }
          if (outcome.kind === 'retryable_failure') {
            const planned = planCronRetry(this.retryState.get(job.id) ?? existingRetry, {
              dueMinuteKey,
              schedule: job.schedule,
              nowEpoch: now.getTime(),
              code: outcome.code,
              phase: outcome.retry?.phase,
              outputFile: outcome.retry?.phase === 'delivery' ? outcome.retry.outputFile : undefined,
              deliveryId: deliveryContext.deliveryId,
            })
            if (planned.kind === 'retry') {
              this.retryState.set(job.id, planned.entry)
              // Persist immediately. Execution retries exist only before
              // submit, so replay is safe. Delivery retries already have both
              // a consumed occurrence and a persisted pending outbox; if this
              // update fails, the older outbox still prevents agent replay.
              await this.persistRetryState()
              retryStateDirty = false
              logger.warn(`job ${job.id} will retry after transient failure`, {
                jobId: job.id,
                code: outcome.code,
                attempt: planned.entry.failures,
                retryInMs: planned.delayMs,
                dueMinuteKey,
              })
              continue
            }
            logger.warn(`job ${job.id} exhausted transient retries`, {
              jobId: job.id,
              code: outcome.code,
              attempts: planned.attempts,
              dueMinuteKey,
            })
            if (job.resume === 'origin-session') {
              await this.notifyOriginSessionDropped(job, deliveryContext, 'exhausted')
            }
            outcome = { kind: 'terminal_failure', code: 'RETRY_EXHAUSTED' }
          }
          if (outcome.kind === 'terminal_failure') {
            const occurrence = readOccurrence(deliveryContext.deliveryId)
            if (occurrence?.state === 'executing' && outcome.code === 'EXECUTION_ERROR') {
              job.enabled = false
              await saveCronFile(await ensureCronFile(), job)
              settleOccurrence(occurrence, 'needs_confirmation')
              if (isUserInitiatedCronJob(job)) {
                const label = job.label || job.id
                try {
                  await this.onDeliver(
                    `⏸️ 定时任务「${label}」执行中断，外部操作结果无法确认。` +
                      `为避免重复操作已自动暂停；请确认结果后再重新启用。`,
                    (job.deliver ?? 'local') === 'local'
                      ? { ...job, deliver: 'webchat' }
                      : job,
                    deliveryContext,
                  )
                } catch (err) {
                  logger.warn(`needs-confirmation notice failed for ${job.id}`, {
                    jobId: job.id,
                    errorClass: stableCronErrorClass(err),
                  })
                }
              }
            } else if (occurrence?.state === 'prepared' || occurrence?.state === 'executing') {
              settleOccurrence(occurrence, 'execution_terminal')
            }
          }
          const occ = readOccurrence(deliveryContext.deliveryId)
          const dlg =
            occ?.delegateJobId ??
            cronDelegateJobId ??
            (isDelegateSmEnabled() && this.delegateJobs
              ? this.delegateJobs.findByIdempotencyKey(
                  cronDelegateIdempotencyKey(job.id, dueMinuteKey),
                )?.id
              : undefined)
          if (isDelegateSmEnabled() && this.delegateJobs && dlg) {
            const silent = outcome.kind === 'silent'
            const failed = outcome.kind === 'terminal_failure'
            let fence = cronClaimFence
            if (
              !fence &&
              occ?.delegateClaimToken &&
              occ.delegateFencingEpoch !== undefined
            ) {
              fence = {
                claimToken: occ.delegateClaimToken,
                fencingEpoch: occ.delegateFencingEpoch,
              }
            }
            const originCompleted =
              !failed && !silent && job.resume === 'origin-session'
            const extraBody = originCompleted
              ? {
                  output: buildCronOriginResumeText(job),
                  cronContinuation: buildCronContinuationEnvelope(job, {
                    mode: job.projectMode,
                    boardProjectId: job.boardProjectId,
                  }),
                }
              : undefined
            const snapAtSettle = this.delegateJobs.snapshotOf(dlg)
            const keepDelivered =
              snapAtSettle?.callbackState === 'delivered' ||
              (originCompleted && !isDelegateNotifierEffective())
            settleCronDelegateJob(
              this.delegateJobs,
              dlg,
              failed ? 'failed' : silent ? 'skipped_silent' : 'completed',
              fence,
              failed && 'code' in outcome ? String(outcome.code) : undefined,
              extraBody,
              keepDelivered ? { callbackState: 'delivered' } : undefined,
            )
          }
          // Record the minute that actually fired (catch-up records the missed
          // minute M, not "now") so it stays idempotent across restarts.
          // For oneshot jobs, flush lastRun immediately before disabling in cron.yaml
          // so concurrent background-state readers never observe enabled=false && lastRunAt=null.
          lastRun[job.id] = dueMinuteKey
          lastRunDirty = true
          if (job.oneshot) {
            try {
              await this.persistLastRun(lastRun)
              lastRunDirty = false
            } finally {
              job.enabled = false
              await saveCronFile(await ensureCronFile(), job)
            }
          }
          if (this.retryState.has(job.id)) completedRetryIds.add(job.id)
          const runFinishedAt = Date.now()
          const runStatus: CronRunStatus =
            outcome.kind === 'completed'
              ? 'succeeded'
              : outcome.kind === 'silent'
                ? 'silent'
                : 'failed'
          const runCode = 'code' in outcome ? outcome.code : null
          await appendRunHistory({
            id: `sched-${dueMinuteKey}-${runFinishedAt.toString(36)}`,
            jobId: job.id,
            trigger: 'scheduled',
            status: runStatus,
            startedAt: runStartedAt,
            finishedAt: runFinishedAt,
            durationMs: Math.max(0, runFinishedAt - runStartedAt),
            summary: runCapture.summary ?? null,
            error:
              runStatus === 'failed'
                ? humanizeCronErrorCode(runCode, runCapture.error)
                : null,
            code: runCode,
            delivered: runCapture.delivered ?? false,
            outputFile: runCapture.outputFile ?? null,
          })
        }
      } finally {
        // Ordering is intentional:durably consume the due minute before deleting
        // its retry entry. A crash in between leaves a delivery outbox to drain
        // (never a reason to execute the agent again).
        if (lastRunDirty) {
          await this.persistLastRun(lastRun)
        }
        for (const jobId of completedRetryIds) {
          this.retryState.delete(jobId)
          retryStateDirty = true
        }
        if (retryStateDirty) await this.persistRetryState()
      }
      // Refresh master's wake index if the derived (nextFireAt, enabledCount)
      // changed this tick (jobs may have been disabled by oneshot cleanup/run).
      // Fire-and-forget; personal version (no master env) no-ops.
      this.maybePushCronIndex(file)
    } finally {
      // Tick-level fallback: any leaked execution heartbeat must not outlive
      // the tick, including throw paths that skipped the per-job finally.
      this.stopExecutionHeartbeats()
      this.running = false
    }
  }

  private async retryArchivedDelivery(job: CronJob, retry: CronRetryEntry): Promise<CronRunOutcome> {
    if (
      retry.phase !== 'delivery' || !retry.outputFile ||
      retry.outputFile !== basename(retry.outputFile)
    ) {
      return { kind: 'terminal_failure', code: 'DELIVERY_PAYLOAD_INVALID' }
    }
    let text: string
    try {
      text = await readFile(join(paths.cronOutputsDir, retry.outputFile), 'utf8')
    } catch (err) {
      const missing = typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT'
      logger.warn(`delivery payload read failed for ${job.id}`, {
        jobId: job.id,
        code: missing ? 'DELIVERY_PAYLOAD_MISSING' : 'DELIVERY_PAYLOAD_READ_FAILED',
        errorClass: stableCronErrorClass(err),
      })
      if (missing) {
        const deliveryId = retry.deliveryId ?? cronDeliveryId(job.id, retry.dueMinuteKey)
        const occurrence = readOccurrence(deliveryId)
        if (occurrence) settleOccurrence(occurrence, 'delivery_terminal')
        return { kind: 'terminal_failure', code: 'DELIVERY_PAYLOAD_MISSING' }
      }
      return {
            kind: 'retryable_failure', code: 'DELIVERY_PAYLOAD_READ_FAILED',
            retry: { phase: 'delivery', outputFile: retry.outputFile },
          }
    }
    try {
      await this.onDeliver(text.trim(), job, {
        dueMinuteKey: retry.dueMinuteKey,
        deliveryId: retry.deliveryId ?? cronDeliveryId(job.id, retry.dueMinuteKey),
      })
      const deliveryId = retry.deliveryId ?? cronDeliveryId(job.id, retry.dueMinuteKey)
      const occurrence = readOccurrence(deliveryId)
      if (occurrence) settleOccurrence(occurrence)
      return { kind: 'completed' }
    } catch (err) {
      const failure = deliveryFailureOutcome(err)
      logger.warn(`archived delivery failed for ${job.id}`, {
        jobId: job.id,
        code: failure.code,
        errorClass: stableCronErrorClass(err),
        retryable: failure.kind === 'retryable_failure',
      })
      if (failure.kind === 'retryable_failure')
        return { ...failure, retry: { phase: 'delivery', outputFile: retry.outputFile } }
      const deliveryId = retry.deliveryId ?? cronDeliveryId(job.id, retry.dueMinuteKey)
      const occurrence = readOccurrence(deliveryId)
      if (occurrence) settleOccurrence(occurrence, 'delivery_terminal')
      return failure
    }
  }

  /**
   * Enqueue job id for this occurrence. Prefers the JSON projection, then the
   * durable UNIQUE key so a mocked/crashed consumeOccurrence still stamps.
   */
  private resolveCronDelegateJobId(
    job: CronJob,
    deliveryContext: CronDeliveryContext,
  ): string | undefined {
    const occ = readOccurrence(deliveryContext.deliveryId)
    if (occ?.delegateJobId) return occ.delegateJobId
    if (!this.delegateJobs) return undefined
    return this.delegateJobs.findByIdempotencyKey(
      cronDelegateIdempotencyKey(job.id, deliveryContext.dueMinuteKey),
    )?.id
  }

  /**
   * Durable generation lock for the Completer origin-session leg. Must land
   * before the inject side effect so a crash cannot leave a marker-free row
   * for a later Notifier generation to dlgcb-replay. Does not claim the
   * execution lease: claiming first would make retryable inject failures
   * unclaimable and would let boot AdoptOrKill silence a prepared occurrence.
   */
  private stampLegacyCronGeneration(jobId: string): boolean {
    if (!this.delegateJobs) return false
    const snap = this.delegateJobs.snapshotOf(jobId)
    if (!snap) return false
    const fence = snap.claimToken
      ? { claimToken: snap.claimToken, fencingEpoch: snap.fencingEpoch }
      : undefined
    return this.delegateJobs.patchNotifyIntent(
      jobId,
      {
        notifyLane: CRON_CALLBACK_LEGACY_LANE,
        notifyId: delegateNotifyId(jobId, 1),
      },
      fence,
    )
  }

  /**
   * Durable inject-success receipt. Written immediately after Completer
   * origin-session fire returns injected, still without claiming the
   * execution lease. Restart seeing callback_state=delivered must settle
   * without calling onOriginSessionFire again.
   */
  private ackLegacyCronInject(jobId: string): boolean {
    if (!this.delegateJobs) return false
    if (!this.stampLegacyCronGeneration(jobId)) return false
    const snap = this.delegateJobs.snapshotOf(jobId)
    if (!snap) return false
    if (snap.callbackState === 'delivered') return true
    const fence = snap.claimToken
      ? { claimToken: snap.claimToken, fencingEpoch: snap.fencingEpoch }
      : undefined
    return this.delegateJobs.patchCallbackState(jobId, 'delivered', fence)
  }

  /**
   * origin-session fire: inject a new inbound into the creating conversation.
   * If that conversation is gone, skip (do not isolated-run / lastActive-broadcast),
   * disable recurring jobs (the origin can never come back) and leave a status
   * notice so the task does not vanish silently.
   *
   * Ordering: stamp the Completer generation (legacy-completer) BEFORE inject;
   * write callback_state=delivered immediately AFTER inject success; claim via
   * markSubmitStarted only after that receipt. A retryable inject failure
   * (session busy, network, master down) leaves the occurrence 'prepared',
   * lastRun untouched, and the job queued, so the same leg retries this
   * deliveryId. Restart distinguishes:
   *   - stamped + callback none → retry Completer key once (inject not done)
   *   - stamped + callback delivered → ACK, do not re-fire (inject done)
   * Flag-on boot seeing legacy-completer still keeps the Completer key instead
   * of dlgcb-replay. After a restart, 'executing' and 'completed' origin
   * occurrences settle without re-dispatch (at-most-once, see the recovery
   * block in checkAndRun).
   */
  private async runOriginSessionJob(
    job: CronJob,
    durability: CronRunDurabilityHooks,
    deliveryContext: CronDeliveryContext,
    project: Extract<CronProjectResolution, { ok: true }>,
  ): Promise<CronRunOutcome> {
    job.projectMode = project.mode
    job.boardProjectId = project.mode === 'fixed' ? project.boardProjectId : null
    try {
      await durability.consumeOccurrence()
    } catch (err) {
      logger.warn(`job ${job.id} origin-session occurrence persist failed`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
      return { kind: 'retryable_failure', code: 'OCCURRENCE_PERSIST_FAILED' }
    }
    if (this.stopped) {
      return { kind: 'terminal_failure', code: 'SCHEDULER_STOPPED' }
    }
    const dlgJobId = this.resolveCronDelegateJobId(job, deliveryContext)
    const dlgSnap =
      dlgJobId && this.delegateJobs ? this.delegateJobs.snapshotOf(dlgJobId) : undefined
    const injectAcked = dlgSnap?.callbackState === 'delivered'
    const legacyOwned = isLegacyCronOriginLane(dlgSnap?.notifyLane)
    // Flag-on Completer skips inject only when this occurrence is not already
    // owned by the Completer generation. A pre-inject crash that stamped
    // legacy-completer must retry the same leg / same cron-origin-* key.
    // A post-inject crash that already wrote delivered must not re-fire.
    const useLegacyLeg = !isDelegateNotifierEffective() || (legacyOwned && !injectAcked)
    let result: CronOriginFireResult
    try {
      if (injectAcked) {
        result = { kind: 'injected' }
      } else {
        // This is a NEW scheduled execution even when it resumes an old parent.
        // Already-ACKed delivery recovery above is not a new execution and must
        // remain settleable after uninstall/readiness loss.
        await resolveRuntimeExecutionAgent({ id: job.agent })
        if (useLegacyLeg && dlgJobId) this.stampLegacyCronGeneration(dlgJobId)
        result = await fireCronOriginWithEpochBump({
          useLegacyLeg, maxCallbackEpoch: NOTIFY_MAX_CALLBACK_EPOCH, job, project, deliveryContext, readOccurrence, writeOccurrence,
          onOriginSessionFire: (j, c) => this.onOriginSessionFire!(j, c),
          notifyOriginSessionDropped: (j, c, r) => this.notifyOriginSessionDropped(j, c, r),
          logger,
        })
      }
    } catch (err) {
      logger.warn(`job ${job.id} origin-session inject threw`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
      return { kind: 'retryable_failure', code: 'ORIGIN_SESSION_INJECT_FAILED' }
    }
    if (result.kind === 'retryable_failure' || result.kind === 'terminal_failure') {
      return result
    }
    if (
      !injectAcked &&
      useLegacyLeg &&
      result.kind === 'injected' &&
      dlgJobId &&
      this.delegateJobs
    ) {
      if (!this.ackLegacyCronInject(dlgJobId)) {
        logger.warn(`job ${job.id} origin-session inject ack failed`, {
          jobId: job.id,
        })
        return { kind: 'retryable_failure', code: 'ORIGIN_SESSION_ACK_FAILED' }
      }
    }
    const skipped = result.kind === 'fallback'
    try {
      await durability.markSubmitStarted?.()
    } catch (err) {
      if (isCronDelegateClaimDenied(err)) {
        logger.warn(`job ${job.id} origin-session delegate claim denied`, {
          jobId: job.id,
          reason: err.reason,
          state: err.state,
        })
        return {
          kind: 'terminal_failure',
          code: err.reason === 'terminal' ? 'DELEGATE_JOB_TERMINAL' : 'DELEGATE_CLAIM_DENIED',
        }
      }
      logger.warn(`job ${job.id} origin-session markSubmitStarted failed`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
      return { kind: 'retryable_failure', code: 'ORIGIN_SESSION_SETTLE_FAILED' }
    }
    // Origin-session does not own a local execution heartbeat. The original
    // conversation keeps SessionManager liveness; this path only injects/ACKs.
    if (this.afterOriginClaim) await this.afterOriginClaim()
    if (
      !isDelegateNotifierEffective() &&
      result.kind === 'injected' &&
      this.delegateJobs
    ) {
      const stamped = readOccurrence(deliveryContext.deliveryId)
      if (
        stamped?.delegateJobId &&
        stamped.delegateClaimToken &&
        stamped.delegateFencingEpoch !== undefined
      ) {
        this.delegateJobs.patchNotifyIntent(
          stamped.delegateJobId,
          {
            notifyLane: CRON_CALLBACK_LEGACY_LANE,
            notifyId: delegateNotifyId(stamped.delegateJobId, 1),
          },
          {
            claimToken: stamped.delegateClaimToken,
            fencingEpoch: stamped.delegateFencingEpoch,
          },
        )
      }
    }
    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const outPath = join(paths.cronOutputsDir, `${job.id}-${ts}.md`)
    try {
      await mkdir(dirname(outPath), { recursive: true })
      await writeFile(
        outPath,
        skipped
          ? `[origin-session skipped]\n${job.prompt}\n`
          : `[origin-session injected]\n${job.prompt}\n`,
      )
    } catch (err) {
      logger.warn(`job ${job.id} origin-session output archive failed`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
      return { kind: 'terminal_failure', code: 'OUTPUT_ARCHIVE_FAILED' }
    }
    try {
      await durability.markCompleted?.(basename(outPath))
      await durability.markDelivered?.()
    } catch (err) {
      logger.warn(`job ${job.id} origin-session durability mark failed`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
      return { kind: 'retryable_failure', code: 'ORIGIN_SESSION_SETTLE_FAILED' }
    }
    if (skipped) {
      // A deleted origin conversation never comes back: a recurring job would
      // skip-and-notify every tick, so persist-disable it (insufficient_credits
      // pause precedent). Notify after the durable marks so settle retries
      // cannot double-send the notice.
      if (!job.oneshot && job.enabled !== false) {
        job.enabled = false
        try {
          await saveCronFile(await ensureCronFile(), job)
        } catch (err) {
          logger.warn(`job ${job.id} origin-session gone disable failed`, {
            jobId: job.id,
            errorClass: stableCronErrorClass(err),
          })
        }
      }
      await this.notifyOriginSessionDropped(job, deliveryContext, 'gone')
    }
    logger.info(`job ${job.id} origin-session ${skipped ? 'skipped' : 'injected'}`, {
      jobId: job.id,
      board_project_id: project.boardProjectId,
      projectMode: project.mode,
      source: project.source,
    })
    return skipped ? { kind: 'silent' } : { kind: 'completed' }
  }

  /**
   * 状态变更通知(同 insufficient_credits 自动暂停的先例):origin-session 任务
   * 被跳过/放弃时必须留下用户可见痕迹,凌驾 deliver=local。通知失败仅告警。
   */
  private async notifyOriginSessionDropped(
    job: CronJob,
    delivery: CronDeliveryContext,
    reason: 'gone' | 'exhausted',
  ): Promise<void> {
    if (!isUserInitiatedCronJob(job)) return
    const label = job.label || job.id
    const text =
      reason === 'gone'
        ? `⏭️ 定时任务「${label}」已跳过：创建它的对话已不存在，无法回到原对话续跑。` +
          `${job.oneshot ? '' : '任务已自动停用。'}如仍需要请重新创建。`
        : `⏸️ 定时任务「${label}」已放弃本次续跑：多次重试仍无法注入原对话` +
          `（如会话持续占线或网络异常）。请稍后在原对话手动继续或重新创建任务。`
    try {
      await this.onDeliver(
        text,
        (job.deliver ?? 'local') === 'local' ? { ...job, deliver: 'webchat' } : job,
        delivery,
      )
    } catch (err) {
      logger.warn(`origin-session drop notice failed for ${job.id}`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
    }
  }

  private async runJob(
    job: CronJob,
    agent: AgentDef,
    durability: CronRunDurabilityHooks,
    deliveryContext: CronDeliveryContext = {
      dueMinuteKey: Math.floor(Date.now() / 60_000),
      deliveryId: cronDeliveryId(job.id, Math.floor(Date.now() / 60_000)),
    },
    capture?: CronRunCapture,
  ): Promise<CronRunOutcome> {
    logger.info(`running job ${job.id}`, { jobId: job.id, heartbeat: !!job.heartbeat })

    const project = await this.resolveJobProject(job)
    if (!project.ok) {
      logger.warn(`job ${job.id} project fail-closed`, {
        jobId: job.id,
        reason: project.reason,
        projectMode: project.mode,
        board_project_id: job.boardProjectId ?? null,
      })
      if (capture) capture.error = humanizeCronErrorCode(project.reason.toUpperCase())
      if (isUserInitiatedCronJob(job) && !capture?.skipAutoDisable) {
        const shouldAutoDisable = !job.oneshot && job.enabled !== false
        let autoDisabled = false
        if (shouldAutoDisable) {
          job.enabled = false
          try {
            await saveCronFile(await ensureCronFile(), job)
            autoDisabled = true
          } catch (err) {
            logger.warn(`job ${job.id} project fail-closed disable failed`, {
              jobId: job.id,
              reason: project.reason,
              errorClass: stableCronErrorClass(err),
            })
          }
        }
        try {
          await this.onDeliver(
            formatCronProjectFailClosedNotice(job, project.reason, autoDisabled),
            (job.deliver ?? 'local') === 'local' ? { ...job, deliver: 'webchat' } : job,
            deliveryContext,
          )
        } catch (err) {
          logger.warn(`project fail-closed notice failed for ${job.id}`, {
            jobId: job.id,
            reason: project.reason,
            errorClass: stableCronErrorClass(err),
          })
        }
      }
      return { kind: 'terminal_failure', code: project.reason.toUpperCase() }
    }
    logger.info(`job ${job.id} project`, {
      jobId: job.id,
      board_project_id: project.boardProjectId,
      projectMode: project.mode,
      source: project.source,
    })

    const originConflict = checkCronOriginModelConflict(job)
    if (originConflict) {
      logger.error(`job ${job.id} origin-session model/effort conflict rejected`, {
        jobId: job.id,
        agent: agent.id,
        model: job.model,
        effort: job.effort,
      })
      if (capture) capture.error = originConflict
      if (isUserInitiatedCronJob(job) && !capture?.skipAutoDisable) {
        const label = job.label || job.id
        try {
          await this.onDeliver(
            `⚠️ 定时任务「${label}」未执行：${originConflict}。请移除该任务的 model/effort 或改用独立会话模式。`,
            (job.deliver ?? 'local') === 'local' ? { ...job, deliver: 'webchat' } : job,
            deliveryContext,
          )
        } catch (err) {
          logger.warn(`origin conflict notice failed for ${job.id}`, {
            jobId: job.id,
            errorClass: stableCronErrorClass(err),
          })
        }
      }
      return { kind: 'terminal_failure', code: 'CRON_ORIGIN_MODEL_CONFLICT' }
    }

    if (job.resume === 'origin-session' && job.sourceSessionKey && this.onOriginSessionFire) {
      const originOutcome = await this.runOriginSessionJob(job, durability, deliveryContext, project)
      if (capture) {
        if (originOutcome.kind === 'completed') {
          capture.summary = '已投递到原对话执行'
          capture.delivered = true
        } else if (originOutcome.kind === 'silent') {
          capture.summary = '原对话不可用，已跳过本次投递'
        } else {
          capture.error = humanizeCronErrorCode(originOutcome.code)
        }
      }
      return originOutcome
    }

    // Isolated session per execution for ALL jobs (heartbeat included).
    // Sharing the user's main session polluted conversation history and, when
    // the heartbeat turn crashed mid-execution, left a broken trailing turn
    // that caused the user's follow-up messages to return "本轮响应为空".
    // Delivery still targets the user's last-active channel via server.ts
    // (see onDeliver), which reads lastActiveChannel independently.
    const sessionKey = `agent:${agent.id}:cron:dm:${job.id}:${deliveryContext.deliveryId}`

    // OCV5-825: 显式模型与 effort 解析 — 严禁黑盒静默将 Codex 等模型降级为其他模型。
    // 优先采用用户显式指定的 job.model / job.effort;未指定时沿用 agent/config 默认。
    // 若最终落到不支持非交互计费且未豁免的引擎,显式报错提示(不静默偷换模型)。
    const executionAgent = (await resolveRuntimeExecutionAgent(agent)).agent
    const modelResolution = await resolveCronJobExecution({
      jobId: job.id,
      explicitModel: job.model,
      explicitEffort: job.effort,
      agent: executionAgent,
      defaultModel: this.config.defaults.model,
    })
    if (!modelResolution.ok) {
      logger.error(`job ${job.id} model resolution rejected (no silent downgrade)`, {
        jobId: job.id,
        agent: agent.id,
        code: modelResolution.code,
        reason: modelResolution.message,
      })
      if (capture) capture.error = modelResolution.message
      if (!modelResolution.retryable && isUserInitiatedCronJob(job) && !capture?.skipAutoDisable) {
        const label = job.label || job.id
        try {
          await this.onDeliver(
            `⚠️ 定时任务「${label}」未执行：${modelResolution.message}`,
            (job.deliver ?? 'local') === 'local' ? { ...job, deliver: 'webchat' } : job,
            deliveryContext,
          )
        } catch (err) {
          logger.warn(`model rejection notice failed for ${job.id}`, {
            jobId: job.id,
            errorClass: stableCronErrorClass(err),
          })
        }
      }
      return {
        kind: modelResolution.retryable ? 'retryable_failure' : 'terminal_failure',
        code: modelResolution.code,
      }
    }
    const cronExec = modelResolution.execution
    const cronModel = modelResolution.model
    const cronEffort = modelResolution.effort

    let session: Awaited<ReturnType<SessionManager['getOrCreate']>>
    try {
      session = await this.sessions.getOrCreate({
        sessionKey,
        agent: executionAgent,
        ...(cronModel ? { model: cronModel } : {}),
        ...localExecutionOverride(cronExec),
        channel: 'cron',
        peerId: job.id,
        title: job.heartbeat ? '[heartbeat]' : `[cron] ${job.id}`,
        // Tag this run as a cron workload so CCB stamps
        // `cc_workload=cron;` into the attribution billing-header.
        workload: 'cron',
        projectId: project.boardProjectId,
        runContext: createRunContextDescriptor({
          runId: `cron:${job.id}:${deliveryContext.deliveryId}`,
          boardProjectId: project.boardProjectId,
          channel: 'cron',
          agentId: agent.id,
          sessionKey,
          persistSnapshot: Boolean(project.boardProjectId),
        }),
      })
    } catch (err) {
      // No submit/tool execution has started, so a bounded retry is safe.
      logger.warn(`job ${job.id} session creation failed`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
      return { kind: 'retryable_failure', code: 'SESSION_CREATE_FAILED' }
    }
    try {
      await durability.consumeOccurrence()
    } catch (err) {
      await this.sessions.destroySession(sessionKey).catch(() => {})
      logger.warn(`job ${job.id} occurrence persistence failed before submit`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
      return { kind: 'retryable_failure', code: 'OCCURRENCE_PERSIST_FAILED' }
    }
    let output = ''
    let currentSegment = ''
    let currentSegmentMessageId: string | undefined
    let finalSegment = ''
    let submitError: unknown = null
    try {
      await durability.markSubmitStarted?.()
    } catch (err) {
      await this.sessions.destroySession(sessionKey).catch(() => {})
      if (isCronDelegateClaimDenied(err)) {
        logger.warn(`job ${job.id} delegate claim denied before submit`, {
          jobId: job.id,
          reason: err.reason,
          state: err.state,
        })
        return {
          kind: 'terminal_failure',
          code: err.reason === 'terminal' ? 'DELEGATE_JOB_TERMINAL' : 'DELEGATE_CLAIM_DENIED',
        }
      }
      logger.warn(`job ${job.id} markSubmitStarted failed at durable submit boundary`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
      // markSubmitStarted is itself the durable boundary: its implementation
      // may have persisted `executing` before a later fsync/last-run write
      // failed. The caller cannot distinguish "nothing happened" from "the
      // owned occurrence crossed the boundary", so automatic replay is unsafe.
      // Let tick() settle an executing occurrence as needs_confirmation; a
      // still-prepared occurrence is consumed terminally without replay.
      return { kind: 'terminal_failure', code: 'EXECUTION_ERROR' }
    }
    try {
      if (this.stopped) {
        throw new CronExecutionRejectedError()
      }
      durability.beginExecutionHeartbeat?.()
      await this.sessions.submit(
        session,
        job.prompt,
        (e) => {
          durability.recordEvent?.(e)
          if (e.kind !== 'block') return
          if (e.block.kind === 'tool_use' || e.block.kind === 'tool_result') {
            currentSegment = ''
            currentSegmentMessageId = undefined
            return
          }
          if (e.block.kind === 'text') {
            output += e.block.text
            if (!e.block.parentToolUseId) {
              const msgId = e.block.messageId
              if (currentSegment.length > 0 && msgId !== currentSegmentMessageId) {
                currentSegment = ''
              }
              currentSegmentMessageId = msgId
              currentSegment += e.block.text
              if (currentSegment.trim()) finalSegment = currentSegment
            }
          }
        },
        // effortLevel: 优先采用 job.effort,未指定则用模型默认档位
        cronEffort,
        // model: 与 getOrCreate 同源;未显式指定且非权威覆写时为 undefined(沿用 agent 默认)。
        cronModel,
      )
    } catch (err) {
      submitError = err
    } finally {
      // Execution scope ends as soon as submit settles (success, throw, or
      // shutdown reject). Stop the lease heartbeat synchronously before any
      // destroy/archive await so a hung destroy cannot keep renewing.
      try {
        durability.endExecutionHeartbeat?.()
      } catch (err) {
        logger.warn(`job ${job.id} endExecutionHeartbeat failed`, {
          jobId: job.id,
          errorClass: stableCronErrorClass(err),
        })
      }
      // All jobs use isolated sessions — always destroy, even if submit()
      // threw, otherwise the subprocess + resume-map entry would leak until
      // the eviction loop catches it on the next sweep. begin/end hook
      // failures still take this path.
      await this.sessions
        .destroySession(sessionKey)
        .catch((err) =>
          logger.warn(`destroySession failed for ${job.id}`, {
            jobId: job.id,
            errorClass: stableCronErrorClass(err),
          }),
        )
    }
    if (submitError instanceof CronExecutionRejectedError) {
      logger.warn(`job ${job.id} skipped submit`, {
        jobId: job.id,
        code: submitError.code,
      })
      return { kind: 'terminal_failure', code: submitError.code }
    }
    if (
      typeof submitError === 'object' &&
      submitError !== null &&
      ((submitError as { code?: unknown }).code === 'SCHEDULER_STOPPED' ||
        (submitError as { code?: unknown }).code === 'FENCE_REJECTED')
    ) {
      const code = (submitError as { code: 'SCHEDULER_STOPPED' | 'FENCE_REJECTED' }).code
      logger.warn(`job ${job.id} skipped submit`, { jobId: job.id, code })
      return { kind: 'terminal_failure', code }
    }
    // Persist output
    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const outPath = join(paths.cronOutputsDir, `${job.id}-${ts}.md`)
    let archivedOutputFile: string | null = null
    try {
      await mkdir(dirname(outPath), { recursive: true })
      await writeFile(outPath, output)
      archivedOutputFile = basename(outPath)
      if (capture) capture.outputFile = archivedOutputFile
    } catch (err) {
      logger.warn(`job ${job.id} output archive failed`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
    }
    if (submitError !== null) {
      if (capture) {
        capture.error =
          submitError instanceof Error && submitError.message.trim()
            ? summarizeCronOutput(submitError.message)
            : '执行过程中发生异常'
      }
      logger.warn(`job ${job.id} submit failed after execution began`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(submitError),
      })
      if (await durability.recoverInterruptedExecution?.()) {
        return { kind: 'retryable_failure', code: 'SAFE_CHECKPOINT_RECOVERY' }
      }
      return { kind: 'terminal_failure', code: 'EXECUTION_ERROR' }
    }
    // Skip delivery for silence markers AND genuinely empty output. The empty
    // case covers subprocess crashes / API failures mid-turn: without this
    // guard, the user sees an orphan "💓 heartbeat" card with no content.
    const trimmed = output.trim()
    if (!trimmed) {
      logger.warn(`job ${job.id} produced empty output`, { jobId: job.id })
      return { kind: 'terminal_failure', code: 'EMPTY_OUTPUT' }
    }
    const silent = classifySilentCronOutput(output, {
      heartbeat: job.heartbeat === true,
      finalSegment,
    })
    if (silent.silent) {
      if (!archivedOutputFile) return { kind: 'terminal_failure', code: 'OUTPUT_ARCHIVE_FAILED' }
      if (capture) capture.summary = summarizeCronOutput(trimmed)
      await durability.markCompleted?.(archivedOutputFile)
      await durability.markDelivered?.()
      logger.info(`job ${job.id} silent/empty, not delivering`, {
        jobId: job.id,
        reason: silent.reason,
      })
      return { kind: 'silent' }
    }

    // 引擎 API 错误产出 = 失败,不是结果。CCB 把上游失败以 "API Error: …" 文本块
    // 流出(不抛),若不识别就会被当正常产出送达 —— 线上事故:402 余额不足叠加
    // 高频 schedule,同一段错误文本被离线兜底反复写成站内信。处理:
    //   - 一律不送达裸错误文本(用户视角它不是任务结果);
    //   - insufficient_credits 是持续性失败 → 连续 CREDIT_FAIL_PAUSE_THRESHOLD 次
    //     持久化停用任务,并送**一条**明确的暂停通知(状态变更通知,凌驾 deliver=local);
    //   - 其余错误类(rate_limited/upstream/bad_request)视为瞬时,只记日志等下轮自愈。
    const apiErr = classifyDelegateOutputError(trimmed)
    if (apiErr) {
      if (capture) capture.error = summarizeCronOutput(trimmed)
      logger.warn(`job ${job.id} produced engine API error, suppressing delivery`, {
        jobId: job.id,
        code: apiErr.code,
      })
      if (apiErr.code === 'insufficient_credits' && !capture?.skipAutoDisable) {
        const fails = (this.creditFailStreak.get(job.id) ?? 0) + 1
        this.creditFailStreak.set(job.id, fails)
        if (fails >= CREDIT_FAIL_PAUSE_THRESHOLD) {
          this.creditFailStreak.delete(job.id)
          job.enabled = false
          await saveCronFile(await ensureCronFile(), job)
          logger.warn(`job ${job.id} auto-paused after consecutive insufficient-credit failures`, {
            jobId: job.id,
            fails,
          })
          const label = job.label || job.id
          try {
            await this.onDeliver(
              `⏸️ 定时任务「${label}」已自动暂停:连续 ${fails} 次因积分余额不足执行失败。` +
                `充值后在管理中心重新启用该任务,或直接在对话里让我帮你重新开启。`,
              job,
              deliveryContext,
            )
          } catch (err) {
            logger.warn(`pause notice delivery failed for ${job.id}`, {
              jobId: job.id,
              errorClass: stableCronErrorClass(err),
            })
          }
        }
      }
      // The engine error is observed only after submit completed and may follow
      // successful tool calls. Consume this occurrence; a fresh session replay
      // would be an unsafe at-least-once execution of those side effects.
      return { kind: 'terminal_failure', code: apiErr.code.toUpperCase() }
    }
    // 正常产出 → 清失败计数(偶发失败不累积成误杀)。
    this.creditFailStreak.delete(job.id)
    if (capture) capture.summary = summarizeCronOutput(trimmed)
    if (!archivedOutputFile) return { kind: 'terminal_failure', code: 'OUTPUT_ARCHIVE_FAILED' }
    await durability.markCompleted?.(archivedOutputFile)
    logger.info(`job ${job.id} completed`, {
      jobId: job.id,
      chars: trimmed.length,
      deliver: job.deliver ?? 'local',
      board_project_id: project.boardProjectId,
      projectMode: project.mode,
      source: project.source,
    })
    if ((job.deliver ?? 'local') === 'local') {
      // local = just log, don't push to any channel
      if (capture) capture.delivered = false
      await durability.markDelivered?.()
    } else {
      if (!archivedOutputFile) {
        return { kind: 'terminal_failure', code: 'DELIVERY_PAYLOAD_UNAVAILABLE' }
      }
      try {
        await durability.stageDelivery(archivedOutputFile)
      } catch (err) {
        logger.warn(`delivery outbox persistence failed for ${job.id}`, {
          jobId: job.id,
          errorClass: stableCronErrorClass(err),
        })
        // The occurrence was already consumed before submit. Do not send
        // without an outbox and, crucially, never re-run model/tool effects.
        return { kind: 'terminal_failure', code: 'DELIVERY_OUTBOX_WRITE_FAILED' }
      }
      logger.info(`delivering job ${job.id} to ${job.deliver}`, {
        jobId: job.id,
        deliver: job.deliver,
      })
      try {
        await this.onDeliver(trimmed, job, deliveryContext)
        if (capture) capture.delivered = true
        await durability.markDelivered?.()
      } catch (err) {
        if (capture) {
          capture.error = err instanceof Error && err.message.trim() ? summarizeCronOutput(err.message) : '投递结果失败'
        }
        const failure = deliveryFailureOutcome(err)
        logger.warn(`delivery failed for ${job.id}`, {
          jobId: job.id,
          code: failure.code,
          errorClass: stableCronErrorClass(err),
          retryable: failure.kind === 'retryable_failure',
        })
        if (failure.kind === 'retryable_failure') {
          return archivedOutputFile
            ? { ...failure, retry: { phase: 'delivery', outputFile: archivedOutputFile } }
            : { kind: 'terminal_failure', code: 'DELIVERY_PAYLOAD_UNAVAILABLE' }
        }
        await durability.markDeliveryTerminal?.()
        return failure
      }
    }
    return { kind: 'completed' }
  }

  /**
   * 平台内部通知直投:复用 cron 的送达管线(webchat 推送 + 微信主动投递联动),
   * 但不经过 LLM 执行 —— 给确定性的系统通知(如技能自动回归失败提醒)用。
   */
  async deliverNotice(text: string, job: CronJob): Promise<void> {
    await this.onDeliver(text, job)
  }

  // ── Runtime job management (called by /api/cron) ──

  async addJob(job: CronJob): Promise<void> {
    // 字段数 + 数值范围/形态校验(纯字符正则拦不住 60 分 / 25 时 / dow 7 这类静默失效)。
    const schedErr = validateCronSchedule(job.schedule)
    if (schedErr) {
      throw new Error(`Invalid cron schedule "${job.schedule}": ${schedErr}`)
    }
    // 频率闸:分钟字段每小时命中次数超上限即拒(默认 12 = 星号/5,最短建议 5 分钟间隔)。
    // 错误信息经工具透传给模型,给出可执行的整改方向而非只报错。
    const freqErr = frequencyQuotaError(job.schedule)
    if (freqErr) throw new Error(freqErr)
    const file = await ensureCronFile()
    // Replace if same ID exists — filter first so the count check treats a
    // replace as size-neutral (only genuinely new IDs grow the file).
    const filtered = file.jobs.filter((j) => j.id !== job.id)
    const maxJobs = getMaxJobs()
    if (filtered.length >= maxJobs) {
      // 数量闸:仅 addJob 计数(个人版 seed 走 ensureCronFile 不经此路,不受限)。
      throw new Error(
        `Invalid cron schedule: reminder limit reached (${filtered.length}/${maxJobs} jobs). ` +
          `Delete an existing reminder before creating a new one, or raise OC_CRON_MAX_JOBS.`,
      )
    }
    if (job.deliver !== undefined) {
      this.assertDeliverValue(job.deliver)
    }
    const modelCheck = normalizeCronModelField(job.model)
    if (!modelCheck.ok) throw new Error(`Invalid cron model: ${modelCheck.error}`)
    const effortCheck = normalizeCronEffortField(job.effort)
    if (!effortCheck.ok) throw new Error(`Invalid cron effort: ${effortCheck.error}`)
    const normalizedJob: CronJob = {
      ...job,
      ...(modelCheck.value !== undefined ? { model: modelCheck.value } : { model: undefined }),
      ...(effortCheck.value !== undefined ? { effort: effortCheck.value } : { effort: undefined }),
    }
    if (normalizedJob.model === undefined) delete normalizedJob.model
    if (normalizedJob.effort === undefined) delete normalizedJob.effort
    const originConflict = checkCronOriginModelConflict(normalizedJob)
    if (originConflict) throw new Error(originConflict)
    filtered.push(normalizedJob)
    file.jobs = filtered
    await atomicWriteYaml(paths.cronYaml, file)
    logger.info(`added job ${job.id}`, { jobId: job.id, schedule: job.schedule })
    // 增删后刷新 master 唤醒索引(handler 不用重复调,scheduler 收口)。
    this.maybePushCronIndex(file)
  }

  async removeJob(id: string): Promise<boolean> {
    const file = await ensureCronFile()
    const before = file.jobs.length
    file.jobs = file.jobs.filter((j) => j.id !== id)
    if (file.jobs.length === before) return false
    await atomicWriteYaml(paths.cronYaml, file)
    try {
      const history = await loadRunHistory()
      if (history[id]) {
        delete history[id]
        await saveRunHistory(history)
      }
    } catch {}
    logger.info(`removed job ${id}`, { jobId: id })
    this.maybePushCronIndex(file)
    return true
  }

  async updateJob(
    id: string,
    updates: Partial<
      Pick<
        CronJob,
        | 'enabled'
        | 'schedule'
        | 'prompt'
        | 'label'
        | 'deliver'
        | 'oneshot'
        | 'projectMode'
        | 'boardProjectId'
        | 'model'
        | 'effort'
      >
    >,
  ): Promise<boolean> {
    const file = await ensureCronFile()
    const job = file.jobs.find((j) => j.id === id)
    if (!job) return false
    if (updates.enabled !== undefined) job.enabled = updates.enabled
    if (updates.projectMode !== undefined || updates.boardProjectId !== undefined) {
      const next = normalizeCronProject({
        projectMode: updates.projectMode ?? job.projectMode,
        boardProjectId:
          updates.projectMode === 'follow_session'
            ? null
            : (updates.boardProjectId !== undefined ? updates.boardProjectId : job.boardProjectId),
      })
      job.projectMode = next.projectMode
      job.boardProjectId = next.boardProjectId
    }
    if (updates.schedule) {
      const schedErr = validateCronSchedule(updates.schedule)
      if (schedErr) {
        throw new Error(`Invalid cron schedule "${updates.schedule}": ${schedErr}`)
      }
      // 改 schedule 同样过频率闸(否则可绕过 addJob 闸把任务改成每分钟)。
      const freqErr = frequencyQuotaError(updates.schedule)
      if (freqErr) throw new Error(freqErr)
      job.schedule = updates.schedule
    }
    if (updates.prompt) job.prompt = updates.prompt
    // label 显式携带即生效:空串 = 清空(回退到 prompt 显示),与 create 的可选语义对称。
    if (updates.label !== undefined) job.label = updates.label || undefined
    if (updates.deliver !== undefined) {
      // 前端编辑会原样回传 deliver。既有 cron.yaml 合法值(如 telegram)在当前
      // 进程未注册对应 adapter 时,未变更不得因注册表校验拦掉整次保存。
      if (updates.deliver !== job.deliver) {
        this.assertDeliverValue(updates.deliver)
      }
      job.deliver = updates.deliver
    }
    // oneshot 可改:重复→一次性(下次触发后自动停用)或反向。改为重复时若任务曾因
    // oneshot 触发被自动停用,调用方应同时传 enabled=true 重新启用(UI 已这么做)。
    if (updates.oneshot !== undefined) job.oneshot = !!updates.oneshot
    if (updates.model !== undefined) {
      const modelCheck = normalizeCronModelField(updates.model)
      if (!modelCheck.ok) throw new Error(`Invalid cron model: ${modelCheck.error}`)
      if (modelCheck.value !== undefined) job.model = modelCheck.value
      else delete job.model
    }
    if (updates.effort !== undefined) {
      const effortCheck = normalizeCronEffortField(updates.effort)
      if (!effortCheck.ok) throw new Error(`Invalid cron effort: ${effortCheck.error}`)
      if (effortCheck.value !== undefined) job.effort = effortCheck.value
      else delete job.effort
    }
    const originConflict = checkCronOriginModelConflict(job)
    if (originConflict) throw new Error(originConflict)
    await atomicWriteYaml(paths.cronYaml, file)
    logger.info(`updated job ${id}`, { jobId: id })
    this.maybePushCronIndex(file)
    return true
  }

  private assertDeliverValue(value: string): void {
    if (isAllowedCronDeliverValue(value, this.getRegisteredDeliverChannels())) return
    throw new Error(
      `Invalid deliver "${value}": must be local, webchat, or a registered channel adapter`,
    )
  }

  async listJobs(): Promise<CronJob[]> {
    const file = await ensureCronFile()
    return file.jobs ?? []
  }

  /** List jobs with computed next-run time and latest run status for UI display */
  async listJobsWithMeta(): Promise<
    Array<
      CronJob & {
        nextRunAt?: string
        lastRunAt?: string
        lastRunStatus?: CronRunStatus
        lastRunDurationMs?: number
        lastRunSummary?: string | null
        lastRunError?: string | null
        lastRunTrigger?: CronRunTrigger
        lastRunFinishedAt?: string
      }
    >
  > {
    const file = await ensureCronFile()
    const [lastRun, runHistory] = await Promise.all([loadLastRun(), loadRunHistory()])
    const now = new Date()
    return (file.jobs ?? []).map((job) => {
      const lastMinKey = lastRun[job.id]
      const lastRunAt = lastMinKey ? new Date(lastMinKey * 60_000).toISOString() : undefined
      const nextRunAt = job.enabled !== false ? computeNextRun(job.schedule, now) : undefined
      const latestRun = runHistory[job.id]?.[0]
      return {
        ...job,
        nextRunAt,
        lastRunAt,
        ...(latestRun
          ? {
              lastRunStatus: latestRun.status,
              lastRunDurationMs: latestRun.durationMs,
              lastRunSummary: latestRun.summary ?? null,
              lastRunError: latestRun.error ?? null,
              lastRunTrigger: latestRun.trigger,
              lastRunFinishedAt: new Date(latestRun.finishedAt).toISOString(),
            }
          : {}),
      }
    })
  }

  /**
   * 立即试跑一次指定定时任务（Run Now）：
   * - 真实触发一次 `runJob` 执行与送达；
   * - 不改写原定 `lastRun`、`retryState`、`nextRunAt` 与 `oneshot` 启用态；
   * - 将本次试跑结果写入 `run-history.json` 并返回结构化 `CronRunRecord`。
   */
  async runJobNow(
    id: string,
  ): Promise<
    | { ok: true; run: CronRunRecord }
    | { ok: false; reason: 'not_found' | 'already_running' }
  > {
    const file = await ensureCronFile()
    const job = (file.jobs ?? []).find((j) => j.id === id)
    if (!job || isHiddenSystemAgentId(job.agent)) {
      return { ok: false, reason: 'not_found' }
    }
    if (this.activeManualRuns.has(id)) {
      return { ok: false, reason: 'already_running' }
    }
    this.activeManualRuns.add(id)
    const startedAt = Date.now()
    const runId = `manual-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const deliveryContext: CronDeliveryContext = {
      dueMinuteKey: Math.floor(startedAt / 60_000),
      deliveryId: `cron.manual.${job.id}.${runId}`,
    }
    const capture: CronRunCapture = { skipAutoDisable: true }
    let outcome: CronRunOutcome
    try {
      const agentsConfig = await readAgentsConfig()
      const agent = agentsConfig.agents.find((a) => a.id === job.agent)
      if (!agent) {
        outcome = { kind: 'terminal_failure', code: 'AGENT_NOT_FOUND' }
      } else {
        try {
          outcome = await this.runJob(
            { ...job },
            agent,
            {
              consumeOccurrence: async () => {},
              stageDelivery: async () => {},
            },
            deliveryContext,
            capture,
          )
        } catch (err) {
          logger.error(`manual run failed for job ${job.id}`, {
            jobId: job.id,
            errorClass: stableCronErrorClass(err),
          })
          capture.error =
            err instanceof Error && err.message.trim()
              ? summarizeCronOutput(err.message)
              : '执行过程中发生异常'
          outcome = { kind: 'terminal_failure', code: 'EXECUTION_ERROR' }
        }
      }
      const finishedAt = Date.now()
      const status: CronRunStatus =
        outcome.kind === 'completed'
          ? 'succeeded'
          : outcome.kind === 'silent'
            ? 'silent'
            : 'failed'
      const code = 'code' in outcome ? outcome.code : null
      const record: CronRunRecord = {
        id: runId,
        jobId: job.id,
        trigger: 'manual',
        status,
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
        summary: capture.summary ?? null,
        error:
          status === 'failed'
            ? humanizeCronErrorCode(code, capture.error)
            : null,
        code,
        delivered: capture.delivered ?? false,
        outputFile: capture.outputFile ?? null,
      }
      await appendRunHistory(record)
      return { ok: true, run: record }
    } finally {
      this.activeManualRuns.delete(id)
    }
  }

  /** 查询单个定时任务的最近执行记录（按时间倒序）。不存在返回 null。 */
  async listJobRuns(id: string, limit = MAX_RUN_HISTORY_PER_JOB): Promise<CronRunRecord[] | null> {
    const file = await ensureCronFile()
    const job = (file.jobs ?? []).find((j) => j.id === id)
    if (!job || isHiddenSystemAgentId(job.agent)) return null
    const history = await loadRunHistory()
    const capped = Math.max(1, Math.min(MAX_RUN_HISTORY_PER_JOB, Math.floor(limit) || MAX_RUN_HISTORY_PER_JOB))
    return (history[id] ?? []).slice(0, capped)
  }

  // Delete output files and terminal occurrence tapes older than 7 days
  private async _cleanupOldOutputs(): Promise<void> {
    const dir = paths.cronOutputsDir
    if (existsSync(dir)) {
      const cutoff = Date.now() - 7 * 24 * 3600_000
      try {
        for (const f of await readdir(dir)) {
          const fp = join(dir, f)
          if ((await stat(fp)).mtimeMs < cutoff) await unlink(fp)
        }
      } catch {}
    }
    await gcCronOccurrenceTapes().catch(() => {})
  }
}

// Helper to update a single job in the cron file (used by oneshot disable)
async function saveCronFile(file: CronFile, updatedJob: CronJob): Promise<void> {
  const idx = file.jobs.findIndex((j) => j.id === updatedJob.id)
  if (idx >= 0) file.jobs[idx] = updatedJob
  await atomicWriteYaml(paths.cronYaml, file)
}

/** Brute-force scan the next 1440 minutes (24h) to find the next matching time.
 *  Exported so the wake-index push (maybePushCronIndex) uses the exact same cron
 *  parser as execution — the master index must never diverge from what fires. */
export function computeNextRun(schedule: string, from: Date): string | undefined {
  const d = new Date(from.getTime())
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() + 1) // start from next minute
  for (let i = 0; i < 1440; i++) {
    if (cronMatches(schedule, d)) return d.toISOString()
    d.setMinutes(d.getMinutes() + 1)
  }
  return undefined
}

/**
 * 从 cron 文件派生上报给 master 的唤醒索引载荷(纯函数,供单测锁定过滤语义)。
 *
 * 只统计**用户发起的**任务(isUserInitiatedCronJob):系统自省 seed(daily-reflection/
 * skill-check/heartbeat 等,v3 迁移卷有存量遗留)不值得为其唤醒容器烧用户积分——
 * 它们仅在容器因其他原因活着时机会性运行(与无唤醒机制时的旧行为一致)。
 * master 侧 rescan(cronWake computeMinNextFire)用同一判定,两侧语义必须对齐。
 */
export function deriveCronIndexPayload(file: CronFile, now: Date): CronIndexPayload {
  let minTs: number | null = null
  let enabledCount = 0
  for (const job of file.jobs ?? []) {
    if (job.enabled === false) continue
    if (!isUserInitiatedCronJob(job)) continue
    enabledCount++
    const next = computeNextRun(job.schedule, now)
    if (next) {
      const ts = Date.parse(next)
      if (!Number.isNaN(ts) && (minTs === null || ts < minTs)) minTs = ts
    }
  }
  return {
    nextFireAt: minTs === null ? null : new Date(minTs).toISOString(),
    enabledCount,
  }
}
