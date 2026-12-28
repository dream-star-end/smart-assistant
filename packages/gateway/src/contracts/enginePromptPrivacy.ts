import { sha256Hex } from '@openclaude/kernel'
import { effectivePromptPrivacy, PROMPT_PRIVACY_MESSAGE, PROMPT_PRIVACY_UNAVAILABLE } from '@openclaude/protocol/portable'

export function promptPrivacyFingerprint(policy: unknown, sessionId: string | undefined): string {
  return sha256Hex(JSON.stringify(effectivePromptPrivacy(policy, sessionId)))
}

/** Only minted by the pre-submit policy read, never inferred from provider text. */
export class PromptPrivacyUnavailableError extends Error {
  readonly code = PROMPT_PRIVACY_UNAVAILABLE
  constructor() { super(PROMPT_PRIVACY_MESSAGE) }
}
