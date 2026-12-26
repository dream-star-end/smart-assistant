/**
 * Delegate SM job claim + lease heartbeat and trace mint/bind helpers,
 * plus the shared idempotent pre-spawn slot/quota cleanup contract.
 */
import { isDelegateTerminalState } from '@openclaude/protocol'
import { isEngineWaitProtected } from '../engine/engineIdleTimeouts.js'
import { readTurnWait } from '../session/turnWait.js'
import { DELEGATE_LEASE_HEARTBEAT_ABSOLUTE_MAX_BEATS } from './jobsTypes.js'
import type { DelegateAntigravityRouteLease } from '../delegateAntigravityRoute.js'
import type { ReleaseDelegateSlotOpts } from '../delegateCapacityRuntime.js'
import type {
  DelegateEngineBillingAdmission,
  DelegateEngineBillingClient,
} from '../delegateEngineBilling.js'
import type { DelegateGrokRouteLease } from '../delegateGrokRoute.js'
import type { RunDelegateInput } from '../delegatePolicy.js'
import type { DelegateRemoteLaneLease } from '../delegateRemoteLane.js'
import type { LocalExecutionDecision } from '../localExecution.js'
import type {
  DelegateRuntimeDeps,
  DelegateRuntimeHost,
  DelegateTaskResult,
  ResolveDelegateParentResult,
} from './runtimeTypes.js'

type AgentsConfigAgent = Awaited<ReturnType<DelegateRuntimeHost['_getAgentsConfig']>>['agents'][number]

export interface RouteAcquireInput {
  input: RunDelegateInput
  sessionKey: string
  progressRunId: string
  delegatedAgent: AgentsConfigAgent
  execAgent: AgentsConfigAgent
  delegateExec?: LocalExecutionDecision
  requestedModel?: string
  flagOffDelegateModel?: string
  explicitTaskboardAgentMatch: boolean
  parentClientSessionId?: string
  delegateParent: ResolveDelegateParentResult
  slotOpts: ReleaseDelegateSlotOpts
  refundMemberQuota: () => void
  unregister: () => void
  cancelledBeforeSpawn: DelegateTaskResult
}

export interface AcquireCleanup {
  /** Idempotent: refunds member quota at most once across cancel/reject/failover paths. */
  refundQuotaOnce: () => void
  /** Idempotent: clears lease heartbeat timer, releases delegate slot, and unregisters at most once. */
  releaseSlotOnce: () => void
  /** Idempotent convenience: refunds member quota and releases slot/timer/registration once. */
  releaseAllOnce: () => void
}

export function createAcquireCleanup(
  host: DelegateRuntimeHost,
  ctx: RouteAcquireInput,
): AcquireCleanup {
  let quotaRefunded = false
  let slotReleased = false
  const refundQuotaOnce = (): void => {
    if (quotaRefunded) return
    quotaRefunded = true
    ctx.refundMemberQuota()
  }
  const releaseSlotOnce = (): void => {
    if (slotReleased) return
    slotReleased = true
    if (ctx.input._leaseTimer) {
      clearInterval(ctx.input._leaseTimer)
      ctx.input._leaseTimer = undefined
    }
    host._releaseDelegateSlot(ctx.slotOpts)
    ctx.unregister()
  }
  return {
    refundQuotaOnce,
    releaseSlotOnce,
    releaseAllOnce: () => {
      refundQuotaOnce()
      releaseSlotOnce()
    },
  }
}

export function claimAndStartLeaseHeartbeat(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
  cleanup: AcquireCleanup,
): { ok: false; result: DelegateTaskResult } | { ok: true; resetIdleLeaseBeats: () => void } {
  const { input, sessionKey } = ctx
  let idleLeaseBeats = 0
  if (!deps.isDelegateSmEnabled() || !input.backgroundJobId) {
    return {
      ok: true,
      resetIdleLeaseBeats: () => {
        idleLeaseBeats = 0
      },
    }
  }
  const claimed = host._delegateJobs?.claimQueued(input.backgroundJobId)
  if (!claimed?.ok) {
    cleanup.releaseAllOnce()
    if (claimed && claimed.reason === 'cutover_frozen') {
      return {
        ok: false,
        result: {
          kind: 'rejected',
          httpStatus: 503,
          message: 'delegate dispatch frozen for cutover',
          failureClass: 'cutover',
          alreadyDispatched: true,
        },
      }
    }
    const snap = host._delegateJobs?.snapshotOf(input.backgroundJobId)
    if (snap && !isDelegateTerminalState(snap.state)) {
      return {
        ok: false,
        result: {
          kind: 'rejected',
          httpStatus: 429,
          message: 'delegate already claimed',
          alreadyDispatched: true,
        },
      }
    }
    return {
      ok: false,
      result: {
        kind: 'rejected',
        httpStatus: 429,
        message: snap?.failureDetail || 'delegate job was rejected before claim',
        failureClass: snap?.failureClass,
      },
    }
  }
  input.claimToken = claimed.claimToken
  input.fencingEpoch = claimed.fencingEpoch
  const jobId = input.backgroundJobId
  let totalBeats = 0
  const timer = setInterval(() => {
    totalBeats += 1
    idleLeaseBeats += 1
    let capHit = idleLeaseBeats > deps.DELEGATE_LEASE_HEARTBEAT_MAX_BEATS
    // Only a bounded wait on the exact claimed turn can outlive the idle cap.
    // It cannot extend ownership past the absolute budget or skip a single CAS.
    if (capHit && totalBeats <= DELEGATE_LEASE_HEARTBEAT_ABSOLUTE_MAX_BEATS && input.traceId) {
      const child = host.sessions.getByKey(sessionKey)
      if (child?._persistActiveTurn && child._currentTurnTraceId === input.traceId) {
        const wait = readTurnWait(child)
        if (!wait.waitingForUserInput && isEngineWaitProtected(wait)) capHit = false
      }
    }
    const ok = !capHit && host._delegateJobs?.casHeartbeat(jobId, claimed.claimToken, claimed.fencingEpoch)
    if (!ok) handleDelegateLeaseFenceLost(host, timer, jobId, sessionKey, capHit)
  }, deps.DELEGATE_LEASE_HEARTBEAT_MS)
  timer.unref()
  input._leaseTimer = timer
  return {
    ok: true,
    resetIdleLeaseBeats: () => {
      idleLeaseBeats = 0
    },
  }
}

function handleDelegateLeaseFenceLost(
  host: DelegateRuntimeHost,
  timer: NodeJS.Timeout,
  jobId: string,
  sessionKey: string,
  capHit: boolean,
): void {
  clearInterval(timer)
  const prefix = capHit ? 'heartbeat hard-cap 480 (2h) reached' : 'casHeartbeat failed'
  if (!sessionKey) {
    host.log.warn('delegate_lease_fence_lost', { jobId, reason: `${prefix}; child sessionKey missing` })
    return
  }
  try {
    if (!host.sessions.interrupt(sessionKey)) {
      host.log.warn('delegate_lease_fence_lost', {
        jobId,
        sessionKey,
        reason: `${prefix}; child session not interruptible`,
      })
    }
  } catch (err) {
    host.log.warn('delegate_lease_fence_interrupt_failed', { jobId, sessionKey }, err)
  }
}

function resolveDelegateTraceFence(
  input: RunDelegateInput,
  jobSnapshot?: { claimToken?: string; fencingEpoch: number },
): { claimToken: string; fencingEpoch: number } | undefined {
  if (input.claimToken && input.fencingEpoch !== undefined) {
    return { claimToken: input.claimToken, fencingEpoch: input.fencingEpoch }
  }
  if (jobSnapshot?.claimToken) {
    return { claimToken: jobSnapshot.claimToken, fencingEpoch: jobSnapshot.fencingEpoch }
  }
  return undefined
}

function lostBackgroundJobOwnership(
  host: DelegateRuntimeHost,
  backgroundJobId: string | undefined,
  fence: { claimToken: string; fencingEpoch: number } | undefined,
): boolean {
  if (!backgroundJobId) return false
  const current = host._delegateJobs?.snapshotOf(backgroundJobId)
  if (!current || current.state !== 'running' || !fence) return true
  return current.claimToken !== fence.claimToken || current.fencingEpoch !== fence.fencingEpoch
}

async function tryMintAndBindTrace(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
  fence: { claimToken: string; fencingEpoch: number } | undefined,
): Promise<{ aborted: boolean; missingReason: string }> {
  const { input, sessionKey, progressRunId, delegateExec, requestedModel } = ctx
  let traceAborted = false
  let missingReason = 'master-trace-not-configured'
  const traceWait = deps.registerDelegateTraceWait(host, sessionKey)
  try {
    const trace = await deps.mintDelegateTrace({
      sessionKey,
      agentId: input.targetAgentId,
      delegateRunId: input.backgroundJobId ?? progressRunId,
      parentTraceId: input.parentTraceId,
      model: delegateExec?.canonicalModel ?? requestedModel,
    })
    if (!traceWait.isAborted() && trace) {
      const bound =
        !input.backgroundJobId ||
        (Boolean(fence) && host._delegateJobs?.bindTrace(input.backgroundJobId, trace, fence!))
      if (!bound) traceAborted = true
      else input.traceId = trace.traceId
    }
  } catch (err) {
    // best-effort: master trace outage degrades to unbound trace with structured warn below
    void err
    missingReason = 'master-trace-unavailable'
  } finally {
    traceWait.close()
  }
  const lostOwner = lostBackgroundJobOwnership(host, input.backgroundJobId, fence)
  const aborted =
    traceAborted ||
    lostOwner ||
    traceWait.isAborted() ||
    host._shuttingDown ||
    Boolean(input.taskboardControl?.signal.aborted)
  return { aborted, missingReason }
}

export async function mintAndBindDelegateTrace(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  ctx: RouteAcquireInput,
  cleanup: AcquireCleanup,
): Promise<DelegateTaskResult | null> {
  const { input, progressRunId } = ctx
  const jobSnapshot = input.backgroundJobId ? host._delegateJobs?.snapshotOf(input.backgroundJobId) : undefined
  input.traceId = jobSnapshot?.traceId ?? input.traceId
  if (jobSnapshot) input.parentTraceId = jobSnapshot.parentTraceId
  let traceMissingReason = 'master-trace-not-configured'
  if (!input.traceId) {
    const fence = resolveDelegateTraceFence(input, jobSnapshot)
    const outcome = await tryMintAndBindTrace(host, deps, ctx, fence)
    traceMissingReason = outcome.missingReason
    if (outcome.aborted) {
      cleanup.releaseAllOnce()
      return { kind: 'rejected', httpStatus: 409, message: 'delegate cancelled before spawn', failureClass: 'cancelled' }
    }
  }
  if (!input.traceId) {
    host.log.warn('delegate_trace_unbound', {
      parentTraceId: input.parentTraceId,
      delegateRunId: input.backgroundJobId ?? progressRunId,
      reason: traceMissingReason,
    })
  }
  return null
}

export function createPreparationCanceller(
  host: DelegateRuntimeHost,
  ctx: RouteAcquireInput,
  billingApi: DelegateEngineBillingClient,
  cleanup: AcquireCleanup,
) {
  return async (
    route?: DelegateGrokRouteLease | null,
    admission?: DelegateEngineBillingAdmission | null,
    antigravity?: DelegateAntigravityRouteLease | null,
    remoteLane?: DelegateRemoteLaneLease | null,
  ): Promise<DelegateTaskResult> => {
    cleanup.refundQuotaOnce()
    try {
      await ctx.input.taskboardControl?.waitForDescendants(ctx.sessionKey).catch((err) => {
        // best-effort: descendant wait failure must not block slot release
        void err
      })
      if (admission) {
        await billingApi.abandon(admission.requestId).catch((err) => {
          // best-effort: billing abandon failure must not block slot release
          void err
        })
      }
      if (route) {
        await route.release().catch((err) => {
          // best-effort: grok route release failure must not block slot release
          void err
        })
      }
      if (antigravity) {
        await antigravity.release().catch((err) => {
          // best-effort: antigravity route release failure must not block slot release
          void err
        })
      }
      if (remoteLane) {
        await remoteLane.release({ outcome: 'interrupted', releaseLane: true }).catch((err) => {
          // best-effort: remote lane release failure must not block slot release
          void err
        })
      }
      return ctx.cancelledBeforeSpawn
    } finally {
      host._delegateOwnerByRunId?.delete(ctx.progressRunId)
      cleanup.releaseSlotOnce()
    }
  }
}
