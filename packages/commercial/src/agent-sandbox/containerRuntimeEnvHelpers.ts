/**
 * Pure container runtime env/URL builders shared by `agent-sandbox/v3supervisor.ts` and
 * `http/internal{CodexRelay,PromptQueue,SkillShadow}.ts` (OCV5-1152).
 *
 * Placed in L4 `app-container` so `v3supervisor.ts` has zero upward imports to L5 `interface-http`,
 * and defaults read via L2 `configRegistry` so zero direct `process.env` reads (`R3-env`) are
 * introduced.
 */

import { CODEX_RELAY_PREFIX } from '@openclaude/protocol'
import { configRegistry } from '../configRegistry/index.js'

export function normalizeBasePath(upstreamBaseUrl: string): string {
  const u = new URL(upstreamBaseUrl)
  const p = u.pathname.replace(/\/+$/, '')
  return p === '/' ? '' : p
}

export function codexRelayBasePathForUpstream(upstreamBaseUrl: string): string {
  return `${CODEX_RELAY_PREFIX}${normalizeBasePath(upstreamBaseUrl)}`
}

export function readCodexUpstreamBaseUrl(env?: NodeJS.ProcessEnv): string {
  const fromDedicated =
    env !== undefined
      ? env.OC_CODEX_UPSTREAM_BASE_URL?.trim()
      : configRegistry.get<string | undefined>('OC_CODEX_UPSTREAM_BASE_URL')?.trim()
  if (fromDedicated) return fromDedicated
  const fromLegacy =
    env !== undefined
      ? env.OC_CODEX_BASE_URL?.trim()
      : configRegistry.get<string | undefined>('OC_CODEX_BASE_URL')?.trim()
  if (fromLegacy) return fromLegacy
  return 'https://api.openai.com/v1'
}

export function buildCodexRelayLocalBaseUrl(
  localOrigin: string,
  upstreamBaseUrl: string,
): string {
  return `${localOrigin.replace(/\/+$/, '')}${codexRelayBasePathForUpstream(upstreamBaseUrl)}`
}

export function isPromptQueueV1Enabled(env?: NodeJS.ProcessEnv): boolean {
  if (env !== undefined) {
    return env.OC_PROMPT_QUEUE_V1 === '1'
  }
  return configRegistry.get<boolean>('prompt_queue_v1')
}

/** Missing/zero/invalid is disabled; explicit `default`/`true` means 10%. */
export function skillShadowSampleRate(env?: NodeJS.ProcessEnv): number {
  if (env === undefined) {
    const rate = configRegistry.get<number>('skill_shadow_sample_rate')
    return Number.isFinite(rate) && rate > 0 && rate <= 1 ? rate : 0
  }
  const raw = env.OC_SKILL_SHADOW_SAMPLE_RATE
  if (raw === undefined) return 0
  const value = raw.trim().toLocaleLowerCase()
  if (value === 'default' || value === 'true') return 0.1
  if (!/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value)) return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : 0
}

export function isSkillShadowEnabled(env?: NodeJS.ProcessEnv): boolean {
  return skillShadowSampleRate(env) > 0
}

/** Validated docker env assignments; shared by supervisor and unit tests. */
export function skillShadowContainerEnv(env?: NodeJS.ProcessEnv): string[] {
  const rate = skillShadowSampleRate(env)
  return rate > 0 ? [`OC_SKILL_SHADOW_SAMPLE_RATE=${String(rate)}`] : []
}
