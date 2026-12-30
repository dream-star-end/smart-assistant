import { checkTaskboardStages, type TaskboardPreflight } from './stagePreflight.js'
import { hasPendingTaskboardExecution } from './executionState.js'
// Taskboard 统一 60s tick 引擎 + run 执行 + 状态推进。
//
// 设计意图:
//   不给每个 stage 建 cron job(会撞 CronScheduler 的 50 job / 12 次每小时上限)。
//   一个 setInterval(60s) 扫全部 patrolEnabled 的 stage,用 patrolWindow.shouldPatrol
//   判断本轮是否到点,再对 status=ready 的票做过滤 → 取 lease → 同进程直调
//   delegate → 按 on_success / on_failure 经 stateMachine 迁移。
//
// 执行落地(CORRECTIONS §1.3 §1.4 §2.1):
//   - 同进程 PatrolDelegateFn,生产里包一层 Gateway._runDelegateTask。
//     不要打 HTTP,只有同进程拿得到 timedOut。
//   - sessionKey 必须 buildPatrolSessionKey() =
//     `agent:<agentId>:taskboard:<ticketId>:<stageId>:<runId>`。
//     裸 `taskboard:...` 会被当成聊天会话长留内存。
//   - 绝对不要把 taskboard 加进 MASTER_SINK_PERSIST_CHANNELS。
//
// skipped run 落库策略:
//   被跳过的**候选票**写 status=skipped + skipReason,这是前端「为什么这张卡没动」
//   的唯一可解释来源。但 60s tick × 每张 ready 卡会淹没时间线,所以:
//     同一 ticket + 同一 stage + 同一 skipReason,本地日历日只落 **一条**。
//   阶段级未到点(cron / 静默 / 空转降频 / 急停)不写 per-ticket skipped ——
//   那不是「这张卡被拒绝」,是「这轮根本没巡这站」。
//
// 坑:
//   - 活跃 run 周期续 lease；续租/收尾都带 owner+未过期 fencing，旧 worker 不得回写。
//   - 状态转移一律 assertTransition,actor 用 agent;熔断/循环/回收用 system。
//   - 并发槽是本模块的 PatrolSlotCounter,与 delegate 全局槽无关。
//   - tick 里的 timer 由 server.ts 持有并 unref/clearInterval;本文件不自己
//     setInterval,以便测试进程能退出。

import {
  createRunContextDescriptor,
  getUsageSummary,
  isProjectContextEnabled,
  loadFrozenProjectContext,
  loadProjectContext,
  PROJECT_INSTRUCTIONS_INJECT_MAX,
  parseProjectWorkspace,
  resolveProjectCwd,
  type FrozenProjectContext,
} from '@openclaude/storage'
import { projectInspection } from '../contracts/featurePorts.js'
import type { resolveTurnProjectContext, ResolveTurnProjectContextOpts } from '../projectContextRuntime.js'
import { getProject } from './db/projects.js'
import { createActivity } from './db/activity.js'
import { createComment, listComments } from './db/comments.js'
import type { TaskboardDb } from './db/index.js'
import { getStage, listStages } from './db/pipelines.js'
import { listRelations } from './db/relations.js'
import {
  acquireLease,
  archiveExpiredRunOutput,
  getRun,
  insertRun,
  listRuns,
  reapExpiredLeases,
  renewLease,
  settleLeaseRun,
  updateRun,
} from './db/runs.js'
import {
  type TaskboardSettings,
  countConsecutiveStageFailures,
  countTicketStageRunsToday,
  getSettings,
  getStageCircuitSnapshot,
  getUsage,
  hasSkippedRunToday,
  updateSettings,
} from './db/settings.js'
import { getStageRetryCount, getTicket, listReadyStageIds, listTickets, updateTicket } from './db/tickets.js'
import {
  type Actor,
  GUARDRAIL_DEFAULTS,
  type PipelineStage,
  type RunSkipReason,
  type RunTrigger,
  type Ticket,
  type TicketComment,
  type TicketPriority,
  type TicketRun,
  type TicketStatus,
  alignedLeaseTtlMs,
  buildPatrolSessionKey,
} from './domain.js'
import { evaluateEntryCondition, parseEntryCondition } from './entryCondition.js'
import {
  type GuardrailAlert,
  type GuardrailAlertHandler,
  IdleBackoffState,
  type PatrolSlotCounter,
  checkDailyBudget,
  checkPatrolPaused,
  checkStageLoop,
  emitGuardrailAlert,
  evaluateCircuit,
  getSharedPatrolSlots,
  nextStageLoopCount,
  resetSharedPatrolSlots,
  resolveCircuitCooldownMs,
  stageLoopCountOnProgress,
} from './guardrails.js'
import { type TaskboardNotifyHooks, fireNotify } from './notify.js'
import { shouldPatrol } from './patrolWindow.js'
import { renderPrompt } from './promptRender.js'
import { summarizeRunOutput } from './runOutput.js'
import { assertTransition } from './stateMachine.js'
import { taskboardRunControls } from './runControl.js'

const PRIORITY_RANK: Record<TicketPriority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 }
const TERMINAL = new Set(['done', 'canceled'])
export const STAGE_PROJECT_CONTEXT_MAX_CHARS = PROJECT_INSTRUCTIONS_INJECT_MAX
export const STAGE_PROJECT_CONTEXT_TRUNC = '…[截断]'

function clipStageProjectContext(text: string, max = STAGE_PROJECT_CONTEXT_MAX_CHARS): string {
  if (text.length <= max) return text
  const keep = Math.max(0, max - STAGE_PROJECT_CONTEXT_TRUNC.length)
  return `${text.slice(0, keep)}${STAGE_PROJECT_CONTEXT_TRUNC}`
}

/** Compact project instructions for stage agents (no MCP skills). */
export function formatStageProjectContext(snap: {
  instructions?: string | null
  skillOverlay?: readonly string[]
  skills?: readonly { name: string }[]
}): string | null {
  const instructions = snap.instructions?.trim() ?? ''
  const overlay =
    snap.skillOverlay ??
    (snap.skills && snap.skills.length > 0 ? snap.skills.map((s) => s.name) : undefined)
  const names = overlay && overlay.length > 0 ? [...overlay] : []
  if (!instructions && names.length === 0) return null

  const skillHeader = '项目技能索引（只读，本阶段无 MCP skills）：'
  const render = (instr: string, kept: string[], omitted: number): string => {
    const parts: string[] = []
    if (instr) parts.push(instr)
    if (kept.length > 0 || omitted > 0) {
      let line = `${skillHeader}${kept.join('、')}`
      if (omitted > 0) line += STAGE_PROJECT_CONTEXT_TRUNC
      parts.push(line)
    }
    return parts.join('\n\n')
  }

  if (names.length === 0) return clipStageProjectContext(instructions)

  let kept = names
  let omitted = 0
  let out = render(instructions, kept, omitted)
  while (out.length > STAGE_PROJECT_CONTEXT_MAX_CHARS && kept.length > 0) {
    kept = kept.slice(0, -1)
    omitted += 1
    out = render(instructions, kept, omitted)
  }
  if (out.length <= STAGE_PROJECT_CONTEXT_MAX_CHARS) return out
  // Even the omitted-skills notice would displace the end of a valid instruction.
  return clipStageProjectContext(instructions)
}

/**
 * Authoritative resolve (master seed + pinned assets) then a single freeze.
 * Stage prompt and Codex PROJECT slot must consume this same snapshot.
 */
export async function freezeStageProjectContext(opts: {
  boardProjectId: string
  workspaceSpec?: Parameters<typeof loadFrozenProjectContext>[0]['workspaceSpec']
  workspaceCwd?: string | null
  cwdSource?: string | null
  db?: Parameters<typeof loadFrozenProjectContext>[0]['db']
  env?: NodeJS.ProcessEnv
  fetcher?: ResolveTurnProjectContextOpts['fetcher']
}): Promise<{
  frozen: FrozenProjectContext
  projectContextText: string | null
  resolved: Awaited<ReturnType<typeof resolveTurnProjectContext>>
}> {
  const runtime = await projectInspection().runtime()
  const resolved = await runtime.resolveTurnProjectContext({
    boardProjectId: opts.boardProjectId,
    env: opts.env,
    fetcher: opts.fetcher,
  })
  const frozen = await loadFrozenProjectContext({
    boardProjectId: opts.boardProjectId,
    assets: resolved?.assets,
    assetsRevision: resolved?.assetsRevision,
    workspaceSpec: opts.workspaceSpec ?? null,
    workspaceCwd: opts.workspaceCwd ?? null,
    cwdSource: opts.cwdSource ?? null,
    db: opts.db ?? null,
    ...(resolved?.unwrittenSeed ? { unwrittenSeed: resolved.unwrittenSeed } : {}),
  })
  return {
    frozen,
    projectContextText: formatStageProjectContext(frozen),
    resolved,
  }
}

export interface PatrolDelegateInput {
  /** Internal lifecycle owner; never read from HTTP request bodies. */
  control?: import('./runControl.js').TaskboardRunControl
  agentId: string
  goal: string
  context?: string
  toolsets?: string[] | null
  effort?: string | null
  /** 阶段级模型覆盖;undefined = 沿用 agent 默认。 */
  model?: string
  sessionKey: string
  timeoutSec: number
  projectId?: string
  workspaceCwd?: string
  runContext?: import('../runContextPersist.js').RunContextDescriptor
  frozenProjectContext?: FrozenProjectContext | null
}

export interface PatrolDelegateResult {
  /** Root-only text for summary extraction; output keeps every child result. */
  summaryOutput?: string
  usageIncludesDescendants?: boolean
  cancelled?: boolean
  ok: boolean
  output: string
  error?: string
  timedOut?: boolean
  tokensIn?: number | null
  tokensOut?: number | null
  costUsd?: number | null
  costImprecise?: boolean | null
}

export type PatrolDelegateFn = (input: PatrolDelegateInput) => Promise<PatrolDelegateResult>

/** 一次 run 的用量快照。缺字段保持 null,0 是合法值(免费模型 / 空 turn)。 */
export interface RunUsageSnapshot {
  tokensIn: number | null
  tokensOut: number | null
  costUsd: number | null
  costImprecise?: boolean | null
}

export type RunUsageLookup = (sessionKey: string) => Promise<RunUsageSnapshot | null>

/**
 * 生产默认:从容器 sessions.db 的 usage_log 按 sessionKey 汇总。
 * 关联键 = eventPersist 写入的 session_id = turn.completed.sessionKey
 * = buildPatrolSessionKey(),与 tb_ticket_run.session_key 同一把钥匙。
 * 无行(totalTurns=0)视为尚未落盘,返回 null 让调用方稍后重试,不要写成 0
 * 把「没记到」伪装成「免费」。
 */
export async function lookupUsageFromSessionLog(
  sessionKey: string,
): Promise<RunUsageSnapshot | null> {
  if (!sessionKey) return null
  const summary = await getUsageSummary({ sessionId: sessionKey })
  if (!summary || summary.totalTurns <= 0) return null
  return {
    tokensIn: summary.totalInputTokens,
    tokensOut: summary.totalOutputTokens,
    costUsd: summary.totalCostUsd,
    costImprecise: null, // usage_log has no provenance; never infer precision from USD.
  }
}

export function usageFromDelegateResult(result: PatrolDelegateResult): RunUsageSnapshot {
  return {
    tokensIn: finiteNumber(result.tokensIn),
    tokensOut: finiteNumber(result.tokensOut),
    costUsd: finiteNumber(result.costUsd),
    costImprecise: result.costImprecise ?? null,
  }
}

export function mergeRunUsage(
  base: RunUsageSnapshot,
  extra: RunUsageSnapshot | null | undefined,
): RunUsageSnapshot {
  if (!extra) return base
  return {
    tokensIn: base.tokensIn ?? extra.tokensIn,
    tokensOut: base.tokensOut ?? extra.tokensOut,
    costUsd: base.costUsd ?? extra.costUsd,
    // Keep provenance attached to the amount it describes, not another source.
    costImprecise: base.costUsd != null ? base.costImprecise ?? null : extra.costImprecise ?? null,
  }
}

export function isRunUsageComplete(usage: RunUsageSnapshot): boolean {
  return usage.tokensIn != null && usage.tokensOut != null && usage.costUsd != null
}

/** usage_log 是 eventBus 异步写入,delegate 返回当下多半还没落盘;延迟一次再读。 */
export const DEFAULT_USAGE_BACKFILL_DELAY_MS = 500

export interface PatrolEngineOptions {
  rankReady?: (db: TaskboardDb, items: Ticket[], now: number) => ReadonlyMap<string,number> | undefined
  preflightStages?: TaskboardPreflight
  getDb: () => TaskboardDb
  delegate: PatrolDelegateFn
  now?: () => number
  onAlert?: GuardrailAlertHandler
  /** 待确认 / 每日简报。熔断走 onAlert → notifier.onGuardrailAlert。 */
  notify?: TaskboardNotifyHooks
  /** 测试注入,避免共用进程级槽位。生产省略则用模块单例。 */
  slots?: PatrolSlotCounter
  idle?: IdleBackoffState
  log?: (msg: string, extra?: Record<string, unknown>) => void
  /**
   * 用量回填源。生产默认读 sessions.db usage_log;测试注入 mock,禁止打真实库。
   * 抛错由引擎吞掉记日志,不得让 run 收尾失败。
   */
  lookupUsage?: RunUsageLookup
  /** 0 = 不安排延迟回填(测试默认)。生产 500ms 等 usage_log 落盘。 */
  usageBackfillDelayMs?: number
  /**
   * 熔断冷却(毫秒)。测试注入短冷却;生产默认 GUARDRAIL_DEFAULTS.circuitCooldownMs,
   * 可被 OPENCLAUDE_TASKBOARD_CIRCUIT_COOLDOWN_MS 覆盖。
   */
  circuitCooldownMs?: number
  /** 测试可缩短；生产默认 50min，并由下项周期续租。 */
  leaseTtlMs?: number
  leaseRenewIntervalMs?: number
}

export interface TickReport {
  reaped: number
  paused: boolean
  started: number
  skipped: number
  settled: number
}

const sharedIdle = new IdleBackoffState()

export function resetSharedPatrolState(): void {
  resetSharedPatrolSlots()
  sharedIdle.reset()
}

export class PatrolEngine {
  readonly slots: PatrolSlotCounter
  readonly idle: IdleBackoffState
  private readonly rankReady?: PatrolEngineOptions['rankReady']
  private readonly preflightStages?: TaskboardPreflight
  private readonly getDb: () => TaskboardDb
  private readonly delegate: PatrolDelegateFn
  private readonly nowFn: () => number
  private readonly onAlert?: GuardrailAlertHandler
  private readonly notify?: TaskboardNotifyHooks
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void
  private readonly lookupUsage: RunUsageLookup
  private readonly usageBackfillDelayMs: number
  private readonly circuitCooldownMs: number
  private readonly leaseTtlMs: number
  private readonly leaseRenewIntervalMs: number
  private ticking = false

  constructor(opts: PatrolEngineOptions) {
    this.rankReady = opts.rankReady
    this.preflightStages = opts.preflightStages
    this.getDb = opts.getDb
    this.delegate = opts.delegate
    this.nowFn = opts.now ?? Date.now
    this.onAlert = opts.onAlert
    this.notify = opts.notify
    this.slots = opts.slots ?? getSharedPatrolSlots()
    this.idle = opts.idle ?? sharedIdle
    this.log = opts.log ?? (() => {})
    this.lookupUsage = opts.lookupUsage ?? lookupUsageFromSessionLog
    this.usageBackfillDelayMs = opts.usageBackfillDelayMs ?? DEFAULT_USAGE_BACKFILL_DELAY_MS
    this.circuitCooldownMs = resolveCircuitCooldownMs(opts.circuitCooldownMs)
    this.leaseTtlMs = Math.max(1, opts.leaseTtlMs ?? GUARDRAIL_DEFAULTS.leaseTtlMs)
    this.leaseRenewIntervalMs = Math.max(
      1,
      Math.min(
        opts.leaseRenewIntervalMs ?? GUARDRAIL_DEFAULTS.leaseRenewIntervalMs,
        Math.max(1, Math.floor(this.leaseTtlMs / 2)),
      ),
    )
  }

  /**
   * 一轮巡检。单飞:上一轮还在跑则本轮空过,避免 60s 重叠把同一张卡排队两次。
   * 测试直接调这个,不要真开 setInterval。
   */
  async tick(at?: Date): Promise<TickReport> {
    const empty: TickReport = { reaped: 0, paused: false, started: 0, skipped: 0, settled: 0 }
    if (this.ticking) return empty
    this.ticking = true
    try {
      return await this.tickOnce(at ?? new Date(this.nowFn()))
    } finally {
      this.ticking = false
    }
  }

  /**
   * HTTP 手动巡检已经 claim 过,这里只跑 agent 并收尾。
   * 槽满仍执行:用户已经拿到 202,不能把票留在 running;HTTP 层事先用
   * activeRuns / 槽位做了 429。tryAcquire 成功则计入槽,失败就裸跑。
   */
  async executeJob(job: {
    ticketId: string
    runId: string
    stageId: string
    agentId: string | null
    sessionKey: string
  }): Promise<void> {
    const db = this.getDb()
    const ticket = getTicket(db, job.ticketId)
    const stage = getStage(db, job.stageId)
    const run = getRun(db, job.runId)
    if (!ticket || !stage || !run) return
    const settings = getSettings(db)
    this.slots.setLimit(settings.maxConcurrentRuns)
    const acquired = this.slots.tryAcquire()
    try {
      await this.runClaimed(db, ticket, stage, run, settings)
    } finally {
      if (acquired) this.slots.release()
    }
  }

  private async tickOnce(at: Date): Promise<TickReport> {
    const db = this.getDb()
    const now = at.getTime()
    const settings = getSettings(db)
    this.slots.setLimit(settings.maxConcurrentRuns)

    try {
      return await this.tickOnceInner(db, at, now, settings)
    } finally {
      fireNotify(
        () => this.notify?.onDigestTick({ db, at, settings }),
        this.log,
        'taskboard digest notify failed',
      )
    }
  }

  private async tickOnceInner(
    db: TaskboardDb,
    initialAt: Date,
    initialNow: number,
    initialSettings: TaskboardSettings,
  ): Promise<TickReport> {
    let at = initialAt
    let now = initialNow
    let settings = initialSettings
    const reaped = this.recoverExpired(db, now)

    const paused = checkPatrolPaused(settings)
    if (!paused.ok) {
      return { reaped, paused: true, started: 0, skipped: 0, settled: 0 }
    }

    const budget = checkDailyBudget(getUsage(db, now), settings, now)
    if (!budget.ok) {
      emitGuardrailAlert(this.onAlert, budget.alert)
      updateSettings(db, { patrolPaused: true })
      return { reaped, paused: true, started: 0, skipped: 0, settled: 0 }
    } else if (budget.warningAlert) emitGuardrailAlert(this.onAlert, budget.warningAlert)

    const stages = listPatrolEnabledStages(db)
    const readyStages = new Set(listReadyStageIds(db))
    const pendingStages = stages.filter((stage) => readyStages.has(stage.id))
    const beforePreflight = this.nowFn()
    const checks = await checkTaskboardStages(this.preflightStages, pendingStages)
    const issuesByStage = new Map(pendingStages.map((stage, index) => [stage.id, checks[index]]))
    now += Math.max(0, this.nowFn() - beforePreflight)
    at = new Date(now)
    settings = getSettings(db)
    this.slots.setLimit(settings.maxConcurrentRuns)
    if (settings.patrolPaused) return { reaped, paused: true, started: 0, skipped: 0, settled: 0 }
    const freshBudget = checkDailyBudget(getUsage(db, now), settings, now)
    if (!freshBudget.ok) {
      emitGuardrailAlert(this.onAlert, freshBudget.alert)
      updateSettings(db, { patrolPaused: true })
      return { reaped, paused: true, started: 0, skipped: 0, settled: 0 }
    } else if (freshBudget.warningAlert) emitGuardrailAlert(this.onAlert, freshBudget.warningAlert)
    let started = 0
    let skipped = 0
    let settled = 0
    const jobs: Promise<void>[] = []

    for (const stage of stages) {
      const idleSnap = this.idle.snapshot(stage.id)
      const verdict = shouldPatrol(
        {
          ...stage,
          quietHoursStart: stage.quietHoursStart ?? settings.quietHoursStart,
          quietHoursEnd: stage.quietHoursEnd ?? settings.quietHoursEnd,
        },
        at,
        idleSnap.lastPatrolAt,
        idleSnap.idleTicks,
      )
      if (!verdict.patrol) continue

      this.idle.markPatrolAttempt(stage.id, at)

      const threshold = stage.circuitBreakerThreshold || settings.circuitBreakerThreshold
      const snap = getStageCircuitSnapshot(db, stage.id)
      const circuit = evaluateCircuit({
        consecutiveFailures: snap.consecutiveFailures,
        threshold,
        stageId: stage.id,
        now,
        lastFailureAt: snap.lastFailureAt,
        cooldownMs: this.circuitCooldownMs,
        halfOpenInFlight: snap.runningCount > 0,
      })
      if (!circuit.ok) {
        if (circuit.alert) emitGuardrailAlert(this.onAlert, circuit.alert)
        skipped += this.skipReadyTickets(db, stage, 'circuit_open', now)
        continue
      }

      const picked = this.collectCandidates(db, stage, settings, now)
      skipped += picked.skipped
      if (circuit.state === 'half_open' && picked.runnable.length > 1) {
        const rest = picked.runnable.slice(1)
        picked.runnable.length = 1
        for (const extra of rest) {
          skipped += this.recordSkip(db, extra, stage, 'circuit_open') ? 1 : 0
        }
      }
      if (picked.runnable.length === 0) {
        this.idle.recordIdle(stage.id, at)
        continue
      }
      this.idle.recordBusy(stage.id, at)
      const issue = issuesByStage.get(stage.id)
      if (!issuesByStage.has(stage.id) || issue !== null) {
        skipped += picked.runnable.length
        this.log('taskboard stage is not executable', { stageId: stage.id, code: issue?.code ?? 'preflight_pending', message: issue?.message })
        continue
      }

      for (const ticket of picked.runnable) {
        if (started >= settings.maxRunsPerTick) break
        const inflight = Math.max(this.slots.getActive(), getUsage(db, now).activeRuns)
        if (inflight >= settings.maxConcurrentRuns || !this.slots.tryAcquire()) {
          skipped += this.recordSkip(db, ticket, stage, 'concurrency_full') ? 1 : 0
          continue
        }
        let claimed: TicketRun | null
        try {
          claimed = this.claimTicket(db, ticket, stage, now)
        } catch (err) {
          this.slots.release()
          this.log('taskboard claim failed', { ticketId: ticket.id, err: String(err) })
          continue
        }
        if (!claimed) {
          // 列表快照之后单据已被关闭 / 受阻 / 改动:不建 run、不占 lease(OCV5-414)。
          this.slots.release()
          this.log('taskboard claim skipped: ticket changed since listing', { ticketId: ticket.id })
          continue
        }
        started += 1
        const fresh = getTicket(db, ticket.id) as Ticket
        jobs.push(
          this.runClaimed(db, fresh, stage, claimed, settings)
            .then(() => {
              settled += 1
            })
            .catch((err) => {
              this.log('taskboard run failed', { ticketId: ticket.id, err: String(err) })
            })
            .finally(() => this.slots.release()),
        )
      }
    }

    await Promise.all(jobs)
    return { reaped, paused: false, started, skipped, settled }
  }

  private recoverExpired(db: TaskboardDb, now: number): number {
    const reaped = reapExpiredLeases(db, now)
    for (const run of reaped) {
      const ticket = getTicket(db, run.ticketId)
      if (!ticket || ticket.status !== 'running') continue
      const stage = ticket.stageId ? getStage(db, ticket.stageId) : null
      try {
        assertTransition({
          from: 'running',
          to: 'ready',
          actor: 'system',
          stageOnSuccess: stage?.onSuccess === 'wait_human' ? 'stay' : (stage?.onSuccess ?? 'stay'),
          autoClose: stage?.autoClose,
        })
        updateTicket(db, ticket.id, ticket.version, { status: 'ready', retryAction: 'preserve' })
        recordActivity(
          db,
          ticket.id,
          'system',
          'system',
          'status_changed',
          'status',
          'running',
          'ready',
        )
      } catch (err) {
        this.log('taskboard reap transition failed', { ticketId: ticket.id, err: String(err) })
      }
    }
    return reaped.length
  }

  private collectCandidates(
    db: TaskboardDb,
    stage: PipelineStage,
    settings: TaskboardSettings,
    now: number,
  ): { runnable: Ticket[]; skipped: number } {
    if (stage.kind !== 'ai') return { runnable: [], skipped: 0 }
    const listed = listTickets(db, { status: 'ready', stageId: stage.id, limit: 200, offset: 0 })
    const runnable: Ticket[] = []
    let skipped = 0
    for (const ticket of listed.items) {
      const reason = this.classifySkip(db, ticket, stage, settings, now)
      if (reason) {
        skipped += this.recordSkip(db, ticket, stage, reason) ? 1 : 0
        if (reason === 'loop_guard') {
          this.forceBlocked(db, ticket, stage, settings, '单卡循环超过上限,强制受阻')
        }
        continue
      }
      runnable.push(ticket)
    }
    // Planning never enables a stage or makes a skipped ticket eligible.
    let ranks: ReadonlyMap<string,number> | undefined
    try { if (runnable.length > 1) ranks = this.rankReady?.(db, runnable, now) }
    catch { this.log('taskboard: planner unavailable, preserving FIFO') }
    runnable.sort((a, b) => {
      const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
      if (pr !== 0) return pr
      const delta = (ranks?.get(b.identifier) ?? 0) - (ranks?.get(a.identifier) ?? 0)
      if (delta) return delta
      return a.createdAt - b.createdAt
    })
    return { runnable, skipped }
  }

  private classifySkip(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    settings: TaskboardSettings,
    now: number,
  ): RunSkipReason | null {
    if (hasOpenBlockers(db, ticket.id)) return 'blocked_by_dependency'
    if (countTicketStageRunsToday(db, ticket.id, stage.id, now) >= stage.maxRunsPerDay) {
      return 'daily_quota'
    }
    if (hasPendingTaskboardExecution(db, ticket.id)) return 'lease_held'
    const loop = checkStageLoop(ticket.stageLoopCount, settings.maxStageLoops, ticket.id, stage.id)
    if (!loop.ok) {
      emitGuardrailAlert(this.onAlert, loop.alert)
      return 'loop_guard'
    }
    if (!entrySatisfied(db, ticket, stage)) return 'entry_condition'
    return null
  }

  private claimTicket(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    now: number,
  ): TicketRun | null {
    const owner = stage.agentId ? `agent:${stage.agentId}` : 'agent:taskboard'
    const ttlMs = alignedLeaseTtlMs(stage.timeoutSec, this.leaseTtlMs, this.leaseRenewIntervalMs)
    // 认领在一个 immediate 事务里重读单据:列表快照之后被关单 / 受阻 / 改版本就放弃,
    // lease、run 与 running 状态要么一起落库,要么都不落(OCV5-414)。
    return db
      .transaction((): TicketRun | null => {
        const current = getTicket(db, ticket.id)
        if (
          !current ||
          hasPendingTaskboardExecution(db, ticket.id) ||
          current.status !== 'ready' ||
          current.version !== ticket.version ||
          current.stageId !== stage.id
        ) {
          return null
        }
        const freshStage = getStage(db, stage.id)
        if (!freshStage || JSON.stringify(freshStage) !== JSON.stringify(stage)) return null
        assertTransition({
          from: current.status,
          to: 'running',
          actor: 'agent',
          hasLease: true,
          autoClose: stage.autoClose,
        })
        const run = acquireLease(db, current.id, stage.id, owner, ttlMs, {
          agentId: stage.agentId,
          trigger: 'patrol',
          now,
        })
        const agentId = run.agentId ?? stage.agentId ?? 'unidentified'
        const sessionKey = buildPatrolSessionKey(agentId, current.id, stage.id, run.id)
        const withKey = updateRun(db, run.id, { sessionKey })
        updateTicket(db, current.id, current.version, { status: 'running', retryAction: 'preserve' })
        recordActivity(
          db,
          current.id,
          'agent',
          owner,
          'status_changed',
          'status',
          current.status,
          'running',
        )
        return withKey
      })
      .immediate()
  }

  private async runClaimed(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    run: TicketRun,
    settings: TaskboardSettings,
  ): Promise<void> {
    const agentId = run.agentId ?? stage.agentId ?? 'unidentified'
    const sessionKey = run.sessionKey ?? buildPatrolSessionKey(agentId, ticket.id, stage.id, run.id)
    if (!run.sessionKey) updateRun(db, run.id, { sessionKey })
    const owner = run.leaseOwner
    if (!owner || run.status !== 'running' || (run.leaseExpiresAt ?? 0) <= this.nowFn()) return
    const control = taskboardRunControls.begin(run.id, ticket.id, owner, sessionKey)
    let leaseLost = false
    const leaseTtlMs = alignedLeaseTtlMs(stage.timeoutSec, this.leaseTtlMs, this.leaseRenewIntervalMs)
    const renewTimer = setInterval(() => {
      try {
        if (!renewLease(db, run.id, owner, leaseTtlMs, this.nowFn())) {
          leaseLost = true
          control.requestStop()
          this.log('taskboard lease renewal lost', { runId: run.id, owner })
        }
      } catch (err) {
        leaseLost = true
        control.requestStop()
        this.log('taskboard lease renewal failed', { runId: run.id, owner, err: String(err) })
      }
    }, this.leaseRenewIntervalMs)
    renewTimer.unref?.()
    try {
    const comments = listComments(db, ticket.id, { limit: 200, offset: 0 })
    const lastRun = latestSettledRun(db, ticket.id, run.id)
    const boardProject = getProject(db, ticket.projectId)
    const projectEnabled = isProjectContextEnabled()
    let workspaceCwd: string | undefined
    if (projectEnabled && boardProject) {
      const spec = parseProjectWorkspace(boardProject.workspaceSpec ?? boardProject.workspace)
      const cwd = resolveProjectCwd(spec, boardProject.id)
      if (cwd.ok) workspaceCwd = cwd.cwd
    }
    let projectContextText: string | null = null
    let frozenProjectContext: FrozenProjectContext | null = null
    if (projectEnabled && boardProject) {
      try {
        const freeze = await freezeStageProjectContext({
          boardProjectId: boardProject.id,
          workspaceSpec: parseProjectWorkspace(boardProject.workspaceSpec ?? boardProject.workspace),
          workspaceCwd: workspaceCwd ?? null,
          cwdSource: workspaceCwd ? 'project_workspace' : 'default',
          db,
        })
        frozenProjectContext = freeze.frozen
        projectContextText = freeze.projectContextText
      } catch (err) {
        this.log('taskboard project context load failed', {
          projectId: boardProject.id,
          err: String(err),
        })
      }
    }
    let prompt: string
    try {
      prompt = renderPrompt({
        template: stage.promptTemplate,
        ticket,
        stage,
        lastRun,
        comments,
        project: boardProject
          ? { key: boardProject.key, name: boardProject.name, workspace: workspaceCwd ?? null }
          : null,
        projectSlotInjected: projectEnabled,
        projectContextText,
      }).prompt
    } catch (err) {
      await this.finishRun(db, ticket, stage, run, settings, {
        ok: false,
        output: '',
        error: err instanceof Error ? err.message : String(err),
      })
      return
    }

    // 准备上下文是异步的:这段时间里单据可能被人或 agent 关单 / 受阻。不再是 running 就
    // 以 skipped(ticket_closed)结算本 run,不启动 agent(OCV5-414)。
    const live = getTicket(db, ticket.id)
    if (control.signal.aborted) {
      if (!leaseLost) await this.finishRun(db, ticket, stage, run, settings, { ok: false, output: '', error: 'USER_CANCELLED: stopped before execution', cancelled: true })
      return
    }
    if (!live || live.status !== 'running') {
      const at = this.nowFn()
      if (owner) {
        settleLeaseRun(
          db,
          run.id,
          owner,
          {
            status: 'skipped',
            skipReason: 'ticket_closed',
            summary: `单据已${live ? live.status : '删除'},未启动 agent`,
            outputMd: null,
            error: null,
            finishedAt: at,
            durationMs: run.startedAt != null ? at - run.startedAt : null,
            tokensIn: null,
            tokensOut: null,
            costUsd: null,
          },
          at,
        )
      }
      this.log('taskboard run not dispatched: ticket no longer running', {
        ticketId: ticket.id,
        runId: run.id,
        status: live?.status ?? 'missing',
      })
      return
    }

      let result: PatrolDelegateResult
      try {
        result = await this.delegate({
          control,
          agentId,
          goal: prompt,
          toolsets: stage.toolsets,
          effort: stage.effort,
          model: stage.model ?? undefined,
          sessionKey,
          timeoutSec: stage.timeoutSec,
          projectId: boardProject?.id,
          workspaceCwd,
          frozenProjectContext,
          runContext: createRunContextDescriptor({
            runId: run.id,
            boardProjectId: boardProject?.id ?? null,
            channel: 'taskboard',
            agentId,
            sessionKey,
            ticket: { id: ticket.id, identifier: ticket.identifier, version: ticket.version },
            cwdSource: workspaceCwd ? 'project_workspace' : 'default',
            workspaceSpec: parseProjectWorkspace(boardProject?.workspaceSpec ?? boardProject?.workspace),
            workspaceCwd: workspaceCwd ?? null,
            persistSnapshot: Boolean(projectEnabled && boardProject?.id),
          }),
        })
      } catch (err) {
        result = {
          ok: false,
          output: '',
          error: err instanceof Error ? err.message : String(err),
        }
      }
      if (leaseLost) {
        await control.waitForDescendants(sessionKey)
        this.archiveLateOutput(db, run, result.output ?? '')
        return
      }
      await control.waitForDescendants(sessionKey)
      await this.finishRun(db, ticket, stage, run, settings, result)
    } finally {
      clearInterval(renewTimer)
      await control.waitForDescendants(sessionKey)
      taskboardRunControls.finish(control)
    }
  }

  private archiveLateOutput(db: TaskboardDb, run: TicketRun, output: string): void {
    const control = run.leaseOwner ? taskboardRunControls.get(run.id, run.ticketId, run.leaseOwner) : undefined
    if (!control || control.rootSessionKey !== run.sessionKey) return
    if (archiveExpiredRunOutput(db, run, output, this.nowFn())) {
      this.log('taskboard late output archived without lease or ticket changes', { runId: run.id })
    }
  }

  private async finishRun(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    run: TicketRun,
    settings: TaskboardSettings,
    result: PatrolDelegateResult,
  ): Promise<void> {
    const cancelled = result.cancelled === true
    const timedOut = !cancelled && result.timedOut === true
    const ok = result.ok && !timedOut && !result.error
    const output = result.output ?? ''
    const status = timedOut ? 'timeout' : ok ? 'succeeded' : 'failed'
    const error = cancelled
      ? (result.error?.startsWith('USER_CANCELLED:') ? result.error : `USER_CANCELLED: ${result.error ?? 'stopped by user'}`)
      : timedOut
      ? (result.error ?? 'delegate timed out')
      : ok
        ? null
        : (result.error?.startsWith('USER_CANCELLED:') ? `DELEGATE_FAILED: ${result.error}` : result.error ?? 'delegate failed')
    const digested = summarizeRunOutput(result.summaryOutput ?? output, { failed: !ok, error })

    const sessionKey =
      run.sessionKey ??
      buildPatrolSessionKey(
        run.agentId ?? stage.agentId ?? 'unidentified',
        ticket.id,
        stage.id,
        run.id,
      )
    const usage = await this.resolveUsage(sessionKey, result)
    // `resolveUsage` is asynchronous and may span multiple lease windows.
    // Fence against the actual commit instant, never the pre-await timestamp.
    const now = this.nowFn()
    const owner = run.leaseOwner
    if (!owner) {
      this.log('taskboard stale result discarded:run has no lease owner', { runId: run.id })
      return
    }

    const settled = db.transaction(() => {
      const fenced = settleLeaseRun(
        db,
        run.id,
        owner,
        {
          status,
          summary: digested.summary,
          outputMd: output || null,
          error,
          finishedAt: now,
          durationMs: run.startedAt != null ? now - run.startedAt : null,
          tokensIn: usage.tokensIn,
          tokensOut: usage.tokensOut,
          costUsd: usage.costUsd,
          costImprecise: usage.costImprecise ?? null,
        },
        now,
      )
      if (!fenced) return false

      if (digested.commentBody) {
        createComment(db, {
          ticketId: ticket.id,
          authorKind: 'agent',
          author: run.agentId
            ? `agent:${run.agentId}`
            : stage.agentId
              ? `agent:${stage.agentId}`
              : 'agent:taskboard',
          body: digested.commentBody,
          runId: run.id,
        })
      }

      const current = getTicket(db, ticket.id)
      if (!current || current.status !== 'running') return true
      if (cancelled) {
        this.transition(db, current, 'blocked', 'system', stage, { blockedReason: '用户停止本次执行' }, run)
        return true
      }
      if (ok) this.applySuccess(db, current, stage, settings, run)
      else this.applyFailure(db, current, stage, settings, error ?? 'failed', run)
      return true
    }).immediate()

    if (!settled) {
      this.archiveLateOutput(db, run, output)
      this.log('taskboard stale result discarded:fence lost', { runId: run.id, owner })
      return
    }
    if (isProjectContextEnabled() && ticket.projectId) {
      try {
        const started = getRun(db, run.id)
        const startVersion = started?.contextVersion ?? run.contextVersion
        if (startVersion != null) {
          const live = await loadProjectContext(ticket.projectId)
          if (live.version !== startVersion) {
            createComment(db, {
              ticketId: ticket.id,
              authorKind: 'system',
              author: 'system',
              body: `context_changed_during_run: started v${startVersion}, now v${live.version}（仅警告，不把本 run 判失败）`,
              runId: run.id,
            })
          }
        }
      } catch {
        /* fail-soft */
      }
    }
    if (!isRunUsageComplete(usage) && !result.usageIncludesDescendants) this.queueUsageBackfill(db, run.id, sessionKey)
  }

  private applySuccess(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    settings: TaskboardSettings,
    run: TicketRun,
  ): void {
    this.noteCircuitClose(db, ticket, stage, settings, run)
    const nxt = nextStageOf(db, stage)
    if (stage.onSuccess === 'wait_human') {
      this.transition(
        db,
        ticket,
        'waiting_human',
        'agent',
        stage,
        {
          stageId: ticket.stageId,
          stageLoopCount: stageLoopCountOnProgress(
            ticket.stageLoopCount,
            ticket.stageId,
            ticket.stageId,
            'waiting_human',
          ),
        },
        run,
      )
      return
    }
    if (stage.onSuccess === 'stay') {
      const loops = stageLoopCountOnProgress(
        ticket.stageLoopCount,
        ticket.stageId,
        ticket.stageId,
        'ready',
      )
      if (!this.guardLoop(db, ticket, stage, settings, loops)) return
      this.transition(db, ticket, 'ready', 'agent', stage, {
        stageId: ticket.stageId,
        stageLoopCount: loops,
        stageOnSuccess: 'stay',
      })
      return
    }
    // advance
    if (!nxt) {
      if (stage.autoClose) {
        this.transition(db, ticket, 'done', 'agent', stage, {
          closedAt: this.nowFn(),
          stageLoopCount: ticket.stageLoopCount,
        })
        return
      }
      this.transition(db, ticket, 'waiting_human', 'agent', stage, {}, run)
      return
    }
    const to: TicketStatus = nxt.kind !== 'ai' ? 'waiting_human' : 'ready'
    this.transition(
      db,
      ticket,
      to,
      'agent',
      stage,
      {
        stageId: nxt.id,
        stageLoopCount: stageLoopCountOnProgress(ticket.stageLoopCount, ticket.stageId, nxt.id, to),
      },
      to === 'waiting_human' ? run : undefined,
    )
  }

  private applyFailure(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    settings: TaskboardSettings,
    error: string,
    run: TicketRun,
  ): void {
    const threshold = stage.circuitBreakerThreshold || settings.circuitBreakerThreshold
    const snap = getStageCircuitSnapshot(db, stage.id)
    const circuit = evaluateCircuit({
      consecutiveFailures: snap.consecutiveFailures,
      threshold,
      stageId: stage.id,
      now: this.nowFn(),
      lastFailureAt: snap.lastFailureAt,
      cooldownMs: this.circuitCooldownMs,
      halfOpenInFlight: false,
    })
    if (!circuit.ok && circuit.alert) {
      this.noteCircuitTrip(
        db,
        ticket,
        stage,
        circuit.alert,
        snap.consecutiveFailures,
        threshold,
        run,
      )
    }

    if (stage.onFailure === 'wait_human') {
      this.transition(db, ticket, 'waiting_human', 'agent', stage, {}, run)
      return
    }
    if (stage.onFailure === 'retry') {
      // maxRetries 不含首次；成功 stay 也增加循环数，不能拿循环数代替失败重试数。
      // 旧库可能含非法值，按禁止自动重试处理。阶段熔断仍先独立记录。
      const maxRetries = Number.isSafeInteger(stage.maxRetries) && stage.maxRetries >= 0 ? stage.maxRetries : 0
      if (getStageRetryCount(db, ticket.id) >= maxRetries) {
        this.transition(db, ticket, 'blocked', 'agent', stage, {
          blockedReason: `自动重试已达上限（${maxRetries} 次）：${error}`,
        })
        return
      }
      const loops = nextStageLoopCount(ticket.stageLoopCount, true)
      if (!this.guardLoop(db, ticket, stage, settings, loops)) return
      this.transition(db, ticket, 'ready', 'agent', stage, {
        stageId: ticket.stageId,
        stageLoopCount: loops,
        stageOnSuccess: 'stay',
        retryAction: 'increment',
      })
      return
    }
    this.transition(db, ticket, 'blocked', 'agent', stage, { blockedReason: error })
  }

  private guardLoop(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    settings: TaskboardSettings,
    loops: number,
  ): boolean {
    const check = checkStageLoop(loops, settings.maxStageLoops, ticket.id, stage.id)
    if (check.ok) return true
    emitGuardrailAlert(this.onAlert, check.alert)
    this.forceBlocked(db, ticket, stage, settings, check.alert.message)
    return false
  }

  private forceBlocked(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    _settings: TaskboardSettings,
    reason: string,
  ): void {
    const current = getTicket(db, ticket.id) ?? ticket
    if (current.status === 'blocked' || TERMINAL.has(current.status)) return
    try {
      assertTransition({
        from: current.status,
        to: 'blocked',
        actor: 'system',
        autoClose: stage.autoClose,
        stageOnSuccess: stage.onSuccess,
      })
      updateTicket(db, current.id, current.version, { status: 'blocked', blockedReason: reason })
      recordActivity(
        db,
        current.id,
        'system',
        'system',
        'status_changed',
        'status',
        current.status,
        'blocked',
      )
    } catch (err) {
      this.log('taskboard force-block failed', { ticketId: current.id, err: String(err) })
    }
  }

  private noteCircuitTrip(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    alert: GuardrailAlert,
    fails: number,
    threshold: number,
    run: TicketRun,
  ): void {
    emitGuardrailAlert(this.onAlert, alert)
    const isFirstTrip = fails === threshold
    const isProbeFail = this.isProbeFailure(db, stage.id, run)
    if (!isFirstTrip && !isProbeFail) return
    const cooldownMin = Math.max(1, Math.round(this.circuitCooldownMs / 60_000))
    recordActivity(
      db,
      ticket.id,
      'system',
      'system',
      'circuit_opened',
      'circuit',
      isProbeFail ? 'half_open' : 'closed',
      'open',
    )
    createComment(db, {
      ticketId: ticket.id,
      authorKind: 'system',
      author: 'system',
      body: isProbeFail
        ? `阶段「${stage.name}」熔断试探失败,再次跳闸。将在 ${cooldownMin} 分钟后再次试探。`
        : `阶段「${stage.name}」连续失败 ${fails} 次,已熔断。${cooldownMin} 分钟后将自动试探一次;成功则恢复巡检,失败则重新计时。`,
      runId: run.id,
    })
  }

  private noteCircuitClose(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    settings: TaskboardSettings,
    run: TicketRun,
  ): void {
    const threshold = stage.circuitBreakerThreshold || settings.circuitBreakerThreshold
    const failsBefore = countConsecutiveStageFailures(db, stage.id, run.id)
    if (failsBefore < threshold) return
    recordActivity(db, ticket.id, 'system', 'system', 'circuit_closed', 'circuit', 'open', 'closed')
    createComment(db, {
      ticketId: ticket.id,
      authorKind: 'system',
      author: 'system',
      body: `阶段「${stage.name}」熔断试探成功,巡检已恢复。`,
      runId: run.id,
    })
  }

  private isProbeFailure(db: TaskboardDb, stageId: string, run: TicketRun): boolean {
    const prev = db
      .prepare(
        `SELECT COALESCE(finished_at, created_at) AS at FROM tb_ticket_run
          WHERE stage_id = ? AND status IN ('failed', 'timeout') AND id != ?
          ORDER BY COALESCE(finished_at, created_at) DESC
          LIMIT 1`,
      )
      .get(stageId, run.id) as { at: number } | undefined
    if (!prev) return false
    const started = run.startedAt ?? this.nowFn()
    return started - prev.at >= this.circuitCooldownMs
  }

  private transition(
    db: TaskboardDb,
    ticket: Ticket,
    to: TicketStatus,
    actor: Actor,
    stage: PipelineStage,
    patch: {
      stageId?: string | null
      stageLoopCount?: number
      retryAction?: 'increment'
      blockedReason?: string | null
      closedAt?: number | null
      /** 失败重试 / stay 必须显式传 stay,不能借用 stage.onSuccess=wait_human。 */
      stageOnSuccess?: import('./domain.js').OnSuccessAction
    },
    run?: TicketRun,
  ): void {
    const current = getTicket(db, ticket.id) ?? ticket
    const { stageOnSuccess, ...ticketPatch } = patch
    assertTransition({
      from: current.status,
      to,
      actor,
      stageOnSuccess: stageOnSuccess ?? stage.onSuccess,
      autoClose: stage.autoClose,
    })
    updateTicket(db, current.id, current.version, { status: to, ...ticketPatch })
    recordActivity(
      db,
      current.id,
      actor,
      actor === 'agent' ? (stage.agentId ? `agent:${stage.agentId}` : 'agent:taskboard') : 'system',
      to === 'ready' && patch.stageId && patch.stageId !== current.stageId
        ? 'stage_advanced'
        : 'status_changed',
      'status',
      current.status,
      to,
    )
    if (to === 'waiting_human' && run) {
      const fresh = getTicket(db, current.id) ?? { ...current, status: to }
      fireNotify(
        () => this.notify?.onWaitingHuman({ ticket: fresh, run, stage }),
        this.log,
        'taskboard await notify failed',
        { ticketId: current.id, runId: run.id },
      )
    }
  }

  private skipReadyTickets(
    db: TaskboardDb,
    stage: PipelineStage,
    reason: RunSkipReason,
    _now: number,
  ): number {
    const listed = listTickets(db, { status: 'ready', stageId: stage.id, limit: 200, offset: 0 })
    let n = 0
    for (const ticket of listed.items) {
      if (this.recordSkip(db, ticket, stage, reason)) n += 1
    }
    return n
  }

  private recordSkip(
    db: TaskboardDb,
    ticket: Ticket,
    stage: PipelineStage,
    reason: RunSkipReason,
    trigger: RunTrigger = 'patrol',
  ): boolean {
    if (hasSkippedRunToday(db, ticket.id, stage.id, reason, this.nowFn())) return false
    insertRun(db, {
      ticketId: ticket.id,
      stageId: stage.id,
      agentId: stage.agentId,
      trigger,
      status: 'skipped',
      skipReason: reason,
      startedAt: this.nowFn(),
    })
    return true
  }

  /**
   * 优先用 delegate 同步带回的用量(server.ts 从内存 session 抄的);
   * 缺字段再读 usage_log。查找失败只记日志,返回已有快照,不抛。
   */
  private async resolveUsage(
    sessionKey: string,
    result: PatrolDelegateResult,
  ): Promise<RunUsageSnapshot> {
    let usage = usageFromDelegateResult(result)
    if (isRunUsageComplete(usage) || result.usageIncludesDescendants) return usage
    try {
      const looked = await this.lookupUsage(sessionKey)
      usage = mergeRunUsage(usage, looked)
    } catch (err) {
      this.log('taskboard usage lookup failed', { sessionKey, err: String(err) })
    }
    return usage
  }

  /** 延迟一次再读 usage_log。timer.unref 避免卡住测试进程退出。 */
  private queueUsageBackfill(db: TaskboardDb, runId: string, sessionKey: string): void {
    if (this.usageBackfillDelayMs <= 0) return
    const timer = setTimeout(() => {
      void this.backfillRunUsage(db, runId, sessionKey)
    }, this.usageBackfillDelayMs)
    timer.unref()
  }

  private async backfillRunUsage(
    db: TaskboardDb,
    runId: string,
    sessionKey: string,
  ): Promise<void> {
    try {
      const existing = getRun(db, runId)
      if (!existing) return
      const current: RunUsageSnapshot = {
        tokensIn: existing.tokensIn,
        tokensOut: existing.tokensOut,
        costUsd: existing.costUsd,
        costImprecise: existing.costImprecise ?? null,
      }
      if (isRunUsageComplete(current)) return
      const looked = await this.lookupUsage(sessionKey)
      const merged = mergeRunUsage(current, looked)
      if (
        merged.tokensIn === current.tokensIn &&
        merged.tokensOut === current.tokensOut &&
        merged.costUsd === current.costUsd &&
        merged.costImprecise === current.costImprecise
      ) {
        return
      }
      updateRun(db, runId, {
        tokensIn: merged.tokensIn,
        tokensOut: merged.tokensOut,
        costUsd: merged.costUsd,
        costImprecise: merged.costImprecise,
      })
    } catch (err) {
      this.log('taskboard usage backfill failed', { runId, sessionKey, err: String(err) })
    }
  }
}

function listPatrolEnabledStages(db: TaskboardDb): PipelineStage[] {
  const rows = db.prepare('SELECT id FROM tb_pipeline_stage WHERE patrol_enabled = 1').all() as {
    id: string
  }[]
  const out: PipelineStage[] = []
  for (const row of rows) {
    const stage = getStage(db, row.id)
    if (stage) out.push(stage)
  }
  return out
}

function nextStageOf(db: TaskboardDb, stage: PipelineStage): PipelineStage | null {
  const stages = listStages(db, stage.pipelineId)
  return stages.find((s) => s.ordinal > stage.ordinal) ?? null
}

/** A blocks B ⇒ from=A to=B。B 在 A 未终态时被挡住。 */
export function listOpenBlockers(db: TaskboardDb, ticketId: string): Ticket[] {
  const rels = listRelations(db, ticketId)
  const out: Ticket[] = []
  for (const rel of rels) {
    if (rel.kind !== 'blocks' || rel.toTicketId !== ticketId) continue
    const blocker = getTicket(db, rel.fromTicketId)
    if (blocker && !TERMINAL.has(blocker.status)) out.push(blocker)
  }
  return out
}

export function hasOpenBlockers(db: TaskboardDb, ticketId: string): boolean {
  return listOpenBlockers(db, ticketId).length > 0
}

function entrySatisfied(db: TaskboardDb, ticket: Ticket, stage: PipelineStage): boolean {
  const parsed = parseEntryCondition(stage.entryCondition)
  if (!parsed.ok) return false
  const comments = listComments(db, ticket.id, { limit: 200, offset: 0 })
  const kinds = [...new Set(comments.map((c: TicketComment) => c.authorKind))]
  const last = latestSettledRun(db, ticket.id)
  return evaluateEntryCondition(parsed.ast, {
    body: ticket.body,
    labels: ticket.labels,
    hasOpenBlockers: hasOpenBlockers(db, ticket.id),
    commentAuthorKinds: kinds,
    priority: ticket.priority,
    lastRunSucceeded: last ? last.status === 'succeeded' : null,
  })
}

function latestSettledRun(db: TaskboardDb, ticketId: string, exceptId?: string): TicketRun | null {
  const { items } = listRuns(db, { ticketId, limit: 20, offset: 0 })
  return (
    items.find(
      (r) =>
        r.id !== exceptId &&
        (r.status === 'succeeded' || r.status === 'failed' || r.status === 'timeout'),
    ) ?? null
  )
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function recordActivity(
  db: TaskboardDb,
  ticketId: string,
  actor: Actor,
  actorId: string,
  action: string,
  field?: string | null,
  fromValue?: string | null,
  toValue?: string | null,
): void {
  createActivity(db, { ticketId, actor, actorId, action, field, fromValue, toValue })
}
