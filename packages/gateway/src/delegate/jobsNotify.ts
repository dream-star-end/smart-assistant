/**
 * Callback state, stdout-wait handoff, orphan adoption, and notify delivery CAS
 * operations for DelegateJobStore.
 */
import {
  isDelegateTerminalState,
  type DelegateCallbackState,
} from '@openclaude/protocol'
import {
  NOTIFY_CLAIM_LEASE_MS,
  cloneJobEntry,
  initTerminalCallback,
  isLegalCallbackTransition,
  isResumeInjectCallback,
  jobFenceMatches,
  mintDelegateClaimToken,
  nextNotifyBackoffMs,
  snapshotOfJob,
  type DelegateJobEntry,
  type DelegateJobSnapshot,
  type DelegateJobStoreHost,
} from './jobsTypes.js'

function buildNotifyCasArgs(
  jobId: string,
  job: DelegateJobEntry,
  deliveryToken: string,
  now: number,
) {
  return {
    jobId,
    state: job.state,
    fencingEpoch: job.fencingEpoch,
    claimToken: job.claimToken ?? null,
    deliveryToken,
    now,
  }
}

function applyNotifyDurableRow(
  host: DelegateJobStoreHost,
  jobId: string,
  row: Parameters<DelegateJobStoreHost['ingestDurableRow']>[0] | null | undefined,
): boolean {
  if (!row) {
    host.refreshJob(jobId)
    return false
  }
  host.ingestDurableRow(row)
  return true
}

function clearInMemoryNotifyClaim(
  job: DelegateJobEntry,
  nextState: 'delivered' | 'pending',
  now: number,
  retryPatch?: { retryAt: number; notifyAttempt: number },
): void {
  job.callbackState = nextState
  job.notifyDeliveryToken = undefined
  job.notifyClaimedUntil = null
  job.notifyRetryAt = retryPatch ? retryPatch.retryAt : null
  if (retryPatch) job.notifyAttempt = retryPatch.notifyAttempt
  job.lastActivityAt = now
}

export function patchCallbackStateOp(
  host: DelegateJobStoreHost,
  jobId: string,
  next: DelegateCallbackState,
  fence?: { claimToken: string; fencingEpoch: number },
): boolean {
  const job = host.refreshJob(jobId)
  if (!job || !jobFenceMatches(job, fence)) return false
  if (job.callbackState === next) return true
  if (!isLegalCallbackTransition(job.callbackState, next)) return false
  const draft = cloneJobEntry(job)
  draft.callbackState = next
  draft.lastActivityAt = host.now()
  return host.commit(job, draft, false)
}

export function patchNotifyIntentOp(
  host: DelegateJobStoreHost,
  jobId: string,
  patch: { parentEngine?: string; notifyLane?: string; notifyId?: string },
  fence?: { claimToken: string; fencingEpoch: number },
): boolean {
  const job = host.refreshJob(jobId)
  if (!job || !jobFenceMatches(job, fence)) return false
  const unchanged =
    (patch.parentEngine === undefined || job.parentEngine === patch.parentEngine) &&
    (patch.notifyLane === undefined || job.notifyLane === patch.notifyLane) &&
    (patch.notifyId === undefined || job.notifyId === patch.notifyId)
  if (unchanged) return true
  const draft = cloneJobEntry(job)
  if (patch.parentEngine !== undefined) draft.parentEngine = patch.parentEngine
  if (patch.notifyLane !== undefined) draft.notifyLane = patch.notifyLane
  if (patch.notifyId !== undefined) draft.notifyId = patch.notifyId
  draft.lastActivityAt = host.now()
  return host.commit(job, draft, false)
}

export function listPendingNotifyOp(host: DelegateJobStoreHost): DelegateJobSnapshot[] {
  if (host.closed) return []
  const out: DelegateJobSnapshot[] = []
  if (host.durable) {
    for (const row of host.durable.loadAll()) host.ingestDurableRow(row)
  }
  for (const job of host.jobs.values()) {
    if (!isDelegateTerminalState(job.state)) continue
    if (job.callbackState === 'pending' || job.callbackState === 'injecting') {
      out.push(snapshotOfJob(job))
    }
  }
  return out
}

export function isNotifyDue(job: DelegateJobSnapshot, now: number): boolean {
  if (job.callbackState === 'injecting') {
    return job.notifyClaimedUntil == null || job.notifyClaimedUntil <= now
  }
  return job.notifyRetryAt == null || job.notifyRetryAt <= now
}

export function markResultConsumedOp(host: DelegateJobStoreHost, jobId: string): boolean {
  const job = host.refreshJob(jobId)
  if (!job || !job.result) return false
  if (job.callback === 'stdout-wait') {
    if (job.callbackState !== 'none') return job.callbackState === 'skipped_silent'
  } else if (job.callback === 'origin-inject' && job.kind === 'delegate') {
    if (job.callbackState !== 'pending') return job.callbackState === 'skipped_silent'
  } else {
    return false
  }
  const draft = cloneJobEntry(job)
  draft.callbackState = 'skipped_silent'
  draft.notifyRetryAt = null
  draft.lastActivityAt = host.now()
  return host.commit(job, draft, false)
}

export function handoffStdoutWaitOp(
  host: DelegateJobStoreHost,
  jobId: string,
  parentSessionKey: string,
  meta: { callbackOriginUserId?: string; parentEngine?: string } = {},
): DelegateJobSnapshot | undefined {
  const job = host.refreshJob(jobId)
  if (!job || job.kind !== 'delegate' || job.parentSessionKey !== parentSessionKey) return undefined
  if (job.callback === 'origin-inject' && job.callbackOriginSessionKey === parentSessionKey) {
    return job.callbackState === 'skipped_silent' ? undefined : snapshotOfJob(job)
  }
  if (job.callback !== 'stdout-wait' || job.callbackState !== 'none') return undefined
  const draft = cloneJobEntry(job)
  draft.callback = 'origin-inject'
  draft.callbackOriginSessionKey = parentSessionKey
  if (meta.callbackOriginUserId) draft.callbackOriginUserId = meta.callbackOriginUserId
  if (meta.parentEngine) draft.parentEngine = meta.parentEngine
  // SM-off keeps historical stdout rows in state=running even with a result.
  // Only a dynamically handed-off row needs a terminal state for notify claims.
  if (job.result && !isDelegateTerminalState(draft.state)) {
    draft.state = job.result.httpStatus >= 200 && job.result.httpStatus < 300 ? 'completed' : 'failed'
  }
  if (job.result || isDelegateTerminalState(job.state)) initTerminalCallback(draft)
  draft.lastActivityAt = host.now()
  return host.commit(job, draft, false) ? snapshotOfJob(job) : undefined
}

export function adoptOrphanedStdoutWaitOp(
  host: DelegateJobStoreHost,
  parentSessionKey: string,
  meta: { callbackOriginUserId?: string; parentEngine?: string; terminalCreatedAfter?: number } = {},
): DelegateJobSnapshot[] {
  if (!parentSessionKey) return []
  if (host.durable) {
    for (const row of host.durable.loadAll()) host.ingestDurableRow(row)
  }
  const out: DelegateJobSnapshot[] = []
  for (const job of [...host.jobs.values()]) {
    if (job.parentSessionKey !== parentSessionKey) continue
    if (job.callback !== 'stdout-wait' || job.callbackState !== 'none') continue
    const terminal = job.result != null || isDelegateTerminalState(job.state)
    if (
      terminal &&
      meta.terminalCreatedAfter !== undefined &&
      job.createdAt < meta.terminalCreatedAfter
    ) {
      continue
    }
    const draft = cloneJobEntry(job)
    draft.callback = 'origin-inject'
    draft.callbackOriginSessionKey = parentSessionKey
    if (meta.callbackOriginUserId) draft.callbackOriginUserId = meta.callbackOriginUserId
    if (meta.parentEngine) draft.parentEngine = meta.parentEngine
    if (terminal) {
      draft.callbackState = 'pending'
      if (draft.callbackEpoch === 0) draft.callbackEpoch = 1
      draft.notifyRetryAt = null
      draft.notifyAttempt = 0
    }
    draft.lastActivityAt = host.now()
    if (host.commit(job, draft, false)) out.push(snapshotOfJob(job))
  }
  return out
}

export function claimNotifyDeliveryOp(
  host: DelegateJobStoreHost,
  jobId: string,
  fence?: { claimToken: string; fencingEpoch: number },
): { ok: true; token: string; snapshot: DelegateJobSnapshot } | { ok: false } {
  const job = host.refreshJob(jobId)
  if (!job || !jobFenceMatches(job, fence)) return { ok: false }
  if (!isDelegateTerminalState(job.state) || !isResumeInjectCallback(job.callback)) {
    return { ok: false }
  }
  const now = host.now()
  const staleInjecting =
    job.callbackState === 'injecting' &&
    (job.notifyClaimedUntil == null || job.notifyClaimedUntil <= now)
  if (job.callbackState !== 'pending' && !staleInjecting) return { ok: false }
  const token = mintDelegateClaimToken()
  const claimedUntil = now + NOTIFY_CLAIM_LEASE_MS
  if (host.durable) {
    const row = host.durable.casClaimNotify({
      ...buildNotifyCasArgs(jobId, job, token, now),
      claimedUntil,
    })
    if (!row) {
      host.refreshJob(jobId)
      return { ok: false }
    }
    const next = host.ingestDurableRow(row)
    return { ok: true, token, snapshot: snapshotOfJob(next) }
  }
  job.callbackState = 'injecting'
  job.notifyDeliveryToken = token
  job.notifyClaimedUntil = claimedUntil
  job.lastActivityAt = now
  return { ok: true, token, snapshot: snapshotOfJob(job) }
}

export function completeNotifyDeliveryOp(
  host: DelegateJobStoreHost,
  jobId: string,
  deliveryToken: string,
  fence?: { claimToken: string; fencingEpoch: number },
): boolean {
  const job = host.refreshJob(jobId)
  if (!job || !jobFenceMatches(job, fence)) return false
  if (job.callbackState === 'delivered') return true
  if (job.callbackState !== 'injecting' || job.notifyDeliveryToken !== deliveryToken) return false
  const now = host.now()
  if (host.durable) {
    return applyNotifyDurableRow(
      host,
      jobId,
      host.durable.casCompleteNotify(buildNotifyCasArgs(jobId, job, deliveryToken, now)),
    )
  }
  clearInMemoryNotifyClaim(job, 'delivered', now)
  return true
}

export function isNotifyClaimLiveOp(
  host: DelegateJobStoreHost,
  jobId: string,
  deliveryToken: string,
): boolean {
  const job = host.refreshJob(jobId)
  if (!job || job.callbackState !== 'injecting') return false
  if (job.notifyDeliveryToken !== deliveryToken) return false
  const now = host.now()
  if (job.notifyClaimedUntil != null && job.notifyClaimedUntil <= now) return false
  return true
}

export function markNotifyAAttemptedOp(
  host: DelegateJobStoreHost,
  jobId: string,
  deliveryToken: string,
  fence?: { claimToken: string; fencingEpoch: number },
): boolean {
  const job = host.refreshJob(jobId)
  if (!job || !jobFenceMatches(job, fence)) return false
  if (job.callbackState !== 'injecting' || job.notifyDeliveryToken !== deliveryToken) return false
  if (job.notifyAAttemptedAt != null && job.notifyAAttemptedAt > 0) return true
  const now = host.now()
  if (host.durable) {
    const applied = applyNotifyDurableRow(
      host,
      jobId,
      host.durable.casMarkAAttempted(buildNotifyCasArgs(jobId, job, deliveryToken, now)),
    )
    return applied || host.hasNotifyAAttempted(jobId)
  }
  job.notifyAAttemptedAt = now
  job.lastActivityAt = now
  return true
}

export function releaseNotifyClaimOp(
  host: DelegateJobStoreHost,
  jobId: string,
  deliveryToken: string,
  fence?: { claimToken: string; fencingEpoch: number },
): boolean {
  const job = host.refreshJob(jobId)
  if (!job || !jobFenceMatches(job, fence)) return false
  if (job.callbackState !== 'injecting' || job.notifyDeliveryToken !== deliveryToken) return false
  const now = host.now()
  const nextAttempt = (job.notifyAttempt ?? 0) + 1
  const retryAt = now + nextNotifyBackoffMs(job.notifyAttempt ?? 0)
  if (host.durable) {
    return applyNotifyDurableRow(
      host,
      jobId,
      host.durable.casReleaseNotify({
        ...buildNotifyCasArgs(jobId, job, deliveryToken, now),
        retryAt,
        notifyAttempt: nextAttempt,
      }),
    )
  }
  clearInMemoryNotifyClaim(job, 'pending', now, { retryAt, notifyAttempt: nextAttempt })
  return true
}
