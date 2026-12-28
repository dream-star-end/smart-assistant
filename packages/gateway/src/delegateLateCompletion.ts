/**
 * OCV5-180 B1 — exact-owner late delegate completion (pure helpers).
 *
 * A one-level delegation must only ever land as a team card on the exact
 * parent turn it was launched under ({parentSessionId, parentTurnKey,
 * turnIndex} frozen at launch). When that owner turn is already sealed
 * (its tape payload frozen by the turn-end drain), the completed group is
 * persisted as a **restricted late continuation tape** — same mechanism the
 * post-terminal Bash-tail writer uses, extended to carry exactly one
 * agent-group envelope:
 *
 *   - text='' / status='completed' / same parent session
 *   - deterministic turnKey derived from (ownerTurnKey, runId) → same logical run + same content is byte-idempotent at
 *     master finalize; master UPSERT sees the same tapeId again.
 *   - every engine billing inside the group keeps parentTurnKey = the OWNER
 *     turn key (never the continuation's own key); the tape validator
 *     (packages/commercial/src/http/losslessTurnTape.ts) enforces this for
 *     the continuation branch. Settlement stays fenced by the original
 *     requestId journal — a late card is never a second charge.
 *
 * This module is intentionally pure (no imports from sessionManager/server)
 * so the identity/payload logic is unit-testable in isolation.
 */
import { deriveLateDelegateRunKey, type DelegateOwnerTurnLocator } from './contracts/lateDelegateIdentity.js'

export {
  type DelegateOwnerTurnLocator,
  buildLateDelegateContinuationArgs,
  canonicalAgentGroupBytes,
  isValidDelegateOwnerLocator,
  lateDelegateGroupIdentity,
  lateDelegateGroupTurnKey,
} from './contracts/lateDelegateIdentity.js'

/** Preserve the delegation API while session persistence uses the same identity contract. */
export function lateDelegateLogicalRunKey(
  owner: DelegateOwnerTurnLocator,
  runId: string,
): string {
  return deriveLateDelegateRunKey(owner, runId)
}
