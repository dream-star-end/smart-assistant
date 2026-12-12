/**
 * Platform Gemini key.
 *
 * Prefers an active encrypted pool_api_keys row for service "gemini"
 * (admin 账号与服务池, last-4 hint only on read-back). Once that pool has any
 * gemini member it is the authority: a disabled or cooling key does not fall
 * through to GEMINI_API_KEY. With no pool row, GEMINI_API_KEY is the fallback.
 * Lookup failures mean "not configured". The key is never logged.
 */
import {
  apiKeyPoolHasMembers,
  apiKeyPoolShouldQuery,
  selectApiKey,
} from '../account-pool/apiKeyPool.js'

const TTL_MS = 15_000

let cached: { key: string; at: number } | null = null

function cleanKey(value: string | null | undefined): string {
  const key = (value ?? '').trim()
  if (!key || /[\r\n\0]/.test(key)) return ''
  return key
}

export interface GeminiPlatformKeyDeps {
  shouldQuery?: (service: string) => boolean
  hasMembers?: (service: string) => boolean
  selectKey?: (service: string, sticky: string) => Promise<{ apiKey?: string | null } | null>
  now?: () => number
  env?: NodeJS.ProcessEnv
}

export function resetGeminiPlatformKeyCacheForTests(): void {
  cached = null
}

export async function selectGeminiPlatformKey(
  sticky = 'platform-gemini',
  deps?: GeminiPlatformKeyDeps,
): Promise<string | null> {
  const shouldQuery = deps?.shouldQuery ?? apiKeyPoolShouldQuery
  const hasMembers = deps?.hasMembers ?? apiKeyPoolHasMembers
  const selectKey = deps?.selectKey ?? selectApiKey
  const now = (deps?.now ?? Date.now)()
  const env = deps?.env ?? process.env

  if (cached && now - cached.at < TTL_MS) return cached.key
  if (shouldQuery('gemini')) {
    let pooled = ''
    try {
      const selected = await selectKey('gemini', sticky)
      pooled = cleanKey(selected?.apiKey)
    } catch {
      pooled = ''
    }
    // After selectApiKey the snapshot is fresh. A pool that holds gemini rows
    // owns the key, including "none usable" after an admin disable.
    if (hasMembers('gemini')) {
      if (pooled) cached = { key: pooled, at: now }
      else cached = null
      return pooled || null
    }
    if (pooled) {
      cached = { key: pooled, at: now }
      return pooled
    }
  }
  const envKey = cleanKey(env.GEMINI_API_KEY) || null
  if (envKey) cached = { key: envKey, at: now }
  else cached = null
  return envKey
}
