/** Server-owned settlement attribution frozen before a Box call. The existing
 * request_finalize_journal row stores this without a schema migration. */
import type { BillingAuthorityStamp, FinalizeContext } from "../../billing/proxyBilling.js";
import { serializeVerificationSponsorshipSnapshot } from "../../billing/verificationSponsorship.js";

export { parseBoxBillingContext } from "../../billing/boxBillingContext.js";

export interface BoxBillingContextV1 {
  v: 1;
  sessionId: string | null;
  mode: "chat" | "delegate" | "auto_dream";
  parentSessionId: string | null;
  delegateAgentId: string | null;
  turnKey: string;
  parentTurnKey: string | null;
  authority: { kind: BillingAuthorityStamp["kind"]; executionRevision: string;
    projectionRevision: string | null; securityEpoch: string } | null;
  dispatchId: string | null;
  attemptNo: number | null;
  verificationSponsorship: Record<string, string> | null;
  apiKeyId: string | null;
}

type Inputs = Pick<FinalizeContext, "sessionId" | "mode" | "parentSessionId"
  | "delegateAgentId" | "turnKey" | "parentTurnKey" | "authority"
  | "dispatchId" | "attemptNo" | "verificationSponsorship" | "apiKeyId">;

export function serializeBoxBillingContext(input: Inputs): BoxBillingContextV1 {
  if (!input.turnKey || !/^[a-f0-9]{64}$/.test(input.turnKey)) {
    throw new Error("BOX_BILLING_TURN_KEY_INVALID");
  }
  return { v: 1, sessionId: input.sessionId ?? null, mode: input.mode ?? "chat",
    parentSessionId: input.parentSessionId ?? null,
    delegateAgentId: input.delegateAgentId ?? null,
    turnKey: input.turnKey, parentTurnKey: input.parentTurnKey ?? null,
    authority: input.authority ? {
      kind: input.authority.kind,
      executionRevision: input.authority.executionRevision,
      projectionRevision: input.authority.projectionRevision,
      securityEpoch: input.authority.securityEpoch.toString() } : null,
    dispatchId: input.dispatchId ?? null, attemptNo: input.attemptNo ?? null,
    verificationSponsorship: input.verificationSponsorship
      ? serializeVerificationSponsorshipSnapshot(input.verificationSponsorship) : null,
    apiKeyId: input.apiKeyId === null || input.apiKeyId === undefined
      ? null : input.apiKeyId.toString() };
}
