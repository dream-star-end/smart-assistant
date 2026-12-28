import { refreshRunnerPromptPrivacy, clearRunnerPromptPrivacy } from './engine/runnerPromptConsent.js'
import { BOX_IDLE_PRE_EXPIRY_MIN_TOKENS, boxIdlePreExpiryMs } from './engine/boxContextBudget.js'
import type { BoxIdleFlowDeps } from './session/boxIdleFlow.js'
import {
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
import {
  BOX_IDLE_TURN_TIMEOUT_MS,
  boxIdleTurnTimeoutMs,
  IdleTurnTimeoutError,
  runBoxIdleTurn,
  shutdownIdleRunner,
} from './boxIdleTurn.js'
import { writeIdleRollback } from '@openclaude/storage'
import type { EngineAdapter } from './engine/engineAdapter.js'
import { fetchBoxIdleProof } from './engine/boxIdleProofClient.js'
import { notifyBoxUserStop } from './engine/boxUserStopClient.js'

/** Only the caller holding session.lock may invoke this. Shutdown proves no
 * local apply can arrive; authoritative proof rules out a late Box result.
 * Native rollback is durable BEFORE op abandonment (crash-safe ordering). */
export async function recoverUnconfirmedIdle(runner: EngineAdapter, op: IdleOp, dir: string,
  deadline: number): Promise<IdleOp> {
  const left = (cap: number) => Math.max(1, Math.min(cap, deadline - Date.now()))
  // Revalidate even historical markers: old shutdown implementations could
  // resolve before close. Incarnation evidence still fences the old process.
  if (!await shutdownIdleRunner(runner, left(5_000))) return op
  if (typeof op.runnerKilledAt !== 'number') {
    op = { ...op, runnerKilledAt: Date.now() }
    writeIdleOp(dir, op, { preservePreparedMtime: true })
  }
  await notifyBoxUserStop({ sessionId: op.sourceSessionId, turnKey: op.idleTurnKey },
    { timeoutMs: left(30_000) }).catch(() => 'pending')
  const proof = await fetchBoxIdleProof({ sessionId: op.sourceSessionId, turnKey: op.idleTurnKey },
    { timeoutMs: left(10_000) })
  const native = readIdleNative(dir, op.sourceSessionId, op.revision)
  // Legacy files without a pre-apply rollback anchor remain fail-closed.
  if (!native?.rollbackTip || native.opId !== op.idleTurnKey) return op
  const accepted = idleSummaryAccepted(proof, {
    sessionId: op.sourceSessionId, idleTurnKey: op.idleTurnKey, nativeSummary: native.summaryText,
  })
  if (proof.status !== 'failed' && !accepted) return op
  writeIdleRollback(dir, { v: 1, sessionId: op.sourceSessionId, opId: op.idleTurnKey,
    restoreTip: native.rollbackTip })
  return { ...op, disposition: 'abandoned', abandonReason: 'idle_apply_unconfirmed' }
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

export function buildBoxIdleDeps(
  privacy: Pick<BoxIdleFlowDeps, 'refreshRunnerPromptPrivacy' | 'clearRunnerPromptPrivacy'> =
    { refreshRunnerPromptPrivacy, clearRunnerPromptPrivacy },
): BoxIdleFlowDeps {
  return {
    BOX_IDLE_PRE_EXPIRY_MIN_TOKENS,
    BOX_IDLE_TURN_TIMEOUT_MS,
    IDLE_COMPACT_PROMPT,
    boxIdlePreExpiryMs,
    boxIdleTurnTimeoutMs,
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
    recoverUnconfirmedIdle,
    runBoxIdleTurn,
    shutdownIdleRunner,
    createIdleTurnTimeoutError: (killed) => new IdleTurnTimeoutError(killed),
    isIdleTurnTimeoutError: (err): err is IdleTurnTimeoutError => err instanceof IdleTurnTimeoutError,
    createIdleCompactRejected: (code) => new IdleCompactRejected(code),
    ...privacy,
  }
}
