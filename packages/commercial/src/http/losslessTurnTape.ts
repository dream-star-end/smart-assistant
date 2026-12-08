/**
 * Re-export facade preserving the legacy `http/losslessTurnTape.ts` import path.
 * Core pure parsing and materialization live in L2 `db/sessions/losslessTurnTape{Parse,Core}.ts`
 * so `db/pgSessionsBackend.ts` has zero upward dependency on L5 `interface-http` (OCV5-1152).
 */

export {
  canonicalAgentGroupFingerprint,
  canonicalPublishedAgentGroupRecordFingerprint,
  computeGoalTokensUsed,
  hasLegacyRawBillingReason,
  isLosslessRuntimeBatchingEnabled,
  materializeLosslessTurn,
  materializeRootDomainAgentGroupRecord,
  parseLosslessTurnPayload,
} from "../db/sessions/losslessTurnTapeCore.js";
export type {
  LosslessTurnPayload,
  LosslessTurnRecord,
  MaterializedLosslessTurn,
} from "../db/sessions/losslessTurnTapeCore.js";
