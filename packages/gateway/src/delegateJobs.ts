/**
 * In-memory delegate job handles + long-poll wait.
 *
 * Thin facade over `packages/gateway/src/delegate/{jobsTypes,jobsLifecycle,jobsNotify}.ts`
 * and `delegateJobsNotifyOps.ts`, preserving 100% of named exports and the OCV5-164
 * heartbeat-timeout reaper contract.
 */

import { delegateJobSettings } from './settings/sessionPolicy.js'
import { randomBytes } from 'node:crypto'
import { createLogger } from './logger.js'
import {
  isDelegateTerminalState,
  type DelegateCallbackState,
  type DelegateCheckpointKind,
  type DelegateFailureClass,
  type DelegateJobState,
} from '@openclaude/protocol'
import {
  NOTIFY_MAX_CALLBACK_EPOCH,
  abandonNotifyClaimOp,
  abandonNotifyOp,
  deferPendingNotifyOp,
  releaseNotifyClaimWithEpochBumpOp,
  shouldAbandonNotifyAfterAttemptOp,
  type DelegateNotifyOpsHost,
} from './delegateJobsNotifyOps.js'
import type { DelegateDurableDb, DurableJobRecord } from './delegateDurable.js'
import {
  DEFAULT_DELEGATE_JOB_TTL_MS,
  DEFAULT_MAX_DELEGATE_JOBS,
  MAX_DELEGATE_HEARTBEAT_TIMEOUT_MS,
  MAX_DELEGATE_JOB_TTL_MS,
  MIN_DELEGATE_HEARTBEAT_TIMEOUT_MS,
  MIN_DELEGATE_JOB_TTL_MS,
  NOTIFY_ABANDON_MIN_ATTEMPTS,
  NOTIFY_SLOW_AFTER,
  buildJobEntryFromSnapshot,
  cloneJobEntry,
  defaultSleep,
  isLegalCallbackTransition,
  nextNotifyBackoffMs,
  normalizeMs,
  shouldAbandonPendingNotify,
  snapshotForJsonPersist,
  snapshotFromDurableRow,
  snapshotOfJob,
  toDurableRecord,
  viewOfJob,
  type DelegateCreateMeta,
  type DelegateJobEntry,
  type DelegateJobHttpResult,
  type DelegateJobSnapshot,
  type DelegateJobStoreHost,
  type DelegateJobStoreOptions,
  type DelegateJobWaitView,
  type DelegateReapedJob,
} from './delegate/jobsTypes.js'
import {
  adoptOrKillJobOp,
  bindJobTraceOp,
  casJobHeartbeatOp,
  claimPausedJobOp,
  claimQueuedJobOp,
  completeJobOp,
  createJobOp,
  decideAdoptNextStateOp,
  dropUnclaimedJobOp,
  failJobOp,
  killOwnedPausedJobOp,
  pauseJobForCutoverOp,
  restoreJobSnapshotOp,
  settleCapacityRejectOp,
  touchJobActivityOp,
  waitForJobOp,
} from './delegate/jobsLifecycle.js'
import {
  adoptOrphanedStdoutWaitOp,
  claimNotifyDeliveryOp,
  completeNotifyDeliveryOp,
  handoffStdoutWaitOp,
  isNotifyClaimLiveOp,
  isNotifyDue,
  listPendingNotifyOp,
  markNotifyAAttemptedOp,
  markResultConsumedOp,
  patchCallbackStateOp,
  patchNotifyIntentOp,
  releaseNotifyClaimOp,
} from './delegate/jobsNotify.js'

export { NOTIFY_MAX_CALLBACK_EPOCH }
export {
  DEFAULT_DELEGATE_JOB_TTL_MS, DEFAULT_DELEGATE_WAIT_MS, DEFAULT_MAX_DELEGATE_JOBS,
  DELEGATE_LEASE_HEARTBEAT_ABSOLUTE_MAX_BEATS, DELEGATE_LEASE_HEARTBEAT_MAX_BEATS, DELEGATE_LEASE_HEARTBEAT_MS,
  DELEGATE_REAP_INTERVAL_MS, MAX_DELEGATE_HEARTBEAT_TIMEOUT_MS, MAX_DELEGATE_JOB_TTL_MS, MAX_DELEGATE_WAIT_MS,
  MIN_DELEGATE_HEARTBEAT_TIMEOUT_MS, MIN_DELEGATE_JOB_TTL_MS, MIN_DELEGATE_WAIT_MS,
  NOTIFY_ABANDON_AFTER_TERMINAL_MS, NOTIFY_ABANDON_MIN_ATTEMPTS, NOTIFY_CLAIM_LEASE_MS,
  NOTIFY_RETRY_INITIAL_MS, NOTIFY_RETRY_MAX_MS,
  isResumeInjectCallback, mintDelegateClaimToken, nextNotifyBackoffMs, resolveDelegateWaitMs, shouldAbandonPendingNotify,
} from './delegate/jobsTypes.js'
export type {
  DelegateCreateMeta, DelegateJobHttpResult, DelegateJobSnapshot,
  DelegateJobStoreOptions, DelegateJobWaitView, DelegateReapedJob,
} from './delegate/jobsTypes.js'

/** OCV5-164 heartbeat-timeout reaper default (30min). */
export const DELEGATE_HEARTBEAT_TIMEOUT_MS = 30 * 60_000

/** Heartbeat timeout. Default 30min; env `OC_DELEGATE_HEARTBEAT_TIMEOUT_MS`. */
export function resolveDelegateHeartbeatTimeoutMs(env: NodeJS.ProcessEnv = delegateJobSettings()): number {
  return normalizeMs(
    env.OC_DELEGATE_HEARTBEAT_TIMEOUT_MS,
    DELEGATE_HEARTBEAT_TIMEOUT_MS,
    MIN_DELEGATE_HEARTBEAT_TIMEOUT_MS,
    MAX_DELEGATE_HEARTBEAT_TIMEOUT_MS,
  )
}

/** Job result TTL. Default 2h; env `OPENCLAUDE_DELEGATE_JOB_TTL_MS` clamped to 1min..2h. */
export function resolveDelegateJobTtlMs(env: NodeJS.ProcessEnv = delegateJobSettings()): number {
  return normalizeMs(
    env.OPENCLAUDE_DELEGATE_JOB_TTL_MS,
    DEFAULT_DELEGATE_JOB_TTL_MS,
    MIN_DELEGATE_JOB_TTL_MS,
    MAX_DELEGATE_JOB_TTL_MS,
  )
}

type Fence = { claimToken: string; fencingEpoch: number }
type FailArgs = Parameters<typeof failJobOp>[2]
type CutoverPauseArgs = Parameters<typeof pauseJobForCutoverOp>[2]
type CapacityRejectArgs = Parameters<typeof settleCapacityRejectOp>[2]

const notifyLog = createLogger({ module: 'delegate-notify' })

export class DelegateJobStore {
  private readonly jobs = new Map<string, DelegateJobEntry>()
  private readonly byIdempotency = new Map<string, string>()
  private readonly ttlMs: number
  private readonly maxJobs: number
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly sm: boolean
  private readonly bootId: string
  private readonly leaseMs: number
  private readonly durable: DelegateDurableDb | null
  private readonly onTerminal?: (job: DelegateJobSnapshot) => void
  private readonly onDrop?: (job: DelegateJobSnapshot) => void
  private readonly freezeHolders = new Map<string, number | null>()
  private readonly runners = new Map<string, { claimToken: string; fencingEpoch: number; phase: 'attached' | 'quiesce_acked' }>()
  private closed = false

  constructor(opts: DelegateJobStoreOptions = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_DELEGATE_JOB_TTL_MS
    this.maxJobs = opts.maxJobs ?? DEFAULT_MAX_DELEGATE_JOBS
    this.now = opts.now ?? Date.now
    this.sleep = opts.sleep ?? defaultSleep
    this.sm = opts.sm === true
    this.bootId = opts.bootId ?? `gw:${randomBytes(8).toString('hex')}`
    this.leaseMs = opts.leaseMs ?? 45_000
    this.durable = opts.durable ?? null
    this.onTerminal = opts.onTerminal
    this.onDrop = opts.onDrop
    if (this.durable && opts.hydrate !== false) this.hydrateFromDurable()
  }

  get smEnabled(): boolean { return this.sm }
  get ownerInstanceId(): string { return this.bootId }

  private storeHost(): DelegateJobStoreHost {
    return {
      jobs: this.jobs, byIdempotency: this.byIdempotency, freezeHolders: this.freezeHolders,
      runners: this.runners, ttlMs: this.ttlMs, maxJobs: this.maxJobs, sm: this.sm,
      bootId: this.bootId, leaseMs: this.leaseMs, durable: this.durable, closed: this.closed,
      now: this.now, sleep: this.sleep, onDrop: this.onDrop,
      sweep: (now) => this.sweep(now),
      nonTerminalCount: () => this.nonTerminalCount(),
      purgeExpiredFreezeHolders: () => this.purgeExpiredFreezeHolders(),
      attachRunner: (id, tok, ep) => this.attachRunner(id, tok, ep),
      detachRunner: (id, tok, ep) => this.detachRunner(id, tok, ep),
      refreshJob: (id) => this.refreshJob(id),
      ingestDurableRow: (row) => this.ingestDurableRow(row),
      commit: (live, draft, wake) => this.commit(live, draft, wake),
      persistDelete: (job) => this.persistDelete(job),
      get: (id) => this.get(id),
      fail: (id, args) => this.fail(id, args),
      dropIfUnclaimed: (id) => this.dropIfUnclaimed(id),
      hasNotifyAAttempted: (id) => this.hasNotifyAAttempted(id),
    }
  }

  private notifyOpsHost(): DelegateNotifyOpsHost<DelegateJobEntry> {
    return {
      durable: this.durable, now: this.now,
      refreshJob: (id) => this.refreshJob(id),
      ingestDurableRow: (row) => this.ingestDurableRow(row),
      cloneEntry: cloneJobEntry,
      commit: (j, d, t) => this.commit(j, d, t),
      nextNotifyBackoffMs, shouldAbandonPendingNotify, isLegalCallbackTransition,
    }
  }

  create(agentId: string, meta?: DelegateCreateMeta): { jobId: string; reused?: boolean } | { error: 'capacity' } {
    return createJobOp(this.storeHost(), agentId, meta)
  }

  findBySessionKey(sessionKey: string): DelegateJobSnapshot | undefined {
    for (const job of this.jobs.values()) {
      if (job.sessionKey === sessionKey) return snapshotOfJob(job)
    }
    return undefined
  }

  findByIdempotencyKey(key: string): DelegateJobSnapshot | undefined {
    const id = this.byIdempotency.get(key)
    if (id) {
      const job = this.refreshJob(id)
      return job ? snapshotOfJob(job) : undefined
    }
    const durableHit = this.durable?.findByIdempotencyKey(key)
    return durableHit ? snapshotOfJob(this.ingestDurableRow(durableHit)) : undefined
  }

  snapshotOf(jobId: string): DelegateJobSnapshot | undefined {
    const job = this.refreshJob(jobId)
    return job ? snapshotOfJob(job) : undefined
  }

  complete(jobId: string, result: DelegateJobHttpResult, fence?: Fence, opts?: { callbackState?: DelegateCallbackState }): boolean {
    return completeJobOp(this.storeHost(), jobId, result, fence, opts)
  }

  fail(jobId: string, args: FailArgs): boolean {
    return failJobOp(this.storeHost(), jobId, args)
  }

  freezeDispatch(holder: string, expiresAt?: number): void {
    const prev = this.freezeHolders.get(holder)
    this.freezeHolders.set(holder, expiresAt !== undefined ? expiresAt : (prev ?? null))
  }

  thawDispatch(holder: string): boolean { return this.freezeHolders.delete(holder) }
  setDispatchFrozen(frozen: boolean): void { if (frozen) this.freezeDispatch('legacy'); else this.thawDispatch('legacy') }
  isDispatchFrozen(): boolean { this.purgeExpiredFreezeHolders(); return this.freezeHolders.size > 0 }

  hasActiveCutoverWindow(): boolean {
    this.purgeExpiredFreezeHolders()
    for (const holder of this.freezeHolders.keys()) {
      if (holder.startsWith('cutover:') || holder.startsWith('drain:')) return true
    }
    return false
  }

  attachRunner(jobId: string, claimToken: string, fencingEpoch: number): void {
    this.runners.set(jobId, { claimToken, fencingEpoch, phase: 'attached' })
  }

  detachRunner(jobId: string, claimToken: string, fencingEpoch: number): void {
    const cur = this.runners.get(jobId)
    if (cur && cur.claimToken === claimToken && cur.fencingEpoch === fencingEpoch) this.runners.delete(jobId)
  }

  ackRunnerQuiesced(jobId: string, claimToken: string, fencingEpoch: number): boolean {
    const cur = this.runners.get(jobId)
    if (!cur || cur.phase !== 'attached') return false
    if (cur.claimToken !== claimToken || cur.fencingEpoch !== fencingEpoch) return false
    cur.phase = 'quiesce_acked'
    return true
  }

  isRunnerIdle(job: DelegateJobSnapshot): boolean {
    if (job.state !== 'running') return true
    const cur = this.runners.get(job.id)
    if (!cur || cur.claimToken !== job.claimToken || cur.fencingEpoch !== job.fencingEpoch) return false
    return cur.phase === 'quiesce_acked'
  }

  claimQueued(jobId: string): { ok: true; claimToken: string; fencingEpoch: number } | { ok: false; reason?: 'cutover_frozen' } {
    return claimQueuedJobOp(this.storeHost(), jobId)
  }

  touchActivity(jobId: string, fence?: Fence): boolean { return touchJobActivityOp(this.storeHost(), jobId, fence) }
  bindTrace(jobId: string, trace: { traceId: string; parentTraceId?: string }, fence: Fence): boolean {
    return bindJobTraceOp(this.storeHost(), jobId, trace, fence)
  }
  casHeartbeat(jobId: string, claimToken: string, fencingEpoch: number): boolean {
    return casJobHeartbeatOp(this.storeHost(), jobId, claimToken, fencingEpoch)
  }
  adoptOrKill(jobId: string, expectedEpoch: number, nextState: DelegateJobState): DelegateJobSnapshot | undefined {
    return adoptOrKillJobOp(this.storeHost(), jobId, expectedEpoch, nextState)
  }
  decideAdoptNextState(job: DelegateJobSnapshot, opts?: { resumeQuiesced?: boolean }): DelegateJobState {
    return decideAdoptNextStateOp(this.storeHost(), job, opts)
  }
  pauseForCutover(jobId: string, args: CutoverPauseArgs): DelegateJobSnapshot | undefined {
    return pauseJobForCutoverOp(this.storeHost(), jobId, args)
  }
  killOwnedPaused(jobId: string): DelegateJobSnapshot | undefined { return killOwnedPausedJobOp(this.storeHost(), jobId) }
  claimPaused(jobId: string): { ok: true; claimToken: string; fencingEpoch: number } | { ok: false } {
    return claimPausedJobOp(this.storeHost(), jobId)
  }

  listRunning(): DelegateJobSnapshot[] { return this.listNonTerminal().filter((job) => job.state === 'running') }
  countRunning(): number { return this.listRunning().length }

  listNonTerminal(): DelegateJobSnapshot[] {
    if (this.durable) {
      for (const row of this.durable.loadNonTerminal()) this.ingestDurableRow(row)
    }
    const out: DelegateJobSnapshot[] = []
    for (const job of this.jobs.values()) {
      if (!isDelegateTerminalState(job.state)) out.push(snapshotOfJob(job))
    }
    return out
  }

  get(jobId: string): DelegateJobWaitView {
    this.sweep()
    const job = this.refreshJob(jobId)
    if (!job) return this.sm ? { status: 'expired', jobId, failure_class: 'unknown_job' } : { status: 'expired', jobId }
    return viewOfJob(job, this.sm)
  }

  async wait(jobId: string, waitMs: number): Promise<DelegateJobWaitView> {
    return waitForJobOp(this.storeHost(), jobId, waitMs)
  }

  sweep(now = this.now()): number {
    let removed = 0
    for (const [id, job] of this.jobs) {
      if (!job.result || job.expiresAt === null || job.expiresAt > now) continue
      if (job.callbackState === 'pending' || job.callbackState === 'injecting') continue
      if (!this.persistRetire(job, now)) continue
      const waiters = job.waiters.splice(0)
      for (const w of waiters) {
        w({ status: 'expired', jobId: id, ...(this.sm ? { failure_class: 'job_ttl_elapsed' as const } : {}) })
      }
      if (job.idempotencyKey) this.byIdempotency.delete(job.idempotencyKey)
      this.jobs.delete(id)
      removed++
    }
    return removed
  }

  /** OCV5-164 heartbeat-timeout reaper (kept in facade for check-v5-session-unavailable-rootfix). */
  reapStaleRunning(
    args: { timeoutMs: number; now?: number } = { timeoutMs: DELEGATE_HEARTBEAT_TIMEOUT_MS },
  ): DelegateReapedJob[] {
    const now = args.now ?? this.now()
    const timeoutMs = Math.max(0, args.timeoutMs)
    const reaped: DelegateReapedJob[] = []
    for (const job of this.listRunning()) {
      const idleMs = now - (job.lastActivityAt ?? job.createdAt ?? now)
      if (idleMs <= timeoutMs) continue
      if (job.ownerInstanceId && job.ownerInstanceId !== this.bootId && job.ownerLeaseUntil != null && job.ownerLeaseUntil >= now) {
        continue
      }
      const idleSec = Math.round(idleMs / 1000)
      const ok = this.fail(job.id, {
        failureClass: 'heartbeat_timeout',
        detail: `delegate job idle ${idleSec}s with no heartbeat (kind=${job.kind}, limit ${Math.round(timeoutMs / 1000)}s); reaped by OCV5-164 heartbeat reaper`,
        httpStatus: 504,
        body: { idle_seconds: idleSec, kind: job.kind },
        ...(job.claimToken ? { claimToken: job.claimToken, fencingEpoch: job.fencingEpoch } : {}),
      })
      if (!ok) continue
      const snap = this.snapshotOf(job.id)
      if (snap) reaped.push({ job: snap, idleSec })
    }
    return reaped
  }

  pruneRetiredLedger(args: { retentionMs: number; now?: number; keepRows?: number }): number {
    if (!this.durable) return 0
    const now = args.now ?? this.now()
    return this.durable.prunePastRetention({
      cutoff: now - Math.max(0, args.retentionMs),
      ...(args.keepRows !== undefined ? { keepRows: args.keepRows } : {}),
    })
  }

  ledgerStats(): { total: number; live: number; retired: number; oldestCreatedAt: number | null } {
    if (!this.durable) return { total: this.jobs.size, live: this.jobs.size, retired: 0, oldestCreatedAt: null }
    return this.durable.ledgerStats()
  }

  size(): number { return this.jobs.size }

  nonTerminalCount(): number {
    if (this.durable) return this.durable.countNonTerminal()
    let n = 0
    for (const job of this.jobs.values()) if (!isDelegateTerminalState(job.state)) n++
    return n
  }

  dropIfUnclaimed(jobId: string): boolean { return dropUnclaimedJobOp(this.storeHost(), jobId) }
  settleCapacityReject(jobId: string, args: CapacityRejectArgs): 'dropped' | 'failed' | 'claimed' | 'missing' {
    return settleCapacityRejectOp(this.storeHost(), jobId, args)
  }

  snapshotsForPersist(): DelegateJobSnapshot[] {
    const out: DelegateJobSnapshot[] = []
    for (const job of this.jobs.values()) {
      if (!isDelegateTerminalState(job.state) || job.callbackState === 'pending' || job.callbackState === 'injecting') {
        out.push(snapshotForJsonPersist(job))
      }
    }
    return out
  }

  patchCallbackState(jobId: string, next: DelegateCallbackState, fence?: Fence): boolean {
    return patchCallbackStateOp(this.storeHost(), jobId, next, fence)
  }
  patchNotifyIntent(jobId: string, patch: { parentEngine?: string; notifyLane?: string; notifyId?: string }, fence?: Fence): boolean {
    return patchNotifyIntentOp(this.storeHost(), jobId, patch, fence)
  }
  listPendingNotify(): DelegateJobSnapshot[] { return listPendingNotifyOp(this.storeHost()) }
  listDueNotify(now = this.now()): DelegateJobSnapshot[] { return this.listPendingNotify().filter((job) => isNotifyDue(job, now)) }
  markResultConsumed(jobId: string): boolean { return markResultConsumedOp(this.storeHost(), jobId) }
  handoffStdoutWait(jobId: string, parentSessionKey: string, meta: { callbackOriginUserId?: string; parentEngine?: string } = {}): DelegateJobSnapshot | undefined {
    return handoffStdoutWaitOp(this.storeHost(), jobId, parentSessionKey, meta)
  }
  adoptOrphanedStdoutWait(parentSessionKey: string, meta: { callbackOriginUserId?: string; parentEngine?: string; terminalCreatedAfter?: number } = {}): DelegateJobSnapshot[] {
    return adoptOrphanedStdoutWaitOp(this.storeHost(), parentSessionKey, meta)
  }
  claimNotifyDelivery(jobId: string, fence?: Fence): { ok: true; token: string; snapshot: DelegateJobSnapshot } | { ok: false } {
    return claimNotifyDeliveryOp(this.storeHost(), jobId, fence)
  }
  completeNotifyDelivery(jobId: string, deliveryToken: string, fence?: Fence): boolean {
    return completeNotifyDeliveryOp(this.storeHost(), jobId, deliveryToken, fence)
  }
  isNotifyClaimLive(jobId: string, deliveryToken: string): boolean { return isNotifyClaimLiveOp(this.storeHost(), jobId, deliveryToken) }
  hasNotifyAAttempted(jobId: string): boolean {
    const job = this.refreshJob(jobId)
    return job != null && job.notifyAAttemptedAt != null && job.notifyAAttemptedAt > 0
  }
  markNotifyAAttempted(jobId: string, deliveryToken: string, fence?: Fence): boolean {
    return markNotifyAAttemptedOp(this.storeHost(), jobId, deliveryToken, fence)
  }
  releaseNotifyClaim(jobId: string, deliveryToken: string, fence?: Fence): boolean {
    const released = releaseNotifyClaimOp(this.storeHost(), jobId, deliveryToken, fence)
    if (released) this.warnDelayedNotify(jobId)
    return released
  }
  releaseNotifyClaimWithEpochBump(jobId: string, deliveryToken: string, fence?: Fence, opts?: { maxCallbackEpoch?: number }): 'bumped' | 'abandoned_at_epoch_cap' | 'stale' {
    const outcome = releaseNotifyClaimWithEpochBumpOp(this.notifyOpsHost(), jobId, deliveryToken, fence, opts)
    if (outcome === 'bumped') this.warnDelayedNotify(jobId)
    return outcome
  }
  shouldAbandonNotify(jobId: string): boolean {
    const job = this.refreshJob(jobId)
    return job ? shouldAbandonPendingNotify(job, this.now()) : false
  }
  shouldAbandonNotifyAfterAttempt(jobId: string): boolean { return shouldAbandonNotifyAfterAttemptOp(this.notifyOpsHost(), jobId) }
  abandonNotifyClaim(jobId: string, deliveryToken: string, fence?: Fence): boolean {
    return abandonNotifyClaimOp(this.notifyOpsHost(), jobId, deliveryToken, fence)
  }
  abandonNotify(jobId: string, fence?: Fence): boolean { return abandonNotifyOp(this.notifyOpsHost(), jobId, fence) }
  deferPendingNotify(jobId: string, fence?: Fence): boolean {
    const deferred = deferPendingNotifyOp(this.notifyOpsHost(), jobId, fence)
    if (deferred) this.warnDelayedNotify(jobId)
    return deferred
  }
  /** Only the successful writer emits milestones; no new parent turn or payload logging. */
  private warnDelayedNotify(jobId: string): void {
    const job = this.jobs.get(jobId)
    if (!job || job.callbackState !== 'pending') return
    const count = job.notifyAttempt ?? 0
    if (count !== NOTIFY_SLOW_AFTER && count !== NOTIFY_ABANDON_MIN_ATTEMPTS) return
    notifyLog.warn('delegate_terminal_notify_delayed', {
      jobId, notifyAttempt: count, notifyRetryAt: job.notifyRetryAt,
      terminalCommittedAt: job.terminalCommittedAt, lane: job.notifyLane,
    })
  }
  restoreSnapshot(snap: DelegateJobSnapshot, agentId = 'restored'): void { restoreJobSnapshotOp(this.storeHost(), snap, agentId) }
  injectDurableWriteFailure(): void { if (this.durable) this.durable.failNextWrite = true }

  hydrateFromDurable(): number {
    if (!this.durable) return 0
    let n = 0
    for (const row of this.durable.loadAll()) {
      if (this.jobs.has(row.id)) continue
      this.ingestDurableRow(row)
      n += 1
    }
    return n
  }

  snapshotFromDurable(row: DurableJobRecord): DelegateJobSnapshot { return snapshotFromDurableRow(row) }

  private purgeExpiredFreezeHolders(): void {
    const now = this.now()
    for (const [holder, expiresAt] of this.freezeHolders) {
      if (expiresAt !== null && expiresAt <= now) this.freezeHolders.delete(holder)
    }
  }

  close(): void {
    this.closed = true
    for (const job of this.jobs.values()) {
      for (const w of job.waiters.splice(0)) w({ status: 'expired', jobId: job.id })
    }
    this.jobs.clear()
    this.byIdempotency.clear()
    this.freezeHolders.clear()
    this.runners.clear()
    this.durable?.close()
  }

  private commit(live: DelegateJobEntry, draft: DelegateJobEntry, wake: boolean): boolean {
    const becomingTerminal = isDelegateTerminalState(draft.state) && !isDelegateTerminalState(live.state)
    if (!this.persistUpdate(live, draft)) {
      this.refreshJob(live.id)
      return false
    }
    const waiters = live.waiters
    Object.assign(live, draft)
    live.waiters = waiters
    if (wake) for (const w of waiters.splice(0)) w(viewOfJob(live, this.sm))
    if (becomingTerminal) {
      this.runners.delete(live.id)
      this.onTerminal?.(snapshotOfJob(live))
    }
    return true
  }

  private persistUpdate(live: DelegateJobEntry, draft: DelegateJobEntry): boolean {
    if (!this.durable) return true
    return Boolean(
      this.durable.casUpdate(
        { jobId: live.id, state: live.state, fencingEpoch: live.fencingEpoch, claimToken: live.claimToken ?? null },
        toDurableRecord(draft, this.now()),
      ),
    )
  }

  private persistDelete(job: DelegateJobEntry): boolean {
    if (!this.durable) return true
    return this.durable.casDelete({
      jobId: job.id, state: job.state, fencingEpoch: job.fencingEpoch, claimToken: job.claimToken ?? null,
    })
  }

  /** OCV5-164: TTL retire. Same fence as {@link persistDelete}. */
  private persistRetire(job: DelegateJobEntry, now: number): boolean {
    if (!this.durable) return true
    return this.durable.casRetire({
      jobId: job.id, state: job.state, fencingEpoch: job.fencingEpoch, claimToken: job.claimToken ?? null, now,
    })
  }

  private refreshJob(jobId: string): DelegateJobEntry | undefined {
    if (this.durable) {
      const row = this.durable.get(jobId)
      if (row) return this.ingestDurableRow(row)
    }
    return this.jobs.get(jobId)
  }

  private ingestDurableRow(row: DurableJobRecord): DelegateJobEntry {
    const existing = this.jobs.get(row.id)
    const incoming = buildJobEntryFromSnapshot(snapshotFromDurableRow(row), row.agentId, this.now())
    if (!existing) {
      this.jobs.set(row.id, incoming)
      if (row.idempotencyKey) this.byIdempotency.set(row.idempotencyKey, row.id)
      return incoming
    }
    const waiters = existing.waiters
    const hadResult = existing.result
    Object.assign(existing, incoming)
    existing.waiters = waiters
    if (!hadResult && existing.result) {
      for (const w of waiters.splice(0)) w(viewOfJob(existing, this.sm))
    }
    if (row.idempotencyKey) this.byIdempotency.set(row.idempotencyKey, row.id)
    return existing
  }
}
