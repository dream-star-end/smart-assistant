// Container-side job submission, quota/rate/credit admission, and load accounting for MuseBridgeHub.

import { createHash, randomUUID } from 'node:crypto'

import { defaultCutoverInFlightTracker } from '../logging/cutoverInFlight.js'
import { canRouteToBoxExec } from './boxExecVideo.js'
import { MUSE_LEASE_MS, type MuseDurableState } from './durable.js'
import { boxFallbackAvailable } from './hubBoxExec.js'
import { type HubJob, type MuseHubContext, countBoxLoad, fail } from './hubTypes.js'
import {
  INLINE_SOURCE_MAX_BYTES,
  MuseError,
  type MuseJobSpec,
  base64DecodedBytes,
  bridgeFetchesSources,
} from './protocol.js'

/** This account's open jobs in this process (queued, dispatched, running, or being admitted). */
export function countUserLoad(ctx: MuseHubContext, userId: string): { count: number } {
  let count = 0
  for (const job of ctx.queue) if (job.userId === userId) count += 1
  for (const job of ctx.active.values()) if (job.userId === userId) count += 1
  for (const job of ctx.boxExecPending) if (job.userId === userId) count += 1
  for (const job of ctx.boxExecInflight) if (job.userId === userId) count += 1
  return { count: count + (ctx.reservedByUser.get(userId)?.count ?? 0) }
}

async function resolveIdempotentSubmit(
  ctx: MuseHubContext,
  userId: string,
  jobId: string,
): Promise<string | null> {
  if (!/^mj_[0-9a-f-]{36}$/.test(jobId)) {
    throw new MuseError(400, 'MUSE_INVALID_INPUT', 'invalid job id')
  }
  const live = ctx.jobs.get(jobId)
  if (live) {
    if (live.userId !== userId) {
      throw new MuseError(409, 'MUSE_JOB_ID_TAKEN', 'job id belongs to another account')
    }
    return live.id
  }
  if (await ctx.store.findJob(userId, jobId)) return jobId
  return null
}

function checkLegacyInlineSources(ctx: MuseHubContext, spec: MuseJobSpec): void {
  const version = ctx.sessions.values().next().value?.version ?? null
  if (
    ctx.multiBridge ||
    !ctx.bridgeOnline() ||
    !spec.source_images?.length ||
    bridgeFetchesSources(version)
  ) {
    return
  }
  // An older bridge only receives sources inline in the poll response, and large ones never
  // get through to it: refuse now instead of failing a minute later as MUSE_BRIDGE_LOST.
  const total = spec.source_images.reduce((n, b) => n + base64DecodedBytes(b), 0)
  if (total > INLINE_SOURCE_MAX_BYTES) {
    throw new MuseError(
      413,
      'MUSE_SOURCE_TOO_LARGE',
      `source images total ${Math.ceil(total / 1024)} KiB; the connected Muse bridge (${version ?? 'unknown version'}) takes at most ${INLINE_SOURCE_MAX_BYTES / 1024} KiB until it is upgraded to 0.5`,
    )
  }
}

async function checkAdmissionQuotas(
  ctx: MuseHubContext,
  userId: string,
  spec: MuseJobSpec,
  pending: number,
  price: bigint,
  admittingCredits: bigint,
): Promise<void> {
  const counts = await ctx.store.countRecent(userId, spec.kind)
  const [perHour, perDay] =
    spec.kind === 'video'
      ? [ctx.rate.videoPerHour, ctx.rate.videoPerDay]
      : [ctx.rate.imagePerHour, ctx.rate.imagePerDay]
  // `pending` = this user's earlier submissions of this kind still in flight (not yet counted).
  if (counts.hour + pending >= perHour || counts.day + pending >= perDay) {
    throw new MuseError(429, 'MUSE_RATE_LIMITED', `${spec.kind} rate limit reached`)
  }
  const siteCap = ctx.globalPerDay[spec.kind]
  if (siteCap !== undefined) {
    const site = await ctx.store.countSiteToday(spec.kind)
    const sitePending = [...ctx.reserved.entries()]
      .filter(([k]) => k.endsWith(`:${spec.kind}`))
      .reduce((sum, [, n]) => sum + n, 0)
    if (site + sitePending - 1 >= siteCap) {
      throw new MuseError(
        429,
        'MUSE_DAILY_CAP',
        `the site's daily ${spec.kind} limit is reached`,
        true,
      )
    }
  }
  if (ctx.billing && price > 0n) {
    // Room for this job plus every other open job of this account (none is charged yet). The
    // database holds the quote of every open job, including the other A/B slot's.
    const open = await ctx.store.openCredits(userId)
    await ctx.billing.ensureBalance(userId, price + open + admittingCredits)
  }
}

function buildNewHubJob(params: {
  id: string
  userId: string
  containerId: string | null
  spec: MuseJobSpec
  nonce: string
  durable: MuseDurableState | undefined
  leaseOwner: string
  leaseStart: number
  now: number
  price: bigint
}): HubJob {
  return {
    id: params.id,
    userId: params.userId,
    containerId: params.containerId,
    spec: { ...params.spec },
    state: 'queued',
    nonce: params.nonce,
    durable: params.durable,
    leaseOwner: params.leaseOwner,
    leaseUntil: params.leaseStart + MUSE_LEASE_MS,
    checkpoint: null,
    checkpointCount: 0,
    queuedAt: params.now,
    queuedMs: 0,
    dispatchedAt: 0,
    lastBeatAt: 0,
    deadlineAt: 0,
    dispatchCount: 0,
    retryCount: 0,
    retryAt: 0,
    retryTimer: null,
    credentialId: null,
    bridgeSessionId: null,
    bridgeVersion: null,
    price: params.price,
    settling: false,
    uploads: new Map(),
    uploadBusy: false,
    outcome: null,
    finishedAt: 0,
    waiters: new Set(),
    sources: null,
    claimResponseBytes: 0,
    via: 'hatch',
  }
}

async function admitHubJob(
  ctx: MuseHubContext,
  userId: string,
  containerId: string | null,
  spec: MuseJobSpec,
  pending: number,
  price: bigint,
  admittingCredits: bigint,
  fixedId?: string,
  origin?: { sessionId: string; agentId: string },
  routeBox = false,
): Promise<string> {
  await checkAdmissionQuotas(ctx, userId, spec, pending, price, admittingCredits)
  const id = fixedId ?? `mj_${randomUUID()}`
  const nonce = randomUUID()
  const durable: MuseDurableState | undefined = origin
    ? {
        ...origin,
        spec,
        nonce,
        background: false,
        backgroundFailures: 0,
        retryCount: 0,
        retryAt: 0,
        state: 'queued',
        expiresAt: 0,
      }
    : undefined
  const leaseStart = ctx.now()
  try {
    await ctx.store.insertJob({
      id,
      userId,
      containerId,
      kind: spec.kind,
      promptSha256: createHash('sha256').update(spec.prompt).digest(),
      promptPreview: spec.prompt.slice(0, 500),
      priceCredits: price,
      admissionLimits: durable ? { queue: ctx.queueMax, user: ctx.userInflightMax } : undefined,
      durable,
      leaseOwner: durable ? ctx.owner : undefined,
      params: {
        orientation: spec.orientation ?? null,
        aspect_ratio: spec.aspect_ratio ?? null,
        image_format: spec.image_format ?? null,
        source_count: spec.source_images?.length ?? 0,
        resumed: Boolean(spec.resume_snapshot_id),
      },
    })
  } catch (err) {
    // A concurrent submission of the same deterministic id (the other A/B slot, a retry) won the
    // insert: hand back that job instead of queuing a duplicate.
    if (fixedId && (err as { code?: string }).code === '23505') {
      if (await ctx.store.findJob(userId, fixedId)) return fixedId
      throw new MuseError(409, 'MUSE_JOB_ID_TAKEN', 'job id belongs to another account')
    }
    throw err
  }
  const job = buildNewHubJob({
    id,
    userId,
    containerId,
    spec,
    nonce,
    durable,
    leaseOwner: ctx.owner,
    leaseStart,
    now: ctx.now(),
    price,
  })
  ctx.jobs.set(id, job)
  if (routeBox) {
    job.via = 'box-exec'
    job.movedToBox = !canRouteToBoxExec(ctx.getVideoBackend(), spec)
    ctx.boxExecPending.push(job)
    ctx.checkpoint(job)
    ctx.log.info('muse_media_job_queued', {
      jobId: id,
      userId,
      kind: spec.kind,
      backend: 'box-exec',
    })
    if (durable) await job.checkpoint
    ctx.pumpBoxExec()
    return id
  }
  ctx.queue.push(job)
  ctx.log.info('muse_media_job_queued', { jobId: id, userId, kind: spec.kind })
  if (!ctx.bridgeOnline()) {
    ctx.requeue(
      job,
      'offline',
      fail('MUSE_BRIDGE_OFFLINE', 'the Muse bridge is not connected', true),
    )
  }
  if (durable) await job.checkpoint
  ctx.pump()
  return id
}

interface SubmitReservation {
  key: string
  pending: number
  price: bigint
  admittingCredits: bigint
  routeBox: boolean
  isNonDurable: boolean
}

function acquireSubmitReservation(
  ctx: MuseHubContext,
  userId: string,
  spec: MuseJobSpec,
  routeBox: boolean,
  isNonDurable: boolean,
): SubmitReservation {
  if (routeBox) {
    if (
      countBoxLoad(ctx.boxExecPending, ctx.boxExecInflight) + ctx.state.reservedBox >=
      ctx.queueMax
    ) {
      throw new MuseError(503, 'MUSE_BUSY', 'the Muse channel is busy; try again shortly', true)
    }
  } else if (ctx.queue.length + ctx.state.reservedTotal >= ctx.queueMax) {
    throw new MuseError(503, 'MUSE_BUSY', 'the Muse channel is busy; try again shortly', true)
  }
  const mine = countUserLoad(ctx, userId)
  if (mine.count >= ctx.userInflightMax) {
    throw new MuseError(
      429,
      'MUSE_USER_BUSY',
      `at most ${ctx.userInflightMax} Muse jobs per account can wait or run at once`,
      true,
    )
  }
  const price = ctx.billing?.price(spec.kind) ?? 0n
  const key = `${userId}:${spec.kind}`
  const pending = ctx.reserved.get(key) ?? 0
  if (routeBox) ctx.state.reservedBox += 1
  else ctx.state.reservedTotal += 1
  ctx.reserved.set(key, pending + 1)
  const own = ctx.reservedByUser.get(userId) ?? { count: 0, credits: 0n }
  ctx.reservedByUser.set(userId, { count: own.count + 1, credits: own.credits + price })
  if (isNonDurable) ctx.state.nonDurableSubmitting += 1
  return { key, pending, price, admittingCredits: own.credits, routeBox, isNonDurable }
}

function releaseSubmitReservation(
  ctx: MuseHubContext,
  userId: string,
  res: SubmitReservation,
): void {
  if (res.isNonDurable)
    ctx.state.nonDurableSubmitting = Math.max(0, ctx.state.nonDurableSubmitting - 1)
  if (res.routeBox) ctx.state.reservedBox -= 1
  else ctx.state.reservedTotal -= 1
  const left = (ctx.reserved.get(res.key) ?? 1) - 1
  if (left > 0) ctx.reserved.set(res.key, left)
  else ctx.reserved.delete(res.key)
  const cur = ctx.reservedByUser.get(userId)
  if (cur && cur.count > 1) {
    ctx.reservedByUser.set(userId, { count: cur.count - 1, credits: cur.credits - res.price })
  } else ctx.reservedByUser.delete(userId)
}

export async function submitHubJob(
  ctx: MuseHubContext,
  userId: string,
  containerId: string | null,
  spec: MuseJobSpec,
  opts: { jobId?: string; sessionKey?: string } = {},
): Promise<string> {
  // Idempotent submission (OCV5-591 A0): a caller-chosen deterministic id that already exists for
  // this user returns that job — never a second queue entry, never a second charge.
  if (opts.jobId !== undefined) {
    const existing = await resolveIdempotentSubmit(ctx, userId, opts.jobId)
    if (existing) return existing
  }
  if (!ctx.isAllowed(userId)) {
    throw new MuseError(
      403,
      'MUSE_NOT_ENABLED',
      'Muse media tools are not enabled for this account',
    )
  }
  const origin =
    ctx.durability && spec.kind === 'video' && opts.sessionKey !== undefined
      ? await ctx.durability.validateOrigin(userId, opts.sessionKey)
      : undefined
  if (!origin && defaultCutoverInFlightTracker.isFencing()) {
    throw new MuseError(
      503,
      'CUTOVER_FENCING_RETRY_LATER',
      'master cutover fencing active; retry later',
      true,
    )
  }
  checkLegacyInlineSources(ctx, spec)
  // OCV5-750: box-exec mode sends eligible videos to the Box relay; the fallback mode does so
  // only when no hatch bridge is connected at submit time.
  const backend = ctx.getVideoBackend()
  const routeBox =
    canRouteToBoxExec(backend, spec) ||
    (!ctx.bridgeOnline() && boxFallbackAvailable(ctx, backend, spec))
  // Reserve the queue slot, the per-account slot, the rate count and the credits synchronously,
  // before any await, so concurrent submissions cannot all pass the checks.
  const res = acquireSubmitReservation(ctx, userId, spec, routeBox, !origin)
  try {
    return await admitHubJob(
      ctx,
      userId,
      containerId,
      spec,
      res.pending,
      res.price,
      res.admittingCredits,
      opts.jobId,
      origin,
      routeBox,
    )
  } finally {
    releaseSubmitReservation(ctx, userId, res)
  }
}
