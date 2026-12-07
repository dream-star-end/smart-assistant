/**
 * `CronScheduler` main scheduling loop, job trigger execution, and runtime CRUD API.
 *
 * Dependency direction: top orchestrator of `gateway-cron`; imports lower cron
 * modules (`cronTypes`, `cronExpr`, `cronStore`, `cronCrud`, `cronDelivery`,
 * `cronRecovery`, `cronTickRuntime`, `cronJobRunner`, `cronChannels`,
 * `cronModelPolicy`, `cronOriginSession`, `cronProject`).
 */

import { type AgentDef, type OpenClaudeConfig, paths, readAgentsConfig } from '@openclaude/storage'
import { isHiddenSystemAgentId } from './agentVisibility.js'
import { isAllowedCronDeliverValue } from './cronChannels.js'
import {
  addCronJobImpl,
  listCronJobRunsImpl,
  listCronJobsWithMetaImpl,
  removeCronJobImpl,
  updateCronJobImpl,
  type CronJobUpdates,
  type CronJobWithMeta,
} from './cronCrud.js'
import { retryArchivedDeliveryJob } from './cronDelivery.js'
import {
  deriveCronIndexPayload,
  getCatchupMinutes,
  getLocalDate,
  resolveCronOccurrence,
} from './cronExpr.js'
import {
  createCronOutputCollector,
  finalizeIsolatedCronRun,
  prepareCronRunJobImpl,
  runOriginSessionJobImpl,
} from './cronJobRunner.js'
import type { CronOriginFireResult } from './cronOriginSession.js'
import type { CronProjectPorts, CronProjectResolution } from './cronProject.js'
import {
  pruneStaleRetries,
  reconcilePendingOccurrences,
  resolveCronDelegateJobId,
} from './cronRecovery.js'
import {
  appendRunHistory,
  atomicWriteYaml,
  cleanupOldCronOutputs,
  ensureCronFile,
  loadLastRun,
  loadOccurrenceRecords,
  loadRetryState,
  saveLastRun,
  saveRetryState,
} from './cronStore.js'
import {
  buildRunRecord,
  buildScheduledDurabilityHooksImpl,
  handleRetryableScheduledOutcomeImpl,
  settleScheduledOutcomeImpl,
  type ScheduledJobMutableFlags,
} from './cronTickRuntime.js'
import {
  CronExecutionRejectedError,
  MAX_RUN_HISTORY_PER_JOB,
  cronDeliveryId,
  stableCronErrorClass,
  summarizeCronOutput,
  type CronDelegateHeartbeat,
  type CronDeliveryContext,
  type CronFile,
  type CronJob,
  type CronLastActiveEntry,
  type CronRetryEntry,
  type CronRunCapture,
  type CronRunDurabilityHooks,
  type CronRunOutcome,
  type CronRunRecord,
} from './cronTypes.js'
import { isCronDelegateClaimDenied } from './delegateCronIdempotency.js'
import { DELEGATE_LEASE_HEARTBEAT_MS, type DelegateJobStore } from './delegateJobs.js'
import { createLogger } from './logger.js'
import type { SessionRegistryPort as SessionManager } from './contracts/sessionRegistryPort.js'
import { postCronIndex, readV3CronIndexConfig, type CronIndexPayload } from './v3CronIndexPush.js'
import type { V3WechatOutboundConfig } from './v3WechatOutbound.js'

const logger = createLogger({ module: 'cron' })

export class CronScheduler {
  /** OCV5-22 phase 0: optional shared job store. Unset = today's occurrence JSON is still the execution right. */
  public delegateJobs?: DelegateJobStore
  /** OCV5-164 cron liveness heartbeat cadence. */
  public delegateHeartbeatMs: number = DELEGATE_LEASE_HEARTBEAT_MS
  /** Test seam: injected clock for the execution heartbeat. */
  public heartbeatSetInterval: typeof setInterval = setInterval
  public heartbeatClearInterval: typeof clearInterval = clearInterval
  /** Test seam: awaited after origin-session claim/ACK and before archive. */
  public afterOriginClaim?: () => void | Promise<void>
  private timer: NodeJS.Timeout | null = null
  private bootTickTimer: NodeJS.Timeout | null = null
  private stopped = false
  private running = false
  private readonly activeHeartbeats = new Set<CronDelegateHeartbeat>()
  /** Reference to last-active-channel map for heartbeat session routing. */
  public lastActiveChannel?: Map<string, CronLastActiveEntry>
  private cronIndexCfg: V3WechatOutboundConfig | null = null
  private lastCronIndex: CronIndexPayload | null = null
  /** 与 Gateway.channels 同一权威来源。未接线时只接受 local/webchat。 */
  public getRegisteredDeliverChannels: () => Iterable<string> = () => []
  /** job.id → 连续「余额不足」失败次数(内存态,成功产出即清零)。 */
  private creditFailStreak = new Map<string, number>()
  /** Retry state is persisted and bound to the exact due minute + schedule. */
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
    void postCronIndex(payload, { config: this.cronIndexCfg }).catch(() => {
      // Best-effort wake-index push; master periodic rescan recovers dropped pushes.
    })
  }

  async start(): Promise<void> {
    this.cronIndexCfg = readV3CronIndexConfig()
    const initialFile = await ensureCronFile()
    this.maybePushCronIndex(initialFile)
    this.timer = setInterval(() => {
      if (this.stopped) return
      if (!this.running) {
        this.tick().catch((err) =>
          logger.error('tick failed', { errorClass: stableCronErrorClass(err) }),
        )
      }
    }, 60_000)
    this.bootTickTimer = setTimeout(() => {
      this.bootTickTimer = null
      if (this.stopped) return
      this.tick().catch(() => {
        // Boot tick failure is non-fatal; the 60s interval will retry.
      })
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
      const lastRun = await loadLastRun()
      this.retryState = await loadRetryState()
      const now = new Date()
      const localNow = getLocalDate()
      const agentsConfig = await readAgentsConfig()
      const occurrenceRecords = await loadOccurrenceRecords()
      const pendingOccurrenceJobs = new Set(
        occurrenceRecords.filter((row) => row.state !== 'delivered').map((row) => row.jobId),
      )

      const before = file.jobs.length
      file.jobs = file.jobs.filter(
        (j) =>
          !(
            j.oneshot &&
            j.enabled === false &&
            Boolean(lastRun[j.id]) &&
            !this.retryState.has(j.id) &&
            !pendingOccurrenceJobs.has(j.id)
          ),
      )
      if (file.jobs.length < before) {
        await atomicWriteYaml(paths.cronYaml, file)
      }

      cleanupOldCronOutputs().catch(() => {
        // Best-effort periodic cleanup of expired output files and settled tapes.
      })

      const catchupMin = getCatchupMinutes()
      const completedRetryIds = new Set<string>()
      const liveJobs = new Map(file.jobs.map((job) => [job.id, job]))
      const reconciled = await reconcilePendingOccurrences({
        file,
        occurrenceRecords,
        liveJobs,
        lastRun,
        retryState: this.retryState,
        completedRetryIds,
        onDeliver: this.onDeliver,
      })
      const flags: ScheduledJobMutableFlags = {
        lastRunDirty: reconciled.lastRunDirty,
        retryStateDirty:
          reconciled.retryStateDirty || pruneStaleRetries(this.retryState, liveJobs, lastRun),
      }
      try {
        for (const job of file.jobs ?? []) {
          if (this.stopped) break
          await this.processDueScheduledJob({
            job,
            lastRun,
            now,
            localNow,
            catchupMin,
            agents: agentsConfig.agents,
            completedRetryIds,
            flags,
          })
        }
      } finally {
        if (flags.lastRunDirty) await this.persistLastRun(lastRun)
        for (const jobId of completedRetryIds) {
          this.retryState.delete(jobId)
          flags.retryStateDirty = true
        }
        if (flags.retryStateDirty) await this.persistRetryState()
      }
      this.maybePushCronIndex(file)
    } finally {
      this.stopExecutionHeartbeats()
      this.running = false
    }
  }

  private async processDueScheduledJob(args: {
    job: CronJob
    lastRun: Record<string, number>
    now: Date
    localNow: Date
    catchupMin: number
    agents: AgentDef[]
    completedRetryIds: Set<string>
    flags: ScheduledJobMutableFlags
  }): Promise<void> {
    const { job, lastRun, now, localNow, catchupMin, agents, completedRetryIds, flags } = args
    const existingRetry = this.retryState.get(job.id)
    if (job.enabled === false && !(job.oneshot && existingRetry)) return
    const dueMinuteKey = resolveCronOccurrence(
      job,
      lastRun,
      existingRetry,
      now.getTime(),
      localNow,
      catchupMin,
    )
    if (dueMinuteKey === null) return

    const deliveryContext: CronDeliveryContext = {
      dueMinuteKey,
      deliveryId: existingRetry?.deliveryId ?? cronDeliveryId(job.id, dueMinuteKey),
    }
    flags.cronClaimFence = undefined
    flags.cronDelegateJobId = undefined
    flags.cronHeartbeat = undefined
    const runStartedAt = Date.now()
    const runCapture: CronRunCapture = {}

    let outcome = await this.executeScheduledAttempt({
      job,
      existingRetry,
      dueMinuteKey,
      now,
      agents,
      lastRun,
      deliveryContext,
      runCapture,
      flags,
    })

    if (outcome.kind === 'retryable_failure') {
      const retryDecision = await handleRetryableScheduledOutcomeImpl({
        retryState: this.retryState,
        persistRetryState: () => this.persistRetryState(),
        onDeliver: this.onDeliver,
        job,
        existingRetry,
        dueMinuteKey,
        nowEpoch: now.getTime(),
        outcome,
        deliveryContext,
        flags,
      })
      if (retryDecision === 'scheduled_retry') return
      outcome = retryDecision
    }

    await settleScheduledOutcomeImpl({
      delegateJobs: this.delegateJobs,
      retryState: this.retryState,
      persistLastRun: (map) => this.persistLastRun(map),
      onDeliver: this.onDeliver,
      job,
      dueMinuteKey,
      deliveryContext,
      outcome,
      lastRun,
      completedRetryIds,
      runStartedAt,
      runCapture,
      flags,
    })
  }

  private async executeScheduledAttempt(args: {
    job: CronJob
    existingRetry: CronRetryEntry | undefined
    dueMinuteKey: number
    now: Date
    agents: AgentDef[]
    lastRun: Record<string, number>
    deliveryContext: CronDeliveryContext
    runCapture: CronRunCapture
    flags: ScheduledJobMutableFlags
  }): Promise<CronRunOutcome> {
    const {
      job,
      existingRetry,
      dueMinuteKey,
      now,
      agents,
      lastRun,
      deliveryContext,
      runCapture,
      flags,
    } = args
    if (existingRetry?.phase === 'delivery') {
      return this.retryArchivedDelivery(job, existingRetry)
    }
    if (isHiddenSystemAgentId(job.agent)) {
      logger.warn(`job ${job.id}: hidden system agent rejected`, {
        jobId: job.id,
        agent: job.agent,
      })
      return { kind: 'terminal_failure', code: 'HIDDEN_SYSTEM_AGENT' }
    }
    const agent = agents.find((a) => a.id === job.agent)
    if (!agent) {
      logger.warn(`job ${job.id}: agent ${job.agent} not found`, {
        jobId: job.id,
        agent: job.agent,
      })
      return { kind: 'terminal_failure', code: 'AGENT_NOT_FOUND' }
    }
    const hooks = buildScheduledDurabilityHooksImpl({
      isStopped: () => this.stopped,
      delegateJobs: this.delegateJobs,
      delegateHeartbeatMs: this.delegateHeartbeatMs,
      heartbeatSetInterval: this.heartbeatSetInterval,
      heartbeatClearInterval: this.heartbeatClearInterval,
      sessions: this.sessions,
      retryState: this.retryState,
      persistRetryState: () => this.persistRetryState(),
      persistLastRun: (map) => this.persistLastRun(map),
      stageDeliveryOutbox: (j, due, nowEp, out) => this.stageDeliveryOutbox(j, due, nowEp, out),
      registerHeartbeat: (hb) => this.registerExecutionHeartbeat(hb),
      job,
      agent,
      existingRetry,
      dueMinuteKey,
      nowEpoch: now.getTime(),
      lastRun,
      deliveryContext,
      flags,
    })
    try {
      return await this.runJob(job, agent, hooks, deliveryContext, runCapture)
    } catch (err) {
      logger.error(`job ${job.id} execution failed`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
      return { kind: 'terminal_failure', code: 'EXECUTION_ERROR' }
    } finally {
      // OCV5-164: stop beating before settle so liveness cannot outlive the work.
      const cronHeartbeat = flags.cronHeartbeat
      cronHeartbeat?.stop()
      flags.cronHeartbeat = undefined
    }
  }

  private async retryArchivedDelivery(job: CronJob, retry: CronRetryEntry): Promise<CronRunOutcome> {
    return retryArchivedDeliveryJob(job, retry, this.onDeliver)
  }

  private resolveCronDelegateJobId(
    job: CronJob,
    deliveryContext: CronDeliveryContext,
  ): string | undefined {
    return resolveCronDelegateJobId(this.delegateJobs, job, deliveryContext)
  }

  private async runOriginSessionJob(
    job: CronJob,
    durability: CronRunDurabilityHooks,
    deliveryContext: CronDeliveryContext,
    project: Extract<CronProjectResolution, { ok: true }>,
  ): Promise<CronRunOutcome> {
    return runOriginSessionJobImpl({
      isStopped: () => this.stopped,
      delegateJobs: this.delegateJobs,
      afterOriginClaim: this.afterOriginClaim,
      resolveDelegateJobId: (j, ctx) => this.resolveCronDelegateJobId(j, ctx),
      onOriginSessionFire: (j, ctx) => this.onOriginSessionFire!(j, ctx),
      onDeliver: this.onDeliver,
      job,
      durability,
      deliveryContext,
      project,
    })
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
    const prepared = await prepareCronRunJobImpl({
      config: this.config,
      sessions: this.sessions,
      projectPorts: this.projectPorts,
      onDeliver: this.onDeliver,
      hasOriginSessionFire: Boolean(this.onOriginSessionFire),
      runOriginSessionJob: (j, d, ctx, p) => this.runOriginSessionJob(j, d, ctx, p),
      job,
      agent,
      durability,
      deliveryContext,
      capture,
    })
    if (prepared.kind === 'outcome') return prepared.outcome
    const { project, sessionKey, session, cronModel, cronEffort } = prepared

    try {
      await durability.consumeOccurrence()
    } catch (err) {
      await this.sessions.destroySession(sessionKey).catch(() => {
        // Best-effort cleanup after pre-submit occurrence persistence failure.
      })
      logger.warn(`job ${job.id} occurrence persistence failed before submit`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
      return { kind: 'retryable_failure', code: 'OCCURRENCE_PERSIST_FAILED' }
    }

    const collector = createCronOutputCollector((e) => durability.recordEvent?.(e))
    let submitError: unknown = null
    try {
      await durability.markSubmitStarted?.()
    } catch (err) {
      await this.sessions.destroySession(sessionKey).catch(() => {
        // Best-effort cleanup after markSubmitStarted failure.
      })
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
      return { kind: 'terminal_failure', code: 'EXECUTION_ERROR' }
    }
    try {
      if (this.stopped) throw new CronExecutionRejectedError()
      durability.beginExecutionHeartbeat?.()
      await this.sessions.submit(
        session,
        job.prompt,
        (e) => collector.onEvent(e),
        cronEffort,
        cronModel,
      )
    } catch (err) {
      submitError = err
    } finally {
      await this.finishIsolatedExecution(job, sessionKey, durability)
    }
    const { output, finalSegment } = collector.getOutput()
    return finalizeIsolatedCronRun({
      job,
      durability,
      deliveryContext,
      project,
      creditFailStreak: this.creditFailStreak,
      onDeliver: this.onDeliver,
      capture,
      output,
      finalSegment,
      submitError,
    })
  }

  private async finishIsolatedExecution(
    job: CronJob,
    sessionKey: string,
    durability: CronRunDurabilityHooks,
  ): Promise<void> {
    try {
      durability.endExecutionHeartbeat?.()
    } catch (err) {
      logger.warn(`job ${job.id} endExecutionHeartbeat failed`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      })
    }
    await this.sessions.destroySession(sessionKey).catch((err) =>
      logger.warn(`destroySession failed for ${job.id}`, {
        jobId: job.id,
        errorClass: stableCronErrorClass(err),
      }),
    )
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
    const file = await addCronJobImpl(job, (value) => this.assertDeliverValue(value))
    this.maybePushCronIndex(file)
  }

  async removeJob(id: string): Promise<boolean> {
    const file = await removeCronJobImpl(id)
    if (!file) return false
    this.maybePushCronIndex(file)
    return true
  }

  async updateJob(id: string, updates: CronJobUpdates): Promise<boolean> {
    const file = await updateCronJobImpl(id, updates, (value) => this.assertDeliverValue(value))
    if (!file) return false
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
  async listJobsWithMeta(): Promise<CronJobWithMeta[]> {
    return listCronJobsWithMetaImpl()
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
    { ok: true; run: CronRunRecord } | { ok: false; reason: 'not_found' | 'already_running' }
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
      const record = buildRunRecord({
        id: runId,
        jobId: job.id,
        trigger: 'manual',
        outcome,
        startedAt,
        finishedAt: Date.now(),
        capture,
      })
      await appendRunHistory(record)
      return { ok: true, run: record }
    } finally {
      this.activeManualRuns.delete(id)
    }
  }

  /** 查询单个定时任务的最近执行记录（按时间倒序）。不存在返回 null。 */
  async listJobRuns(id: string, limit = MAX_RUN_HISTORY_PER_JOB): Promise<CronRunRecord[] | null> {
    return listCronJobRunsImpl(id, limit)
  }
}
