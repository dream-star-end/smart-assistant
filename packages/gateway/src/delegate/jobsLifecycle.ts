/**
 * State-machine transitions, lease fencing, cutover lifecycle, and long-poll wait
 * operations for DelegateJobStore.
 */
import { randomBytes } from 'node:crypto'
import {
  assertDelegateTransition,
  isDelegateTerminalState,
  type DelegateCallbackState,
  type DelegateCheckpointKind,
  type DelegateFailureClass,
  type DelegateJobState,
} from '@openclaude/protocol'
import {
  buildJobEntryFromSnapshot,
  cloneJobEntry,
  initTerminalCallback,
  isLegalCallbackTransition,
  isResumeInjectCallback,
  mintDelegateClaimToken,
  resolveDelegateWaitMs,
  snapshotOfJob,
  toDurableRecord,
  viewOfJob,
  type DelegateCreateMeta,
  type DelegateJobEntry,
  type DelegateJobHttpResult,
  type DelegateJobSnapshot,
  type DelegateJobStoreHost,
  type DelegateJobWaitView,
} from './jobsTypes.js'

function resolveIdempotencyKey(sm: boolean, meta?: DelegateCreateMeta): string | undefined {
  if (!sm || typeof meta?.idempotencyKey !== 'string') return undefined
  const trimmed = meta.idempotencyKey.trim()
  return trimmed || undefined
}

function buildInitialJobEntry(
  host: DelegateJobStoreHost,
  jobId: string,
  agentId: string,
  createdAt: number,
  queued: boolean,
  idempotencyKey: string | undefined,
  meta?: DelegateCreateMeta,
): DelegateJobEntry {
  const claimToken = meta?.claimToken ?? (queued ? undefined : mintDelegateClaimToken())
  const ownerInstanceId = queued ? undefined : (meta?.ownerInstanceId ?? host.bootId)
  return {
    id: jobId,
    agentId,
    createdAt,
    lastActivityAt: createdAt,
    expiresAt: null,
    sessionKey: meta?.sessionKey,
    parentSessionKey: meta?.parentSessionKey,
    traceId: meta?.traceId,
    parentTraceId: meta?.parentTraceId,
    result: null,
    waiters: [],
    state: queued ? 'queued' : 'running',
    generation: meta?.generation ?? 0,
    ownerInstanceId,
    ownerLeaseUntil: queued ? null : createdAt + host.leaseMs,
    claimToken,
    attemptNo: queued ? 0 : 1,
    fencingEpoch: queued ? 0 : 1,
    checkpointKind: 'none',
    callback: meta?.callback ?? 'none',
    callbackState: 'none',
    callbackEpoch: 0,
    idempotencyKey,
    kind: meta?.kind ?? 'delegate',
    parentEngine: meta?.parentEngine,
    callbackOriginSessionKey: meta?.callbackOriginSessionKey,
    callbackOriginUserId: meta?.callbackOriginUserId,
    notifyRetryAt: null,
    notifyAttempt: 0,
    notifyDeliveryToken: undefined,
    notifyClaimedUntil: null,
    terminalCommittedAt: null,
  }
}

export function createJobOp(
  host: DelegateJobStoreHost,
  agentId: string,
  meta?: DelegateCreateMeta,
): { jobId: string; reused?: boolean } | { error: 'capacity' } {
  host.sweep()
  const idempotencyKey = resolveIdempotencyKey(host.sm, meta)
  if (idempotencyKey) {
    const existingId = host.byIdempotency.get(idempotencyKey)
    if (existingId && host.jobs.has(existingId)) return { jobId: existingId, reused: true }
  }
  const jobId = `dlgjob-${host.now().toString(36)}-${randomBytes(6).toString('hex')}`
  const createdAt = host.now()
  const queued = host.sm && meta?.queued === true
  const entry = buildInitialJobEntry(host, jobId, agentId, createdAt, queued, idempotencyKey, meta)
  if (host.durable) {
    const outcome = host.durable.insertCreate(toDurableRecord(entry, host.now()), host.maxJobs)
    if ('error' in outcome) return { error: 'capacity' }
    if ('reused' in outcome) {
      host.ingestDurableRow(outcome.reused)
      return { jobId: outcome.reused.id, reused: true }
    }
  } else if (host.nonTerminalCount() >= host.maxJobs) {
    return { error: 'capacity' }
  }
  host.jobs.set(jobId, entry)
  if (idempotencyKey) host.byIdempotency.set(idempotencyKey, jobId)
  if (!queued && entry.claimToken) {
    host.attachRunner(jobId, entry.claimToken, entry.fencingEpoch)
  }
  return { jobId }
}

function applyCompleteCallbackState(
  draft: DelegateJobEntry,
  requested?: DelegateCallbackState,
): boolean {
  if (!requested) {
    initTerminalCallback(draft)
    return true
  }
  if (draft.callbackState === requested) return true
  if (!isLegalCallbackTransition(draft.callbackState, requested)) return false
  draft.callbackState = requested
  if (draft.callbackEpoch === 0) draft.callbackEpoch = 1
  return true
}

function applyCompleteSmFields(
  draft: DelegateJobEntry,
  result: DelegateJobHttpResult,
  opts?: { callbackState?: DelegateCallbackState },
): boolean {
  const next: DelegateJobState =
    result.httpStatus >= 200 && result.httpStatus < 300 ? 'completed' : 'failed'
  const gate = assertDelegateTransition(draft.state, next)
  if (!gate.ok && draft.state !== next) return false
  draft.state = next
  if (next === 'failed' && !draft.failureClass) {
    draft.failureClass = 'child_error'
    draft.failureDetail = String(result.body.error ?? 'delegate failed').slice(0, 512)
  }
  if (!applyCompleteCallbackState(draft, opts?.callbackState)) return false
  draft.ownerLeaseUntil = null
  if (draft.state === 'completed' && result.body && result.body.ok === false) {
    if (!draft.failureClass) draft.failureClass = 'child_error'
    const err = result.body.error
    if (typeof err === 'string' && err.trim() && !draft.failureDetail) {
      draft.failureDetail = err.slice(0, 512)
    }
  }
  return true
}

export function completeJobOp(
  host: DelegateJobStoreHost,
  jobId: string,
  result: DelegateJobHttpResult,
  fence?: { claimToken: string; fencingEpoch: number },
  opts?: { callbackState?: DelegateCallbackState },
): boolean {
  const job = host.refreshJob(jobId)
  if (!job || job.result) return false
  if (host.sm && job.claimToken) {
    if (!fence || job.claimToken !== fence.claimToken || job.fencingEpoch !== fence.fencingEpoch) {
      if (fence) host.detachRunner(jobId, fence.claimToken, fence.fencingEpoch)
      return false
    }
  }
  const draft = cloneJobEntry(job)
  if (host.sm || (job.kind === 'delegate' && job.callback === 'origin-inject')) {
    if (!applyCompleteSmFields(draft, result, opts)) return false
  }
  draft.result = result
  draft.expiresAt = host.now() + host.ttlMs
  draft.lastActivityAt = host.now()
  draft.terminalCommittedAt = draft.lastActivityAt
  return host.commit(job, draft, true)
}

function verifyFailFence(
  host: DelegateJobStoreHost,
  jobId: string,
  job: DelegateJobEntry,
  claimToken?: string,
  fencingEpoch?: number,
): boolean {
  if (!job.claimToken) return true
  const valid =
    Boolean(claimToken) &&
    claimToken === job.claimToken &&
    fencingEpoch !== undefined &&
    fencingEpoch === job.fencingEpoch
  if (!valid && claimToken && fencingEpoch !== undefined) {
    host.detachRunner(jobId, claimToken, fencingEpoch)
  }
  return valid
}

export function failJobOp(
  host: DelegateJobStoreHost,
  jobId: string,
  args: {
    failureClass: DelegateFailureClass
    detail: string
    httpStatus: number
    body?: Record<string, unknown>
    claimToken?: string
    fencingEpoch?: number
    nextState?: Extract<DelegateJobState, 'failed' | 'killed_by_cutover' | 'cancelled'>
  },
): boolean {
  const job = host.refreshJob(jobId)
  if (!job || isDelegateTerminalState(job.state)) return false
  if (!verifyFailFence(host, jobId, job, args.claimToken, args.fencingEpoch)) return false
  const next = args.nextState ?? 'failed'
  const gate = assertDelegateTransition(job.state, next)
  if (!gate.ok) return false
  const draft = cloneJobEntry(job)
  draft.state = next
  draft.failureClass = args.failureClass
  draft.failureDetail = args.detail.slice(0, 512)
  if (isResumeInjectCallback(draft.callback)) {
    draft.callbackState = 'pending'
    draft.callbackEpoch = 1
  } else if (draft.callback === 'none') {
    draft.callbackState = 'skipped_silent'
  }
  draft.ownerLeaseUntil = null
  draft.result = {
    httpStatus: args.httpStatus,
    body: {
      error: args.detail,
      failure_class: args.failureClass,
      ...(args.body ?? {}),
    },
  }
  draft.expiresAt = host.now() + host.ttlMs
  draft.lastActivityAt = host.now()
  draft.terminalCommittedAt = draft.lastActivityAt
  return host.commit(job, draft, true)
}

export function claimQueuedJobOp(
  host: DelegateJobStoreHost,
  jobId: string,
): { ok: true; claimToken: string; fencingEpoch: number } | { ok: false; reason?: 'cutover_frozen' } {
  host.purgeExpiredFreezeHolders()
  if (host.freezeHolders.size > 0) return { ok: false, reason: 'cutover_frozen' }
  const job = host.refreshJob(jobId)
  if (!job || job.state !== 'queued') return { ok: false }
  const gate = assertDelegateTransition('queued', 'running')
  if (!gate.ok) return { ok: false }
  const draft = cloneJobEntry(job)
  draft.state = 'running'
  draft.claimToken = mintDelegateClaimToken()
  draft.fencingEpoch += 1
  draft.attemptNo += 1
  draft.ownerInstanceId = host.bootId
  draft.ownerLeaseUntil = host.now() + host.leaseMs
  draft.checkpointKind = 'none'
  draft.lastActivityAt = host.now()
  if (!host.commit(job, draft, false)) return { ok: false }
  host.attachRunner(jobId, job.claimToken!, job.fencingEpoch)
  return { ok: true, claimToken: job.claimToken!, fencingEpoch: job.fencingEpoch }
}

export function touchJobActivityOp(
  host: DelegateJobStoreHost,
  jobId: string,
  fence?: { claimToken: string; fencingEpoch: number },
): boolean {
  const job = host.refreshJob(jobId)
  if (!job || isDelegateTerminalState(job.state)) return false
  if (job.claimToken) {
    if (!fence || job.claimToken !== fence.claimToken || job.fencingEpoch !== fence.fencingEpoch) {
      return false
    }
  }
  const now = host.now()
  const draft = cloneJobEntry(job)
  draft.lastActivityAt = now
  if (job.state === 'running' && job.ownerInstanceId === host.bootId) {
    draft.ownerLeaseUntil = now + host.leaseMs
  }
  return host.commit(job, draft, false)
}

export function bindJobTraceOp(
  host: DelegateJobStoreHost,
  jobId: string,
  trace: { traceId: string; parentTraceId?: string },
  fence: { claimToken: string; fencingEpoch: number },
): boolean {
  const job = host.refreshJob(jobId)
  if (!job || job.state !== 'running') return false
  if (job.claimToken !== fence.claimToken || job.fencingEpoch !== fence.fencingEpoch) return false
  if (job.traceId) return job.traceId === trace.traceId && job.parentTraceId === trace.parentTraceId
  const draft = cloneJobEntry(job)
  draft.traceId = trace.traceId
  // Parent was frozen at enqueue; never replace it with a later session turn.
  if (draft.parentTraceId !== trace.parentTraceId) return false
  return host.commit(job, draft, false)
}

export function casJobHeartbeatOp(
  host: DelegateJobStoreHost,
  jobId: string,
  claimToken: string,
  fencingEpoch: number,
): boolean {
  const job = host.refreshJob(jobId)
  if (!job) return false
  if (job.claimToken !== claimToken || job.fencingEpoch !== fencingEpoch) return false
  if (job.state !== 'running' && job.state !== 'paused_for_cutover') return false
  const draft = cloneJobEntry(job)
  draft.ownerLeaseUntil = host.now() + host.leaseMs
  draft.lastActivityAt = host.now()
  return host.commit(job, draft, false)
}

function isJobOwnerStale(job: DelegateJobEntry, bootId: string, now: number): boolean {
  if (!job.ownerInstanceId || job.ownerInstanceId !== bootId) return true
  return job.ownerLeaseUntil == null || job.ownerLeaseUntil < now
}

function applyAdoptTerminalFields(
  draft: DelegateJobEntry,
  nextState: DelegateJobState,
  now: number,
  ttlMs: number,
): void {
  draft.ownerLeaseUntil = null
  if (!draft.failureClass && nextState === 'killed_by_cutover') {
    draft.failureClass = 'cutover'
  }
  draft.failureDetail = draft.failureDetail ?? 'adopt-or-kill'
  draft.result = {
    httpStatus: 409,
    body: { error: draft.failureDetail, failure_class: draft.failureClass },
  }
  draft.expiresAt = now + ttlMs
  draft.terminalCommittedAt = now
  initTerminalCallback(draft)
}

export function adoptOrKillJobOp(
  host: DelegateJobStoreHost,
  jobId: string,
  expectedEpoch: number,
  nextState: DelegateJobState,
): DelegateJobSnapshot | undefined {
  const job = host.refreshJob(jobId)
  if (!job || !['queued', 'running', 'paused_for_cutover'].includes(job.state)) return undefined
  if (job.fencingEpoch !== expectedEpoch) return undefined
  if (nextState === 'queued' && job.state === 'queued') return snapshotOfJob(job)
  const now = host.now()
  const stale = isJobOwnerStale(job, host.bootId, now)
  if (!stale && job.ownerInstanceId === host.bootId && job.state === 'running') {
    return snapshotOfJob(job)
  }
  if (!stale) return undefined
  if (nextState !== job.state && !assertDelegateTransition(job.state, nextState).ok) {
    return undefined
  }
  const draft = cloneJobEntry(job)
  draft.ownerInstanceId = host.bootId
  draft.ownerLeaseUntil = now + host.leaseMs
  draft.claimToken = mintDelegateClaimToken()
  draft.attemptNo += 1
  draft.fencingEpoch += 1
  draft.state = nextState
  draft.lastActivityAt = now
  if (nextState !== 'paused_for_cutover') draft.checkpointKind = 'none'
  const terminal = isDelegateTerminalState(nextState)
  if (terminal) applyAdoptTerminalFields(draft, nextState, now, host.ttlMs)
  return host.commit(job, draft, terminal) ? snapshotOfJob(job) : undefined
}

export function decideAdoptNextStateOp(
  host: DelegateJobStoreHost,
  job: DelegateJobSnapshot,
  opts?: { resumeQuiesced?: boolean },
): DelegateJobState {
  if (job.state === 'queued') return 'queued'
  if (job.state === 'paused_for_cutover') {
    return opts?.resumeQuiesced === true && job.checkpointKind === 'runner_quiesced'
      ? 'paused_for_cutover'
      : 'killed_by_cutover'
  }
  if (job.state === 'running') {
    const now = host.now()
    const selfLive =
      job.ownerInstanceId === host.bootId &&
      job.ownerLeaseUntil != null &&
      job.ownerLeaseUntil >= now
    if (selfLive) return 'running'
    return job.checkpointKind === 'runner_quiesced' ? 'paused_for_cutover' : 'killed_by_cutover'
  }
  return job.state
}

export function pauseJobForCutoverOp(
  host: DelegateJobStoreHost,
  jobId: string,
  args: {
    claimToken: string
    fencingEpoch: number
    generation: number
    checkpointKind: DelegateCheckpointKind
  },
): DelegateJobSnapshot | undefined {
  const job = host.refreshJob(jobId)
  if (!job || job.state !== 'running') return undefined
  if (job.claimToken !== args.claimToken || job.fencingEpoch !== args.fencingEpoch) return undefined
  if (!assertDelegateTransition('running', 'paused_for_cutover').ok) return undefined
  const now = host.now()
  const draft = cloneJobEntry(job)
  draft.state = 'paused_for_cutover'
  draft.checkpointKind = args.checkpointKind
  draft.generation = args.generation
  draft.claimToken = mintDelegateClaimToken()
  draft.fencingEpoch += 1
  draft.ownerInstanceId = host.bootId
  draft.ownerLeaseUntil = now + host.leaseMs
  draft.lastActivityAt = now
  if (!host.commit(job, draft, false)) return undefined
  host.runners.delete(jobId)
  return snapshotOfJob(job)
}

export function killOwnedPausedJobOp(
  host: DelegateJobStoreHost,
  jobId: string,
): DelegateJobSnapshot | undefined {
  const job = host.refreshJob(jobId)
  if (!job || job.state !== 'paused_for_cutover') return undefined
  if (job.ownerInstanceId && job.ownerInstanceId !== host.bootId) return undefined
  if (!assertDelegateTransition('paused_for_cutover', 'killed_by_cutover').ok) return undefined
  const now = host.now()
  const draft = cloneJobEntry(job)
  draft.state = 'killed_by_cutover'
  draft.failureClass = draft.failureClass ?? 'cutover'
  draft.failureDetail = draft.failureDetail ?? 'cutover-cancelled'
  draft.ownerLeaseUntil = null
  draft.result = {
    httpStatus: 409,
    body: { error: draft.failureDetail, failure_class: draft.failureClass },
  }
  draft.expiresAt = now + host.ttlMs
  draft.terminalCommittedAt = now
  draft.lastActivityAt = now
  initTerminalCallback(draft)
  if (!host.commit(job, draft, true)) return undefined
  host.runners.delete(jobId)
  return snapshotOfJob(job)
}

export function claimPausedJobOp(
  host: DelegateJobStoreHost,
  jobId: string,
): { ok: true; claimToken: string; fencingEpoch: number } | { ok: false } {
  const job = host.refreshJob(jobId)
  if (!job || job.state !== 'paused_for_cutover') return { ok: false }
  if (job.checkpointKind !== 'runner_quiesced') return { ok: false }
  if (!assertDelegateTransition('paused_for_cutover', 'running').ok) return { ok: false }
  const now = host.now()
  const draft = cloneJobEntry(job)
  draft.state = 'running'
  draft.checkpointKind = 'none'
  draft.claimToken = mintDelegateClaimToken()
  draft.fencingEpoch += 1
  draft.attemptNo += 1
  draft.ownerInstanceId = host.bootId
  draft.ownerLeaseUntil = now + host.leaseMs
  draft.lastActivityAt = now
  if (!host.commit(job, draft, false)) return { ok: false }
  host.attachRunner(jobId, job.claimToken!, job.fencingEpoch)
  return { ok: true, claimToken: job.claimToken!, fencingEpoch: job.fencingEpoch }
}

export async function waitForJobOp(
  host: DelegateJobStoreHost,
  jobId: string,
  waitMs: number,
): Promise<DelegateJobWaitView> {
  host.sweep()
  const job = host.refreshJob(jobId)
  if (!job) {
    return host.sm
      ? { status: 'expired', jobId, failure_class: 'unknown_job' }
      : { status: 'expired', jobId }
  }
  if (job.result) return viewOfJob(job, host.sm)
  const capped = resolveDelegateWaitMs(waitMs)
  return new Promise<DelegateJobWaitView>((resolve, reject) => {
    let settled = false
    const ac = new AbortController()
    const occupy = (): boolean => {
      if (settled) return false
      settled = true
      const idx = job.waiters.indexOf(finish)
      if (idx >= 0) job.waiters.splice(idx, 1)
      ac.abort()
      return true
    }
    const finish = (view: DelegateJobWaitView) => {
      if (!occupy()) return
      resolve(view)
    }
    const fail = (err: unknown) => {
      if (!occupy()) return
      reject(err)
    }
    job.waiters.push(finish)
    if (job.result) {
      finish(viewOfJob(job, host.sm))
      return
    }
    let sleepPromise: Promise<void>
    try {
      sleepPromise = host.sleep(capped, ac.signal)
    } catch (err) {
      fail(err)
      return
    }
    void sleepPromise.then(
      () => {
        if (settled) return
        try {
          finish(host.get(jobId))
        } catch (err) {
          fail(err)
        }
      },
      (err) => {
        if (settled) return
        fail(err)
      },
    )
  })
}

export function dropUnclaimedJobOp(host: DelegateJobStoreHost, jobId: string): boolean {
  const job = host.refreshJob(jobId)
  if (!job || job.state !== 'queued' || job.result || job.claimToken) return false
  const snap = snapshotOfJob(job)
  if (!host.persistDelete(job)) return false
  const waiters = job.waiters.splice(0)
  for (const w of waiters) {
    w({ status: 'expired', jobId, ...(host.sm ? { failure_class: 'capacity_queue_full' as const } : {}) })
  }
  if (job.idempotencyKey) host.byIdempotency.delete(job.idempotencyKey)
  host.jobs.delete(jobId)
  try {
    host.onDrop?.(snap)
  } catch (err) {
    // projection must not revert an authoritative drop
    void err
  }
  return true
}

export function settleCapacityRejectOp(
  host: DelegateJobStoreHost,
  jobId: string,
  args: {
    failureClass: DelegateFailureClass
    detail: string
    httpStatus: number
    drop: boolean
    nextState?: Extract<DelegateJobState, 'failed' | 'killed_by_cutover' | 'cancelled'>
  },
): 'dropped' | 'failed' | 'claimed' | 'missing' {
  const job = host.refreshJob(jobId)
  if (!job) return 'missing'
  if (isDelegateTerminalState(job.state) || job.result) return 'missing'
  if (job.state !== 'queued' || job.claimToken) return 'claimed'
  if (args.drop) return host.dropIfUnclaimed(jobId) ? 'dropped' : 'claimed'
  return host.fail(jobId, {
    failureClass: args.failureClass,
    detail: args.detail,
    httpStatus: args.httpStatus,
    nextState: args.nextState,
  })
    ? 'failed'
    : 'claimed'
}

export function restoreJobSnapshotOp(
  host: DelegateJobStoreHost,
  snap: DelegateJobSnapshot,
  agentId = 'restored',
): void {
  if (host.jobs.has(snap.id)) return
  host.jobs.set(snap.id, buildJobEntryFromSnapshot(snap, agentId, host.now()))
  if (snap.idempotencyKey) host.byIdempotency.set(snap.idempotencyKey, snap.id)
}
