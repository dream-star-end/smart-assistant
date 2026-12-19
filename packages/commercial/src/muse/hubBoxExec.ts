// Box-exec video transport orchestration for MuseBridgeHub (OCV5-750).

import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import {
  BOX_EXEC_MAX_CONCURRENCY,
  type MuseVideoBackend,
  boxExecDeadlineMs,
  canFallbackToBoxExec,
  runBoxExecVideoJob,
} from './boxExecVideo.js'
import { MUSE_BACKGROUND_TTL_MS } from './durable.js'
import { verifyBoxExecFiles } from './hubFiles.js'
import {
  type HubJob,
  type MuseHubContext,
  canFallbackBoxExecToHatch,
  countBoxLoad,
  countRunningForUser,
  fail,
} from './hubTypes.js'
import { MuseError, type MuseJobSpec } from './protocol.js'

export function boxFallbackAvailable(
  ctx: MuseHubContext,
  backend: MuseVideoBackend,
  spec: MuseJobSpec,
): boolean {
  return ctx.boxExecRunner !== undefined && canFallbackToBoxExec(backend, spec)
}

/**
 * hatch-with-box-fallback: move a job hatch has not started (queued, or dispatched without an
 * ack) onto the Box relay. The nonce rotates and the job leaves `active`, so a late ack, chunk
 * or result from a hatch bridge gets 410 and hatch can no longer start it. False = not moved.
 */
export function moveJobToBoxExec(ctx: MuseHubContext, job: HubJob, reason: string): boolean {
  if (job.state !== 'queued' && job.state !== 'dispatched') return false
  if (job.via !== 'hatch' || job.movedToBox || job.hatchAcked || job.settling || ctx.state.stopped)
    return false
  if (job.durable && ctx.now() >= job.leaseUntil) return false
  if (!boxFallbackAvailable(ctx, ctx.getVideoBackend(), job.spec)) return false
  if (countBoxLoad(ctx.boxExecPending, ctx.boxExecInflight) + ctx.state.reservedBox >= ctx.queueMax)
    return false
  const oldNonce = job.nonce
  const now = ctx.now()
  ctx.active.delete(job.id)
  const qi = ctx.queue.indexOf(job)
  if (qi >= 0) ctx.queue.splice(qi, 1)
  if (job.retryTimer) clearTimeout(job.retryTimer)
  job.retryTimer = null
  job.retryAt = 0
  if (job.state === 'queued') job.queuedMs += now - job.queuedAt
  job.queuedAt = now
  job.state = 'queued'
  job.nonce = randomUUID()
  job.uploads = new Map()
  job.uploadBusy = false
  job.via = 'box-exec'
  job.movedToBox = true
  void rm(join(ctx.root, job.id, oldNonce), { recursive: true, force: true })
  ctx.boxExecPending.push(job)
  ctx.checkpoint(job)
  ctx.log.warn('muse_hatch_fell_back_to_box_exec', { jobId: job.id, reason })
  ctx.wake(job)
  ctx.wakeQueued()
  ctx.pumpBoxExec()
  ctx.pump()
  return true
}

export function pumpBoxExecQueue(ctx: MuseHubContext): void {
  while (ctx.boxExecInflight.size < BOX_EXEC_MAX_CONCURRENCY && !ctx.state.stopped) {
    const at = ctx.boxExecPending.findIndex(
      (job) =>
        job.checkpointCount === 0 &&
        (!job.durable || ctx.now() < job.leaseUntil) &&
        countRunningForUser(ctx.active, ctx.boxExecInflight, job.userId) < ctx.userRunningMax,
    )
    if (at < 0) return
    const [job] = ctx.boxExecPending.splice(at, 1)
    const now = ctx.now()
    job!.queuedMs += now - job!.queuedAt
    job!.state = 'running'
    job!.nonce = randomUUID()
    job!.dispatchedAt = now
    job!.lastBeatAt = now
    job!.deadlineAt = now + boxExecDeadlineMs(job!.spec)
    job!.dispatchCount += 1
    job!.abort = new AbortController()
    ctx.boxExecInflight.add(job!)
    // Journal "running on box-exec" before anything reaches the relay: a new owner of this job
    // then knows it may be generating and must not run it again (restore).
    ctx.checkpoint(job!)
    ctx.wake(job!)
    ctx.wakeQueued()
    void executeBoxExecJob(ctx, job!)
  }
}

function handleBoxExecFailure(
  ctx: MuseHubContext,
  job: HubJob,
  err: unknown,
  submitAttempted: boolean,
  relaySubmitted: boolean,
): void {
  const museErr = err instanceof MuseError ? err : null
  const message = err instanceof Error ? err.message : 'box-exec failed'
  // Reverse fallback is the selfhost/non-durable contract. A durable Box job's running
  // checkpoint is irreversible here; never reinterpret it as an unsubmitted hatch job.
  const canRevert =
    ctx.fallbackHatch &&
    !job.durable &&
    !job.movedToBox &&
    !ctx.state.stopped &&
    ctx.bridgeOnline() &&
    ctx.queue.length + ctx.state.reservedTotal < ctx.queueMax &&
    canFallbackBoxExecToHatch({ submitAttempted, relaySubmitted, museErr, message })
  if (canRevert) {
    ctx.boxExecInflight.delete(job)
    job.abort?.abort()
    job.abort = undefined
    job.via = 'hatch'
    job.movedToBox = true // one transport switch only, even if the live backend flag changes
    job.state = 'queued'
    job.nonce = randomUUID()
    job.queuedAt = ctx.now()
    ctx.queue.push(job)
    ctx.log.warn('muse_box_exec_fell_back_to_hatch', { jobId: job.id })
    ctx.pump()
    ctx.pumpBoxExec()
    return
  }
  ctx.log.warn('muse_box_exec_failed', { jobId: job.id, code: museErr?.code ?? null })
  ctx.finish(
    job,
    museErr
      ? fail(museErr.code, museErr.message, museErr.retryable)
      : fail('MUSE_UPSTREAM_ERROR', message, true),
  )
}

async function executeBoxExecJob(ctx: MuseHubContext, job: HubJob): Promise<void> {
  let submitAttempted = false
  let relaySubmitted = false
  const nonce = job.nonce
  const live = () =>
    ctx.jobs.get(job.id) === job &&
    job.state === 'running' &&
    job.nonce === nonce &&
    ctx.boxExecInflight.has(job) &&
    !(job.durable && (ctx.state.stopped || ctx.now() >= job.leaseUntil))
  try {
    if (job.durable) {
      await job.checkpoint
      if (!live()) return
      await ctx.store.markRunning(job.id, null, ctx.fence(job))
    } else {
      ctx.store.markRunning(job.id, null).catch((err) => {
        ctx.log.warn('muse_mark_running_failed', { jobId: job.id, err: (err as Error).message })
      })
    }
    if (!live()) return
    if (!ctx.boxExecRunner) {
      throw new MuseError(503, 'MUSE_BRIDGE_OFFLINE', 'box-exec Muse backend is not wired', true)
    }
    const exec = await ctx.boxExecRunner()
    if (!live()) return
    ctx.log.info('muse_media_job_started', { jobId: job.id, kind: job.spec.kind, via: 'box-exec' })
    const result = await runBoxExecVideoJob({
      exec,
      spec: job.spec,
      destDir: join(ctx.root, job.id, ...(job.durable ? [nonce] : [])),
      now: ctx.now,
      pollMs: ctx.boxExecPollMs,
      retrySleep: ctx.boxExecRetrySleep,
      signal: job.abort?.signal,
      onSubmitAttempt: () => {
        submitAttempted = true
      },
      onSubmitted: () => {
        relaySubmitted = true
      },
    })
    if (!live()) return
    if (result.modeMismatch) {
      ctx.finish(job, fail('MUSE_BAD_OUTPUT', 'relay reported a mode mismatch'))
      return
    }
    const files = await verifyBoxExecFiles(job, result.files)
    if (!live()) return
    job.settling = true
    await ctx.settleSuccess(job, files, null, result.artifactIds)
  } catch (err) {
    if (err instanceof MuseError && err.code === 'MUSE_SETTLEMENT_PENDING') return
    job.settling = false
    if (!live()) return
    handleBoxExecFailure(ctx, job, err, submitAttempted, relaySubmitted)
  }
}

/** Durable relay job still waiting for a slot: deliver to the conversation later instead of
 * failing it (it stays in the relay queue). */
export function backgroundBoxPendingJob(ctx: MuseHubContext, job: HubJob): void {
  if (!job.durable || job.state !== 'queued' || job.durable.background) return
  job.durable.background = true
  job.durable.expiresAt = ctx.now() + MUSE_BACKGROUND_TTL_MS
  ctx.checkpoint(job)
  ctx.wake(job)
}

export function tickBoxExecJobs(ctx: MuseHubContext, now: number): void {
  for (const job of [...ctx.boxExecPending]) {
    if (job.durable?.background) {
      // Backgrounded jobs wait up to their TTL, as on hatch (Gemini r3 NEW-2).
      if (now >= job.durable.expiresAt) {
        ctx.finish(job, fail('MUSE_QUEUE_EXPIRED', 'Muse background queue expired'))
      }
      continue
    }
    // Only the wait for a relay slot counts here; a job may arrive after a long hatch wait.
    if (now - job.queuedAt > ctx.queueWaitMs[job.spec.kind]) {
      if (job.durable) backgroundBoxPendingJob(ctx, job)
      else ctx.finish(job, fail('MUSE_BUSY', 'waited too long in the Muse queue', true))
    }
  }
  ctx.pumpBoxExec()
  for (const job of [...ctx.boxExecInflight]) {
    if (now > job.deadlineAt && !job.settling) {
      job.abort?.abort()
      ctx.finish(job, fail('MUSE_TIMEOUT', 'the job exceeded its deadline', true))
    }
  }
}
