import { sha256Hex } from '@openclaude/kernel'
import { effectivePromptPrivacy } from '@openclaude/protocol'

export function promptPrivacyFingerprint(policy: unknown, sessionId: string | undefined): string {
  return sha256Hex(JSON.stringify(effectivePromptPrivacy(policy, sessionId)))
}
