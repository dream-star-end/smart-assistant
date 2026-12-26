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
import { geminiFallbackSetting } from '../configRegistry/integrationSettings.js'
import {
  apiKeyPoolHasMembers,
  apiKeyPoolShouldQuery,
  selectApiKey,
} from '../account-pool/apiKeyPool.js'

export const GEMINI_PLATFORM_POOL_SERVICE = 'platform-gemini'
export const GEMINI_LEGACY_POOL_SERVICE = 'gemini'

const TTL_MS = 15_000
const MAX_CACHE_ENTRIES = 64

const cache = new Map<string, { key: string; at: number }>()

function cleanKey(value: string | null | undefined): string {
  const key = (value ?? '').trim()
  if (!key || /[\r\n\0]/.test(key)) return ''
  return key
}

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

async function queryPoolService(
  service: string,
  sticky: string,
  shouldQuery: (service: string) => boolean,
  hasMembers: (service: string) => boolean,
  selectKey: (service: string, sticky: string) => Promise<{ apiKey?: string | null } | null>,
): Promise<{ owned: boolean; key: string | null }> {
  if (!shouldQuery(service)) return { owned: false, key: null }
  let pooled = ''
  try {
    const selected = await selectKey(service, sticky)
    pooled = cleanKey(selected?.apiKey)
  } catch {
    pooled = ''
  }
  // After selectApiKey the snapshot is fresh. A pool that holds rows for this
  // service owns the decision, including "none usable" after an admin disable.
  if (hasMembers(service)) {
    return { owned: true, key: pooled || null }
  }
  if (pooled) {
    return { owned: true, key: pooled }
  }
  return { owned: false, key: null }
}

export async function selectGeminiPlatformKey(
  sticky = 'platform-gemini',
  deps?: GeminiPlatformKeyDeps,
): Promise<string | null> {
  const shouldQuery = deps?.shouldQuery ?? apiKeyPoolShouldQuery
  const hasMembers = deps?.hasMembers ?? apiKeyPoolHasMembers
  const selectKey = deps?.selectKey ?? selectApiKey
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
