// Durable journal leasing, recovery, billing settlement, and session job operations for MuseBridgeHub.

import { randomUUID } from 'node:crypto'

import { MUSE_LEASE_MS, type MuseDurableState, type MuseRecoveredJob } from './durable.js'
import { loadStoredFiles } from './hubFiles.js'
import {
  type HubJob,
  type MuseFileView,
  type MuseHubContext,
  type MuseJobView,
  type MuseSessionJobView,
  fail,
} from './hubTypes.js'
import { MuseError } from './protocol.js'
import type { MuseJobRecord, MuseJobStatus } from './store.js'

const isTerminalStatus = (s: MuseJobStatus): boolean =>
  s === 'cancelled' || s === 'succeeded' || s === 'failed'

export function checkpointDurableJob(ctx: MuseHubContext, job: HubJob): void {
  if (!job.durable || !ctx.durability || job.state === 'done') return
  const state: MuseDurableState = {
    ...job.durable,
    nonce: job.nonce,
    state: job.state,
    retryCount: job.retryCount,
    retryAt: job.retryAt,
    ...(job.via === 'box-exec' ? { via: 'box-exec' as const } : {}),
    ...(job.hatchAcked ? { hatchAcked: true as const } : {}),
  }
  job.durable = state
  const started = ctx.now()
  job.checkpointCount += 1
  const write = (job.checkpoint ?? Promise.resolve()).then(async () => {
    if (ctx.jobs.get(job.id) !== job) throw new Error('MUSE_LOCAL_OWNER_GONE')
    await ctx.durability!.save(job.id, job.leaseOwner, state)
    job.leaseUntil = started + MUSE_LEASE_MS
  })
  job.checkpoint = write
  void write
    .catch(() => ctx.forget(job))
    .finally(() => {
      job.checkpointCount -= 1
      ctx.wake(job)
      ctx.pump()
      ctx.pumpBoxExec()
    })
}

/** Renewal and expired-owner recovery share the durable journal, never a live waiter. */
export async function runDurableTick(ctx: MuseHubContext): Promise<void> {
  if (!ctx.durability || ctx.state.durableTickRunning || ctx.state.stopped) return
  ctx.state.durableTickRunning = true
  ctx.state.lastDurableTick = ctx.now()
  try {
    for (const job of ctx.jobs.values()) {
      if (job.durable && job.state !== 'done') {
        if (
          job.durable.background &&
          job.state === 'queued' &&
          job.via !== 'box-exec' &&
          !ctx.bridgeOnline() &&
          ctx.now() < job.durable.expiresAt
        ) {
          await job.checkpoint
          await ctx.durability.release(job.id, job.leaseOwner)
          ctx.forget(job)
        } else {
          ctx.checkpoint(job)
        }
      }
    }
    const room = Math.max(0, ctx.queueMax - ctx.queue.length - ctx.state.reservedTotal)
    const started = ctx.now()
    const claimOwner = randomUUID() // a new fencing identity even when this process reclaims its own expired lease
    for (const row of await ctx.durability.claim(claimOwner, room, ctx.bridgeOnline())) {
      if (ctx.state.stopped) break
      restoreRecoveredJob(ctx, row, started, claimOwner)
    }
    if (!ctx.state.deliveryTick) {
      // Large video copies must never hold up execution lease renewal.
      ctx.state.deliveryTick = ctx.durability
        .deliver()
        .catch((err) => {
          ctx.log.warn('muse_delivery_retry_pending', { error: (err as Error).message })
        })
        .finally(() => {
          ctx.state.deliveryTick = null
        })
    }
  } catch (err) {
    ctx.log.warn('muse_durable_tick_failed', { error: (err as Error).message })
  } finally {
    ctx.state.durableTickRunning = false
  }
}

function createRestoredHubJob(
  row: MuseRecoveredJob,
  started: number,
  leaseOwner: string,
  now: number,
): HubJob {
  const d = row.durable
  return {
    id: row.id,
    userId: row.userId,
    containerId: row.containerId,
    spec: d.spec,
    state: 'queued',
    nonce: randomUUID(),
    durable: d,
    leaseOwner,
    leaseUntil: started + MUSE_LEASE_MS,
    checkpoint: null,
    checkpointCount: 0,
    queuedAt: now,
    queuedMs: 0,
    dispatchedAt: 0,
    lastBeatAt: 0,
    deadlineAt: 0,
    dispatchCount: 0,
    retryCount: d.retryCount,
    retryAt: d.retryAt,
    retryTimer: null,
    credentialId: null,
    bridgeSessionId: null,
    bridgeVersion: null,
    price: BigInt(row.price),
    settling: false,
    uploads: new Map(),
    uploadBusy: false,
    outcome: null,
    finishedAt: 0,
    waiters: new Set(),
    sources: null,
    claimResponseBytes: 0,
    via: 'hatch',
    // A job journalled while running on hatch may still be generating there.
    hatchAcked: d.hatchAcked === true || (d.via !== 'box-exec' && d.state === 'running'),
  }
}

export function restoreRecoveredJob(
  ctx: MuseHubContext,
  row: MuseRecoveredJob,
  started: number,
  leaseOwner: string,
): void {
  const d = row.durable
  const previous = ctx.jobs.get(row.id)
  if (previous) ctx.forget(previous)
  const job = createRestoredHubJob(row, started, leaseOwner, ctx.now())
  ctx.jobs.set(job.id, job)
  if (d.via === 'box-exec') {
    job.via = 'box-exec'
    job.movedToBox = true
    if (d.state === 'queued' && d.background && ctx.now() >= d.expiresAt) {
      ctx.checkpoint(job)
      ctx.finish(job, fail('MUSE_QUEUE_EXPIRED', 'Muse background queue expired'))
      return
    }
    if (d.state === 'queued' && ctx.boxExecRunner) {
      // Never handed to the relay (the running checkpoint precedes submit): run it there now.
      ctx.boxExecPending.push(job)
      ctx.checkpoint(job)
      ctx.pumpBoxExec()
      return
    }
    // It may already be generating on the relay; running it again could double-generate.
    ctx.checkpoint(job)
    ctx.finish(
      job,
      fail('MUSE_BOX_EXEC_INTERRUPTED', 'the backup Muse job was interrupted; nothing was charged'),
    )
    return
  }
  ctx.queue.push(job)
  if (d.background && ctx.now() >= d.expiresAt) {
    ctx.checkpoint(job)
    ctx.finish(job, fail('MUSE_QUEUE_EXPIRED', 'Muse background queue expired'))
  } else if (d.state !== 'queued') {
    job.retryAt = 0
    ctx.requeue(job, 'owner_lost')
  } else {
    ctx.checkpoint(job)
  }
  ctx.pump()
}

/**
 * Record the success and charge once (MuseBilling.settle), then finish. Shared by the hatch
 * result() and the box-exec runner; the caller holds job.settling.
 */
export async function settleJobSuccess(
  ctx: MuseHubContext,
  job: HubJob,
  files: MuseFileView[],
  snapshot: string | null,
  artifactIds: string[],
): Promise<void> {
  let chargedCredits: bigint | null = null
  if (ctx.billing && job.price > 0n) {
    // Records the success and charges in one transaction; a job the database no longer
    // holds as running (closed by a sweep) is neither delivered nor charged. While it runs,
    // nothing else (deadline, heartbeat loss, cancel, bridge reconnect) may finish the job:
    // a charged job must be delivered.
    job.settling = true
    try {
      const settled = await ctx.billing.settle({
        fence: ctx.fence(job),
        jobId: job.id,
        userId: job.userId,
        kind: job.spec.kind,
        price: job.price,
        files: files.map((f) => ({ mime: f.mime, bytes: f.bytes, sha256: f.sha256 })),
        artifactIds,
        snapshotId: snapshot,
      })
      chargedCredits = settled.debitedCredits ?? 0n
    } catch (err) {
      // The transaction may have committed before the error (a lost COMMIT reply): ask the
      // database what happened instead of assuming nothing was charged.
      ctx.log.error('muse_billing_settle_failed', {
        jobId: job.id,
        err: (err as Error).message,
      })
      let outcome: { charged: boolean; debitedCredits: bigint | null } | null = null
      try {
        outcome = await ctx.billing.outcome(job.id)
      } catch (lookupErr) {
        ctx.log.error('muse_billing_outcome_unknown', {
          jobId: job.id,
          err: (lookupErr as Error).message,
        })
      }
      if (job.durable && (!outcome || !outcome.charged)) {
        // Unknown COMMIT must not become a fabricated success. Leave the journal for recovery.
        ctx.forget(job)
        throw new MuseError(
          503,
          'MUSE_SETTLEMENT_PENDING',
          'result settlement will be reconciled',
          true,
        )
      }
      if (outcome && !outcome.charged) {
        ctx.finish(
          job,
          fail(
            'MUSE_BILLING_FAILED',
            'the result could not be recorded; nothing was charged',
            true,
          ),
          true,
        )
        return
      }
      // Charged, or unknown: deliver. A charge must never go undelivered; an unknown outcome
      // at worst delivers one job uncharged (the row stays open and is never billed later).
      chargedCredits = outcome ? (outcome.debitedCredits ?? job.price) : null
    }
  }
  ctx.finish(job, { ok: true, files, snapshotId: snapshot, artifactIds, chargedCredits }, true)
  if (job.durable) await ctx.persisted.get(job.id)
}

export async function buildStoredJobView(root: string, rec: MuseJobRecord): Promise<MuseJobView> {
  // Finished in another process (a restart, the other A/B slot): its files are in the shared
  // state directory for as long as they exist.
  const files = rec.status === 'succeeded' ? await loadStoredFiles(root, rec) : null
  return {
    job_id: rec.id,
    kind: rec.kind,
    status: rec.status,
    ...(rec.durable
      ? {
          delivery: 'conversation' as const,
          background: rec.durable.background,
          retry_count: rec.durable.retryCount,
        }
      : {}),
    ...(files ? { files, snapshot_id: rec.snapshotId } : {}),
    ...(files && rec.debitedCredits !== null ? { charged_credits: rec.debitedCredits } : {}),
    ...(rec.errorCode
      ? {
          error: {
            code: rec.errorCode,
            message: rec.errorCode,
            retryable: rec.errorCode === 'MUSE_MASTER_RESTARTED',
            upstream_error_code: null,
          },
        }
      : {}),
  }
}

function buildLiveSessionJobView(
  ctx: MuseHubContext,
  job: HubJob,
  existing: MuseSessionJobView | undefined,
): MuseSessionJobView {
  const view = ctx.viewOf(job)
  const promptPreview =
    existing?.promptPreview || (job.spec.prompt ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)
  const startedAt =
    existing?.startedAt ??
    (job.state === 'running' && job.dispatchedAt > 0 ? job.dispatchedAt : undefined)
  const isFailure = view.status === 'failed' || view.status === 'cancelled'
  const errorCode = view.error?.code ?? (isFailure ? existing?.errorCode : undefined)
  return {
    id: job.id,
    kind: job.spec.kind,
    status: view.status,
    promptPreview,
    ...(view.status === 'queued' && view.queue_position !== undefined
      ? { queuePosition: view.queue_position }
      : {}),
    ...(view.status === 'queued' && view.queue_length !== undefined
      ? { queueLength: view.queue_length }
      : {}),
    queuedAt: existing?.queuedAt ?? job.queuedAt,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(errorCode ? { errorCode } : {}),
  }
}

function mergeLiveSessionJobs(
  ctx: MuseHubContext,
  byId: Map<string, MuseSessionJobView>,
  userId: string,
  sid: string,
): void {
  const now = ctx.now()
  const recentWindowMs = 10 * 60_000
  for (const job of ctx.jobs.values()) {
    if (job.userId !== userId || job.durable?.sessionId !== sid) continue
    if (job.state === 'done' && now - job.finishedAt > recentWindowMs) continue
    byId.set(job.id, buildLiveSessionJobView(ctx, job, byId.get(job.id)))
  }
}

/** Session-scoped Muse jobs: PG durable rows merged with live hub queue position & state (OCV5-844). */
export async function listUserSessionJobs(
  ctx: MuseHubContext,
  userId: string,
  sessionId: string,
): Promise<MuseSessionJobView[]> {
  const sid = sessionId.trim()
  if (!userId || !sid) return []
  const byId = new Map<string, MuseSessionJobView>()
  if (ctx.store.listSessionJobs) {
    const stored = await ctx.store.listSessionJobs(userId, sid)
    for (const row of stored) {
      byId.set(row.id, {
        id: row.id,
        kind: row.kind,
        status: row.status,
        promptPreview: row.promptPreview,
        queuedAt: row.queuedAt,
        ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
        ...(row.errorCode ? { errorCode: row.errorCode } : {}),
      })
    }
  }
  mergeLiveSessionJobs(ctx, byId, userId, sid)
  return [...byId.values()].sort((a, b) => b.queuedAt - a.queuedAt).slice(0, 10)
}

async function confirmDurableCancelInStore(
  ctx: MuseHubContext,
  userId: string,
  sid: string,
  jobId: string,
  wasDone: boolean,
  pendingWrite: Promise<void> | undefined,
): Promise<{ ok: true; cancelled: boolean; status: MuseJobStatus }> {
  let persistErr: unknown = null
  if (pendingWrite) {
    try {
      await pendingWrite
    } catch (err) {
      persistErr = err
    }
  }
  let rec: MuseJobRecord | null
  try {
    rec = await ctx.store.findJob(userId, jobId)
  } catch (err) {
    throw new MuseError(
      503,
      'MUSE_CANCEL_PERSIST_FAILED',
      err instanceof Error ? err.message : 'failed to verify cancelled Muse job in PG',
      true,
    )
  }
  if (rec && isTerminalStatus(rec.status)) {
    return { ok: true, cancelled: !wasDone && rec.status === 'cancelled', status: rec.status }
  }
  // Durable row still queued/running (e.g., fenced finishJob missed/errored): try conditional PG cancel.
  if (ctx.store.cancelSessionJob) {
    let fallback: { cancelled: boolean; status: MuseJobStatus } | null
    try {
      fallback = await ctx.store.cancelSessionJob(userId, sid, jobId)
    } catch (err) {
      throw new MuseError(
        503,
        'MUSE_CANCEL_PERSIST_FAILED',
        err instanceof Error ? err.message : 'failed to persist Muse job cancellation',
        true,
      )
    }
    if (fallback && isTerminalStatus(fallback.status)) {
      return { ok: true, cancelled: !wasDone && fallback.cancelled, status: fallback.status }
    }
  }
  throw new MuseError(
    503,
    'MUSE_CANCEL_PERSIST_FAILED',
    persistErr instanceof Error
      ? persistErr.message
      : 'Muse job cancellation could not be confirmed in PG',
    true,
  )
}

async function cancelStoredSessionJob(
  ctx: MuseHubContext,
  userId: string,
  sid: string,
  jobId: string,
): Promise<{ ok: true; cancelled: boolean; status: MuseJobStatus } | null> {
  if (!ctx.store.cancelSessionJob) return null
  let dbRes: { cancelled: boolean; status: MuseJobStatus } | null
  try {
    dbRes = await ctx.store.cancelSessionJob(userId, sid, jobId)
  } catch (err) {
    throw new MuseError(
      503,
      'MUSE_CANCEL_PERSIST_FAILED',
      err instanceof Error ? err.message : 'failed to persist Muse job cancellation',
      true,
    )
  }
  if (!dbRes) return null
  if (!isTerminalStatus(dbRes.status)) {
    throw new MuseError(
      503,
      'MUSE_CANCEL_PERSIST_FAILED',
      'Muse job remained non-terminal after cancel update',
      true,
    )
  }
  return { ok: true, cancelled: dbRes.cancelled, status: dbRes.status }
}

/**
 * Session-scoped Muse cancel (OCV5-844):
 *   - Verifies both `userId` and `durable.sessionId === sessionId` (returns null on mismatch).
 *   - Refuses to cancel a job currently in `settling` to prevent billing races.
 *   - For durable jobs, NEVER swallows PG persistence errors.
 *   - Never charges credits and is idempotent on terminal jobs.
 */
export async function cancelUserSessionJob(
  ctx: MuseHubContext,
  userId: string,
  sessionId: string,
  jobId: string,
): Promise<{ ok: true; cancelled: boolean; status: MuseJobStatus } | null> {
  const sid = sessionId.trim()
  if (!userId || !sid || !jobId) return null
  const live = ctx.jobs.get(jobId)
  if (!live) return cancelStoredSessionJob(ctx, userId, sid, jobId)
  if (live.userId !== userId || live.durable?.sessionId !== sid) return null
  const wasDone = live.state === 'done'
  if (!wasDone && live.settling) {
    return { ok: true, cancelled: false, status: 'running' }
  }
  const view = wasDone ? ctx.viewOf(live) : ctx.cancel(userId, jobId)
  const pendingWrite = ctx.persisted.get(jobId)
  if (live.durable) {
    return confirmDurableCancelInStore(ctx, userId, sid, jobId, wasDone, pendingWrite)
  }
  if (pendingWrite) {
    try {
      await pendingWrite
    } catch (err) {
      throw new MuseError(
        503,
        'MUSE_CANCEL_PERSIST_FAILED',
        err instanceof Error ? err.message : 'failed to persist Muse job cancellation',
        true,
      )
    }
  }
  const status = view?.status ?? 'cancelled'
  return { ok: true, cancelled: !wasDone && status === 'cancelled', status }
}
