/** Pure policy hashing: importing it never initializes storage paths or databases. */
import { PROMPT_PRIVACY_MESSAGE, PROMPT_PRIVACY_UNAVAILABLE } from '@openclaude/protocol'
export { promptPrivacyFingerprint } from './execEnv/promptPrivacyFingerprint.js'

/** Only minted by the pre-submit policy read, never inferred from provider text. */
export class PromptPrivacyUnavailableError extends Error {
  readonly code = PROMPT_PRIVACY_UNAVAILABLE
  constructor() { super(PROMPT_PRIVACY_MESSAGE) }
}
