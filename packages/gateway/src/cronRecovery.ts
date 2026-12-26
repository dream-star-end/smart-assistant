/**
 * Cron occurrence recovery classification, tape replay safety verification,
 * retry planning, delegate occurrence backfill, execution lease heartbeat,
 * and legacy origin-session epoch/generation state machine helpers.
 *
 * Dependency direction: imports only `cronTypes.ts`, `cronStore.ts`, `cronDelivery.ts`,
 * `cronOriginSession.ts`, `delegateJobs.ts`, `@openclaude/protocol`, and `logger.ts`.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { cronDelegateIdempotencyKey, delegateNotifyId } from '@openclaude/protocol'
import { CRON_CALLBACK_LEGACY_LANE } from './cronOriginSession.js'
import {
  OCCURRENCE_DIR,
  disableCronJobInFile,
  durableJsonWrite,
  readOccurrence,
  readOccurrenceTape,
  readSettledOccurrenceStrict,
  settleOccurrence,
  writeOccurrence,
  writePendingConfirmationNotice,
} from './cronStore.js'
import {
  CRON_MAX_ATTEMPTS,
  CRON_RETRY_DELAYS_MS,
  stableCronErrorClass,
  type CronDelegateHeartbeat,
  type CronDeliveryContext,
  type CronFile,
  type CronJob,
  type CronOccurrenceRecord,
  type CronRetryEntry,
} from './cronTypes.js'
import type { DelegateJobStore } from './delegateJobs.js'
import { DELEGATE_LEASE_HEARTBEAT_MS } from './contracts/cronDelegateLease.js'

const CRON_RECOVERY_READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep'])

export function classifyCronOccurrenceRecovery(
  record: Pick<CronOccurrenceRecord, 'state'> &
    Partial<Pick<CronOccurrenceRecord, 'tapeEvents' | 'outputFile'>>,
  executionTape: readonly unknown[] = [],
): 'rerun' | 'deliver_only' | 'done' | 'unknown' {
  if (record.state === 'prepared') return 'rerun'
  if (record.state === 'executing' && cronExecutionTapeIsReplaySafe(executionTape)) return 'rerun'
  if (
    (record.state === 'completed' || record.state === 'delivery_pending') &&
    typeof record.outputFile === 'string'
  ) {
    return 'deliver_only'
  }
  if (
    record.state === 'delivered' ||
    record.state === 'delivery_terminal' ||
    record.state === 'execution_terminal' ||
    record.state === 'needs_confirmation'
  ) {
    return 'done'
  }
  // Once submit_started is durable, even an empty tape cannot prove that no
  // tool ran immediately before the process died. Safe-tool replay remains
  // fail-closed until the complete exposed tool set can be proven read-only.
  return 'unknown'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function applyBlockTapeEvent(
  block: unknown,
  pending: Map<string, string>,
): 'ok' | 'observed' | 'unsafe' {
  if (!isPlainRecord(block)) return 'unsafe'
  if (block.kind === 'tool_use') {
    if (
      typeof block.blockId !== 'string' ||
      !block.blockId ||
      typeof block.toolName !== 'string' ||
      !CRON_RECOVERY_READ_ONLY_TOOLS.has(block.toolName)
    ) {
      return 'unsafe'
    }
    pending.set(block.blockId, block.toolName)
    return 'observed'
  }
  if (block.kind === 'tool_result') {
    if (
      typeof block.toolUseBlockId !== 'string' ||
      typeof block.toolName !== 'string' ||
      pending.get(block.toolUseBlockId) !== block.toolName
    ) {
      return 'unsafe'
    }
    pending.delete(block.toolUseBlockId)
  }
  return 'ok'
}

function applyTapeEvent(
  event: Record<string, unknown>,
  pending: Map<string, string>,
): 'ok' | 'observed' | 'unsafe' {
  if (event.kind === 'permission_request') return 'unsafe'
  if (event.kind === 'tool_use_detected') {
    if (!isPlainRecord(event.tool)) return 'unsafe'
    const row = event.tool
    if (
      typeof row.id !== 'string' ||
      !row.id ||
      typeof row.name !== 'string' ||
      !CRON_RECOVERY_READ_ONLY_TOOLS.has(row.name)
    ) {
      return 'unsafe'
    }
    pending.set(row.id, row.name)
    return 'observed'
  }
  if (event.kind === 'block') return applyBlockTapeEvent(event.block, pending)
  if (event.kind === 'tool_result_detected') {
    if (!isPlainRecord(event.result)) return 'unsafe'
    const row = event.result
    if (
      typeof row.toolUseId !== 'string' ||
      typeof row.toolName !== 'string' ||
      pending.get(row.toolUseId) !== row.toolName
    ) {
      return 'unsafe'
    }
    pending.delete(row.toolUseId)
  }
  return 'ok'
}

/** A post-submit retry is allowed only when the fsynced tape proves that at
 * least one tool ran, every tool is in the exact read-only registry, and every
 * observed use has its matching terminal result. Empty/partial/unknown tapes
 * deliberately require confirmation rather than repeating effects. */
export function cronExecutionTapeIsReplaySafe(events: readonly unknown[]): boolean {
  const pending = new Map<string, string>()
  let observedTool = false
  for (const value of events) {
    if (!isPlainRecord(value)) continue
    const status = applyTapeEvent(value, pending)
    if (status === 'unsafe') return false
    if (status === 'observed') observedTool = true
  }
  return observedTool && pending.size === 0
}

export function planCronRetry(
  previous: CronRetryEntry | undefined,
  args: {
    dueMinuteKey: number
    schedule: string
    nowEpoch: number
    code: string
    phase?: 'execution' | 'delivery'
    outputFile?: string
    deliver?: string
    deliveryId?: string
  },
): { kind: 'retry'; entry: CronRetryEntry; delayMs: number } | { kind: 'exhausted'; attempts: number } {
  const phase = args.phase ?? 'execution'
  const samePhase =
    previous?.phase === phase && (phase !== 'delivery' || previous.outputFile === args.outputFile)
  const failures =
    previous?.dueMinuteKey === args.dueMinuteKey && previous.schedule === args.schedule && samePhase
      ? previous.failures + 1
      : 1
  if (phase !== 'delivery' && failures >= CRON_MAX_ATTEMPTS) {
    return { kind: 'exhausted', attempts: failures }
  }
  const delayMs = CRON_RETRY_DELAYS_MS[Math.min(failures - 1, CRON_RETRY_DELAYS_MS.length - 1)]
  const deliver = args.deliver ?? previous?.deliver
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
      ...(phase === 'delivery' && deliver ? { deliver } : {}),
      ...(args.deliveryId ? { deliveryId: args.deliveryId } : {}),
    },
  }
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
  interrupt?: (sessionKey: string) => unknown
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
    let interrupted: unknown = false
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

/**
 * Enqueue job id for this occurrence. Prefers the JSON projection, then the
 * durable UNIQUE key so a mocked/crashed consumeOccurrence still stamps.
 */
export function resolveCronDelegateJobId(
  delegateJobs: DelegateJobStore | undefined,
  job: CronJob,
  deliveryContext: CronDeliveryContext,
): string | undefined {
  const occ = readOccurrence(deliveryContext.deliveryId)
  if (occ?.delegateJobId) return occ.delegateJobId
  if (!delegateJobs) return undefined
  return delegateJobs.findByIdempotencyKey(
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
export function stampLegacyCronGeneration(
  delegateJobs: DelegateJobStore | undefined,
  jobId: string,
): boolean {
  if (!delegateJobs) return false
  const snap = delegateJobs.snapshotOf(jobId)
  if (!snap) return false
  const fence = snap.claimToken
    ? { claimToken: snap.claimToken, fencingEpoch: snap.fencingEpoch }
    : undefined
  return delegateJobs.patchNotifyIntent(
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
export function ackLegacyCronInject(
  delegateJobs: DelegateJobStore | undefined,
  jobId: string,
): boolean {
  if (!delegateJobs) return false
  if (!stampLegacyCronGeneration(delegateJobs, jobId)) return false
  const snap = delegateJobs.snapshotOf(jobId)
  if (!snap) return false
  if (snap.callbackState === 'delivered') return true
  const fence = snap.claimToken
    ? { claimToken: snap.claimToken, fencingEpoch: snap.fencingEpoch }
    : undefined
  return delegateJobs.patchCallbackState(jobId, 'delivered', fence)
}

export function patchLegacyCronNotifyIntentIfStamped(
  delegateJobs: DelegateJobStore,
  deliveryId: string,
): void {
  const stamped = readOccurrence(deliveryId)
  if (
    stamped?.delegateJobId &&
    stamped.delegateClaimToken &&
    stamped.delegateFencingEpoch !== undefined
  ) {
    delegateJobs.patchNotifyIntent(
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

export interface PendingRecoveryNotice {
  job: CronJob
  deliveryContext: CronDeliveryContext
}

export interface ReconcileOccurrencesResult {
  lastRunDirty: boolean
  retryStateDirty: boolean
  pendingNotices: PendingRecoveryNotice[]
}

function enqueueRecoveryRetry(
  retryState: Map<string, CronRetryEntry>,
  job: CronJob,
  occurrence: CronOccurrenceRecord,
  mode: 'rerun' | 'deliver_only',
): boolean {
  const existing = retryState.get(job.id)
  if (mode === 'rerun') {
    if (occurrence.state === 'executing') {
      writeOccurrence({ ...occurrence, state: 'prepared', updatedAt: Date.now() })
    }
    if (existing && existing.deliveryId === occurrence.deliveryId) return false
    retryState.set(job.id, {
      dueMinuteKey: occurrence.dueMinuteKey,
      schedule: occurrence.schedule,
      failures: 1,
      nextAttemptAt: 0,
      code: 'OCCURRENCE_PREPARED',
      phase: 'execution',
      deliveryId: occurrence.deliveryId,
    })
    return true
  }
  const outputFile = occurrence.outputFile
  if (
    !outputFile ||
    outputFile !== basename(outputFile) ||
    (existing?.phase === 'delivery' && existing.deliveryId === occurrence.deliveryId)
  ) {
    return false
  }
  retryState.set(job.id, {
    dueMinuteKey: occurrence.dueMinuteKey,
    schedule: occurrence.schedule,
    failures: 0,
    nextAttemptAt: 0,
    code: 'DELIVERY_PENDING',
    phase: 'delivery',
    outputFile,
    deliver: job.deliver ?? 'local',
    deliveryId: occurrence.deliveryId,
  })
  return true
}

async function handleUnknownOccurrenceRecovery(args: {
  job: CronJob
  occurrence: CronOccurrenceRecord
  lastRun: Record<string, number>
  retryState: Map<string, CronRetryEntry>
}): Promise<ReconcileOccurrencesResult> {
  const { job, occurrence, lastRun, retryState } = args
  let lastRunDirty = false
  let retryStateDirty = false
  if (lastRun[job.id] === undefined || lastRun[job.id]! < occurrence.dueMinuteKey) {
    lastRun[job.id] = occurrence.dueMinuteKey
    lastRunDirty = true
  }
  if (retryState.get(job.id)?.deliveryId === occurrence.deliveryId) {
    retryState.delete(job.id)
    retryStateDirty = true
  }
  job.enabled = false
  await disableCronJobInFile(job.id, job)
  const notice: PendingRecoveryNotice = {
    job: { ...job },
    deliveryContext: {
      dueMinuteKey: occurrence.dueMinuteKey,
      deliveryId: occurrence.deliveryId,
    },
  }
  // Persist the pending notice BEFORE settling the occurrence so a subsequent crash or
  // last-run write error cannot lose the confirmation alert across restarts.
  writePendingConfirmationNotice(notice)
  settleOccurrence(occurrence, 'needs_confirmation')
  return {
    lastRunDirty,
    retryStateDirty,
    pendingNotices: [notice],
  }
}

async function reconcileSingleOccurrence(args: {
  job: CronJob
  occurrence: CronOccurrenceRecord
  lastRun: Record<string, number>
  retryState: Map<string, CronRetryEntry>
  completedRetryIds: Set<string>
}): Promise<ReconcileOccurrencesResult> {
  const { job, occurrence, lastRun, retryState, completedRetryIds } = args
  if (
    job.resume === 'origin-session' &&
    (occurrence.state === 'executing' || occurrence.state === 'completed')
  ) {
    // executing/completed mean the inject durably happened (runOriginSessionJob
    // marks executing only after a successful inject). At-most-once across restart.
    settleOccurrence(
      occurrence,
      occurrence.state === 'executing' ? 'execution_terminal' : 'delivered',
    )
    let lastRunDirty = false
    if (lastRun[job.id] === undefined || lastRun[job.id]! < occurrence.dueMinuteKey) {
      lastRun[job.id] = occurrence.dueMinuteKey
      lastRunDirty = true
    }
    completedRetryIds.add(job.id)
    return { lastRunDirty, retryStateDirty: false, pendingNotices: [] }
  }
  const recovery = classifyCronOccurrenceRecovery(
    occurrence,
    occurrence.state === 'executing' ? readOccurrenceTape(occurrence.deliveryId) : [],
  )
  if (recovery === 'rerun') {
    return {
      lastRunDirty: false,
      retryStateDirty: enqueueRecoveryRetry(retryState, job, occurrence, 'rerun'),
      pendingNotices: [],
    }
  }
  if (recovery === 'deliver_only' && (job.deliver ?? 'local') === 'local') {
    settleOccurrence(occurrence)
    return { lastRunDirty: false, retryStateDirty: false, pendingNotices: [] }
  }
  if (recovery === 'deliver_only') {
    return {
      lastRunDirty: false,
      retryStateDirty: enqueueRecoveryRetry(retryState, job, occurrence, 'deliver_only'),
      pendingNotices: [],
    }
  }
  if (recovery === 'unknown') {
    return handleUnknownOccurrenceRecovery({
      job,
      occurrence,
      lastRun,
      retryState,
    })
  }
  if (recovery === 'done') settleOccurrence(occurrence)
  return { lastRunDirty: false, retryStateDirty: false, pendingNotices: [] }
}

/**
 * Reconcile unsettled occurrence files on tick startup before evaluating due jobs.
 * Never awaits external delivery inside the scan lock; returns pending recovery
 * notices for asynchronous delivery after the scan lock is released.
 */
export async function reconcilePendingOccurrences(args: {
  file: CronFile
  occurrenceRecords: CronOccurrenceRecord[]
  liveJobs: Map<string, CronJob>
  lastRun: Record<string, number>
  retryState: Map<string, CronRetryEntry>
  completedRetryIds: Set<string>
  activeJobIds?: ReadonlySet<string>
}): Promise<ReconcileOccurrencesResult> {
  const {
    occurrenceRecords,
    liveJobs,
    lastRun,
    retryState,
    completedRetryIds,
    activeJobIds,
  } = args
  let lastRunDirty = false
  let retryStateDirty = false
  const pendingNotices: PendingRecoveryNotice[] = []
  for (const occurrence of occurrenceRecords) {
    if (activeJobIds?.has(occurrence.jobId)) continue
    const job = liveJobs.get(occurrence.jobId)
    if (!job || job.schedule !== occurrence.schedule) continue
    const res = await reconcileSingleOccurrence({
      job,
      occurrence,
      lastRun,
      retryState,
      completedRetryIds,
    })
    if (res.lastRunDirty) lastRunDirty = true
    if (res.retryStateDirty) retryStateDirty = true
    if (res.pendingNotices.length > 0) pendingNotices.push(...res.pendingNotices)
  }
  return { lastRunDirty, retryStateDirty, pendingNotices }
}

export function isRetryCompatibleWithJob(job: CronJob, retry: CronRetryEntry): boolean {
  if (job.schedule !== retry.schedule) return false
  if (retry.phase === 'delivery' && retry.deliver !== undefined) {
    if ((job.deliver ?? 'local') !== retry.deliver) return false
  }
  return true
}

/**
 * Prune retry entries belonging to removed, disabled, rescheduled, channel-changed,
 * already-consumed, already-settled, or pre-creation jobs.
 * Active in-flight jobs and unreadable settled receipts (fail-closed) are preserved.
 */
export function pruneStaleRetries(
  retryState: Map<string, CronRetryEntry>,
  liveJobs: Map<string, CronJob>,
  lastRun: Record<string, number>,
  activeJobIds?: ReadonlySet<string>,
): boolean {
  let dirty = false
  for (const [jobId, retry] of retryState) {
    if (activeJobIds?.has(jobId)) continue
    const job = liveJobs.get(jobId)
    const settledRes = retry.deliveryId
      ? readSettledOccurrenceStrict(retry.deliveryId)
      : { status: 'missing' as const }
    if (settledRes.status === 'error') {
      // Fail-closed: cannot prove whether this deliveryId already settled; keep retry until readable.
      continue
    }
    const consumed = lastRun[jobId] !== undefined && lastRun[jobId]! >= retry.dueMinuteKey
    const predatesCreation =
      job?.createdAt !== undefined && retry.dueMinuteKey * 60_000 < job.createdAt
    if (
      !job ||
      settledRes.status === 'settled' ||
      (job.enabled === false && !job.oneshot) ||
      !isRetryCompatibleWithJob(job, retry) ||
      (consumed && retry.phase !== 'delivery') ||
      predatesCreation
    ) {
      retryState.delete(jobId)
      dirty = true
    }
  }
  return dirty
}
