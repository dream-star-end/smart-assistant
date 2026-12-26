/**
 * Shared types, constants, pure mappers, and small predicates for DelegateJobStore.
 */
import { randomBytes } from 'node:crypto'
import { createLimitRegistry, sleep as kernelSleep, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
const _lim = createLimitRegistry(), reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L2_budget', onHit: LimitOnHit = 'fail_loud') => (_lim.register({ id, domain: 'gateway.delegate_jobs', tier, unit, rationale, onHit, owner: 'gateway-delegate', value }), _lim.resolve(id))
import {
  isDelegateTerminalState,
  type DelegateCallback,
  type DelegateCallbackState,
  type DelegateCheckpointKind,
  type DelegateFailureClass,
  type DelegateJobKind,
  type DelegateJobState,
} from '@openclaude/protocol'
import type { DelegateDurableDb, DurableJobRecord } from '../delegateDurable.js'

export const DEFAULT_DELEGATE_JOB_TTL_MS = reg('gateway.delegate_jobs.default_job_ttl_ms', 2 * 60 * 60_000, 'ms', 'Default retention window for delegate job records in store')
export const MIN_DELEGATE_JOB_TTL_MS = reg('gateway.delegate_jobs.min_job_ttl_ms', 60_000, 'ms', 'Minimum allowed delegate job TTL so callers can poll result', 'L1_protocol')
export const MAX_DELEGATE_JOB_TTL_MS = reg('gateway.delegate_jobs.max_job_ttl_ms', 2 * 60 * 60_000, 'ms', 'Maximum delegate job TTL to bound durable/in-memory retention')

export const DEFAULT_DELEGATE_WAIT_MS = 30_000
export const MIN_DELEGATE_WAIT_MS = 250
export const MAX_DELEGATE_WAIT_MS = reg('gateway.delegate_jobs.max_wait_ms', 55_000, 'ms', 'Cap long-poll wait under standard 60s HTTP gateway timeouts', 'L1_protocol')

export const DEFAULT_MAX_DELEGATE_JOBS = reg('gateway.delegate_jobs.default_max_jobs', 256, 'jobs', 'Bound concurrent/retained delegate jobs in memory', 'L0_physical', 'backpressure')

/** B1 lease heartbeat. 480 * 15s = 2h idle beat cap; 2880 * 15s = 12h absolute cap (TURN_MAX_MS). */
import { DELEGATE_LEASE_HEARTBEAT_MS } from '../contracts/cronDelegateLease.js'
export { DELEGATE_LEASE_HEARTBEAT_MS }
export const DELEGATE_LEASE_HEARTBEAT_MAX_BEATS = 480
export const DELEGATE_LEASE_HEARTBEAT_ABSOLUTE_MAX_BEATS = 2880

export const MIN_DELEGATE_HEARTBEAT_TIMEOUT_MS = reg('gateway.delegate_jobs.min_heartbeat_timeout_ms', 5 * 60_000, 'ms', 'Minimum lease heartbeat timeout before declaring worker stale', 'L1_protocol')
export const MAX_DELEGATE_HEARTBEAT_TIMEOUT_MS = reg('gateway.delegate_jobs.max_heartbeat_timeout_ms', 6 * 60 * 60_000, 'ms', 'Maximum lease heartbeat timeout for long delegate executions')
/** Reaper cadence when the caller does not supply one. */
export const DELEGATE_REAP_INTERVAL_MS = 60_000

/** Exclusive notify claim lease. Stale injecting is reclaimable after this. */
export const NOTIFY_CLAIM_LEASE_MS = 30_000
export const NOTIFY_RETRY_INITIAL_MS = 1_000
// Preserve the first five minutes of recovery. After that, retry only the
// terminal notification, with a slower cadence until the existing 24h cutoff.
const NOTIFY_FAST_RETRY_MAX_MS = 30_000
export const NOTIFY_SLOW_AFTER = 15
export const NOTIFY_RETRY_MAX_MS = 5 * 60_000
export const NOTIFY_ABANDON_MIN_ATTEMPTS = 48
export const NOTIFY_ABANDON_AFTER_TERMINAL_MS = 24 * 60 * 60_000

export type DelegateReapedJob = {
  job: DelegateJobSnapshot
  idleSec: number
}

export type DelegateJobHttpResult = {
  httpStatus: number
  body: Record<string, unknown>
}

export type DelegateJobWaitView =
  | { status: 'running'; jobId: string; sessionKey?: string; state?: DelegateJobState }
  | { status: 'queued'; jobId: string; sessionKey?: string; state: 'queued' }
  | { status: 'expired'; jobId: string; failure_class?: DelegateFailureClass }
  | {
      status: 'done'
      jobId: string
      httpStatus: number
      body: Record<string, unknown>
      state?: DelegateJobState
      failure_class?: DelegateFailureClass
    }
  | {
      status: 'failed'
      jobId: string
      httpStatus: number
      body: Record<string, unknown>
      state: 'failed' | 'killed_by_cutover' | 'cancelled'
      failure_class: DelegateFailureClass
      failure_detail: string
    }

export type DelegateCreateMeta = {
  sessionKey?: string
  parentSessionKey?: string
  traceId?: string
  parentTraceId?: string
  queued?: boolean
  kind?: DelegateJobKind
  callback?: DelegateCallback
  idempotencyKey?: string
  ownerInstanceId?: string
  claimToken?: string
  generation?: number
  parentEngine?: string
  callbackOriginSessionKey?: string
  callbackOriginUserId?: string
}

export type DelegateJobSnapshot = {
  id: string
  agentId: string
  state: DelegateJobState
  sessionKey?: string
  parentSessionKey?: string
  traceId?: string
  parentTraceId?: string
  failureClass?: DelegateFailureClass
  failureDetail?: string
  claimToken?: string
  fencingEpoch: number
  attemptNo: number
  ownerInstanceId?: string
  ownerLeaseUntil?: number
  checkpointKind: DelegateCheckpointKind
  callback: DelegateCallback
  callbackState: DelegateCallbackState
  callbackEpoch: number
  idempotencyKey?: string
  kind: DelegateJobKind
  generation: number
  result?: DelegateJobHttpResult | null
  expiresAt?: number | null
  createdAt?: number
  lastActivityAt?: number
  parentEngine?: string
  notifyLane?: string
  notifyId?: string
  callbackOriginSessionKey?: string
  callbackOriginUserId?: string
  notifyRetryAt?: number | null
  notifyAttempt?: number
  notifyDeliveryToken?: string
  notifyClaimedUntil?: number | null
  terminalCommittedAt?: number
  notifyAAttemptedAt?: number | null
}

export type DelegateJobEntry = {
  id: string
  agentId: string
  createdAt: number
  lastActivityAt: number
  expiresAt: number | null
  sessionKey?: string
  parentSessionKey?: string
  traceId?: string
  parentTraceId?: string
  result: DelegateJobHttpResult | null
  waiters: Array<(view: DelegateJobWaitView) => void>
  state: DelegateJobState
  failureClass?: DelegateFailureClass
  failureDetail?: string
  generation: number
  ownerInstanceId?: string
  ownerLeaseUntil?: number | null
  claimToken?: string
  attemptNo: number
  fencingEpoch: number
  checkpointKind: DelegateCheckpointKind
  callback: DelegateCallback
  callbackState: DelegateCallbackState
  callbackEpoch: number
  idempotencyKey?: string
  kind: DelegateJobKind
  parentEngine?: string
  notifyLane?: string
  notifyId?: string
  callbackOriginSessionKey?: string
  callbackOriginUserId?: string
  notifyRetryAt?: number | null
  notifyAttempt: number
  notifyDeliveryToken?: string
  notifyClaimedUntil?: number | null
  terminalCommittedAt?: number | null
  notifyAAttemptedAt?: number | null
}

export type DelegateJobStoreOptions = {
  ttlMs?: number
  maxJobs?: number
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Phase 0 SM: queued view, failure_class, owner lease CAS. Default false. */
  sm?: boolean
  bootId?: string
  leaseMs?: number
  /** Stage 1: WAL SQLite write-through. Absent = memory-only. */
  durable?: DelegateDurableDb | null
  /** Default true when durable is set. Tests may disable to inject rows first. */
  hydrate?: boolean
  /** Fired after a successful terminal persist so resume occupancy can release. */
  onTerminal?: (job: DelegateJobSnapshot) => void
  /** Fired after a queue-full / unclaimed row is deleted so projections can drop. */
  onDrop?: (job: DelegateJobSnapshot) => void
}

export interface DelegateJobStoreHost {
  readonly jobs: Map<string, DelegateJobEntry>
  readonly byIdempotency: Map<string, string>
  readonly freezeHolders: Map<string, number | null>
  readonly runners: Map<string, { claimToken: string; fencingEpoch: number; phase: 'attached' | 'quiesce_acked' }>
  readonly ttlMs: number
  readonly maxJobs: number
  readonly sm: boolean
  readonly bootId: string
  readonly leaseMs: number
  readonly durable: DelegateDurableDb | null
  readonly closed: boolean
  readonly now: () => number
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly onDrop?: (job: DelegateJobSnapshot) => void
  sweep: (now?: number) => number
  nonTerminalCount: () => number
  purgeExpiredFreezeHolders: () => void
  attachRunner: (jobId: string, claimToken: string, fencingEpoch: number) => void
  detachRunner: (jobId: string, claimToken: string, fencingEpoch: number) => void
  refreshJob: (jobId: string) => DelegateJobEntry | undefined
  ingestDurableRow: (row: DurableJobRecord) => DelegateJobEntry
  commit: (live: DelegateJobEntry, draft: DelegateJobEntry, wake: boolean) => boolean
  persistDelete: (job: DelegateJobEntry) => boolean
  get: (jobId: string) => DelegateJobWaitView
  fail: (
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
  ) => boolean
  dropIfUnclaimed: (jobId: string) => boolean
  hasNotifyAAttempted: (jobId: string) => boolean
}

export function nextNotifyBackoffMs(attempt: number): number {
  const exp = Math.min(16, Math.max(0, Math.floor(attempt)))
  if (attempt < NOTIFY_SLOW_AFTER) {
    return Math.min(NOTIFY_FAST_RETRY_MAX_MS, NOTIFY_RETRY_INITIAL_MS * 2 ** exp)
  }
  const slowExp = Math.min(4, Math.floor(attempt) - NOTIFY_SLOW_AFTER + 1)
  return Math.min(NOTIFY_RETRY_MAX_MS, NOTIFY_FAST_RETRY_MAX_MS * 2 ** slowExp)
}

export function normalizeMs(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, Math.max(min, n))
}

/** Per-request long-poll wait. Default 30s; clamped to 250ms..55s. */
export function resolveDelegateWaitMs(
  raw: unknown,
  fallback = DEFAULT_DELEGATE_WAIT_MS,
): number {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(MAX_DELEGATE_WAIT_MS, Math.max(MIN_DELEGATE_WAIT_MS, Math.floor(n)))
}

export function mintDelegateClaimToken(): string {
  return randomBytes(32).toString('hex')
}

const LEGAL_CALLBACK_TRANSITIONS = new Set<string>([
  'none->pending',
  'none->skipped_silent',
  'none->delivered',
  'pending->injecting',
  'pending->delivered',
  'pending->skipped_silent',
  'pending->abandoned',
  'injecting->delivered',
  'injecting->pending',
  'injecting->abandoned',
])

export function isLegalCallbackTransition(
  from: DelegateCallbackState,
  to: DelegateCallbackState,
): boolean {
  return LEGAL_CALLBACK_TRANSITIONS.has(`${from}->${to}`)
}

/** Completer/Notifier owned ResumeInject callbacks. */
export function isResumeInjectCallback(callback: string | undefined): boolean {
  return callback === 'origin-inject' || callback === 'cron-origin-inject'
}

export function shouldAbandonPendingNotify(
  job: { notifyAttempt?: number | null; terminalCommittedAt?: number | null },
  now: number,
): boolean {
  const attempts = job.notifyAttempt ?? 0
  if (attempts < NOTIFY_ABANDON_MIN_ATTEMPTS) return false
  const terminalAt = job.terminalCommittedAt
  if (typeof terminalAt !== 'number' || terminalAt <= 0) return false
  return now - terminalAt >= NOTIFY_ABANDON_AFTER_TERMINAL_MS
}

export function initTerminalCallback(draft: {
  callback: DelegateCallback
  callbackState: DelegateCallbackState
  callbackEpoch: number
}): void {
  if (isResumeInjectCallback(draft.callback)) {
    if (draft.callbackState === 'none') {
      draft.callbackState = 'pending'
      if (draft.callbackEpoch === 0) draft.callbackEpoch = 1
    }
    return
  }
  if (draft.callback === 'none' && draft.callbackState === 'none') {
    draft.callbackState = 'skipped_silent'
  }
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return kernelSleep(ms, signal)
}

export function jobFenceMatches(
  job: { claimToken?: string; fencingEpoch: number },
  fence?: { claimToken: string; fencingEpoch: number },
): boolean {
  if (!job.claimToken) return true
  if (!fence) return false
  return job.claimToken === fence.claimToken && job.fencingEpoch === fence.fencingEpoch
}

export function viewOfJob(job: DelegateJobEntry, sm: boolean): DelegateJobWaitView {
  if (sm && job.state === 'queued' && !job.result) {
    return job.sessionKey
      ? { status: 'queued', jobId: job.id, sessionKey: job.sessionKey, state: 'queued' }
      : { status: 'queued', jobId: job.id, state: 'queued' }
  }
  if (sm && job.result && job.failureClass && isDelegateTerminalState(job.state) && job.state !== 'completed') {
    return {
      status: 'failed',
      jobId: job.id,
      httpStatus: job.result.httpStatus,
      body: job.result.body,
      state: job.state as 'failed' | 'killed_by_cutover' | 'cancelled',
      failure_class: job.failureClass,
      failure_detail: job.failureDetail ?? '',
    }
  }
  if (job.result) {
    return {
      status: 'done',
      jobId: job.id,
      httpStatus: job.result.httpStatus,
      body: job.result.body,
      ...(sm ? { state: job.state, failure_class: job.failureClass } : {}),
    }
  }
  return job.sessionKey
    ? { status: 'running', jobId: job.id, sessionKey: job.sessionKey, ...(sm ? { state: job.state } : {}) }
    : { status: 'running', jobId: job.id, ...(sm ? { state: job.state } : {}) }
}

export function snapshotOfJob(job: DelegateJobEntry): DelegateJobSnapshot {
  return {
    id: job.id,
    agentId: job.agentId,
    state: job.state,
    sessionKey: job.sessionKey,
    failureClass: job.failureClass,
    failureDetail: job.failureDetail,
    claimToken: job.claimToken,
    fencingEpoch: job.fencingEpoch,
    attemptNo: job.attemptNo,
    ownerInstanceId: job.ownerInstanceId,
    ownerLeaseUntil: job.ownerLeaseUntil ?? undefined,
    checkpointKind: job.checkpointKind,
    callback: job.callback,
    callbackState: job.callbackState,
    callbackEpoch: job.callbackEpoch,
    idempotencyKey: job.idempotencyKey,
    kind: job.kind,
    generation: job.generation,
    result: job.result,
    expiresAt: job.expiresAt,
    createdAt: job.createdAt,
    lastActivityAt: job.lastActivityAt,
    parentSessionKey: job.parentSessionKey,
    traceId: job.traceId,
    parentTraceId: job.parentTraceId,
    parentEngine: job.parentEngine,
    notifyLane: job.notifyLane,
    notifyId: job.notifyId,
    callbackOriginSessionKey: job.callbackOriginSessionKey,
    callbackOriginUserId: job.callbackOriginUserId,
    notifyRetryAt: job.notifyRetryAt,
    notifyAttempt: job.notifyAttempt,
    notifyDeliveryToken: job.notifyDeliveryToken,
    notifyClaimedUntil: job.notifyClaimedUntil,
    terminalCommittedAt: job.terminalCommittedAt ?? undefined,
    notifyAAttemptedAt: job.notifyAAttemptedAt ?? undefined,
  }
}

/**
 * Baseline (`5ea1f77d7`) JSON DTO. Durable-only fields stay off this object
 * so OC_DELEGATE_DURABLE=0 snapshots remain byte-equivalent.
 */
export function snapshotForJsonPersist(job: DelegateJobEntry): DelegateJobSnapshot {
  return {
    id: job.id,
    agentId: job.agentId,
    state: job.state,
    sessionKey: job.sessionKey,
    ...(job.traceId ? { traceId: job.traceId } : {}),
    ...(job.parentTraceId ? { parentTraceId: job.parentTraceId } : {}),
    failureClass: job.failureClass,
    failureDetail: job.failureDetail,
    claimToken: job.claimToken,
    fencingEpoch: job.fencingEpoch,
    attemptNo: job.attemptNo,
    ownerInstanceId: job.ownerInstanceId,
    ownerLeaseUntil: job.ownerLeaseUntil ?? undefined,
    checkpointKind: job.checkpointKind,
    callback: job.callback,
    callbackState: job.callbackState,
    callbackEpoch: job.callbackEpoch,
    idempotencyKey: job.idempotencyKey,
    kind: job.kind,
    generation: job.generation,
  }
}

export function cloneJobEntry(job: DelegateJobEntry): DelegateJobEntry {
  return {
    ...job,
    result: job.result ? { httpStatus: job.result.httpStatus, body: { ...job.result.body } } : null,
    waiters: [],
  }
}

export function snapshotFromDurableRow(row: DurableJobRecord): DelegateJobSnapshot {
  return {
    id: row.id,
    agentId: row.agentId,
    state: row.state,
    sessionKey: row.sessionKey,
    parentSessionKey: row.parentSessionKey,
    traceId: row.traceId,
    parentTraceId: row.parentTraceId,
    failureClass: row.failureClass,
    failureDetail: row.failureDetail,
    claimToken: row.claimToken,
    fencingEpoch: row.fencingEpoch,
    attemptNo: row.attemptNo,
    ownerInstanceId: row.ownerInstanceId,
    ownerLeaseUntil: row.ownerLeaseUntil ?? undefined,
    checkpointKind: row.checkpointKind,
    callback: row.callback,
    callbackState: row.callbackState,
    callbackEpoch: row.callbackEpoch,
    idempotencyKey: row.idempotencyKey,
    kind: row.kind,
    generation: row.generation,
    result: row.result ?? null,
    expiresAt: row.expiresAt ?? null,
    createdAt: row.createdAt,
    lastActivityAt: row.lastActivityAt,
    parentEngine: row.parentEngine,
    notifyLane: row.notifyLane,
    notifyId: row.notifyId,
    callbackOriginSessionKey: row.callbackOriginSessionKey,
    callbackOriginUserId: row.callbackOriginUserId,
    notifyRetryAt: row.notifyRetryAt,
    notifyAttempt: row.notifyAttempt ?? 0,
    notifyDeliveryToken: row.notifyDeliveryToken,
    notifyClaimedUntil: row.notifyClaimedUntil,
    terminalCommittedAt: row.terminalCommittedAt,
    notifyAAttemptedAt: row.notifyAAttemptedAt ?? undefined,
  }
}

export function reconstructTerminalResult(
  snap: Pick<DelegateJobSnapshot, 'state' | 'failureClass' | 'failureDetail'>,
): DelegateJobHttpResult | null {
  if (!isDelegateTerminalState(snap.state)) return null
  return {
    httpStatus: snap.state === 'completed' ? 200 : 409,
    body: { failure_class: snap.failureClass, error: snap.failureDetail },
  }
}

export function buildJobEntryFromSnapshot(
  snap: DelegateJobSnapshot,
  agentId: string,
  nowMs: number,
): DelegateJobEntry {
  const createdAt = snap.createdAt ?? nowMs
  const lastActivityAt = snap.lastActivityAt ?? createdAt
  return {
    id: snap.id,
    agentId,
    createdAt,
    lastActivityAt,
    expiresAt: snap.expiresAt ?? null,
    sessionKey: snap.sessionKey,
    parentSessionKey: snap.parentSessionKey,
    traceId: snap.traceId,
    parentTraceId: snap.parentTraceId,
    result: snap.result ?? reconstructTerminalResult(snap),
    waiters: [],
    state: snap.state,
    failureClass: snap.failureClass,
    failureDetail: snap.failureDetail,
    generation: snap.generation,
    ownerInstanceId: snap.ownerInstanceId,
    ownerLeaseUntil: snap.ownerLeaseUntil ?? null,
    claimToken: snap.claimToken,
    attemptNo: snap.attemptNo,
    fencingEpoch: snap.fencingEpoch,
    checkpointKind: snap.checkpointKind,
    callback: snap.callback,
    callbackState: snap.callbackState,
    callbackEpoch: snap.callbackEpoch,
    idempotencyKey: snap.idempotencyKey,
    kind: snap.kind,
    parentEngine: snap.parentEngine,
    notifyLane: snap.notifyLane,
    notifyId: snap.notifyId,
    callbackOriginSessionKey: snap.callbackOriginSessionKey,
    callbackOriginUserId: snap.callbackOriginUserId,
    notifyRetryAt: snap.notifyRetryAt ?? null,
    notifyAttempt: snap.notifyAttempt ?? 0,
    notifyDeliveryToken: snap.notifyDeliveryToken,
    notifyClaimedUntil: snap.notifyClaimedUntil ?? null,
    terminalCommittedAt: snap.terminalCommittedAt ?? null,
    notifyAAttemptedAt: snap.notifyAAttemptedAt ?? null,
  }
}

export function toDurableRecord(job: DelegateJobEntry, ts: number): DurableJobRecord {
  return {
    id: job.id,
    agentId: job.agentId,
    state: job.state,
    kind: job.kind,
    sessionKey: job.sessionKey,
    parentSessionKey: job.parentSessionKey,
    traceId: job.traceId,
    parentTraceId: job.parentTraceId,
    generation: job.generation,
    ownerInstanceId: job.ownerInstanceId,
    ownerLeaseUntil: job.ownerLeaseUntil,
    claimToken: job.claimToken,
    attemptNo: job.attemptNo,
    fencingEpoch: job.fencingEpoch,
    checkpointKind: job.checkpointKind,
    callback: job.callback,
    callbackState: job.callbackState,
    callbackEpoch: job.callbackEpoch,
    idempotencyKey: job.idempotencyKey,
    failureClass: job.failureClass,
    failureDetail: job.failureDetail,
    result: job.result,
    createdAt: job.createdAt,
    updatedAt: ts,
    lastActivityAt: job.lastActivityAt,
    expiresAt: job.expiresAt,
    parentEngine: job.parentEngine,
    notifyLane: job.notifyLane,
    notifyId: job.notifyId,
    callbackOriginSessionKey: job.callbackOriginSessionKey,
    callbackOriginUserId: job.callbackOriginUserId,
    notifyRetryAt: job.notifyRetryAt ?? null,
    notifyAttempt: job.notifyAttempt ?? 0,
    notifyDeliveryToken: job.notifyDeliveryToken,
    notifyClaimedUntil: job.notifyClaimedUntil ?? null,
    terminalCommittedAt: job.terminalCommittedAt ?? undefined,
    notifyAAttemptedAt: job.notifyAAttemptedAt ?? null,
  }
}
