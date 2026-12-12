/** Minimal, explicit profile consent. Never contains the legacy user.md document. */
export interface PromptPrivacyPolicy {
  schemaVersion: 1
  profile: { nickname: string; sessionId: string } | null
}
export const DEFAULT_PROMPT_PRIVACY: Readonly<PromptPrivacyPolicy> = Object.freeze({ schemaVersion: 1, profile: null })
export function hasPromptPrivacyControlCharacters(value: string): boolean {
  return [...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
}
export function parsePromptPrivacyPolicy(raw: unknown): PromptPrivacyPolicy | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const p = raw as Record<string, unknown>
  if (Object.keys(p).sort().join(',') !== 'profile,schemaVersion' || p.schemaVersion !== 1) return null
  if (p.profile === null) return { schemaVersion: 1, profile: null }
  if (!p.profile || typeof p.profile !== 'object' || Array.isArray(p.profile)) return null
  const v = p.profile as Record<string, unknown>
  if (Object.keys(v).sort().join(',') !== 'nickname,sessionId' || typeof v.nickname !== 'string' || typeof v.sessionId !== 'string') return null
  if (!v.nickname.trim() || v.nickname.length > 80 || !v.sessionId || v.sessionId.length > 256 || hasPromptPrivacyControlCharacters(v.nickname + v.sessionId)) return null
  return { schemaVersion: 1, profile: { nickname: v.nickname.trim(), sessionId: v.sessionId } }
}
export function effectivePromptPrivacy(raw: unknown, sessionId: string | undefined): PromptPrivacyPolicy {
  const p = parsePromptPrivacyPolicy(raw)
  return p?.profile && sessionId && p.profile.sessionId === sessionId ? p : { schemaVersion: 1, profile: null }
}


export interface PromptPrivacySupport { version: 1; state: 'ready' | 'upgrade_required' | 'unknown' }
export const DEFAULT_PROMPT_PRIVACY_SUPPORT: Readonly<PromptPrivacySupport> = Object.freeze({ version: 1, state: 'unknown' })
export function parsePromptPrivacySupport(raw: unknown): PromptPrivacySupport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const p = raw as Record<string, unknown>
  if (Object.keys(p).sort().join(',') !== 'state,version' || p.version !== 1 || typeof p.state !== 'string' || !['ready', 'upgrade_required', 'unknown'].includes(p.state)) return null
  return { version: 1, state: p.state as PromptPrivacySupport['state'] }
}

/** Ephemeral proof, bound to this authenticated admission only. Never a prompt or a stored preference. */
export interface TurnPromptProof {
  scope: string
  privacy: string | false
  /** null = unavailable; unlike false it must not restart a warm runner. */
  intelligentUi: string | false | null
}
export const TURN_PROMPT_SCOPE_HEADER = 'x-oc-turn-prompt-scope'
export function parseTurnPromptProof(raw: unknown, scope: string): TurnPromptProof | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const p = raw as Record<string, unknown>
  const valid = (v: unknown): v is string | false => v === false || (typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))
  if (p.scope !== scope || !valid(p.privacy) || (p.intelligentUi !== null && !valid(p.intelligentUi))) return undefined
  return { scope, privacy: p.privacy, intelligentUi: p.intelligentUi }
}
