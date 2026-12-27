/**
 * `CronScheduler` main scheduling loop, job trigger execution, and runtime CRUD API.
 *
 * Dependency direction: top orchestrator of `gateway-cron`; imports lower cron
 * modules (`cronTypes`, `cronExpr`, `cronStore`, `cronCrud`, `cronDelivery`,
 * `cronRecovery`, `cronTickRuntime`, `cronJobRunner`, `cronChannels`,
 * `cronModelPolicy`, `cronOriginSession`, `cronProject`).
 */

import { type AgentDef, type OpenClaudeConfig, readAgentsConfig, resolveRuntimeExecutionAgent } from '@openclaude/storage'
import { CronRouteError, resolveCronJobExecution } from './cronModelPolicy.js'
import { isHiddenSystemAgentId } from './agentVisibility.js'
import { runDuty, type ManagedOffice } from './assistant/dutyExecutor.js'
import { validDuty } from './assistant/dutySpec.js'
import { ASSISTANT_DUTY_PREFIX } from './cronTypes.js'
import { limitedDuty } from './assistant/officeControl.js'
import { withDutyEvidence } from './cronDutyContext.js'
import { checkDutyChange, isChangeDuty } from './assistant/changeDuty.js'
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
import { deliverNeedsConfirmationNotice, retryArchivedDeliveryJob } from './cronDelivery.js'
import {
  deriveCronIndexPayload,
  getCatchupMinutes,
  getLocalDate,
  getMaxConcurrentJobs,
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
  isRetryCompatibleWithJob,
  pruneStaleRetries,
  reconcilePendingOccurrences,
  resolveCronDelegateJobId,
  type PendingRecoveryNotice,
} from './cronRecovery.js'
import {
  appendRunHistory,
  cleanupOldCronOutputs,
  deletePendingConfirmationNotice,
  deletePreparedOccurrence,
  ensureCronFile,
  getCronYamlVersion,
  loadLastRunStrict,
  loadOccurrenceRecords,
  loadPendingConfirmationNotices,
  loadRetryStateStrict,
  pruneCronJobsInFile,
  readOccurrence,
  readSettledOccurrenceStrict,
  saveLastRun,
  saveRetryState,
  writeOccurrence,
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
import { isCronDelegateClaimDenied } from './contracts/cronDelegateLease.js'
import type { DelegateJobStore } from './delegateJobs.js'
import { DELEGATE_LEASE_HEARTBEAT_MS } from './contracts/cronDelegateLease.js'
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
  /** Optional concurrency cap override for scheduled jobs (default: OC_CRON_MAX_CONCURRENT_JOBS / 16). */
  public maxConcurrentJobs?: number
  private timer: NodeJS.Timeout | null = null
  private bootTickTimer: NodeJS.Timeout | null = null
  private stopped = false
  /** Protects the fast scan/reconcile/dispatch phase only; never held while jobs execute. */
  private scanning = false
  /** Per-jobId in-flight scheduled runs: prevents same-job re-entry while allowing distinct jobs to run concurrently. */
  private readonly activeScheduledJobs = new Map<string, Promise<void>>()
  /** FIFO waiting queue of due jobs deferred by concurrency cap; preserves original dueMinuteKey and prevents starvation. */
  private readonly deferredDueQueue = new Map<
    string,
    {
      dueMinuteKey: number
      deliveryId: string
      schedule: string
      deliver: string
      oneshot?: boolean
      createdAt?: number
    }
  >()
  /** Deduplicates asynchronous recovery confirmation notices delivered outside the scan lock. */
  private readonly inflightRecoveryNotices = new Set<string>()
  private readonly activeHeartbeats = new Set<CronDelegateHeartbeat>()
  /** Reference to last-active-channel map for heartbeat session routing. */
  public lastActiveChannel?: Map<string, CronLastActiveEntry>
  private cronIndexCfg: V3WechatOutboundConfig | null = null
  private office?: ManagedOffice
  setAssistantOffice(office: ManagedOffice) { this.office = office }
  private lastCronIndex: CronIndexPayload | null = null
  /** 与 Gateway.channels 同一权威来源。未接线时只接受 local/webchat。 */
  public getRegisteredDeliverChannels: () => Iterable<string> = () => []
  /** job.id → 连续「余额不足」失败次数(内存态,成功产出即清零)。 */
  private creditFailStreak = new Map<string, number>()
  /** Retry state is persisted and bound to the exact due minute + schedule. */
  private readonly retryState = new Map<string, CronRetryEntry>()
  /** Serialized queues preventing concurrent jobs/ticks from lost-updating shared JSON files. */
  private lastRunWriteQueue: Promise<void> = Promise.resolve()
  private retryStateWriteQueue: Promise<void> = Promise.resolve()
  /** Prevents overlapping manual "Run Now" triggers for the same job id. */
  private activeManualRuns = new Set<string>()
  /** Tracks live isolated cron sessions per jobId so removeJob() can reap in-flight runs. */
  private readonly activeIsolatedSessions = new Map<string, Set<string>>()

  private resolveMaxConcurrentJobs(): number {
    if (
      typeof this.maxConcurrentJobs === 'number' &&
      Number.isSafeInteger(this.maxConcurrentJobs) &&
      this.maxConcurrentJobs >= 1
    ) {
      return this.maxConcurrentJobs
    }
    return getMaxConcurrentJobs()
  }

  private enqueueLastRunOp<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lastRunWriteQueue
    let release!: () => void
    this.lastRunWriteQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    return prev.then(async () => {
      try {
        return await fn()
      } finally {
        release()
      }
    })
  }

  private enqueueRetryStateOp<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.retryStateWriteQueue
    let release!: () => void
    this.retryStateWriteQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    return prev.then(async () => {
      try {
        return await fn()
      } finally {
        release()
      }
    })
  }

  private async persistRetryState(): Promise<void> {
    await saveRetryState(this.retryState)
  }

  private async persistLastRun(map: Record<string, number>): Promise<void> {
    await saveLastRun(map)
  }

  private recordJobLastRun(jobId: string, dueMinuteKey: number): Promise<void> {
    return this.enqueueLastRunOp(async () => {
      const latest = await loadLastRunStrict()
      if (latest[jobId] !== undefined && latest[jobId]! >= dueMinuteKey) return
      latest[jobId] = dueMinuteKey
      await this.persistLastRun(latest)
    })
  }

  private recordJobLastRunBatch(updates: Array<[string, number]>): Promise<void> {
    if (updates.length === 0) return Promise.resolve()
    return this.enqueueLastRunOp(async () => {
      const latest = await loadLastRunStrict()
      let changed = false
      for (const [jobId, dueMinuteKey] of updates) {
        if (latest[jobId] === undefined || latest[jobId]! < dueMinuteKey) {
          latest[jobId] = dueMinuteKey
          changed = true
        }
      }
      if (!changed) return
      await this.persistLastRun(latest)
    })
  }

  private mutateRetryState(mutate: (map: Map<string, CronRetryEntry>) => boolean): Promise<void> {
    return this.enqueueRetryStateOp(async () => {
      const snapshot = new Map(this.retryState)
      const changed = mutate(this.retryState)
      if (!changed) return
      try {
        await this.persistRetryState()
      } catch (err) {
        this.retryState.clear()
        for (const [k, v] of snapshot) this.retryState.set(k, v)
        throw err
      }
    })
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
      deliver: job.deliver ?? 'local',
      deliveryId: cronDeliveryId(job.id, dueMinuteKey),
    }
    await this.enqueueRetryStateOp(async () => {
      const prev = this.retryState.get(job.id)
      this.retryState.set(job.id, entry)
      try {
        await this.persistRetryState()
      } catch (err) {
        if (prev === undefined) this.retryState.delete(job.id)
        else this.retryState.set(job.id, prev)
        throw err
      }
    })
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
    // A watchdog deadline, not a cron job. The ordinary master wake loop
    // can re-provision a missing gateway even when no paid duty is due.
    try {
      const next = this.office?.control.wakeAt(this.office.uid)
      if (next && this.office?.watching() && (!payload.nextFireAt || next < Date.parse(payload.nextFireAt))) {
        payload.nextFireAt = new Date(next).toISOString()
        payload.enabledCount++
      }
    } catch { /* keep the actual cron index available during office recovery */ }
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

  private lastSuccessfulScan = 0

  /** A loaded cron file alone is not proof that the scanner is still ticking. */
  isScanHealthy(now = Date.now()): boolean {
    return !this.stopped && this.timer !== null && this.lastSuccessfulScan > 0 &&
      now - this.lastSuccessfulScan < 3 * 60_000
  }

  async start(): Promise<void> {
    this.cronIndexCfg = readV3CronIndexConfig()
    const initialFile = await ensureCronFile()
    this.maybePushCronIndex(initialFile)
    this.timer = setInterval(() => {
      if (this.stopped || this.scanning) return
      this.dispatchDueTick().catch((err) =>
        logger.error('tick failed', { errorClass: stableCronErrorClass(err) }),
      )
    }, 60_000)
    this.bootTickTimer = setTimeout(() => {
      this.bootTickTimer = null
      if (this.stopped || this.scanning) return
      this.dispatchDueTick().catch(() => {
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

  /** Test/observability: how many scheduled cron jobs are currently executing concurrently. */
  get activeScheduledJobCount(): number {
    return this.activeScheduledJobs.size
  }

  /** Test/observability: whether a specific scheduled job id is currently executing. */
  hasActiveScheduledJob(jobId: string): boolean {
    return this.activeScheduledJobs.has(jobId)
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

  private launchRecoveryNotices(notices: PendingRecoveryNotice[]): Promise<void>[] {
    const launched: Promise<void>[] = []
    for (const notice of notices) {
      const key = notice.deliveryContext.deliveryId
      if (this.inflightRecoveryNotices.has(key)) continue
      this.inflightRecoveryNotices.add(key)
      const p = deliverNeedsConfirmationNotice({
        job: notice.job,
        deliveryContext: notice.deliveryContext,
        onDeliver: this.onDeliver,
        fromRecovery: true,
      })
        .then(async (delivered) => {
          if (delivered) {
            await deletePendingConfirmationNotice(key)
          }
        })
        .catch((err) => {
          logger.warn(`recovery notice delivery failed for ${notice.job.id}`, {
            jobId: notice.job.id,
            deliveryId: key,
            errorClass: stableCronErrorClass(err),
          })
        })
        .finally(() => {
          this.inflightRecoveryNotices.delete(key)
        })
      launched.push(p)
    }
    return launched
  }

  /** Timer-driven tick: scans and launches due jobs & recovery notices without awaiting external I/O. */
  private async dispatchDueTick(): Promise<void> {
    const { recoveryNotices } = await this.scanAndDispatchDueJobs()
    if (recoveryNotices.length > 0) {
      this.launchRecoveryNotices(recoveryNotices)
    }
  }

  /**
   * Scan due jobs and await completion of jobs and recovery notices launched by this tick.
   * `this.scanning` is released immediately after dispatch, so subsequent ticks
   * can still launch other due jobs concurrently while long jobs or slow notices run.
   */
  private async tick(): Promise<void> {
    if (this.stopped) return
    const { launched, recoveryNotices } = await this.scanAndDispatchDueJobs()
    const noticePromises =
      recoveryNotices.length > 0 ? this.launchRecoveryNotices(recoveryNotices) : []
    const pending = [...launched, ...noticePromises]
    if (pending.length > 0) {
      await Promise.allSettled(pending)
    }
  }

  private async scanAndDispatchDueJobs(): Promise<{
    launched: Promise<void>[]
    recoveryNotices: PendingRecoveryNotice[]
  }> {
    if (this.stopped || this.scanning) return { launched: [], recoveryNotices: [] }
    this.scanning = true
    try {
      // Snapshot active job ids and YAML version BEFORE reading disk state so a job
      // finishing or a CRUD delete/update mid-scan cannot cause TOCTOU races.
      const activeAtScanStart = new Set(this.activeScheduledJobs.keys())
      let snapshotYamlVersion = getCronYamlVersion()
      const [initialFile, lastRun, agentsConfig, occurrenceRecords, diskRetry, persistedNotices] =
        await Promise.all([
          ensureCronFile(),
          loadLastRunStrict(),
          readAgentsConfig(),
          loadOccurrenceRecords(),
          loadRetryStateStrict(),
          loadPendingConfirmationNotices(),
        ])
      const now = new Date()
      const localNow = getLocalDate()

      // Sync disk retryState for non-active jobs only; never clobber in-flight active jobs.
      await this.enqueueRetryStateOp(async () => {
        for (const jobId of [...this.retryState.keys()]) {
          if (activeAtScanStart.has(jobId) || this.activeScheduledJobs.has(jobId)) continue
          if (!diskRetry.has(jobId)) this.retryState.delete(jobId)
        }
        for (const [jobId, entry] of diskRetry) {
          if (activeAtScanStart.has(jobId) || this.activeScheduledJobs.has(jobId)) continue
          this.retryState.set(jobId, entry)
        }
      })

      const pendingOccurrenceJobs = new Set(
        occurrenceRecords.filter((row) => row.state !== 'delivered').map((row) => row.jobId),
      )

      const isPrunableOneshot = (j: CronJob): boolean =>
        Boolean(
          j.oneshot &&
            j.enabled === false &&
            Boolean(lastRun[j.id]) &&
            !activeAtScanStart.has(j.id) &&
            !this.activeScheduledJobs.has(j.id) &&
            !this.retryState.has(j.id) &&
            !pendingOccurrenceJobs.has(j.id),
        )
      let file = initialFile
      if ((file.jobs ?? []).some(isPrunableOneshot)) {
        const pruned = await pruneCronJobsInFile(isPrunableOneshot)
        file = pruned.file
        snapshotYamlVersion = getCronYamlVersion()
      }

      cleanupOldCronOutputs().catch(() => {
        // Best-effort periodic cleanup of expired output files and settled tapes.
      })

      const catchupMin = getCatchupMinutes()
      const completedRetryIds = new Set<string>()
      let liveJobs = new Map((file.jobs ?? []).map((job) => [job.id, job]))
      const protectedActiveIds = new Set([...activeAtScanStart, ...this.activeScheduledJobs.keys()])
      const deferredProtectedIds = new Set([...protectedActiveIds, ...this.deferredDueQueue.keys()])
      const reconciledLastRun: Record<string, number> = { ...lastRun }
      const nonActiveRetryOverlay = new Map<string, CronRetryEntry>()
      for (const [jobId, entry] of this.retryState) {
        if (!protectedActiveIds.has(jobId)) nonActiveRetryOverlay.set(jobId, entry)
      }

      const reconciled = await reconcilePendingOccurrences({
        file,
        occurrenceRecords,
        liveJobs,
        lastRun: reconciledLastRun,
        retryState: nonActiveRetryOverlay,
        completedRetryIds,
        activeJobIds: deferredProtectedIds,
      })

      // Merge persisted recovery notices from prior crashes/errors with newly generated notices.
      const noticeById = new Map<string, PendingRecoveryNotice>()
      for (const n of persistedNotices) noticeById.set(n.deliveryContext.deliveryId, n)
      for (const n of reconciled.pendingNotices) noticeById.set(n.deliveryContext.deliveryId, n)
      const allRecoveryNotices = [...noticeById.values()]

      // Durable settled receipts always take precedence over stale retry entries.
      // Fail-closed: if reading the settled receipt returns a non-ENOENT error (e.g. EIO),
      // pause only that job for this tick without dropping its retry or dispatching duplicates.
      const pausedReceiptErrorIds = new Set<string>()
      let settledRetryReconciled = false
      for (const [jobId, entry] of [...nonActiveRetryOverlay.entries()]) {
        if (protectedActiveIds.has(jobId)) continue
        if (!entry.deliveryId) continue
        const settledRes = readSettledOccurrenceStrict(entry.deliveryId)
        if (settledRes.status === 'error') {
          pausedReceiptErrorIds.add(jobId)
          logger.warn(`settled occurrence receipt unreadable for ${jobId}; pausing job fail-closed`, {
            jobId,
            deliveryId: entry.deliveryId,
            errorClass: stableCronErrorClass(settledRes.error),
          })
          continue
        }
        if (settledRes.status === 'settled') {
          const settledMinute = Math.max(entry.dueMinuteKey, settledRes.record.dueMinuteKey)
          if (reconciledLastRun[jobId] === undefined || reconciledLastRun[jobId]! < settledMinute) {
            reconciledLastRun[jobId] = settledMinute
          }
          nonActiveRetryOverlay.delete(jobId)
          completedRetryIds.add(jobId)
          settledRetryReconciled = true
        }
      }

      const lastRunUpdates: Array<[string, number]> = []
      for (const [jobId, minuteKey] of Object.entries(reconciledLastRun)) {
        if (lastRun[jobId] === undefined || lastRun[jobId]! < minuteKey) {
          lastRunUpdates.push([jobId, minuteKey])
        }
      }
      if (lastRunUpdates.length > 0) {
        await this.recordJobLastRunBatch(lastRunUpdates)
      }

      // Commit reconciled retry state with snapshot rollback semantics if persistence fails.
      await this.mutateRetryState((map) => {
        const currentProtected = new Set([
          ...protectedActiveIds,
          ...this.activeScheduledJobs.keys(),
          ...pausedReceiptErrorIds,
        ])
        let retryDirty = reconciled.retryStateDirty || settledRetryReconciled
        for (const [jobId, entry] of nonActiveRetryOverlay) {
          if (currentProtected.has(jobId)) continue
          map.set(jobId, entry)
        }
        for (const jobId of [...map.keys()]) {
          if (currentProtected.has(jobId)) continue
          if (!nonActiveRetryOverlay.has(jobId)) {
            map.delete(jobId)
            retryDirty = true
          }
        }
        for (const jobId of completedRetryIds) {
          if (currentProtected.has(jobId)) continue
          if (map.delete(jobId)) retryDirty = true
        }
        if (pruneStaleRetries(map, liveJobs, reconciledLastRun, currentProtected)) {
          retryDirty = true
        }
        return retryDirty
      })

      // Re-verify cron.yaml right before dispatching if any CRUD/disable mutation landed mid-scan.
      // Capture version BEFORE reading so any concurrent removeJob/updateJob landing during the
      // read is detected synchronously in the dispatch loop below.
      for (let attempt = 0; attempt < 3 && getCronYamlVersion() !== snapshotYamlVersion; attempt++) {
        const beforeReload = getCronYamlVersion()
        file = await ensureCronFile()
        liveJobs = new Map((file.jobs ?? []).map((job) => [job.id, job]))
        snapshotYamlVersion = beforeReload
      }

      // Clean stale deferred entries whose job was deleted, disabled, redefined, or already consumed.
      for (const [jobId, deferred] of [...this.deferredDueQueue.entries()]) {
        const current = liveJobs.get(jobId)
        const rawRetry = this.retryState.get(jobId)
        const compatibleRetry =
          current && rawRetry && isRetryCompatibleWithJob(current, rawRetry) ? rawRetry : undefined
        const sameDef =
          current !== undefined &&
          current.schedule === deferred.schedule &&
          (current.deliver ?? 'local') === deferred.deliver &&
          Boolean(current.oneshot) === Boolean(deferred.oneshot) &&
          current.createdAt === deferred.createdAt
        const runnable =
          current !== undefined &&
          (current.enabled !== false || Boolean(current.oneshot && compatibleRetry))
        const alreadyConsumed =
          reconciledLastRun[jobId] !== undefined &&
          reconciledLastRun[jobId]! >= deferred.dueMinuteKey &&
          compatibleRetry?.phase !== 'delivery'
        if (!sameDef || !runnable || alreadyConsumed) {
          this.deferredDueQueue.delete(jobId)
          if (!sameDef || !runnable) {
            deletePreparedOccurrence(deferred.deliveryId)
          }
        }
      }

      // Build ordered candidates: previously deferred jobs first (FIFO anti-starvation),
      // followed by newly due jobs from file.jobs. Always validate retry compatibility
      // against the latest job definition so a rescheduled/re-routed job never inherits
      // a stale retry or delivers old archived output to a new channel.
      const candidates: Array<{
        job: CronJob
        existingRetry: CronRetryEntry | undefined
        dueMinuteKey: number
      }> = []
      const seenCandidateIds = new Set<string>()
      const incompatibleRetryIds: string[] = []

      const resolveCompatibleRetry = (job: CronJob): CronRetryEntry | undefined => {
        const raw = this.retryState.get(job.id)
        if (!raw) return undefined
        if (!isRetryCompatibleWithJob(job, raw)) {
          incompatibleRetryIds.push(job.id)
          return undefined
        }
        return raw
      }

      for (const [jobId, deferred] of this.deferredDueQueue) {
        if (
          activeAtScanStart.has(jobId) ||
          this.activeScheduledJobs.has(jobId) ||
          pausedReceiptErrorIds.has(jobId)
        ) {
          continue
        }
        const job = liveJobs.get(jobId)
        if (!job) continue
        const existingRetry = resolveCompatibleRetry(job)
        if (existingRetry && existingRetry.nextAttemptAt > now.getTime()) continue
        candidates.push({
          job,
          existingRetry,
          dueMinuteKey: existingRetry ? existingRetry.dueMinuteKey : deferred.dueMinuteKey,
        })
        seenCandidateIds.add(jobId)
      }

      for (const job of file.jobs ?? []) {
        if (seenCandidateIds.has(job.id)) continue
        if (
          activeAtScanStart.has(job.id) ||
          this.activeScheduledJobs.has(job.id) ||
          pausedReceiptErrorIds.has(job.id)
        ) {
          continue
        }
        const existingRetry = resolveCompatibleRetry(job)
        if (job.enabled === false && !(job.oneshot && existingRetry)) continue
        const dueMinuteKey = resolveCronOccurrence(
          job,
          reconciledLastRun,
          existingRetry,
          now.getTime(),
          localNow,
          catchupMin,
        )
        if (dueMinuteKey === null) continue
        candidates.push({ job, existingRetry, dueMinuteKey })
        seenCandidateIds.add(job.id)
      }

      const maxConcurrent = this.resolveMaxConcurrentJobs()
      const launched: Promise<void>[] = []
      const settledLastRunRepairs: Array<[string, number]> = []
      const settledRetryCleanupIds: string[] = [...incompatibleRetryIds]

      // Synchronous dispatch & reservation loop (ZERO awaits inside) guarded by snapshotYamlVersion.
      for (const { job, existingRetry, dueMinuteKey } of candidates) {
        if (this.stopped) break
        if (getCronYamlVersion() !== snapshotYamlVersion) {
          // A concurrent CRUD mutation (e.g. removeJob/updateJob) completed after our last read;
          // abort dispatching from this stale snapshot rather than risking dispatching a deleted job.
          logger.info('cron.yaml mutated concurrently before dispatch; deferring remaining candidates to next scan')
          break
        }
        if (
          activeAtScanStart.has(job.id) ||
          this.activeScheduledJobs.has(job.id) ||
          pausedReceiptErrorIds.has(job.id)
        ) {
          continue
        }

        // Hard idempotency guard: if a stale retry points to a deliveryId that already has a
        // durable settled receipt, repair ledgers only; if reading the receipt fails (EIO),
        // fail-closed and pause this job without duplicate execution/delivery.
        if (existingRetry?.deliveryId) {
          const settledRes = readSettledOccurrenceStrict(existingRetry.deliveryId)
          if (settledRes.status === 'error') {
            logger.warn(`settled receipt check failed before dispatch for ${job.id}; skipping fail-closed`, {
              jobId: job.id,
              deliveryId: existingRetry.deliveryId,
              errorClass: stableCronErrorClass(settledRes.error),
            })
            continue
          }
          if (settledRes.status === 'settled') {
            const repairedMinute = Math.max(dueMinuteKey, settledRes.record.dueMinuteKey)
            settledLastRunRepairs.push([job.id, repairedMinute])
            if (this.retryState.has(job.id)) settledRetryCleanupIds.push(job.id)
            this.deferredDueQueue.delete(job.id)
            continue
          }
        }

        if (this.activeScheduledJobs.size >= maxConcurrent) {
          if (!this.deferredDueQueue.has(job.id)) {
            const deliveryId = existingRetry?.deliveryId ?? cronDeliveryId(job.id, dueMinuteKey)
            this.deferredDueQueue.set(job.id, {
              dueMinuteKey,
              deliveryId,
              schedule: job.schedule,
              deliver: job.deliver ?? 'local',
              oneshot: job.oneshot,
              createdAt: job.createdAt,
            })
            // Persist an unexecuted `prepared` occurrence so a restart after prolonged saturation
            // (> catchupMin) recovers and runs this discovered due job at its original dueMinuteKey.
            if (!readOccurrence(deliveryId)) {
              try {
                writeOccurrence({
                  version: 1,
                  deliveryId,
                  jobId: job.id,
                  dueMinuteKey,
                  schedule: job.schedule,
                  state: 'prepared',
                  sessionKey: `agent:${job.agent}:cron:dm:${job.id}:${deliveryId}`,
                  tapeEvents: 0,
                  updatedAt: Date.now(),
                })
              } catch (err) {
                logger.warn(`failed to persist deferred occurrence for ${job.id}`, {
                  jobId: job.id,
                  deliveryId,
                  errorClass: stableCronErrorClass(err),
                })
              }
            }
            logger.warn('cron concurrency cap reached; deferring due job to waiting queue', {
              jobId: job.id,
              dueMinuteKey,
              active: this.activeScheduledJobs.size,
              maxConcurrent,
            })
          }
          continue
        }

        this.deferredDueQueue.delete(job.id)
        const jobSnapshot: CronJob = { ...job }
        const runPromise = this.processDueScheduledJob({
          job: jobSnapshot,
          existingRetry,
          dueMinuteKey,
          now,
          agents: agentsConfig.agents,
        })
          .catch((err) => {
            logger.error(`scheduled job ${jobSnapshot.id} crashed`, {
              jobId: jobSnapshot.id,
              errorClass: stableCronErrorClass(err),
            })
          })
          .finally(() => {
            if (this.activeScheduledJobs.get(jobSnapshot.id) === runPromise) {
              this.activeScheduledJobs.delete(jobSnapshot.id)
            }
            if (
              !this.stopped &&
              this.timer !== null &&
              !this.scanning &&
              this.deferredDueQueue.size > 0 &&
              this.activeScheduledJobs.size < this.resolveMaxConcurrentJobs()
            ) {
              queueMicrotask(() => {
                if (
                  !this.stopped &&
                  this.timer !== null &&
                  !this.scanning &&
                  this.deferredDueQueue.size > 0
                ) {
                  this.dispatchDueTick().catch((err) =>
                    logger.error('deferred queue drain tick failed', {
                      errorClass: stableCronErrorClass(err),
                    }),
                  )
                }
              })
            }
          })
        this.activeScheduledJobs.set(jobSnapshot.id, runPromise)
        launched.push(runPromise)
      }

      if (settledLastRunRepairs.length > 0) {
        await this.recordJobLastRunBatch(settledLastRunRepairs)
      }
      if (settledRetryCleanupIds.length > 0) {
        await this.mutateRetryState((map) => {
          let changed = false
          for (const id of settledRetryCleanupIds) {
            if (activeAtScanStart.has(id) || this.activeScheduledJobs.has(id)) continue
            if (map.delete(id)) changed = true
          }
          return changed
        })
      }

      this.maybePushCronIndex(file)
      this.lastSuccessfulScan = Date.now()
      return { launched, recoveryNotices: allRecoveryNotices }
    } finally {
      this.scanning = false
    }
  }

  private async processDueScheduledJob(args: {
    job: CronJob
    existingRetry: CronRetryEntry | undefined
    dueMinuteKey: number
    now: Date
    agents: AgentDef[]
  }): Promise<void> {
    const { job, existingRetry, dueMinuteKey, now, agents } = args
    const deliveryContext: CronDeliveryContext = {
      dueMinuteKey,
      deliveryId: existingRetry?.deliveryId ?? cronDeliveryId(job.id, dueMinuteKey),
    }
    const flags: ScheduledJobMutableFlags = {
      lastRunDirty: false,
      retryStateDirty: false,
    }
    const runStartedAt = Date.now()
    const runCapture: CronRunCapture = {}

    let outcome = await this.executeScheduledAttempt({
      job,
      existingRetry,
      dueMinuteKey,
      now,
      agents,
      deliveryContext,
      runCapture,
      flags,
    })

    if (outcome.kind === 'retryable_failure') {
      const retryDecision = await handleRetryableScheduledOutcomeImpl({
        retryState: this.retryState,
        mutateRetryState: (mutate) => this.mutateRetryState(mutate),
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
      mutateRetryState: (mutate) => this.mutateRetryState(mutate),
      recordLastRun: (jobId, minuteKey) => this.recordJobLastRun(jobId, minuteKey),
      onCronFileUpdated: (updated) => this.maybePushCronIndex(updated),
      onDeliver: this.onDeliver,
      job,
      dueMinuteKey,
      deliveryContext,
      outcome,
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
      mutateRetryState: (mutate) => this.mutateRetryState(mutate),
      recordLastRun: (jobId, minuteKey) => this.recordJobLastRun(jobId, minuteKey),
      onCronFileUpdated: (updated) => this.maybePushCronIndex(updated),
      stageDeliveryOutbox: (j, due, nowEp, out) => this.stageDeliveryOutbox(j, due, nowEp, out),
      registerHeartbeat: (hb) => this.registerExecutionHeartbeat(hb),
      job,
      agent,
      existingRetry,
      dueMinuteKey,
      nowEpoch: now.getTime(),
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
    const office = job.id.startsWith(ASSISTANT_DUTY_PREFIX) ? this.office : undefined
    if (office && !validDuty(job, office.uid)) {
      if (capture) capture.error = '职责归属、内容或执行方式不符，未调用模型。'
      return { kind: 'terminal_failure', code: 'OFFICE_SCOPE_DENIED' }
    }
    if (limitedDuty(job.id) && !this.office?.control.permits(this.office.uid, job, Date.now())) {
      if (capture) capture.error = '授权已暂停、到期或职责内容变化；未调用模型。'
      return { kind: 'terminal_failure', code: 'OFFICE_SCOPE_DENIED' }
    }
    // Rule-only outcomes settle through the same scheduled run history, before
    // creating a session, reserving an execution or calling a model.
    if (isChangeDuty(job)) {
      const check = await checkDutyChange(job).catch(() => null)
      if (!check || !capture) {
        if (capture) capture.error = '无法核对项目或检查记录，未调用模型；下次检查将重新核实。'
        return { kind: 'terminal_failure', code: 'OFFICE_SOURCE_UNAVAILABLE' }
      }
      capture.officeCheck = check
      if (check.skipped) {
        capture.summary = '项目无新变化，未调用模型'
        return { kind: 'silent' }
      }
    }
    if (limitedDuty(job.id) && !this.office?.control.canSpend(this.office.uid, job, Date.now())) {
      if (capture) capture.error = '已达近 24 小时运行上限，未调用模型，保留上次检查基线。'
      return { kind: 'terminal_failure', code: 'OFFICE_BUDGET_EXHAUSTED' }
    }
    const version = getCronYamlVersion()
    const prompt = await withDutyEvidence(job, id => this.listJobRuns(id)).catch(() => null)
    if (prompt === null) return { kind: 'retryable_failure', code: 'DUTY_HISTORY_UNAVAILABLE' }
    const prepared = await prepareCronRunJobImpl({
      config: this.config,
      sessions: this.sessions,
      projectPorts: this.projectPorts,
      onDeliver: this.onDeliver,
      runOffice: office ? project => runDuty({
        office, job, project, prompt, durability, deliveryContext, capture,
        creditFailStreak: this.creditFailStreak, onDeliver: this.onDeliver,
        track: key => this.trackActiveIsolatedSession(job.id,key),
        untrack: key => this.untrackActiveIsolatedSession(job.id,key),
        active: key => !this.stopped && !!this.activeIsolatedSessions.get(job.id)?.has(key),
        unchanged: () => version === getCronYamlVersion(),
      }, finalizeIsolatedCronRun) : undefined,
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
      this.trackActiveIsolatedSession(job.id, sessionKey)
      durability.beginExecutionHeartbeat?.()
      await this.sessions.submit(
        session,
        prompt,
        (e) => collector.onEvent(e),
        cronEffort,
        cronModel,
        undefined,
        undefined,
        prepared.codexRoute ? { codexRoute: prepared.codexRoute } : undefined,
      )
    } catch (err) {
      submitError = err
    } finally {
      this.untrackActiveIsolatedSession(job.id, sessionKey)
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

  /** Follow prepareCronRunJobImpl's isolated branch, without submitting or reserving a turn. */
  private async checkRoute(job: CronJob): Promise<void> {
    if (job.enabled === false || (job.resume === 'origin-session' && job.sourceSessionKey && this.onOriginSessionFire) ||
        (this.office && job.id.startsWith(ASSISTANT_DUTY_PREFIX))) return
    let agent: AgentDef
    try {
      const cfg = await readAgentsConfig()
      const bound = cfg.agents.find(a => a.id === job.agent)
      if (!bound) throw new CronRouteError('CRON_AGENT_NOT_FOUND', 400, '执行助手不存在，请重新选择')
      agent = (await resolveRuntimeExecutionAgent(bound, cfg)).agent
    } catch (err) {
      if (err instanceof CronRouteError) throw err
      throw new CronRouteError('CRON_AGENT_UNAVAILABLE', 503, '暂时无法核对执行助手，未保存，请稍后重试')
    }
    const result = await resolveCronJobExecution({
      jobId: job.id, explicitModel: job.model, explicitEffort: job.effort,
      agent, defaultModel: this.config.defaults?.model,
    })
    if (result.ok) return
    if (result.retryable) throw new CronRouteError(result.code, 503, '暂时无法核对后台模型，未保存，请稍后重试')
    throw new CronRouteError(result.code, 400,
      '当前模型无法用于后台定时任务。请为此任务指定支持后台执行的模型，或改为回到原对话执行')
  }

  async addJob(job: CronJob): Promise<void> {
    const file = await addCronJobImpl(job, value => this.assertDeliverValue(value), j => this.checkRoute(j))
    this.maybePushCronIndex(file)
  }

  private trackActiveIsolatedSession(jobId: string, sessionKey: string): void {
    let set = this.activeIsolatedSessions.get(jobId)
    if (!set) {
      set = new Set<string>()
      this.activeIsolatedSessions.set(jobId, set)
    }
    set.add(sessionKey)
  }

  private untrackActiveIsolatedSession(jobId: string, sessionKey: string): void {
    const set = this.activeIsolatedSessions.get(jobId)
    if (!set) return
    set.delete(sessionKey)
    if (set.size === 0) this.activeIsolatedSessions.delete(jobId)
  }

  private async abortActiveIsolatedSessions(jobId: string): Promise<void> {
    const active = this.activeIsolatedSessions.get(jobId)
    if (!active || active.size === 0) return
    const keys = [...active]
    this.activeIsolatedSessions.delete(jobId)
    await Promise.all(
      keys.map(async (sessionKey) => {
        try {
          this.sessions.interrupt?.(sessionKey, 'system')
        } catch {
          // Best-effort interrupt before force-destroying the removed job's session.
        }
        await this.sessions.destroySession(sessionKey).catch((err) => {
          logger.warn(`removeJob destroySession failed for ${jobId}`, {
            jobId,
            sessionKey,
            errorClass: stableCronErrorClass(err),
          })
        })
      }),
    )
  }

  async removeJob(id: string): Promise<boolean> {
    const file = await removeCronJobImpl(id)
    if (!file) return false
    await this.abortActiveIsolatedSessions(id)
    this.maybePushCronIndex(file)
    return true
  }

  async updateJob(id: string, updates: CronJobUpdates): Promise<boolean> {
    const file = await updateCronJobImpl(id, updates, value => this.assertDeliverValue(value), j => this.checkRoute(j))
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
