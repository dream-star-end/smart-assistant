/**
 * Multi-instance ServerProfile support for the desktop client (OCV5-1168).
 *
 *  - (profileId, userId) isolated storage keys — no key can ever be shared across profiles/users.
 *  - AuthFlowRegistry: binds an in-flight native login (PKCE verifier) to the profile that started
 *    it, so an `openclaude://auth/callback` deep link is routed back to exactly that profile and
 *    consumed once. Unknown / replayed / expired / cross-profile callbacks are rejected.
 *
 * Origin trust itself lives in security-policy.mjs (`ProfileOriginRegistry`).
 */
import { ProfileOriginRegistry, validateProfileOrigin } from './security-policy.mjs'

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const STATE_PATTERN = /^nat_[0-9a-f]{32}$/
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/
export const AUTH_FLOW_TTL_MS = 10 * 60 * 1000
const MAX_PENDING_FLOWS = 8

function assertProfileId(profileId) {
  if (!ProfileOriginRegistry.isValidProfileId(profileId)) throw new TypeError('invalid profile id')
}

/** userId is the server's numeric id (or a uuid-like token). Strict, never sanitized (injective keys). */
function assertUserId(userId) {
  if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId) || userId.includes('__')) {
    throw new TypeError('invalid user id')
  }
}

/** `ocv5_sessions__${profileId}__${userId}` */
export function sessionStorageKey(profileId, userId) {
  assertProfileId(profileId)
  assertUserId(userId)
  return `ocv5_sessions__${profileId}__${userId}`
}

/** `ocv5_dispatches__${profileId}__${userId}` */
export function dispatchStorageKey(profileId, userId) {
  assertProfileId(profileId)
  assertUserId(userId)
  return `ocv5_dispatches__${profileId}__${userId}`
}

/** Native secure-storage (DPAPI / Keychain) key: `openclaude.rt.${profileId}.${userId}` */
export function secureRefreshTokenKey(profileId, userId) {
  assertProfileId(profileId)
  assertUserId(userId)
  return `openclaude.rt.${profileId}.${userId}`
}

/** Inverse of secureRefreshTokenKey (userId has no dots, so splitting on the last dot is exact). */
export function parseSecureRefreshTokenKey(key) {
  const prefix = 'openclaude.rt.'
  if (typeof key !== 'string' || !key.startsWith(prefix)) return null
  const rest = key.slice(prefix.length)
  const dot = rest.lastIndexOf('.')
  if (dot <= 0) return null
  const profileId = rest.slice(0, dot)
  const userId = rest.slice(dot + 1)
  try {
    assertProfileId(profileId)
    assertUserId(userId)
  } catch {
    return null
  }
  return { profileId, userId }
}

/** Electron session partition per profile (cookie/cache/IDB isolation). */
export function profilePartition(profileId) {
  assertProfileId(profileId)
  return `persist:clarvy-${profileId}`
}

/** In-memory secure store with the same contract as the DPAPI-backed one (also used by tests). */
export function createMemorySecureStore() {
  const map = new Map()
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async delete(key) {
      map.delete(key)
    },
    _size: () => map.size,
  }
}

/**
 * Pending native logins. `begin()` records which profile started a login and its PKCE verifier;
 * `resolveCallback()` routes an `openclaude://auth/callback` to that profile (single use).
 *
 * The server mints `state`, so the app cannot know it up-front for the redirect flows. Binding is:
 *  1. a flow already tagged with this exact `state` (GitHub start returns it as JSON) wins, else
 *  2. the single untagged flow whose profile origin equals the callback's `profile_hint`.
 * Anything ambiguous (no hint, hint of another/unregistered origin, several candidates) is rejected.
 */
export class AuthFlowRegistry {
  #registry
  #now
  #flows = new Map() // flowId -> { profileId, codeVerifier, state, createdAt }
  #seq = 0

  constructor({ registry, now = Date.now } = {}) {
    if (!(registry instanceof ProfileOriginRegistry)) throw new TypeError('registry required')
    this.#registry = registry
    this.#now = now
  }

  #sweep() {
    const cutoff = this.#now() - AUTH_FLOW_TTL_MS
    for (const [id, flow] of this.#flows) if (flow.createdAt <= cutoff) this.#flows.delete(id)
  }

  /** @returns {string} flowId */
  begin({ profileId, codeVerifier }) {
    assertProfileId(profileId)
    if (!this.#registry.hasProfile(profileId)) throw new TypeError('unknown profile id')
    if (typeof codeVerifier !== 'string' || !VERIFIER_PATTERN.test(codeVerifier)) {
      throw new TypeError('invalid code verifier')
    }
    this.#sweep()
    // One untagged flow per profile: restarting a login supersedes the previous attempt.
    for (const [id, flow] of this.#flows) {
      if (flow.profileId === profileId && flow.state === null) this.#flows.delete(id)
    }
    while (this.#flows.size >= MAX_PENDING_FLOWS) {
      this.#flows.delete(this.#flows.keys().next().value)
    }
    const flowId = `flow-${++this.#seq}`
    this.#flows.set(flowId, { profileId, codeVerifier, state: null, createdAt: this.#now() })
    return flowId
  }

  /** Tag a flow with a server-issued state (GitHub start JSON). */
  bindState(flowId, state) {
    const flow = this.#flows.get(flowId)
    if (!flow || typeof state !== 'string' || !STATE_PATTERN.test(state)) return false
    for (const other of this.#flows.values()) if (other.state === state) return false
    flow.state = state
    return true
  }

  /** @returns {{profileId:string, origin:string, codeVerifier:string, state:string}|null} */
  resolveCallback({ state, profileHint } = {}) {
    this.#sweep()
    if (typeof state !== 'string' || !STATE_PATTERN.test(state)) return null
    let hintProfileId = null
    if (profileHint !== undefined && profileHint !== null && profileHint !== '') {
      const canonical = validateProfileOrigin(profileHint)
      hintProfileId = canonical ? this.#registry.profileIdForOrigin(canonical) : null
      if (!hintProfileId) return null // hint present but not a registered origin → reject
    }
    let picked = null
    for (const [id, flow] of this.#flows) {
      if (flow.state === state) {
        picked = [id, flow]
        break
      }
    }
    if (picked) {
      if (hintProfileId !== null && hintProfileId !== picked[1].profileId) return null
    } else {
      if (hintProfileId === null) return null
      const candidates = [...this.#flows].filter(([, f]) => f.state === null && f.profileId === hintProfileId)
      if (candidates.length !== 1) return null
      picked = candidates[0]
    }
    const [flowId, flow] = picked
    const origin = this.#registry.originOf(flow.profileId)
    if (!origin) {
      this.#flows.delete(flowId)
      return null
    }
    this.#flows.delete(flowId) // single use: replays find nothing
    return { profileId: flow.profileId, origin, codeVerifier: flow.codeVerifier, state }
  }

  pendingCount() {
    this.#sweep()
    return this.#flows.size
  }
}
