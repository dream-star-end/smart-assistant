/** The live proxy also bounds the serialized handoff before attempting the journal fence.
 * Recovery uses the same shape decoder, without loading the live proxy. */
import { parseBoxStoredToolHandoff } from "../../billing/boxJournalEvidence.js";
import { BoxDurableJournalError } from "./boxJournalPrimitives.js";

export { parseBoxStoredToolHandoff, type BoxStoredToolHandoff } from "../../billing/boxJournalEvidence.js";

export function assertWritableBoxHandoff(frozen: object): void {
  if (!parseBoxStoredToolHandoff(frozen)) {
    throw new BoxDurableJournalError('BOX_TOOL_HANDOFF_EVIDENCE_INVALID')
  }
  let encoded: string
  try {
    encoded = JSON.stringify(frozen)
  } catch {
    throw new BoxDurableJournalError('BOX_TOOL_HANDOFF_EVIDENCE_INVALID')
  }
  if (Buffer.byteLength(encoded) > 8 * 1024 * 1024) {
    throw new BoxDurableJournalError('BOX_TOOL_HANDOFF_TOO_LARGE')
  }
}
