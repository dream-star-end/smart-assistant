/**
 * Session owns the effectful portion of idle recovery: runner shutdown, remote
 * stop/proof and durable rollback. The journal decides eligibility, not dispatch.
 */
import { writeIdleRollback } from '@openclaude/storage'
import { refreshRunnerPromptPrivacy, clearRunnerPromptPrivacy } from '../engine/runnerPromptConsent.js'
import { BOX_IDLE_PRE_EXPIRY_MIN_TOKENS, boxIdlePreExpiryMs } from '../engine/boxContextBudget.js'
import type { EngineAdapter } from '../engine/engineAdapter.js'
import { fetchBoxIdleProof } from '../engine/boxIdleProofClient.js'
import { notifyBoxUserStop } from '../engine/boxUserStopClient.js'
import { boxIdleJournal, idleRollbackAnchor } from '../boxIdleRecovery.js'
import { boxIdleTurnDriver } from '../boxIdleTurn.js'
import type { IdleOp } from '../boxIdleCompact.js'
import type { BoxIdleFlowDeps } from './boxIdleFlow.js'

/** Only the caller holding session.lock may invoke this. Shutdown proves no
 * local apply can arrive; authoritative proof rules out a late Box result.
 * Native rollback is durable BEFORE op abandonment (crash-safe ordering). */
export async function recoverUnconfirmedIdle(runner: EngineAdapter, op: IdleOp, dir: string,
  deadline: number): Promise<IdleOp> {
  const left = (cap: number) => Math.max(1, Math.min(cap, deadline - Date.now()))
  // Revalidate even historical markers: old shutdown implementations could
  // resolve before close. Incarnation evidence still fences the old process.
  if (!await boxIdleTurnDriver.shutdownIdleRunner(runner, left(5_000))) return op
  if (typeof op.runnerKilledAt !== 'number') {
    op = { ...op, runnerKilledAt: Date.now() }
    boxIdleJournal.writeIdleOp(dir, op, { preservePreparedMtime: true })
  }
  await notifyBoxUserStop({ sessionId: op.sourceSessionId, turnKey: op.idleTurnKey },
    { timeoutMs: left(30_000) }).catch(() => 'pending')
  const proof = await fetchBoxIdleProof({ sessionId: op.sourceSessionId, turnKey: op.idleTurnKey },
    { timeoutMs: left(10_000) })
  const anchor = idleRollbackAnchor(dir, op, proof)
  if (!anchor) return op
  writeIdleRollback(dir, anchor)
  return { ...op, disposition: 'abandoned', abandonReason: 'idle_apply_unconfirmed' }
}

export function buildBoxIdleDeps(
  privacy: Pick<BoxIdleFlowDeps, 'refreshRunnerPromptPrivacy' | 'clearRunnerPromptPrivacy'> =
    { refreshRunnerPromptPrivacy, clearRunnerPromptPrivacy },
): BoxIdleFlowDeps {
  return {
    BOX_IDLE_PRE_EXPIRY_MIN_TOKENS,
    boxIdlePreExpiryMs,
    ...boxIdleJournal,
    ...boxIdleTurnDriver,
    recoverUnconfirmedIdle,
    ...privacy,
  }
}
