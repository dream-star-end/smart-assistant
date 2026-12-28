/** A frozen policy belongs to one logical operation; the applied state belongs to its warm process. */
import { DEFAULT_PROMPT_PRIVACY, type PromptPrivacyPolicy, type TurnPromptProof } from '@openclaude/protocol'
import { promptPrivacyFingerprint, PromptPrivacyUnavailableError } from '../contracts/enginePromptPrivacy.js'
import type { FetchPlatformSlotsDeps } from '../promptSlotTypesAndBudget.js'
import { fetchPlatformSlotsFromMasterDetailed } from './platformPromptRead.js'

/** Fresh consent on every turn. No TTL cache, profile text, or preference timestamps in logs. */
export async function getDesiredPromptPrivacy(sessionId: string | undefined, deps: FetchPlatformSlotsDeps = {}): Promise<PromptPrivacyPolicy> {
  const r = await fetchPlatformSlotsFromMasterDetailed({ agentId: 'main', sessionId }, { ...deps, privacyOnly: true })
  if (r === null) return { ...DEFAULT_PROMPT_PRIVACY }
  if (!r.ok || !r.promptPolicy) throw new PromptPrivacyUnavailableError()
  return r.promptPolicy
}
export function promptPrivacyNeedsRestart(applied: string | undefined, desired: PromptPrivacyPolicy, sessionId: string | undefined): boolean {
  return applied !== promptPrivacyFingerprint(desired, sessionId)
}

export interface PromptPrivacyLifecycle {
  assertCurrent(): void
  /** Reserve the expected generation change of this operation's own shutdown. */
  beforeOwnedShutdown?(): void
  /** Idle work must bound shutdown before returning the session lock. */
  shutdown?(): Promise<void>
}
export interface PromptPrivacyRunner {
  promptPolicyFingerprint?: string
  setPromptPrivacy?: (policy: PromptPrivacyPolicy) => void
  clearPromptPrivacy?: () => void
  assertPromptPrivacyStopped?: () => void
  shutdown(): Promise<void>
}
export function clearRunnerPromptPrivacy(runner: PromptPrivacyRunner): void { runner.clearPromptPrivacy?.() }
export function assertRunnerPromptPrivacyStopped(runner: PromptPrivacyRunner): void {
  if (!runner.assertPromptPrivacyStopped) throw new Error('无法核验旧进程是否已停止。')
  runner.assertPromptPrivacyStopped()
}
// A cached nickname is data, never authority. Reuse only on a fresh proof for
// this exact runner and session. No TTL, persistent cache, or invalidation race.
const snapshots = new WeakMap<PromptPrivacyRunner, PromptPrivacyPolicy>()
async function resolveTurnPrivacy(runner: PromptPrivacyRunner, sessionId: string | undefined, proof?: TurnPromptProof): Promise<PromptPrivacyPolicy> {
  if (!proof) {
    snapshots.delete(runner)
    return getDesiredPromptPrivacy(sessionId) // older master, idle work or tools
  }
  const cached = snapshots.get(runner)
  if (cached?.profile && cached.profile.sessionId === sessionId && promptPrivacyFingerprint(cached, sessionId) === proof.privacy) {
    return structuredClone(cached)
  }
  snapshots.delete(runner)
  if (!proof.privacy) return { ...DEFAULT_PROMPT_PRIVACY }
  // A failed verification must stop before model dispatch, even when the
  // admission supplied a digest. Do not turn an outage into anonymous consent.
  const fresh = await getDesiredPromptPrivacy(sessionId)
  if (fresh.profile && fresh.profile.sessionId === sessionId && promptPrivacyFingerprint(fresh, sessionId) === proof.privacy) {
    snapshots.set(runner, structuredClone(fresh))
    return fresh
  }
  // Successful check but changed again during the read: do not inject a name.
  // The ordinary fingerprint/restart fence must still retire any old prompt.
  return { ...DEFAULT_PROMPT_PRIVACY }
}

export async function prepareRunnerPromptPrivacy(runner: PromptPrivacyRunner, sessionId: string | undefined, lifecycle?: PromptPrivacyLifecycle, proof?: TurnPromptProof): Promise<boolean> {
  lifecycle?.assertCurrent()
  if (typeof runner.setPromptPrivacy !== 'function') return false
  const policy = await resolveTurnPrivacy(runner, sessionId, proof)
  lifecycle?.assertCurrent()
  const changed = promptPrivacyNeedsRestart(runner.promptPolicyFingerprint, policy, sessionId)
  runner.setPromptPrivacy(policy)
  return changed
}
export async function refreshRunnerPromptPrivacy(runner: PromptPrivacyRunner, sessionId: string | undefined, lifecycle?: PromptPrivacyLifecycle): Promise<void> {
  try {
    if (await prepareRunnerPromptPrivacy(runner, sessionId, lifecycle)) {
      lifecycle?.assertCurrent()
      lifecycle?.beforeOwnedShutdown?.()
      await (lifecycle?.shutdown ? lifecycle.shutdown() : runner.shutdown())
      lifecycle?.assertCurrent()
      assertRunnerPromptPrivacyStopped(runner)
    }
    lifecycle?.assertCurrent()
  } catch (error) {
    clearRunnerPromptPrivacy(runner)
    throw new Error('助手隐私设置尚未生效，本次操作未发送；请稍后重试。', { cause: error })
  }
}
export async function withFreshPromptPrivacy<T>(runner: PromptPrivacyRunner, sessionId: string | undefined, operation: () => Promise<T>, lifecycle?: PromptPrivacyLifecycle): Promise<T> {
  await refreshRunnerPromptPrivacy(runner, sessionId, lifecycle)
  try { lifecycle?.assertCurrent(); return await operation() } finally { clearRunnerPromptPrivacy(runner) }
}
