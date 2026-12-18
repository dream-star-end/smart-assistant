// Muse media bridge — leased durable video and in-process image job hub (OCV5-561, multi-slot and billing OCV5-574).
//
// One master process owns the hub. The personal edition runs one bridge slot (one job at a time)
// with a short FIFO queue; commercial configures up to `concurrency` jobs at once, per-account
// caps, a longer queue and per-job credits (see MuseBridgeHubOptions).
//
// Job states (memory): queued → dispatched → running → done.
//   - `dispatched` means "handed to a poll response, not yet acked". Durable videos journal it;
//     the audit status stays `queued` until the ack, then becomes `running`.
//   - The ack is an execution barrier: the bridge only starts media-generation after the
//     master answered 200 to the ack for this exact nonce. A dispatched job without an ack
//     within ACK_TIMEOUT_MS is requeued with a fresh nonce, so a late ack for the old nonce
//     gets 410 and the bridge drops it. At most one generation runs for a given nonce.
//   - A running job goes back on the queue (same id, new nonce, no charge) when the bridge
//     says hello again, posts MUSE_BRIDGE_LOST, or stays silent for HEARTBEAT_LOST_MS.
//     The previous generation stops on 410. Transient failures share a budget of three retries,
//     each delayed 40 seconds; offline dispatch consumes the same budget.
//   - Credits are charged only for a job that succeeded, in the same transaction that records the
//     success (MuseBilling.settle). Anything else — failure, cancel, timeout, lost bridge, restart —
//     charges nothing.

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { type Logger, rootLogger } from '../logging/logger.js'
import type { MuseBilling } from './billing.js'
import type { BoxCliExecFn, MuseVideoBackend } from './boxExecVideo.js'
import type { MuseDurability, MuseFence } from './durable.js'
import { submitHubJob } from './hubAdmission.js'
import { pumpBoxExecQueue } from './hubBoxExec.js'
import {
  buildStoredJobView,
  cancelUserSessionJob,
  checkpointDurableJob,
  listUserSessionJobs,
  runDurableTick,
  settleJobSuccess,
} from './hubDurability.js'
import { cleanOrphanJobDirs, resolveOwnerFile, writeJobChunk } from './hubFiles.js'
import {
  finishHubJob,
  forgetHubJob,
  handleBridgeResult,
  pumpHatchWaiters,
  requeueHatchJob,
  runDurableHeartbeat,
  takeNextHatchJob,
  tickHatchHub,
} from './hubHatch.js'
import {
  type HubJob,
  type MuseBridgeHubOptions,
  type MuseFileView,
  type MuseHubContext,
  type MuseHubMutableState,
  type MuseJobView,
  type MuseRateLimits,
  type MuseSessionJobView,
  type MuseSource,
  type MuseWireJob,
  type Outcome,
  type PollWaiter,
  type Session,
  type SessionCheck,
  buildJobView,
  buildWireJob,
  decodeJobSources,
  deterministicMuseJobId,
  fail,
} from './hubTypes.js'
import {
  ACK_TIMEOUT_MS,
  BRIDGE_ONLINE_MS,
  JOB_DEADLINE_MS,
  MUSE_RETRY_INTERVAL_MS,
  MUSE_RETRY_MAX,
  type MuseAllowlist,
  MuseError,
  type MuseJobSpec,
  type MuseKind,
  type MuseSourceRef,
  QUEUE_MAX,
  QUEUE_WAIT_MS,
  SOURCE_UPLOAD_EXTRA_MS,
} from './protocol.js'
import type { MuseJobStatus, MuseStore } from './store.js'

export { deterministicMuseJobId }
export type {
  MuseBridgeHubOptions,
  MuseFileView,
  MuseJobView,
  MuseRateLimits,
  MuseSessionJobView,
  MuseSource,
  MuseWireJob,
  SessionCheck,
}

function assertValidRetryPolicy(retryMax: number, retryIntervalMs: number): void {
  if (
    !Number.isSafeInteger(retryMax) ||
    retryMax < 0 ||
    retryMax > 100 ||
    !Number.isSafeInteger(retryIntervalMs) ||
    retryIntervalMs < 1 ||
    retryIntervalMs > 3_600_000
  ) {
    throw new Error('invalid Muse retry policy')
  }
}

export class MuseBridgeHub {
  private readonly durability: MuseDurability | undefined
  private readonly owner = randomUUID()
  private readonly store: MuseStore
  private readonly root: string
  private readonly allowed: MuseAllowlist
  private readonly rate: MuseRateLimits
  private readonly cliTimeoutSec: Readonly<Record<MuseKind, number>>
  private readonly concurrency: number
  private readonly queueMax: number
  private readonly queueWaitMs: Readonly<Record<MuseKind, number>>
  private readonly userInflightMax: number
  private readonly userRunningMax: number
  private readonly globalPerDay: Readonly<Partial<Record<MuseKind, number>>>
  private readonly billing: MuseBilling | undefined
  private readonly orphanGraceMs: number
  private readonly retryMax: number
  private readonly retryIntervalMs: number
  private readonly now: () => number
  private readonly log: Logger
  private readonly multiBridge: boolean
  private readonly perBridgeConcurrency: number
  private readonly sessions = new Map<string, Session>()
  private readonly superseded: string[] = []
  private readonly waiters: PollWaiter[] = []
  /** Dispatched and running jobs (at most `concurrency`). */
  private readonly active = new Map<string, HubJob>()
  private readonly queue: HubJob[] = []
  private readonly jobs = new Map<string, HubJob>()
  private timer: NodeJS.Timeout | null = null
  /** The audit-row write of each finished job, so stop() can wait for them. */
  private readonly persisted = new Map<string, Promise<void>>()
  /** Submissions between their checks and their enqueue (they await the DB). */
  private readonly reserved = new Map<string, number>()
  private readonly reservedByUser = new Map<string, { count: number; credits: bigint }>()
  private readonly fallbackHatch: boolean
  private readonly configuredBackend: MuseVideoBackend
  private readonly boxExecRunner?: () => Promise<BoxCliExecFn>
  private readonly boxExecPollMs: number
  private readonly boxExecRetrySleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly boxExecPending: HubJob[] = []
  private readonly boxExecInflight = new Set<HubJob>()
  private readonly state: MuseHubMutableState = {
    stopped: false,
    pumping: false,
    lastOrphanSweep: 0,
    durableTickRunning: false,
    deliveryTick: null,
    lastDurableTick: 0,
    reservedTotal: 0,
    reservedBox: 0,
    nonDurableSubmitting: 0,
  }
  private readonly ctx: MuseHubContext

  constructor(opts: MuseBridgeHubOptions) {
    this.durability = opts.durability
    this.store = opts.store
    this.root = opts.stateRoot
    this.allowed = opts.allowedUids
    this.rate = opts.rate
    this.cliTimeoutSec = opts.cliTimeoutSec
    this.concurrency = Math.max(1, Math.floor(opts.concurrency ?? 1))
    this.multiBridge = opts.multiBridge ?? false
    this.perBridgeConcurrency = Math.max(
      1,
      Math.min(this.concurrency, Math.floor(opts.perBridgeConcurrency ?? this.concurrency)),
    )
    this.queueMax = Math.max(1, Math.floor(opts.queueMax ?? QUEUE_MAX))
    this.queueWaitMs = opts.queueWaitMs ?? { image: QUEUE_WAIT_MS, video: QUEUE_WAIT_MS }
    this.userInflightMax = opts.userInflightMax ?? Number.POSITIVE_INFINITY
    this.userRunningMax = opts.userRunningMax ?? Number.POSITIVE_INFINITY
    this.globalPerDay = opts.globalPerDay ?? {}
    this.billing = opts.billing
    this.retryMax = opts.retryMax ?? MUSE_RETRY_MAX
    this.retryIntervalMs = opts.retryIntervalMs ?? MUSE_RETRY_INTERVAL_MS
    assertValidRetryPolicy(this.retryMax, this.retryIntervalMs)
    // Another A/B slot must not sweep this process's legitimate retry window.
    this.orphanGraceMs = opts.orphanGraceMs
      ? Math.max(opts.orphanGraceMs, this.maxJobLifetimeMs() + 60_000)
      : 0
    this.now = opts.now ?? Date.now
    this.log = (opts.logger ?? rootLogger).child({ subsys: 'museBridge' })
    this.configuredBackend = opts.videoBackend ?? 'hatch'
    this.fallbackHatch = opts.fallbackHatch === true
    this.boxExecRunner = opts.boxExecRunner
    this.boxExecPollMs = opts.boxExecPollMs ?? 5_000
    this.boxExecRetrySleep = opts.boxExecRetrySleep
    this.ctx = this.createContext()
  }

  private createContext(): MuseHubContext {
    return {
      durability: this.durability,
      owner: this.owner,
      store: this.store,
      root: this.root,
      rate: this.rate,
      cliTimeoutSec: this.cliTimeoutSec,
      concurrency: this.concurrency,
      perBridgeConcurrency: this.perBridgeConcurrency,
      orphanGraceMs: this.orphanGraceMs,
      retryIntervalMs: this.retryIntervalMs,
      queueMax: this.queueMax,
      queueWaitMs: this.queueWaitMs,
      userInflightMax: this.userInflightMax,
      userRunningMax: this.userRunningMax,
      globalPerDay: this.globalPerDay,
      billing: this.billing,
      retryMax: this.retryMax,
      now: this.now,
      log: this.log,
      multiBridge: this.multiBridge,
      fallbackHatch: this.fallbackHatch,
      boxExecRunner: this.boxExecRunner,
      boxExecPollMs: this.boxExecPollMs,
      boxExecRetrySleep: this.boxExecRetrySleep,
      state: this.state,
      sessions: this.sessions,
      waiters: this.waiters,
      active: this.active,
      queue: this.queue,
      jobs: this.jobs,
      persisted: this.persisted,
      reserved: this.reserved,
      reservedByUser: this.reservedByUser,
      boxExecPending: this.boxExecPending,
      boxExecInflight: this.boxExecInflight,
      isAllowed: (userId) => this.isAllowed(userId),
      bridgeOnline: () => this.bridgeOnline(),
      sessionOnline: (session) => this.sessionOnline(session),
      getVideoBackend: () => this.getVideoBackend(),
      fence: (job) => this.fence(job),
      viewOf: (job) => this.viewOf(job),
      wake: (job) => this.wake(job),
      wakeQueued: () => this.wakeQueued(),
      pump: () => this.pump(),
      pumpBoxExec: () => this.pumpBoxExec(),
      checkpoint: (job) => this.checkpoint(job),
      finish: (job, outcome, force) => this.finish(job, outcome, force),
      requeue: (job, reason, outcome) => this.requeue(job, reason, outcome),
      forget: (job) => this.forget(job),
      cancel: (userId, jobId) => this.cancel(userId, jobId),
      requireActive: (jobId, nonce) => this.requireActive(jobId, nonce),
      requireRunning: (jobId, nonce) => this.requireRunning(jobId, nonce),
      removeWaiter: (w) => this.removeWaiter(w),
      dropWaiter: (w) => this.dropWaiter(w),
      sweepOrphans: () => this.sweepOrphans(),
      durableTick: () => this.durableTick(),
      settleSuccess: (job, files, snapshot, artifactIds) =>
        settleJobSuccess(this.ctx, job, files, snapshot, artifactIds),
    }
  }

  /** Runtime file `$stateRoot/video-backend` overrides the env default without a restart. */
  getVideoBackend(): MuseVideoBackend {
    try {
      const raw = readFileSync(join(this.root, 'video-backend'), 'utf8').trim()
      if (raw === 'hatch' || raw === 'box-exec' || raw === 'hatch-with-box-fallback') return raw
    } catch {
      // file absent or unreadable → configured default
    }
    return this.configuredBackend
  }

  /** Longest a job of this process can stay open: queue wait + deadline (with source upload) + acks. */
  maxJobLifetimeMs(): number {
    const kinds: MuseKind[] = ['image', 'video']
    return Math.max(
      ...kinds.map(
        (k) =>
          this.queueWaitMs[k] +
          (this.retryMax + 1) * (JOB_DEADLINE_MS[k] + SOURCE_UPLOAD_EXTRA_MS + ACK_TIMEOUT_MS) +
          this.retryMax * this.retryIntervalMs,
      ),
    )
  }

  async start(): Promise<void> {
    await cleanOrphanJobDirs(this.root, this.orphanGraceMs, this.durability)
    await this.sweepOrphans()
    await this.durableTick()
    this.timer = setInterval(() => this.tick(), 1000)
    this.timer.unref()
  }

  /** Graceful stop: jobs still open in this process can never finish, so close them now. */
  async stop(): Promise<void> {
    this.state.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.clearWaiters()
    const open = [...this.jobs.values()].filter((j) => j.state !== 'done')
    for (const job of open) {
      if (job.durable) {
        if (job.retryTimer) clearTimeout(job.retryTimer)
        if (job.checkpoint) await job.checkpoint.catch(() => undefined)
        this.forget(job)
        continue
      }
      this.finish(job, fail('MUSE_MASTER_RESTARTED', 'the master restarted during the job', true))
    }
    await Promise.allSettled(open.map((job) => this.persisted.get(job.id)))
    await this.state.deliveryTick
  }

  isAllowed(userId: string): boolean {
    return this.allowed === 'all' || this.allowed.has(userId)
  }

  durableVideoEnabled(): boolean {
    return Boolean(this.durability)
  }

  retryPolicy(): { max: number; interval_ms: number } {
    return { max: this.retryMax, interval_ms: this.retryIntervalMs }
  }

  bridgeOnline(): boolean {
    return [...this.sessions.values()].some((s) => this.sessionOnline(s))
  }

  bridgeConcurrency(): number {
    return this.perBridgeConcurrency
  }

  activeNonDurableJobCount(): number {
    let n = this.state.nonDurableSubmitting
    for (const j of this.jobs.values()) {
      if (!j.durable && (j.state !== 'done' || this.persisted.has(j.id))) n += 1
    }
    return n
  }

  private sessionOnline(session: Session): boolean {
    return this.now() - session.lastSeen <= BRIDGE_ONLINE_MS
  }

  // ── bridge side ──────────────────────────────────────────────────────────

  hello(credentialId: string, version: string | null): string {
    const replaced = [...this.sessions.values()].filter(
      (s) => !this.multiBridge || s.credentialId === credentialId,
    )
    for (const old of replaced) {
      this.sessions.delete(old.id)
      this.superseded.push(old.id)
      if (this.superseded.length > 32) this.superseded.shift()
      for (const w of [...this.waiters]) if (w.sessionId === old.id) this.dropWaiter(w)
      for (const job of [...this.active.values()]) {
        if (job.bridgeSessionId === old.id) this.requeue(job, 'reconnect')
      }
    }
    const session = { id: randomUUID(), credentialId, version, lastSeen: this.now() }
    this.sessions.set(session.id, session)
    void this.durableTick()
    this.pump()
    this.log.info('muse_bridge_hello', { credentialId, version })
    return session.id
  }

  checkSession(sessionId: string | undefined, credentialId?: string): SessionCheck {
    const session = sessionId ? this.sessions.get(sessionId) : undefined
    if (session && (credentialId === undefined || session.credentialId === credentialId)) {
      session.lastSeen = this.now()
      return 'ok'
    }
    if (sessionId && this.superseded.includes(sessionId)) return 'superseded'
    return 'unknown'
  }

  /** HTTP boundary: even another authenticated bridge cannot operate this attempt. */
  requireAssignment(jobId: string, nonce: string, sessionId: string): void {
    if (this.requireActive(jobId, nonce).bridgeSessionId !== sessionId) {
      throw new MuseError(410, 'JOB_GONE', 'job belongs to another bridge session')
    }
  }

  /**
   * Long-poll for the next job. Resolves null on timeout or when `signal` aborts (the poll's
   * client went away before a response was written). The bridge keeps one poll per free slot.
   */
  poll(sessionId: string, holdMs: number, signal?: AbortSignal): Promise<MuseWireJob | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return Promise.resolve(null)
    session.lastSeen = this.now()
    const ready = takeNextHatchJob(this.ctx, session)
    if (ready) return this.wireAfterCheckpoint(ready)
    if (signal?.aborted) return Promise.resolve(null)
    // More polls than slots means stale ones from a restarted bridge thread: drop the oldest.
    const ownWaiters = this.waiters.filter((w) => w.sessionId === sessionId)
    while (ownWaiters.length >= this.perBridgeConcurrency) this.dropWaiter(ownWaiters.shift()!)
    return new Promise((resolve) => {
      const waiter: PollWaiter = {
        sessionId,
        timer: setTimeout(() => {
          this.removeWaiter(waiter)
          resolve(null)
        }, holdMs),
        resolve: (job) => {
          if (job) void this.wireAfterCheckpoint(job).then(resolve)
          else resolve(null)
        },
      }
      waiter.timer.unref()
      this.waiters.push(waiter)
      signal?.addEventListener('abort', () => this.dropWaiter(waiter), { once: true })
    })
  }

  /** A dispatched job could not be written to its poll response: it was never seen. */
  undeliverable(jobId: string, nonce: string): void {
    const job = this.jobs.get(jobId)
    if (
      job &&
      job.nonce === nonce &&
      this.active.get(jobId) === job &&
      job.state === 'dispatched'
    ) {
      this.requeue(job)
    }
  }

  /**
   * One source image of an acked job, for a bridge >= 0.5 (GET /jobs/:id/sources/:n). Counts as a
   * sign of life, like a heartbeat. Throws 410 when the job/nonce is stale or not acked yet.
   */
  source(jobId: string, nonce: string, n: number): MuseSource {
    const job = this.requireRunning(jobId, nonce)
    const all = decodeJobSources(job)
    const src = Number.isInteger(n) && n >= 0 ? all[n] : undefined
    if (!src) throw new MuseError(404, 'NOT_FOUND', 'no such source image')
    job.lastBeatAt = this.now()
    return src
  }

  /** Ack (first heartbeat) and keep-alive. Throws 410 when the job/nonce is stale. */
  heartbeat(jobId: string, nonce: string): { cancel: boolean } | Promise<{ cancel: boolean }> {
    const job = this.requireActive(jobId, nonce)
    if (job.durable) return runDurableHeartbeat(this.ctx, job)
    const now = this.now()
    if (job.state === 'dispatched') {
      job.state = 'running'
      job.hatchAcked = true
      if (job.credentialId) {
        this.store.markRunning(job.id, job.credentialId).catch((err) => {
          this.log.warn('muse_mark_running_failed', { jobId: job.id, err: (err as Error).message })
        })
      }
      this.log.info('muse_media_job_started', { jobId: job.id, kind: job.spec.kind })
      this.wake(job)
    }
    job.lastBeatAt = now
    return { cancel: false }
  }

  /** Source bytes are available only after the ack barrier, for this dispatch nonce. */
  sourceFor(jobId: string, nonce: string, n: number): { data: Buffer; ref: MuseSourceRef } {
    const source = this.source(jobId, nonce, n)
    return {
      data: source.data,
      ref: { n, bytes: source.data.length, sha256: source.sha256, mime: source.mime },
    }
  }

  async putChunk(
    jobId: string,
    nonce: string,
    idx: number,
    n: number,
    data: Buffer,
    sha256: string,
  ): Promise<void> {
    const job = this.requireRunning(jobId, nonce)
    await writeJobChunk({
      root: this.root,
      job,
      jobId,
      nonce,
      idx,
      n,
      data,
      sha256,
      now: this.now,
      requireRunning: (id, non) => this.requireRunning(id, non),
      finish: (j, outcome) => this.finish(j, outcome),
    })
  }

  result(jobId: string, nonce: string, body: Record<string, unknown>): Promise<void> {
    return handleBridgeResult(this.ctx, jobId, nonce, body)
  }

  // ── container side ───────────────────────────────────────────────────────

  submit(
    userId: string,
    containerId: string | null,
    spec: MuseJobSpec,
    opts: { jobId?: string; sessionKey?: string } = {},
  ): Promise<string> {
    return submitHubJob(this.ctx, userId, containerId, spec, opts)
  }

  /** Status for the owner; waits up to waitMs for the job to change (dispatched, running, a new
   * queue position, done). Null = not found. */
  async view(userId: string, jobId: string, waitMs: number): Promise<MuseJobView | null> {
    const job = this.jobs.get(jobId)
    if (!job || job.userId !== userId) {
      const rec = await this.store.findJob(userId, jobId)
      return rec ? buildStoredJobView(this.root, rec) : null
    }
    if (job.state !== 'done' && waitMs > 0) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          job.waiters.delete(done)
          resolve()
        }
        const timer = setTimeout(done, waitMs)
        timer.unref()
        job.waiters.add(done)
      })
    }
    if (job.durable) {
      await job.checkpoint
      await this.persisted.get(job.id)
    }
    return this.viewOf(job)
  }

  cancel(userId: string, jobId: string): MuseJobView | null {
    const job = this.jobs.get(jobId)
    if (!job || job.userId !== userId) return null
    if (job.state !== 'done') {
      if (!job.settling) job.abort?.abort()
      this.finish(job, {
        ok: false,
        status: 'cancelled',
        code: 'MUSE_CANCELLED',
        message: 'cancelled by the caller',
        retryable: false,
        upstreamCode: null,
      })
    }
    return this.viewOf(job)
  }

  /** Session-scoped Muse jobs: PG durable rows merged with live hub queue position & state (OCV5-844). */
  listSessionJobs(userId: string, sessionId: string): Promise<MuseSessionJobView[]> {
    return listUserSessionJobs(this.ctx, userId, sessionId)
  }

  /** Session-scoped Muse cancel (OCV5-844). */
  cancelSessionJob(
    userId: string,
    sessionId: string,
    jobId: string,
  ): Promise<{ ok: true; cancelled: boolean; status: MuseJobStatus } | null> {
    return cancelUserSessionJob(this.ctx, userId, sessionId, jobId)
  }

  /** Path of a finished file, for the owner only. */
  fileFor(
    userId: string,
    jobId: string,
    idx: number,
  ): Promise<{ path: string; file: MuseFileView } | null> {
    return resolveOwnerFile(this.root, this.jobs, this.store, userId, jobId, idx)
  }

  // ── internals ────────────────────────────────────────────────────────────

  tick(): void {
    tickHatchHub(this.ctx)
  }

  /** Renewal and expired-owner recovery share the durable journal, never a live waiter. */
  durableTick(): Promise<void> {
    return runDurableTick(this.ctx)
  }

  /** Close rows no live process will finish. With a grace (A/B slots share the database), only
   * rows older than any job of a live process can be, and never this process's own jobs. */
  private async sweepOrphans(): Promise<void> {
    this.state.lastOrphanSweep = this.now()
    try {
      const own = [...this.jobs.values()].filter((j) => j.state !== 'done').map((j) => j.id)
      const n = await this.store.failOrphans(this.orphanGraceMs, own)
      if (n > 0) this.log.warn('muse_jobs_orphaned', { count: n })
    } catch (err) {
      this.log.error('muse_fail_orphans_failed', { err: (err as Error).message })
    }
  }

  private pumpBoxExec(): void {
    pumpBoxExecQueue(this.ctx)
  }

  /** Answer the owner's pending status request: the job changed. */
  private wake(job: HubJob): void {
    for (const w of [...job.waiters]) w()
  }

  /** Every queued job's position may have moved. */
  private wakeQueued(): void {
    for (const job of this.queue) this.wake(job)
  }

  private pump(): void {
    pumpHatchWaiters(this.ctx)
  }

  private requeue(job: HubJob, reason?: string, outcome?: Outcome): void {
    requeueHatchJob(this.ctx, job, reason, outcome)
  }

  private removeWaiter(w: PollWaiter): boolean {
    const i = this.waiters.indexOf(w)
    if (i < 0) return false
    this.waiters.splice(i, 1)
    clearTimeout(w.timer)
    return true
  }

  private dropWaiter(w: PollWaiter): void {
    if (this.removeWaiter(w)) w.resolve(null)
  }

  private clearWaiters(): void {
    for (const w of [...this.waiters]) this.dropWaiter(w)
  }

  private requireActive(jobId: string, nonce: string): HubJob {
    const job = this.jobs.get(jobId)
    if (
      !job ||
      this.active.get(jobId) !== job ||
      job.state === 'done' ||
      (job.durable && (this.state.stopped || this.now() >= job.leaseUntil)) ||
      !nonce ||
      job.nonce !== nonce
    ) {
      throw new MuseError(410, 'JOB_GONE', 'unknown, finished or reassigned job')
    }
    return job
  }

  private requireRunning(jobId: string, nonce: string): HubJob {
    const job = this.requireActive(jobId, nonce)
    if (job.state !== 'running') throw new MuseError(410, 'JOB_GONE', 'job was not acknowledged')
    return job
  }

  private finish(job: HubJob, outcome: Outcome, force = false): void {
    finishHubJob(this.ctx, job, outcome, force)
  }

  private fence(job: HubJob): MuseFence | undefined {
    return job.durable ? { owner: job.leaseOwner, nonce: job.nonce } : undefined
  }

  private checkpoint(job: HubJob): void {
    checkpointDurableJob(this.ctx, job)
  }

  private async wireAfterCheckpoint(job: HubJob): Promise<MuseWireJob | null> {
    const nonce = job.nonce
    try {
      await job.checkpoint
      this.requireActive(job.id, nonce)
      return buildWireJob(job, this.cliTimeoutSec)
    } catch {
      return null
    }
  }

  private forget(job: HubJob): void {
    forgetHubJob(this.ctx, job)
  }

  private viewOf(job: HubJob): MuseJobView {
    return buildJobView(job, this.queue, this.boxExecPending)
  }
}
