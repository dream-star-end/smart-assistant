export const TAPE_CONFLICT_CODES = [
  "TAPE_BILLING_ANCHOR_MISMATCH",
  "TAPE_REQUEST_ID_MISMATCH",
  "TAPE_SETTLEMENT_ENVELOPE_MISMATCH",
  "TAPE_SETTLEMENT_HASH_MISMATCH",
  "TAPE_ENGINE_BILLINGS_MISMATCH",
] as const;

/** Only the verifier can decide that retrying identical input is unsafe.
 * Never infer this in the worker from an exception message or a PG error. */
export class ImmutableTurnTapeConflict extends Error {
  readonly immutableConflict = true;
  readonly retryable = false;

  constructor(readonly code: (typeof TAPE_CONFLICT_CODES)[number], message: string) {
    super(message);
    this.name = "ImmutableTurnTapeConflict";
  }
}

/** Also understand the structured marker from the late-delegate root validator. */
export function isVerifiedTapeConflict(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const flags = err as { retryable?: unknown; immutableConflict?: unknown };
  return flags.retryable !== true && flags.immutableConflict === true;
}
