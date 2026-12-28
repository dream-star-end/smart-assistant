/**
 * Durable idle state, shared by lifecycle and admission. This module owns
 * neither a live runner nor permission to send a stop or commit a rollback.
 * Read and update it under the caller's existing session.lock.
 */
import type { IdleProofResponse } from './engine/boxIdleProofClient.js'
import {
  abandonAllIdle,
  consumeIdleReset,
  readIdleReset,
  advanceIdleOp,
  boxTurnMayIdle,
  currentIdleSource,
  idleAbandonReason,
  idleCandidateAgedOut,
  idleOpSettled,
  idleProofWaitMs,
  pruneIdleOps,
  sourceNeedsIdleOp,
  idleCompactAlways,
  IDLE_COMPACT_PROMPT,
  IdleCompactRejected,
  idleHistoryStillBlocked,
  idleRecoveryRemainingMs,
  idleSummaryAccepted,
  idleNativePath,
  nativeShortForOp,
  clearIdleCandidate,
  readIdleCandidate,
  readIdleNative,
  readIdleOp,
  readPendingIdle,
  startIdleOp,
  withIncarnationShutdown,
  writeIdleCandidate,
  writeIdleNative,
  writeIdleOp,
  type IdleOp,
} from './boxIdleCompact.js'

/** Only the recorded operation and a terminal proof can authorize a rollback. */
export function idleRollbackAnchor(dir: string, op: IdleOp, proof: IdleProofResponse) {
  const native = readIdleNative(dir, op.sourceSessionId, op.revision)
  // Legacy files without a pre-apply rollback anchor remain fail-closed.
  if (!native?.rollbackTip || native.opId !== op.idleTurnKey) return undefined
  const accepted = idleSummaryAccepted(proof, {
    sessionId: op.sourceSessionId, idleTurnKey: op.idleTurnKey, nativeSummary: native.summaryText,
  })
  const stopped = proof.status === 'failed'
    && proof.sessionId === op.sourceSessionId && proof.turnKey === op.idleTurnKey
  if (!stopped && !accepted) return undefined
  return { v: 1 as const, sessionId: op.sourceSessionId, opId: op.idleTurnKey, restoreTip: native.rollbackTip }
}

// Read the operation and candidate together while the caller holds session.lock.
// If a recovery attempt returns, re-read *the same revision* before authorizing
// a new turn. An unconfirmed native apply must keep blocking the next dispatch.
function readAdmissionBarrier(dir: string, sessionKey: string) {
  const pending = readPendingIdle(dir, sessionKey)
  const candidate = readIdleCandidate(dir, sessionKey)
  if (!pending && !candidate) return undefined
  const rejection = (op?: IdleOp) =>
    new IdleCompactRejected('IDLE_RECOVERY_PENDING', idleRecoveryRemainingMs(dir, op ?? pending))
  return {
    source: {
      sessionId: pending?.sourceSessionId ?? candidate!.sessionId,
      turnKey: pending?.sourceTurnKey ?? candidate!.turnKey,
    },
    rejection,
    assertReleased() {
      const still = readIdleCandidate(dir, sessionKey)
      const recovered = pending ? readIdleOp(dir, sessionKey, pending.revision) : undefined
      if (idleHistoryStillBlocked({ candidate: still, pending, recovered })) throw rejection(recovered)
    },
  }
}

/** Submit only sees readiness, candidate publication and the lock-scoped
 * barrier; the journal and the timeout/error classes belong to idle recovery. */
export const boxIdleAdmission = Object.freeze({
  currentIdleSource,
  boxTurnMayIdle,
  writeIdleCandidate,
  readBarrier: readAdmissionBarrier,
  isRejected: (error: unknown) => error instanceof IdleCompactRejected,
})

// Lifecycle must never settle an unfinished operation by simply deleting the
// candidate. Only reset after the owner has retired the previous native session.
export const boxIdleLifecycle = Object.freeze({
  currentIdleSource,
  readIdleReset,
  writeIdleCandidate,
  isRejected: boxIdleAdmission.isRejected,
  hasPending: (dir: string, key: string) => !!readPendingIdle(dir, key),
  clearUnclaimedCandidate(dir: string, key: string) {
    if (!readPendingIdle(dir, key)) clearIdleCandidate(dir, key)
  },
  completeReset(dir: string, key: string) {
    const abandoned = abandonAllIdle(dir, key)
    consumeIdleReset(dir, key)
    pruneIdleOps(dir, key)
    return abandoned
  },
})

/** The lock-scoped flow gets the full journal, but no engine or network access from here. */
export const boxIdleJournal = Object.freeze({
  IDLE_COMPACT_PROMPT,
  advanceIdleOp,
  clearIdleCandidate,
  idleAbandonReason,
  idleCandidateAgedOut,
  idleCompactAlways,
  idleNativePath,
  idleOpSettled,
  idleProofWaitMs,
  idleSummaryAccepted,
  nativeShortForOp,
  pruneIdleOps,
  readIdleCandidate,
  readIdleNative,
  readIdleOp,
  readPendingIdle,
  sourceNeedsIdleOp,
  startIdleOp,
  withIncarnationShutdown,
  writeIdleNative,
  writeIdleOp,
  createIdleCompactRejected: (code: IdleCompactRejected['code']) => new IdleCompactRejected(code),
})
