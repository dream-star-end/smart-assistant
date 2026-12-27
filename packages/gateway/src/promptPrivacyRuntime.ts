import { cancelIdlePreExpiry } from './engine/boxContextBudget.js'
import { clearFrozenPrompt } from './promptFreeze.js'
export {
  assertRunnerPromptPrivacyStopped, clearRunnerPromptPrivacy, prepareRunnerPromptPrivacy,
  refreshRunnerPromptPrivacy, withFreshPromptPrivacy, type PromptPrivacyLifecycle, type PromptPrivacyRunner,
} from './engine/runnerPromptConsent.js'

/** A destroyed conversation or reset native session must neither inherit a
 * cached prompt nor run an expiry callback against its replacement. */
export function retireRunnerPrompt(
  home: string,
  sessionKey: string,
  session?: Parameters<typeof cancelIdlePreExpiry>[0],
): void {
  clearFrozenPrompt(home, sessionKey)
  if (session) cancelIdlePreExpiry(session)
}
