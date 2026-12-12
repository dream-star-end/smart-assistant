/** Fresh consent on every turn. No TTL cache, profile text, or preference timestamps in logs. */
import { PromptPrivacyUnavailableError } from './promptPrivacyPolicy.js'
import { DEFAULT_PROMPT_PRIVACY, type PromptPrivacyPolicy } from '@openclaude/protocol'
import { fetchPlatformSlotsFromMasterDetailed, promptPrivacyFingerprint, type FetchPlatformSlotsDeps } from './promptSlots.js'
export async function getDesiredPromptPrivacy(sessionId: string | undefined, deps: FetchPlatformSlotsDeps = {}): Promise<PromptPrivacyPolicy> {
  const r = await fetchPlatformSlotsFromMasterDetailed({ agentId: 'main', sessionId }, { ...deps, privacyOnly: true })
  if (r === null) return { ...DEFAULT_PROMPT_PRIVACY }
  if (!r.ok || !r.promptPolicy) throw new PromptPrivacyUnavailableError()
  return r.promptPolicy
}
export function promptPrivacyNeedsRestart(applied: string | undefined, desired: PromptPrivacyPolicy, sessionId: string | undefined): boolean {
  return applied !== promptPrivacyFingerprint(desired, sessionId)
}
