// Hatch scheduling, retry/requeue, tick sweep, result processing, and lifecycle transitions for MuseBridgeHub.

import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { MUSE_BACKGROUND_TTL_MS } from './durable.js'
import { moveJobToBoxExec, tickBoxExecJobs } from './hubBoxExec.js'
import { settleJobSuccess } from './hubDurability.js'
import { verifyHatchUploads } from './hubFiles.js'
import {
  type HubJob,
  type MuseFileView,
  type MuseHubContext,
  type Outcome,
  type Session,
  countRunningForUser,
  fail,
  isObj,
} from './hubTypes.js'
import {
  ACK_TIMEOUT_MS,
  DONE_RETAIN_MS,
  HEARTBEAT_LOST_MS,
  INLINE_SOURCE_MAX_BYTES,
  MUSE_TRANSIENT_ERRORS,
  MuseError,
  SNAPSHOT_ID_RE,
  base64DecodedBytes,
  bridgeFetchesSources,
  jobDeadlineMs,
  normalizeBridgeFailure,
} from './protocol.js'

const ORPHAN_SWEEP_MS = 60_000

function offlineFailure(): Outcome {
  return fail('MUSE_BRIDGE_OFFLINE', 'the Muse bridge is not connected', true)
}

function canServeSession(session: Session, job: HubJob): boolean {
  return (
    bridgeFetchesSources(session.version) ||
    (job.spec.source_images ?? []).reduce((n, b) => n + base64DecodedBytes(b), 0) <=
      INLINE_SOURCE_MAX_BYTES
  )
}

function retryBudgetSpent(ctx: MuseHubContext, job: HubJob): boolean {
  return job.durable?.background
    ? job.durable.backgroundFailures >= ctx.retryMax
    : job.retryCount >= ctx.retryMax
}

export async function handleBridgeResult(
  ctx: MuseHubContext,
  jobId: string,
  nonce: string,
  body: Record<string, unknown>,
): Promise<void> {
  const job = ctx.requireRunning(jobId, nonce)
  if (job.durable) {
    await job.checkpoint
    ctx.requireRunning(jobId, nonce)
  }
  if (body.ok !== true) {
    const f = normalizeBridgeFailure(body)
    const outcome: Outcome = {
      ok: false,
      status: f.code === 'MUSE_CANCELLED' ? 'cancelled' : 'failed',
      code: f.code,
      message: f.message,
      retryable: f.code === 'MUSE_BRIDGE_LOST' || f.retryable,
      upstreamCode: f.upstreamCode,
    }
    if (MUSE_TRANSIENT_ERRORS.has(f.code)) ctx.requeue(job, 'bridge_failure', outcome)
    else ctx.finish(job, outcome)
    if (job.durable) await (job.checkpoint ?? ctx.persisted.get(job.id))
    return
  }
  if (job.uploadBusy) throw new MuseError(429, 'UPLOAD_BUSY', 'a chunk is still being written')
  // Hold the upload lock across verification (and the charge) so nothing can change what was
  // checked, and a second result for the same job cannot run concurrently.
  job.uploadBusy = true
  // Pin the winning result across filesystem verification as well as billing. Reconnects and
  // timeouts cannot reassign its files while an accepted result is being committed.
  job.settling = true
  let files: MuseFileView[]
  try {
    try {
      files = await verifyHatchUploads(ctx.root, job, body.files)
    } catch (err) {
      const message = err instanceof MuseError ? err.message : 'result verification failed'
      ctx.finish(job, fail('MUSE_BAD_OUTPUT', message), true)
      throw new MuseError(400, 'BAD_RESULT', message)
    }
    if (job.state !== 'running') throw new MuseError(410, 'JOB_GONE', 'job is no longer running')
    const meta = isObj(body.meta) ? body.meta : {}
    const snapshot =
      typeof meta.snapshot_id === 'string' && SNAPSHOT_ID_RE.test(meta.snapshot_id)
        ? meta.snapshot_id
        : null
    const artifactIds = Array.isArray(meta.artifact_ids)
      ? meta.artifact_ids
          .filter((v): v is string => typeof v === 'string' && v.length <= 200)
          .slice(0, 8)
      : []
    await settleJobSuccess(ctx, job, files, snapshot, artifactIds)
  } finally {
    job.uploadBusy = false
  }
}

export function takeNextHatchJob(ctx: MuseHubContext, session: Session): HubJob | null {
  if (
    ctx.state.stopped ||
    !ctx.sessionOnline(session) ||
    ctx.active.size >= ctx.concurrency ||
    [...ctx.active.values()].filter((job) => job.credentialId === session.credentialId).length >=
      ctx.perBridgeConcurrency
  ) {
    return null
  }
  const at = ctx.queue.findIndex(
    (job) =>
      (!ctx.multiBridge || canServeSession(session, job)) &&
      job.retryAt === 0 &&
      job.checkpointCount === 0 &&
      (!job.durable || ctx.now() < job.leaseUntil) &&
      countRunningForUser(ctx.active, ctx.boxExecInflight, job.userId) < ctx.userRunningMax,
  )
  if (at < 0) return null
  const [job] = ctx.queue.splice(at, 1)
  const now = ctx.now()
  // An offline submission may first encounter a legacy bridge when it reconnects.
  if (
    job!.spec.source_images?.length &&
    !bridgeFetchesSources(session.version) &&
    job!.spec.source_images.reduce((n, b) => n + base64DecodedBytes(b), 0) > INLINE_SOURCE_MAX_BYTES
  ) {
    ctx.finish(
      job!,
      fail('MUSE_SOURCE_TOO_LARGE', 'source images exceed the connected bridge limit'),
    )
    return takeNextHatchJob(ctx, session)
  }
  job!.queuedMs += now - job!.queuedAt
  job!.state = 'dispatched'
  job!.bridgeSessionId = session.id
  job!.bridgeVersion = session.version
  job!.credentialId = session.credentialId
  job!.nonce = randomUUID()
  job!.dispatchedAt = now
  job!.deadlineAt = now + jobDeadlineMs(job!.spec)
  job!.dispatchCount += 1
  ctx.active.set(job!.id, job!)
  ctx.checkpoint(job!)
  ctx.wakeQueued()
  return job!
}

export function pumpHatchWaiters(ctx: MuseHubContext): void {
  if (ctx.state.pumping) return
  ctx.state.pumping = true
  try {
    // A full/legacy bridge must not block another bridge's free compatible slot.
    for (const w of [...ctx.waiters]) {
      const session = ctx.sessions.get(w.sessionId)
      if (!session || !ctx.sessionOnline(session)) {
        ctx.dropWaiter(w)
        continue
      }
      const job = takeNextHatchJob(ctx, session)
      if (!job) continue
      ctx.removeWaiter(w)
      w.resolve(job)
    }
  } finally {
    ctx.state.pumping = false
  }
}

export function retryReadyHatchJob(ctx: MuseHubContext, job: HubJob): void {
  if (job.state !== 'queued' || job.retryAt === 0 || ctx.now() < job.retryAt) return
  if (job.retryTimer) clearTimeout(job.retryTimer)
  job.retryTimer = null
  job.retryAt = 0
  ctx.checkpoint(job)
  if (!ctx.bridgeOnline() && !job.durable?.background) {
    ctx.requeue(job, 'offline', offlineFailure())
  } else {
    ctx.pump()
  }
}

export function backgroundHatchJob(ctx: MuseHubContext, job: HubJob): void {
  if (!job.durable || job.state === 'done') return
  const oldNonce = job.nonce
  ctx.active.delete(job.id)
  job.nonce = randomUUID()
  job.state = 'queued'
  job.retryAt = 0
  if (job.retryTimer) clearTimeout(job.retryTimer)
  job.retryTimer = null
  job.uploads = new Map()
  job.uploadBusy = false
  job.durable.background = true
  job.durable.expiresAt = ctx.now() + MUSE_BACKGROUND_TTL_MS
  if (!ctx.queue.includes(job)) ctx.queue.push(job)
  void rm(join(ctx.root, job.id, oldNonce), { recursive: true, force: true })
  ctx.checkpoint(job)
  ctx.wake(job)
  ctx.pump()
}

export function requeueHatchJob(
  ctx: MuseHubContext,
  job: HubJob,
  reason = 'bridge_lost',
  outcome: Outcome = fail('MUSE_BRIDGE_LOST', 'lost contact with the bridge', true),
): void {
  if (job.state === 'done' || job.settling || job.retryAt > 0) return
  if (job.state === 'running') job.hatchAcked = true
  // OCV5-750 backup: a job hatch has provably not started (no ack yet) moves to the Box relay
  // when no bridge is connected or its hatch retry budget is spent. Acked jobs never move.
  if (
    job.state !== 'running' &&
    (!ctx.bridgeOnline() || retryBudgetSpent(ctx, job)) &&
    moveJobToBoxExec(ctx, job, reason)
  ) {
    return
  }
  if (job.durable?.background) {
    if (job.durable.backgroundFailures >= ctx.retryMax) {
      ctx.finish(job, outcome)
      return
    }
    job.durable.backgroundFailures += 1
  } else if (job.retryCount >= ctx.retryMax) {
    if (job.durable) backgroundHatchJob(ctx, job)
    else ctx.finish(job, outcome)
    return
  }
  const oldNonce = job.nonce
  ctx.active.delete(job.id)
  if (job.state !== 'queued') job.queuedAt = ctx.now()
  job.state = 'queued'
  job.nonce = randomUUID()
  job.uploads = new Map()
  job.uploadBusy = false
  // Each generation has its own staging directory; an old in-flight write cannot alter a
  // later generation, even if it completes after this cleanup.
  void rm(join(ctx.root, job.id, oldNonce), { recursive: true, force: true })
  if (!job.durable?.background) job.retryCount += 1
  job.retryAt = ctx.now() + ctx.retryIntervalMs
  job.retryTimer = setTimeout(() => retryReadyHatchJob(ctx, job), ctx.retryIntervalMs)
  job.retryTimer.unref()
  if (!ctx.queue.includes(job)) ctx.queue.push(job)
  ctx.checkpoint(job)
  ctx.wake(job)
  ctx.log.warn('muse_job_retry_scheduled', {
    jobId: job.id,
    retry: job.retryCount,
    delayMs: ctx.retryIntervalMs,
    reason,
  })
  ctx.pump()
  // A hatch slot of this user may have freed up for a waiting relay job (Gemini r3 NEW-3).
  ctx.pumpBoxExec()
}

function tickActiveHatchJobs(ctx: MuseHubContext, now: number): void {
  // Retry delays use both timers and this sweep; tick also detects a quiet bridge.
  for (const a of [...ctx.active.values()]) {
    if (a.state === 'dispatched' && now - a.dispatchedAt > ACK_TIMEOUT_MS) {
      ctx.log.warn('muse_job_ack_timeout_requeued', {
        jobId: a.id,
        attempt: a.dispatchCount,
        claimResponseBytes: a.claimResponseBytes,
      })
      ctx.requeue(a, 'ack_timeout')
    } else if (a.state === 'running') {
      if (now - a.lastBeatAt > HEARTBEAT_LOST_MS) {
        ctx.requeue(a, 'heartbeat_lost')
      } else if (now > a.deadlineAt) {
        ctx.requeue(a, 'deadline', fail('MUSE_TIMEOUT', 'the job exceeded its deadline', true))
      }
    }
  }
}

function tickQueuedHatchJobs(ctx: MuseHubContext, now: number): void {
  for (const job of [...ctx.queue]) {
    if (job.retryAt > 0) {
      if (now >= job.retryAt) retryReadyHatchJob(ctx, job)
    } else if (!ctx.bridgeOnline() && !job.durable?.background) {
      ctx.requeue(job, 'offline', offlineFailure())
    }
    // The offline requeue may have moved it to the relay or finished it (Codex P1).
    if (job.via !== 'hatch' || job.state === 'done') continue
    if (job.durable?.background && now >= job.durable.expiresAt) {
      ctx.finish(job, fail('MUSE_QUEUE_EXPIRED', 'Muse background queue expired'))
    }
    if (
      !job.durable?.background &&
      job.state === 'queued' &&
      job.queuedMs + now - job.queuedAt > ctx.queueWaitMs[job.spec.kind]
    ) {
      if (moveJobToBoxExec(ctx, job, 'hatch_queue_wait')) continue
      if (job.durable) backgroundHatchJob(ctx, job)
      else ctx.finish(job, fail('MUSE_BUSY', 'waited too long in the Muse queue', true))
    }
  }
}

export function tickHatchHub(ctx: MuseHubContext): void {
  if (ctx.state.stopped) return
  const now = ctx.now()
  if (ctx.durability && now - ctx.state.lastDurableTick >= 10_000) void ctx.durableTick()
  for (const job of [...ctx.jobs.values()]) {
    if (job.durable && job.state !== 'done' && now >= job.leaseUntil) ctx.forget(job)
  }
  for (const session of ctx.sessions.values()) {
    if (
      !ctx.sessionOnline(session) &&
      ![...ctx.active.values()].some((job) => job.bridgeSessionId === session.id)
    ) {
      ctx.sessions.delete(session.id)
      for (const w of [...ctx.waiters]) if (w.sessionId === session.id) ctx.dropWaiter(w)
    }
  }
  tickActiveHatchJobs(ctx, now)
  tickQueuedHatchJobs(ctx, now)
  tickBoxExecJobs(ctx, now)
  for (const [id, job] of ctx.jobs) {
    if (job.state === 'done' && now - job.finishedAt > DONE_RETAIN_MS) {
      ctx.jobs.delete(id)
      if (!job.durable) void rm(join(ctx.root, id), { recursive: true, force: true })
    }
  }
  if (ctx.orphanGraceMs > 0 && now - ctx.state.lastOrphanSweep >= ORPHAN_SWEEP_MS) {
    void ctx.sweepOrphans()
  }
}

/** `force`: result() itself, the only caller allowed to finish a job while it is settling. */
export function finishHubJob(
  ctx: MuseHubContext,
  job: HubJob,
  outcome: Outcome,
  force = false,
): void {
  if (job.state === 'done') return
  if (job.settling && !force) return
  job.settling = false
  job.state = 'done'
  // A failed/cancelled box-exec job stops its CLI polling and best-effort cancels the relay job.
  if (!outcome.ok) job.abort?.abort()
  if (job.retryTimer) clearTimeout(job.retryTimer)
  job.retryTimer = null
  job.retryAt = 0
  job.outcome = outcome
  job.finishedAt = ctx.now()
  job.spec = { ...job.spec, source_images: undefined }
  job.sources = null
  ctx.active.delete(job.id)
  const qi = ctx.queue.indexOf(job)
  if (qi >= 0) {
    ctx.queue.splice(qi, 1)
    ctx.wakeQueued()
  }
  ctx.boxExecInflight.delete(job)
  const bi = ctx.boxExecPending.indexOf(job)
  if (bi >= 0) ctx.boxExecPending.splice(bi, 1)
  ctx.wake(job)
  const prior = job.checkpoint ?? Promise.resolve()
  const write = prior
    .then(() =>
      ctx.store.finishJob(
        job.id,
        {
          status: outcome.ok ? 'succeeded' : outcome.status,
          errorCode: outcome.ok ? null : outcome.code,
          upstreamErrorCode: outcome.ok ? null : outcome.upstreamCode,
          files: outcome.ok
            ? outcome.files.map((f) => ({ mime: f.mime, bytes: f.bytes, sha256: f.sha256 }))
            : null,
          artifactIds: outcome.ok ? outcome.artifactIds : null,
          snapshotId: outcome.ok ? outcome.snapshotId : null,
        },
        ctx.fence(job),
      ),
    )
    .catch((err) => {
      ctx.log.warn('muse_finish_persist_failed', { jobId: job.id, err: (err as Error).message })
      if (job.durable) {
        ctx.forget(job)
        throw err
      }
    })
    .finally(() => ctx.persisted.delete(job.id))
  ctx.persisted.set(job.id, write)
  void write.catch(() => undefined)
  if (!job.durable && !outcome.ok) {
    void rm(join(ctx.root, job.id), { recursive: true, force: true })
  }
  ctx.log.info('muse_media_job_finished', {
    jobId: job.id,
    kind: job.spec.kind,
    ok: outcome.ok,
    code: outcome.ok ? null : outcome.code,
    bytes: outcome.ok ? outcome.files.reduce((s, f) => s + f.bytes, 0) : 0,
    charged:
      outcome.ok && outcome.chargedCredits !== null ? outcome.chargedCredits.toString() : null,
    via: job.via,
  })
  ctx.pump()
  ctx.pumpBoxExec()
}

export function forgetHubJob(ctx: MuseHubContext, job: HubJob): void {
  if (job.retryTimer) clearTimeout(job.retryTimer)
  if (ctx.jobs.get(job.id) !== job) return
  ctx.jobs.delete(job.id)
  ctx.active.delete(job.id)
  const i = ctx.queue.indexOf(job)
  if (i >= 0) ctx.queue.splice(i, 1)
  // This process no longer owns the job: stop (and best-effort cancel) its relay work. A new
  // owner that finds it running on box-exec fails it instead of generating again (restore).
  job.abort?.abort()
  ctx.boxExecInflight.delete(job)
  const bi = ctx.boxExecPending.indexOf(job)
  if (bi >= 0) ctx.boxExecPending.splice(bi, 1)
  ctx.wake(job)
  ctx.pumpBoxExec()
}

export async function runDurableHeartbeat(
  ctx: MuseHubContext,
  job: HubJob,
): Promise<{ cancel: boolean }> {
  const nonce = job.nonce
  await job.checkpoint
  ctx.requireActive(job.id, nonce)
  if (job.state === 'dispatched') {
    job.hatchAcked = true
    await ctx.store.markRunning(job.id, job.credentialId!, ctx.fence(job))
    ctx.requireActive(job.id, nonce)
    job.state = 'running'
    ctx.checkpoint(job)
    await job.checkpoint
    ctx.requireActive(job.id, nonce)
    ctx.wake(job)
  }
  job.lastBeatAt = ctx.now()
  return { cancel: false }
}
