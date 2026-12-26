/**
 * Scheduled cron tick durability helpers: occurrence preparation/claim,
 * execution heartbeat arming, retry planning, delegate projection settlement,
 * and scheduled run history recording.
 *
 * Dependency direction: imports `cronTypes`, `cronStore`, `cronDelivery`,
 * `cronRecovery`, `cronOriginSession`, and delegate/logger primitives.
 */

import { cronDelegateIdempotencyKey } from '@openclaude/protocol'
import type { AgentDef } from '@openclaude/storage'
import {
  deliverNeedsConfirmationNotice,
  deliverOriginSessionDroppedNotice,
  type CronDeliverFn,
} from './cronDelivery.js'
import {
  buildCronContinuationEnvelope,
  buildCronOriginResumeText,
  parseOriginWebchatSessionKey,
} from './cronOriginSession.js'
import {
  cronExecutionTapeIsReplaySafe,
  planCronRetry,
  startCronDelegateHeartbeat,
} from './cronRecovery.js'
import {
  appendOccurrenceTape,
  appendRunHistory,
  disableCronJobInFile,
  readOccurrence,
  readOccurrenceTape,
  settleOccurrence,
  writeOccurrence,
} from './cronStore.js'
import {
  CronExecutionRejectedError,
  humanizeCronErrorCode,
  stableCronErrorClass,
  type CronDelegateHeartbeat,
  type CronDeliveryContext,
  type CronFile,
  type CronJob,
  type CronOccurrenceRecord,
  type CronRetryEntry,
  type CronRunCapture,
  type CronRunDurabilityHooks,
  type CronRunOutcome,
  type CronRunRecord,
  type CronRunStatus,
  type CronRunTrigger,
} from './cronTypes.js'
import {
  claimCronDelegateExecution,
  enqueueCronOccurrenceJob,
  settleCronDelegateJob,
} from './delegateCronIdempotency.js'
import type { DelegateJobStore } from './delegateJobs.js'
import { isDelegateNotifierEffective, isDelegateSmEnabled } from './gatewayRuntimeSettings.js'
import { createLogger } from './logger.js'
import type { SessionRegistryPort as SessionManager } from './contracts/sessionRegistryPort.js'

const logger = createLogger({ module: 'cron' })

export interface ScheduledJobMutableFlags {
  lastRunDirty: boolean
  retryStateDirty: boolean
  cronClaimFence?: { claimToken: string; fencingEpoch: number }
  cronDelegateJobId?: string
  cronHeartbeat?: CronDelegateHeartbeat
}

export type RetryStateMutator = (
  mutate: (map: Map<string, CronRetryEntry>) => boolean,
) => Promise<void>

export type RecordLastRunFn = (jobId: string, dueMinuteKey: number) => Promise<void>

export function buildRunRecord(args: {
  id: string
  jobId: string
  trigger: CronRunTrigger
  outcome: CronRunOutcome
  startedAt: number
  finishedAt: number
  capture: CronRunCapture
}): CronRunRecord {
  const { id, jobId, trigger, outcome, startedAt, finishedAt, capture } = args
  const status: CronRunStatus =
    outcome.kind === 'completed' ? 'succeeded' : outcome.kind === 'silent' ? 'silent' : 'failed'
  const code = 'code' in outcome ? outcome.code : null
  return {
    id,
    jobId,
    trigger,
    status,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedAt),
    ...(capture.officeUsage ? { officeUsage: capture.officeUsage } : {}),
    ...(capture.officeCheck && status !== 'failed' ? { officeCheck: capture.officeCheck } : {}),
    summary: capture.summary ?? null,
    error: status === 'failed' ? humanizeCronErrorCode(code, capture.error) : null,
    code,
    delivered: capture.delivered ?? false,
    outputFile: capture.outputFile ?? null,
  }
}

async function consumeScheduledOccurrence(args: {
  delegateJobs: DelegateJobStore | undefined
  mutateRetryState: RetryStateMutator
  onCronFileUpdated?: (file: CronFile) => void
  job: CronJob
  agent: AgentDef
  existingRetry: CronRetryEntry | undefined
  dueMinuteKey: number
  deliveryContext: CronDeliveryContext
  flags: ScheduledJobMutableFlags
}): Promise<void> {
  const {
    delegateJobs,
    mutateRetryState,
    onCronFileUpdated,
    job,
    agent,
    existingRetry,
    dueMinuteKey,
    deliveryContext,
    flags,
  } = args
  let delegateJobId: string | undefined
  const sessionKey = `agent:${agent.id}:cron:dm:${job.id}:${deliveryContext.deliveryId}`
  if (isDelegateSmEnabled() && delegateJobs) {
    const origin =
      job.resume === 'origin-session'
        ? parseOriginWebchatSessionKey(job.sourceSessionKey || '')
        : null
    const enq = enqueueCronOccurrenceJob(delegateJobs, {
      cronJobId: job.id,
      dueMinuteKey,
      agentId: agent.id,
      sessionKey,
      parentSessionKey: origin?.sessionKey,
      callbackOriginSessionKey: origin?.sessionKey,
      callbackOriginUserId: job.sourceUserId,
    })
    if ('error' in enq) throw new Error('cron delegate enqueue capacity')
    delegateJobId = enq.jobId
    flags.cronDelegateJobId = enq.jobId
  }
  const record: CronOccurrenceRecord = {
    version: 1,
    deliveryId: deliveryContext.deliveryId,
    jobId: job.id,
    dueMinuteKey,
    schedule: job.schedule,
    state: 'prepared',
    sessionKey,
    tapeEvents: 0,
    updatedAt: Date.now(),
    ...(delegateJobId ? { delegateJobId } : {}),
  }
  if (!readOccurrence(deliveryContext.deliveryId)) writeOccurrence(record)
  await mutateRetryState((retryState) => {
    retryState.set(job.id, {
      dueMinuteKey,
      schedule: job.schedule,
      failures: Math.max(1, existingRetry?.failures ?? 1),
      nextAttemptAt: 0,
      code: 'OCCURRENCE_PREPARED',
      phase: 'execution',
      deliveryId: deliveryContext.deliveryId,
    })
    return true
  })
  flags.retryStateDirty = false
  if (job.oneshot && job.enabled !== false) {
    job.enabled = false
    const updated = await disableCronJobInFile(job.id, job)
    onCronFileUpdated?.(updated)
  }
}

async function markScheduledSubmitStarted(args: {
  delegateJobs: DelegateJobStore | undefined
  recordLastRun: RecordLastRunFn
  job: CronJob
  dueMinuteKey: number
  deliveryContext: CronDeliveryContext
  flags: ScheduledJobMutableFlags
}): Promise<void> {
  const { delegateJobs, recordLastRun, job, dueMinuteKey, deliveryContext, flags } = args
  const record = readOccurrence(deliveryContext.deliveryId)
  const isOrigin = job.resume === 'origin-session'
  const tolerated = isOrigin && (record?.state === 'executing' || record?.state === 'completed')
  if (!record || (record.state !== 'prepared' && !tolerated)) {
    throw new Error('cron occurrence is not prepared')
  }
  if (isDelegateSmEnabled() && delegateJobs && record.delegateJobId) {
    const claimed = claimCronDelegateExecution(delegateJobs, record.delegateJobId)
    flags.cronClaimFence = claimed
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
    await recordLastRun(job.id, dueMinuteKey)
    flags.lastRunDirty = false
  }
}

function armScheduledExecutionHeartbeat(args: {
  isStopped: () => boolean
  delegateJobs: DelegateJobStore | undefined
  delegateHeartbeatMs: number
  heartbeatSetInterval: typeof setInterval
  heartbeatClearInterval: typeof clearInterval
  sessions: SessionManager
  registerHeartbeat: (hb: CronDelegateHeartbeat) => CronDelegateHeartbeat
  job: CronJob
  agent: AgentDef
  deliveryContext: CronDeliveryContext
  flags: ScheduledJobMutableFlags
}): void {
  const {
    isStopped,
    delegateJobs,
    delegateHeartbeatMs,
    heartbeatSetInterval,
    heartbeatClearInterval,
    sessions,
    registerHeartbeat,
    job,
    agent,
    deliveryContext,
    flags,
  } = args
  if (isStopped()) throw new CronExecutionRejectedError()
  if (!(isDelegateSmEnabled() && delegateJobs && flags.cronClaimFence)) return
  const record = readOccurrence(deliveryContext.deliveryId)
  const jobId = record?.delegateJobId ?? flags.cronDelegateJobId
  if (!jobId) return
  const sessionKey =
    record?.sessionKey ?? `agent:${agent.id}:cron:dm:${job.id}:${deliveryContext.deliveryId}`
  let owned = false
  try {
    owned = delegateJobs.touchActivity(jobId, flags.cronClaimFence)
  } catch (err) {
    logger.warn(`job ${job.id} execution fence touch failed`, {
      jobId: job.id,
      errorClass: stableCronErrorClass(err),
    })
    throw err
  }
  if (!owned) {
    throw new CronExecutionRejectedError('cron execution fence is no longer valid', 'FENCE_REJECTED')
  }
  flags.cronHeartbeat = registerHeartbeat(
    startCronDelegateHeartbeat({
      store: delegateJobs,
      jobId,
      fence: flags.cronClaimFence,
      sessionKey,
      intervalMs: delegateHeartbeatMs,
      interrupt: (key) => sessions.interrupt(key),
      log: logger,
      setIntervalFn: heartbeatSetInterval,
      clearIntervalFn: heartbeatClearInterval,
    }),
  )
}

export interface BuildScheduledDurabilityHooksArgs {
  isStopped: () => boolean
  delegateJobs: DelegateJobStore | undefined
  delegateHeartbeatMs: number
  heartbeatSetInterval: typeof setInterval
  heartbeatClearInterval: typeof clearInterval
  sessions: SessionManager
  mutateRetryState: RetryStateMutator
  recordLastRun: RecordLastRunFn
  onCronFileUpdated?: (file: CronFile) => void
  stageDeliveryOutbox: (
    job: CronJob,
    dueMinuteKey: number,
    nowEpoch: number,
    outputFile: string,
  ) => Promise<void>
  registerHeartbeat: (hb: CronDelegateHeartbeat) => CronDelegateHeartbeat
  job: CronJob
  agent: AgentDef
  existingRetry: CronRetryEntry | undefined
  dueMinuteKey: number
  nowEpoch: number
  deliveryContext: CronDeliveryContext
  flags: ScheduledJobMutableFlags
}

export function buildScheduledDurabilityHooksImpl(
  args: BuildScheduledDurabilityHooksArgs,
): CronRunDurabilityHooks {
  const { deliveryContext, flags } = args
  return {
    consumeOccurrence: () => consumeScheduledOccurrence(args),
    markSubmitStarted: () => markScheduledSubmitStarted(args),
    beginExecutionHeartbeat: () => armScheduledExecutionHeartbeat(args),
    endExecutionHeartbeat: () => {
      const cronHeartbeat = flags.cronHeartbeat
      cronHeartbeat?.stop()
      flags.cronHeartbeat = undefined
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
      writeOccurrence({ ...record, state: 'completed', outputFile, updatedAt: Date.now() })
    },
    markDelivered: async () => {
      const record = readOccurrence(deliveryContext.deliveryId)
      if (record) settleOccurrence(record)
    },
    markDeliveryTerminal: async () => {
      const record = readOccurrence(deliveryContext.deliveryId)
      if (record) settleOccurrence(record, 'delivery_terminal')
    },
    stageDelivery: async (outputFile) => {
      await args.stageDeliveryOutbox(args.job, args.dueMinuteKey, args.nowEpoch, outputFile)
      const record = readOccurrence(deliveryContext.deliveryId)
      if (record) {
        writeOccurrence({
          ...record,
          state: 'delivery_pending',
          outputFile,
          updatedAt: Date.now(),
        })
      }
      flags.retryStateDirty = false
    },
    recoverInterruptedExecution: async () => {
      const record = readOccurrence(deliveryContext.deliveryId)
      if (!record || record.state !== 'executing') return false
      if (!cronExecutionTapeIsReplaySafe(readOccurrenceTape(record.deliveryId))) return false
      writeOccurrence({ ...record, state: 'prepared', updatedAt: Date.now() })
      return true
    },
  }
}

export async function handleRetryableScheduledOutcomeImpl(args: {
  retryState: Map<string, CronRetryEntry>
  mutateRetryState: RetryStateMutator
  onDeliver: CronDeliverFn
  job: CronJob
  existingRetry: CronRetryEntry | undefined
  dueMinuteKey: number
  nowEpoch: number
  outcome: Extract<CronRunOutcome, { kind: 'retryable_failure' }>
  deliveryContext: CronDeliveryContext
  flags: ScheduledJobMutableFlags
}): Promise<'scheduled_retry' | { kind: 'terminal_failure'; code: string }> {
  const {
    retryState,
    mutateRetryState,
    onDeliver,
    job,
    existingRetry,
    dueMinuteKey,
    nowEpoch,
    outcome,
    deliveryContext,
    flags,
  } = args
  const planned = planCronRetry(retryState.get(job.id) ?? existingRetry, {
    dueMinuteKey,
    schedule: job.schedule,
    nowEpoch,
    code: outcome.code,
    phase: outcome.retry?.phase,
    outputFile: outcome.retry?.phase === 'delivery' ? outcome.retry.outputFile : undefined,
    deliver: job.deliver ?? 'local',
    deliveryId: deliveryContext.deliveryId,
  })
  if (planned.kind === 'retry') {
    await mutateRetryState((map) => {
      map.set(job.id, planned.entry)
      return true
    })
    flags.retryStateDirty = false
    logger.warn(`job ${job.id} will retry after transient failure`, {
      jobId: job.id,
      code: outcome.code,
      attempt: planned.entry.failures,
      retryInMs: planned.delayMs,
      dueMinuteKey,
    })
    return 'scheduled_retry'
  }
  logger.warn(`job ${job.id} exhausted transient retries`, {
    jobId: job.id,
    code: outcome.code,
    attempts: planned.attempts,
    dueMinuteKey,
  })
  if (job.resume === 'origin-session') {
    await deliverOriginSessionDroppedNotice({
      job,
      delivery: deliveryContext,
      reason: 'exhausted',
      onDeliver,
    })
  }
  return { kind: 'terminal_failure', code: 'RETRY_EXHAUSTED' }
}

function resolveDelegateFenceForSettle(
  occ: CronOccurrenceRecord | null,
  flags: ScheduledJobMutableFlags,
): { claimToken: string; fencingEpoch: number } | undefined {
  if (flags.cronClaimFence) return flags.cronClaimFence
  if (occ?.delegateClaimToken && occ.delegateFencingEpoch !== undefined) {
    return { claimToken: occ.delegateClaimToken, fencingEpoch: occ.delegateFencingEpoch }
  }
  return undefined
}

function settleDelegateProjection(args: {
  delegateJobs: DelegateJobStore | undefined
  job: CronJob
  dueMinuteKey: number
  deliveryContext: CronDeliveryContext
  outcome: CronRunOutcome
  flags: ScheduledJobMutableFlags
}): void {
  const { delegateJobs, job, dueMinuteKey, deliveryContext, outcome, flags } = args
  if (!isDelegateSmEnabled() || !delegateJobs) return
  const occ = readOccurrence(deliveryContext.deliveryId)
  const dlg =
    occ?.delegateJobId ??
    flags.cronDelegateJobId ??
    delegateJobs.findByIdempotencyKey(cronDelegateIdempotencyKey(job.id, dueMinuteKey))?.id
  if (!dlg) return
  const silent = outcome.kind === 'silent'
  const failed = outcome.kind === 'terminal_failure'
  const fence = resolveDelegateFenceForSettle(occ, flags)
  const originCompleted = !failed && !silent && job.resume === 'origin-session'
  const extraBody = originCompleted
    ? {
        output: buildCronOriginResumeText(job),
        cronContinuation: buildCronContinuationEnvelope(job, {
          mode: job.projectMode,
          boardProjectId: job.boardProjectId,
        }),
      }
    : undefined
  const snapAtSettle = delegateJobs.snapshotOf(dlg)
  const keepDelivered =
    snapAtSettle?.callbackState === 'delivered' ||
    (originCompleted && !isDelegateNotifierEffective())
  settleCronDelegateJob(
    delegateJobs,
    dlg,
    failed ? 'failed' : silent ? 'skipped_silent' : 'completed',
    fence,
    failed && 'code' in outcome ? String(outcome.code) : undefined,
    extraBody,
    keepDelivered ? { callbackState: 'delivered' } : undefined,
  )
}

export async function settleScheduledOutcomeImpl(args: {
  delegateJobs: DelegateJobStore | undefined
  mutateRetryState: RetryStateMutator
  recordLastRun: RecordLastRunFn
  onCronFileUpdated?: (file: CronFile) => void
  onDeliver: CronDeliverFn
  job: CronJob
  dueMinuteKey: number
  deliveryContext: CronDeliveryContext
  outcome: CronRunOutcome
  runStartedAt: number
  runCapture: CronRunCapture
  flags: ScheduledJobMutableFlags
}): Promise<void> {
  const {
    delegateJobs,
    mutateRetryState,
    recordLastRun,
    onCronFileUpdated,
    onDeliver,
    job,
    dueMinuteKey,
    deliveryContext,
    outcome,
    runStartedAt,
    runCapture,
    flags,
  } = args
  if (outcome.kind === 'terminal_failure') {
    const occurrence = readOccurrence(deliveryContext.deliveryId)
    if (occurrence?.state === 'executing' && outcome.code === 'EXECUTION_ERROR') {
      job.enabled = false
      const updated = await disableCronJobInFile(job.id, job)
      onCronFileUpdated?.(updated)
      settleOccurrence(occurrence, 'needs_confirmation')
      await deliverNeedsConfirmationNotice({
        job,
        deliveryContext,
        onDeliver,
        fromRecovery: false,
      })
    } else if (occurrence?.state === 'prepared' || occurrence?.state === 'executing') {
      settleOccurrence(occurrence, 'execution_terminal')
    }
  }
  settleDelegateProjection({ delegateJobs, job, dueMinuteKey, deliveryContext, outcome, flags })
  if (job.oneshot) {
    try {
      await recordLastRun(job.id, dueMinuteKey)
      flags.lastRunDirty = false
    } finally {
      job.enabled = false
      const updated = await disableCronJobInFile(job.id, job)
      onCronFileUpdated?.(updated)
    }
  } else {
    await recordLastRun(job.id, dueMinuteKey)
    flags.lastRunDirty = false
  }
  await mutateRetryState((map) => map.delete(job.id))
  flags.retryStateDirty = false
  const runFinishedAt = Date.now()
  await appendRunHistory(
    buildRunRecord({
      id: `sched-${dueMinuteKey}-${runFinishedAt.toString(36)}`,
      jobId: job.id,
      trigger: 'scheduled',
      outcome,
      startedAt: runStartedAt,
      finishedAt: runFinishedAt,
      capture: runCapture,
    }),
  )
}
