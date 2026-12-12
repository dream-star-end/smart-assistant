/** Pure policy hashing: importing it never initializes storage paths or databases. */
import { createHash } from 'node:crypto'
import { effectivePromptPrivacy, PROMPT_PRIVACY_MESSAGE, PROMPT_PRIVACY_UNAVAILABLE } from '@openclaude/protocol'
export function promptPrivacyFingerprint(policy: unknown, sessionId: string | undefined): string {
  return createHash('sha256').update(JSON.stringify(effectivePromptPrivacy(policy, sessionId))).digest('hex')
}

/** Only minted by the pre-submit policy read, never inferred from provider text. */
export class PromptPrivacyUnavailableError extends Error {
  readonly code = PROMPT_PRIVACY_UNAVAILABLE
  constructor() { super(PROMPT_PRIVACY_MESSAGE) }
}
