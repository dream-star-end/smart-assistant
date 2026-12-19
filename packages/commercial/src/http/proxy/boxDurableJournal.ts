/** Box invocation fence on the existing request_finalize_journal.ctx JSONB.
 * No schema change. This is deliberately stricter than HTTP idempotency: an
 * identical body in one signed turn remains ambiguous and is never re-run. */
import type { BoxRunCapacity } from './boxCapacityPolicy.js'
import type { BoxToolHandoffCandidate, BoxToolHandoffProof } from './boxCliToolHandoff.js'
import {
  BOX_RUN_EXPIRED_AFTER_MS,
  type BoxDetachedUnknownRecovery,
  type BoxJournalPool,
  type BoxJournalPort,
  type BoxNativeCandidate,
  type BoxNativeGcCandidate,
  type BoxPrelaunchRecoveryCandidate,
  type BoxRecoveryRejectReason,
  type BoxRecoveryWinner,
  type BoxRemoteCleanupCandidate,
  type BoxResumeDecision,
  type BoxStaleResumePhase,
  type BoxStoppedFailureProbeCandidate,
} from './boxDurableJournalTypes.js'
import type { BoxFallbackFailure, BoxFirstFailure } from './boxFailureEvidence.js'
import type { BoxIdleProof } from './boxIdleChain.js'
import {
  admitBoxJournal,
  armBoxGuardedLaunch,
  armBoxTextLaunch,
  markBoxGuardedPrestartStopped,
  markBoxJournalRunning,
  markBoxPrestartStopped,
  markBoxUnknown,
  recordBoxPrelaunchControl,
} from './boxJournalAdmissionLifecycle.js'
import {
  attachBoxNativePointer,
  claimBoxNativeGc,
  claimBoxPrelaunchRecovery,
  claimBoxRemoteCleanup,
  findBoxNativeCandidate,
  findBoxNativeTranscriptSources,
  finishBoxNativeGc,
  getBoxRemoteCleanupStatus,
  isBoxPrelaunchCleanupDoneByRunIdentity,
  isBoxRemoteCleanupDoneByRunIdentity,
  listBoxNativeGcCandidates,
  listBoxPrelaunchRecoveryCandidates,
  listBoxRemoteCleanupCandidates,
  markBoxRemoteCleaned,
} from './boxJournalCleanupGc.js'
import {
  type BoxFailureLookupInput,
  type BoxFirstFailureRecordInput,
  type BoxReadOnlyFallbackOutcome,
  readBoxFallbackOutcome,
  recordBoxFirstFailure,
} from './boxJournalFailure.js'
import {
  completeBoxJournal,
  markBoxFirstRoundRejectedStream,
  markBoxFirstRoundStoppedFailure,
  recordBoxToolHandoff,
  recordBoxUserCancelIntent,
} from './boxJournalFirstRoundSettle.js'
import {
  claimBoxOrphanRecovery,
  findBoxOrphanToolHandoff,
  findBoxWaitingToolHandoff,
  releaseBoxOrphanRecovery,
} from './boxJournalOrphanHandoff.js'
import {
  BoxDurableJournalError,
  type BoxExpiredCloseResult,
  type BoxJournalAdmission,
  type BoxReplayIdentity,
  type BoxToolResumeClaim,
  type BoxUsageEvidence,
  lock,
  lockChainSession,
  validUsageEvidence,
} from './boxJournalPrimitives.js'
import {
  claimBoxStoppedFailureProbe,
  findBoxCancelableRun,
  getBoxCancelLeaf,
  listBoxStoppedFailureProbeCandidates,
  readBoxDetachedUnknownRecovery,
  readBoxIdleProof,
  readBoxRecoveryWinner,
  recordBoxStaleResumeStop,
} from './boxJournalRecoveryRead.js'
import {
  claimBoxTextUnknownCandidate,
  findBoxReadOnlyIdentity,
  findBoxSettledFailure,
  listBoxTextUnknownCandidates,
} from './boxJournalReplayLookup.js'
import type { BoxNativePointer } from './boxNativePointer.js'
import type { BoxPrelaunchReceipt } from './boxPrelaunchControl.js'
import {
  type AuthorityProjection,
  type PreparedContinuation,
  isContinuationConflict,
} from './boxPreparedContinuation.js'
import type { BoxReplayMessagePointer } from './boxReplayMessageFile.js'
import type { BoxTerminalProof } from './boxTerminalProof.js'
import {
  completeBoxToolChain,
  markBoxRunExpiredUnproven,
  markBoxToolChainStoppedFailure,
} from './boxToolChainClose.js'
import { type BoxToolResumeInput, claimBoundBoxToolResume } from './boxToolResumeClaim.js'
import {
  type BoxToolRolloverClaim,
  BoxToolRolloverRequired,
  cancelToolRollovers,
  finishToolRollover,
} from './boxToolRollover.js'
import type { ProxyBody } from './shared.js'

export {
  BOX_MODEL_IDS_SQL,
  OWNER_CONTAINER_GONE,
  STOP_MODE_FENCE,
  STOP_PROBE_STATE_FENCE,
} from '../../billing/boxBillingStore.js'
export type { BoxReadOnlyFallbackOutcome } from './boxJournalFailure.js'
export {
  BOX_RUN_EXPIRED_AFTER_MS,
  type BoxDetachedUnknownRecovery,
  type BoxJournalPort,
  type BoxNativeCandidate,
  type BoxNativeGcCandidate,
  type BoxPrelaunchRecoveryCandidate,
  type BoxRecoveryRejectReason,
  type BoxRecoveryWinner,
  type BoxRemoteCleanupCandidate,
  type BoxResumeDecision,
  type BoxStaleResumePhase,
  type BoxStoppedFailureProbeCandidate,
}
export {
  BoxDurableJournalError,
  lock,
  lockChainSession,
  validUsageEvidence,
  type BoxExpiredCloseResult,
  type BoxJournalAdmission,
  type BoxReplayIdentity,
  type BoxToolResumeClaim,
  type BoxUsageEvidence,
}

export class BoxDurableJournal implements BoxJournalPort {
  /** Test seam. Production leaves this null. Held inside the claim transaction
   * after the fingerprint lookup and before the owner mutation. */
  resumeLookupBarrier: (() => Promise<void>) | null = null
  /** `capacity` returns the BoxCapacityPolicy run caps. A bare number is the
   * legacy per-account cap and leaves the per-user cap at the ceiling. */
  constructor(
    private readonly pool: BoxJournalPool,
    private readonly capacity: (uid: bigint, accountId: bigint) => number | BoxRunCapacity = () =>
      1,
  ) {}

  async findWaitingToolHandoff(input: {
    uid: bigint
    sessionId: string
    turnKey: string
    toolIds: readonly string[]
  }): Promise<
    | { kind: 'none' }
    | { kind: 'live' }
    | {
        kind: 'waiting'
        identity: {
          requestId: string
          uid: bigint
          accountId: bigint
          runNonce: string
          leaseEpoch: string
        }
      }
  > {
    return findBoxWaitingToolHandoff(this.pool, input)
  }

  async findOrphanToolHandoff(input: {
    uid: bigint
    sessionId: string
    turnKey: string
    toolIds: readonly string[]
  }): Promise<
    | { kind: 'none' }
    | { kind: 'live' }
    | { kind: 'claimed' }
    | {
        kind: 'orphan'
        stopped: boolean
        staleClaim?: string
        identity: {
          requestId: string
          uid: bigint
          accountId: bigint
          runNonce: string
          leaseEpoch: string
        }
      }
  > {
    return findBoxOrphanToolHandoff(this.pool, input)
  }

  async claimOrphanRecovery(input: {
    requestId: string
    uid: bigint
    by: string
    replacing?: string
  }): Promise<boolean> {
    return claimBoxOrphanRecovery(this.pool, input)
  }

  async releaseOrphanRecovery(input: {
    requestId: string
    uid: bigint
    by: string
  }): Promise<void> {
    return releaseBoxOrphanRecovery(this.pool, input)
  }

  async findNativeCandidate(input: {
    uid: bigint
    sessionId: string
    currentRequestId: string
    canonicalModel: string
  }): Promise<BoxNativeCandidate | null> {
    return findBoxNativeCandidate(this.pool, input)
  }

  async findNativeTranscriptSources(input: {
    uid: bigint
    sessionId: string
    currentRequestId: string
    canonicalModel: string
  }): Promise<{ cliCwd: string; nativeSessionId: string; cliVersion: string }[]> {
    return findBoxNativeTranscriptSources(this.pool, input)
  }

  async listNativeGcCandidates(limit = 10): Promise<BoxNativeGcCandidate[]> {
    return listBoxNativeGcCandidates(this.pool, limit)
  }

  async claimNativeGc(input: BoxNativeGcCandidate): Promise<boolean> {
    return claimBoxNativeGc(this.pool, input)
  }

  async finishNativeGc(input: BoxNativeGcCandidate, outcome: 'done' | 'blocked'): Promise<boolean> {
    return finishBoxNativeGc(this.pool, input, outcome)
  }

  /** Failure observation never changes billing, launch or stop state. */
  async recordFirstFailure(input: BoxFirstFailureRecordInput): Promise<BoxFirstFailure | null> {
    return recordBoxFirstFailure(this.pool, input, BoxDurableJournalError)
  }

  async findReplayIdentity(input: BoxFailureLookupInput): Promise<BoxReplayIdentity | null> {
    return findBoxReadOnlyIdentity(this.pool, input, false)
  }

  /** Atomic fallback rechecks ready/live before a stopped failure under one lock. */
  async findReadOnlyFallback(
    input: BoxFailureLookupInput,
  ): Promise<BoxReadOnlyFallbackOutcome | null> {
    return readBoxFallbackOutcome(
      input,
      () => findBoxReadOnlyIdentity(this.pool, input, true),
      BoxDurableJournalError,
    )
  }

  /** Failure-only projection for observers; HTTP fallback uses the outcome above. */
  async findFallbackFailure(input: BoxFailureLookupInput): Promise<BoxFallbackFailure | null> {
    const outcome = await this.findReadOnlyFallback(input)
    return outcome?.kind === 'failure' ? outcome.failure : null
  }

  async findSettledFailure(input: {
    uid: bigint
    canonicalModel: string
    canonicalBody: ProxyBody
    trustedAuthority?: AuthorityProjection
    prepared?: PreparedContinuation
  }): Promise<BoxRemoteCleanupCandidate | null> {
    return findBoxSettledFailure(this.pool, input)
  }

  async listTextUnknownCandidates(limit = 10): Promise<BoxReplayIdentity[]> {
    return listBoxTextUnknownCandidates(this.pool, limit)
  }

  async claimTextUnknownCandidate(input: BoxReplayIdentity): Promise<boolean> {
    return claimBoxTextUnknownCandidate(this.pool, input)
  }

  async admit(input: BoxJournalAdmission): Promise<void> {
    return admitBoxJournal(this.pool, this.capacity, input)
  }

  async markRunning(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'>,
  ): Promise<void> {
    return markBoxJournalRunning(this.pool, input)
  }

  async armTextLaunch(
    input: Pick<
      BoxJournalAdmission,
      'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
    > & {
      detachedRunnerHash: string
      upstreamModel: string
    },
  ): Promise<void> {
    return armBoxTextLaunch(this.pool, input)
  }

  async markPrestartStopped(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'>,
  ): Promise<void> {
    return markBoxPrestartStopped(this.pool, input)
  }

  async recordPrelaunchControl(
    input: Pick<
      BoxJournalAdmission,
      'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
    > & {
      receipt: BoxPrelaunchReceipt
    },
  ): Promise<void> {
    return recordBoxPrelaunchControl(this.pool, input)
  }

  /** The unique durable launch permit (ctx.boxLaunchPermit). Recovery must not
   * run prelaunch cleanup after this CAS, even if no paid CLI output was seen. */
  async armGuardedLaunch(
    input: Pick<
      BoxJournalAdmission,
      'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
    > & {
      receipt: BoxPrelaunchReceipt
    },
  ): Promise<void> {
    return armBoxGuardedLaunch(this.pool, input)
  }

  async markGuardedPrestartStopped(
    input: Pick<
      BoxJournalAdmission,
      'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
    > & {
      receipt: BoxPrelaunchReceipt
      cleanedReceipt: string
    },
  ): Promise<void> {
    return markBoxGuardedPrestartStopped(this.pool, input)
  }

  async markUnknown(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & { phase: string },
  ): Promise<void> {
    return markBoxUnknown(this.pool, input)
  }

  async recordUserCancelIntent(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>,
  ): Promise<void> {
    return recordBoxUserCancelIntent(this.pool, input)
  }

  async markFirstRoundStoppedFailure(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
      proof: BoxTerminalProof
    },
  ): Promise<void> {
    return markBoxFirstRoundStoppedFailure(this.pool, input)
  }

  async markFirstRoundRejectedStream(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
      proof: BoxTerminalProof
    },
  ): Promise<void> {
    return markBoxFirstRoundRejectedStream(this.pool, input)
  }

  async complete(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
      proof: BoxTerminalProof
      usage: BoxUsageEvidence
      messagePointer?: BoxReplayMessagePointer
    },
  ): Promise<void> {
    return completeBoxJournal(this.pool, input)
  }

  async attachNativePointer(input: {
    requestId: string
    uid: bigint
    accountId: bigint
    proof: BoxTerminalProof
    pointer: BoxNativePointer
  }): Promise<boolean> {
    return attachBoxNativePointer(this.pool, input)
  }

  async recordToolHandoff(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
      candidate: BoxToolHandoffCandidate
      roundNo?: number
      spoolOffset: number
      detachedRunnerHash: string
      catalogHash: string
      verifiedPendingToolUseIds: readonly string[]
      messagePointer?: BoxReplayMessagePointer
    },
  ): Promise<BoxToolHandoffProof> {
    return recordBoxToolHandoff(this.pool, input)
  }

  async decideToolResume(input: {
    requestId: string
    uid: bigint
    canonicalModel: string
    canonicalBody: ProxyBody
    trustedAuthority?: AuthorityProjection
    prepared?: PreparedContinuation
  }): Promise<BoxResumeDecision> {
    try {
      return { kind: 'new_claim', claim: await this.claimToolResume(input) }
    } catch (error) {
      if (error instanceof BoxToolRolloverRequired) {
        return { kind: 'rollover_claim', claim: error.claim }
      }
      if (error instanceof BoxDurableJournalError && isContinuationConflict(error.code)) {
        const kind =
          error.code === 'BOX_CALL_AMBIGUOUS' || error.code === 'BOX_RESUME_IN_PROGRESS'
            ? 'in_progress_or_unknown'
            : 'reject'
        return { kind, code: error.code }
      }
      throw error
    }
  }

  async finishToolRollover(input: {
    uid: bigint
    requestId: string
    claim: BoxToolRolloverClaim
  }): Promise<void> {
    return finishToolRollover(this.pool, input)
  }

  async cancelToolRollovers(input: {
    uid: bigint
    containerId: bigint
    sessionId: string
    turnKey: string
  }): Promise<boolean> {
    return cancelToolRollovers(this.pool, input)
  }

  async claimToolResume(input: BoxToolResumeInput): Promise<BoxToolResumeClaim> {
    return claimBoundBoxToolResume(this.pool, input, this.resumeLookupBarrier)
  }

  async completeToolChain(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
      proof: BoxTerminalProof
      usage: BoxUsageEvidence
      messagePointer?: BoxReplayMessagePointer
    },
  ): Promise<void> {
    return completeBoxToolChain(this.pool, input)
  }

  async markToolChainStoppedFailure(
    input: Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'leaseEpoch'> & {
      proof: BoxTerminalProof
      rejectedStream?: true
    },
  ): Promise<void> {
    return markBoxToolChainStoppedFailure(this.pool, input)
  }

  async markRunExpiredUnproven(
    input: Pick<
      BoxJournalAdmission,
      'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'
    > & {
      cause: string
      operatorClosed?: true
      apply?: boolean
      absence?: { boot: string }
    },
  ): Promise<BoxExpiredCloseResult> {
    return markBoxRunExpiredUnproven(this.pool, input)
  }

  async listStoppedFailureProbeCandidates(limit = 10): Promise<BoxStoppedFailureProbeCandidate[]> {
    return listBoxStoppedFailureProbeCandidates(this.pool, limit)
  }

  async recordStaleResumeStop(
    input: BoxStoppedFailureProbeCandidate & { phase: BoxStaleResumePhase },
  ): Promise<boolean> {
    return recordBoxStaleResumeStop(this.pool, input)
  }

  async claimStoppedFailureProbe(input: BoxStoppedFailureProbeCandidate): Promise<boolean> {
    return claimBoxStoppedFailureProbe(this.pool, input)
  }

  async readDetachedUnknownRecovery(
    input: BoxStoppedFailureProbeCandidate,
  ): Promise<
    | { ok: true; evidence: BoxDetachedUnknownRecovery }
    | { ok: false; reason: BoxRecoveryRejectReason }
  > {
    return readBoxDetachedUnknownRecovery(this.pool, input)
  }

  async readRecoveryWinner(
    input: Pick<
      BoxDetachedUnknownRecovery,
      | 'requestId'
      | 'uid'
      | 'accountId'
      | 'runNonce'
      | 'leaseEpoch'
      | 'sessionId'
      | 'turnKey'
      | 'model'
      | 'roundNo'
    >,
  ): Promise<BoxRecoveryWinner | null> {
    return readBoxRecoveryWinner(this.pool, input)
  }

  async getCancelLeaf(
    input: Pick<BoxJournalAdmission, 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>,
  ): Promise<BoxStoppedFailureProbeCandidate> {
    return getBoxCancelLeaf(this.pool, input)
  }

  async findCancelableRun(input: {
    uid: bigint
    containerId: bigint
    sessionId: string
    turnKey: string
  }): Promise<
    Pick<BoxJournalAdmission, 'requestId' | 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>
  > {
    return findBoxCancelableRun(this.pool, input)
  }

  async readIdleProof(
    input: { uid: bigint; containerId: bigint; sessionId: string; turnKey: string },
    readCapsule?: (pointer: BoxReplayMessagePointer) => Promise<unknown>,
  ): Promise<BoxIdleProof> {
    return readBoxIdleProof(this.pool, input, readCapsule)
  }

  async listPrelaunchRecoveryCandidates(limit = 10): Promise<BoxPrelaunchRecoveryCandidate[]> {
    return listBoxPrelaunchRecoveryCandidates(this.pool, limit)
  }

  async claimPrelaunchRecovery(input: BoxPrelaunchRecoveryCandidate): Promise<boolean> {
    return claimBoxPrelaunchRecovery(this.pool, input)
  }

  async listRemoteCleanupCandidates(limit = 10): Promise<BoxRemoteCleanupCandidate[]> {
    return listBoxRemoteCleanupCandidates(this.pool, limit)
  }

  async claimRemoteCleanup(input: BoxRemoteCleanupCandidate): Promise<boolean> {
    return claimBoxRemoteCleanup(this.pool, input)
  }

  async remoteCleanupStatus(
    input: BoxRemoteCleanupCandidate,
  ): Promise<'done' | 'pending' | 'invalid'> {
    return getBoxRemoteCleanupStatus(this.pool, input)
  }

  async remoteCleanupDoneByRunIdentity(
    input: Pick<BoxJournalAdmission, 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>,
  ): Promise<boolean> {
    return isBoxRemoteCleanupDoneByRunIdentity(this.pool, input)
  }

  async prelaunchCleanupDoneByRunIdentity(
    input: Pick<BoxJournalAdmission, 'uid' | 'accountId' | 'runNonce' | 'leaseEpoch'>,
  ): Promise<boolean> {
    return isBoxPrelaunchCleanupDoneByRunIdentity(this.pool, input)
  }

  async markRemoteCleaned(input: BoxRemoteCleanupCandidate): Promise<void> {
    return markBoxRemoteCleaned(this.pool, input)
  }
}
