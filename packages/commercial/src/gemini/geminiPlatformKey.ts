/**
 * Platform Gemini key for non-chat auxiliary workloads (embedding / multimodal
 * indexing).
 *
 * Isolation priority:
 *   1. Dedicated `pool_api_keys(service='platform-gemini')` — physically
 *      isolated from normal chat agents, External Developer API
 *      (`antigravityDriver`), Media Studio director, and captcha OCR (which
 *      only ever query `service='gemini'`). Once `platform-gemini` has any
 *      member row (active, disabled, or cooling), it is the strict authority
 *      and never falls through to `gemini` or `GEMINI_API_KEY`.
 *   2. Legacy `pool_api_keys(service='gemini')` when `platform-gemini` has no
 *      members (preserves backwards compatibility for deployments that have
 *      not split pools yet).
 *   3. `GEMINI_API_KEY` env fallback when neither pool holds any members.
 *
 * Lookup failures mean "not configured". The key is never logged.
 */
import { cleanKey, queryPoolService } from './poolLookup.js'
import { geminiFallbackSetting } from '../configRegistry/integrationSettings.js'
import { currentApiKeySelection, requireApiKeySelection } from '../types/platformApiKeys.js'

export const GEMINI_PLATFORM_POOL_SERVICE = 'platform-gemini'
export const GEMINI_LEGACY_POOL_SERVICE = 'gemini'

const TTL_MS = 15_000
const MAX_CACHE_ENTRIES = 64

const cache = new Map<string, { key: string; at: number }>()

function setCachedKey(sticky: string, key: string, at: number): void {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(sticky)) {
    cache.clear()
  }
  cache.set(sticky, { key, at })
}

export interface GeminiPlatformKeyDeps {
  shouldQuery?: (service: string) => boolean
  hasMembers?: (service: string) => boolean
  selectKey?: (service: string, sticky: string) => Promise<{ apiKey?: string | null } | null>
  now?: () => number
  env?: NodeJS.ProcessEnv
}

export function resetGeminiPlatformKeyCacheForTests(): void {
  cache.clear()
}

export async function selectGeminiPlatformKey(
  sticky = 'platform-gemini',
  deps?: GeminiPlatformKeyDeps,
): Promise<string | null> {
  // The pool publishes its selector before its first snapshot. Before that,
  // shouldQuery and hasMembers both return false, just as on a cold pool.
  const shouldQuery = deps?.shouldQuery ?? ((service) => currentApiKeySelection()?.shouldQuery(service) ?? false)
  const hasMembers = deps?.hasMembers ?? ((service) => currentApiKeySelection()?.hasMembers(service) ?? false)
  const selectKey = deps?.selectKey ?? ((service, key) => requireApiKeySelection().selectKey(service, key))
  const now = (deps?.now ?? Date.now)()
  const env = deps?.env

  const hit = cache.get(sticky)
  if (hit && now - hit.at < TTL_MS) return hit.key

  for (const service of [GEMINI_PLATFORM_POOL_SERVICE, GEMINI_LEGACY_POOL_SERVICE]) {
    const res = await queryPoolService(service, sticky, shouldQuery, hasMembers, selectKey)
    if (res.owned) {
      if (res.key) setCachedKey(sticky, res.key, now)
      else cache.delete(sticky)
      return res.key
    }
  }

  const envKey = cleanKey(geminiFallbackSetting(env)) || null
  if (envKey) setCachedKey(sticky, envKey, now)
  else cache.delete(sticky)
  return envKey
}
