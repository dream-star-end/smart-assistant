export interface QaConfig {
  /** QA runs (Grok configured and not switched off). */
  enabled: boolean
  /** Bible candidates per round (steward 2026-10-24 03:07: default 1, easy to switch to 2). */
  bibleCandidates: 1 | 2
}

export function studioQaAttemptsOverride(
  autonomy: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const specific = autonomy === 'confirm' ? env.OC_STUDIO_QA_ATTEMPTS_CONFIRM : env.OC_STUDIO_QA_ATTEMPTS_MAX
  return (specific ?? env.OC_STUDIO_QA_ATTEMPTS ?? '').trim()
}

export function qaConfigFromEnv(env: NodeJS.ProcessEnv, grok: boolean): QaConfig {
  const off = (env.OC_STUDIO_QA ?? '').trim().toLowerCase() === 'off'
  return {
    enabled: grok && !off,
    bibleCandidates: (env.OC_STUDIO_BIBLE_CANDIDATES ?? '').trim() === '2' ? 2 : 1,
  }
}

export function currentQaConfig(grok: boolean): QaConfig {
  return qaConfigFromEnv(process.env, grok)
}

export function studioSlot(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_SLOT?.trim() || 'A'
}

/**
 * User 2026-10-24 05:02: voice design / clone (MiniMax paid features) are reserved, not wired up —
 * off unless OC_STUDIO_VOICE_CUSTOM=on. Off, the provider lists only text-to-speech (system voices
 * are untouched) and design / clone requests are refused; the web shows the entries as 即将开放.
 */
export function voiceCustomOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.OC_STUDIO_VOICE_CUSTOM ?? '').trim().toLowerCase() === 'on'
}
