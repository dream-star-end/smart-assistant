/**
 * Multi-instance ServerProfile support for the desktop client (OCV5-1168).
 *
 *  - Unambiguous length-prefixed storage keys (injective across all valid ids; e.g. ('a_', '1')
 *    and ('a', '_1') can never collide).
 *  - Credential keys & Electron partitions bind a non-reusable `instanceUid` from
 *    ProfileOriginRegistry, and profile deletion purges both credentials and pending auth flows.
 *  - AuthFlowRegistry binds the exact `(state, profileId, origin, instanceUid)` tuple BEFORE
 *    opening the browser. Unknown `state` or any triad mismatch is rejected without ever
 *    consuming a pending flow.
 */
import * as defaultFs from 'node:fs/promises'
import path from 'node:path'

import { ProfileOriginRegistry, validateProfileOrigin } from './security-policy.mjs'

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const STATE_PATTERN = /^nat_[0-9a-f]{32}$/
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/
export const AUTH_FLOW_TTL_MS = 10 * 60 * 1000
const MAX_PENDING_FLOWS = 8
const CREDENTIALS_FILE_NAME = 'profile-credentials.enc'

function assertProfileId(profileId) {
  if (!ProfileOriginRegistry.isValidProfileId(profileId)) throw new TypeError('invalid profile id')
}

function assertInstanceUid(instanceUid) {
  if (!ProfileOriginRegistry.isValidInstanceUid(instanceUid)) {
    throw new TypeError('invalid profile instanceUid')
  }
}

/** userId is the server's numeric id (or a uuid-like token). Strict, never sanitized. */
function assertUserId(userId) {
  if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId) || userId.includes('__')) {
    throw new TypeError('invalid user id')
  }
}

/** Length-prefixed encoding: strictly injective over arbitrary strings. */
function encodePart(value) {
  return `${value.length}:${value}`
}

function decodeParts(rest, expectedCount) {
  const parts = []
  let offset = 0
  for (let i = 0; i < expectedCount; i += 1) {
    if (i > 0) {
      if (rest[offset] !== '|') return null
      offset += 1
    }
    const colon = rest.indexOf(':', offset)
    if (colon <= offset) return null
    const lenStr = rest.slice(offset, colon)
    if (!/^[1-9][0-9]*$/.test(lenStr)) return null
    const len = Number(lenStr)
    const start = colon + 1
    const end = start + len
    if (end > rest.length) return null
    parts.push(rest.slice(start, end))
    offset = end
  }
  if (offset !== rest.length) return null
  return parts
}

/** Injective session storage key: `ocv5_sessions|<len>:<profileId>[|<len>:<instanceUid>]|<len>:<userId>` */
export function sessionStorageKey(profileId, userId, instanceUid) {
  assertProfileId(profileId)
  assertUserId(userId)
  if (instanceUid !== undefined) {
    assertInstanceUid(instanceUid)
    return `ocv5_sessions|${encodePart(profileId)}|${encodePart(instanceUid)}|${encodePart(userId)}`
  }
  return `ocv5_sessions|${encodePart(profileId)}|${encodePart(userId)}`
}

/** Injective dispatch storage key: `ocv5_dispatches|<len>:<profileId>[|<len>:<instanceUid>]|<len>:<userId>` */
export function dispatchStorageKey(profileId, userId, instanceUid) {
  assertProfileId(profileId)
  assertUserId(userId)
  if (instanceUid !== undefined) {
    assertInstanceUid(instanceUid)
    return `ocv5_dispatches|${encodePart(profileId)}|${encodePart(instanceUid)}|${encodePart(userId)}`
  }
  return `ocv5_dispatches|${encodePart(profileId)}|${encodePart(userId)}`
}

/**
 * Native secure-storage (DPAPI / Keychain) key bound to `(profileId, instanceUid, userId)`.
 * `instanceUid` is required so deleting and recreating a profile with the same `profileId` and a
 * new origin can never read the deleted profile's refresh token.
 */
export function secureRefreshTokenKey(profileId, userId, instanceUid) {
  assertProfileId(profileId)
  assertUserId(userId)
  assertInstanceUid(instanceUid)
  return `openclaude.rt|${encodePart(profileId)}|${encodePart(instanceUid)}|${encodePart(userId)}`
}

/** Exact inverse of secureRefreshTokenKey; returns null on any malformed / trailing input. */
export function parseSecureRefreshTokenKey(key) {
  const prefix = 'openclaude.rt|'
  if (typeof key !== 'string' || !key.startsWith(prefix)) return null
  const parts = decodeParts(key.slice(prefix.length), 3)
  if (!parts) return null
  const [profileId, instanceUid, userId] = parts
  try {
    assertProfileId(profileId)
    assertInstanceUid(instanceUid)
    assertUserId(userId)
  } catch {
    return null
  }
  return { profileId, instanceUid, userId }
}

/**
 * Electron session partition per profile instance (cookie/cache/IDB isolation).
 * Including `instanceUid` ensures a deleted-and-recreated profile gets a clean storage partition.
 */
export function profilePartition(profileId, instanceUid) {
  assertProfileId(profileId)
  if (instanceUid !== undefined) {
    assertInstanceUid(instanceUid)
    return `persist:clarvy-${profileId}-${instanceUid}`
  }
  return `persist:clarvy-${profileId}`
}

/** Resolve the active Electron session partition (built-in `prod` preserves the legacy partition). */
export function resolveProductPartition(registry, prodPartition = 'persist:clarvy-product') {
  if (!(registry instanceof ProfileOriginRegistry)) return prodPartition
  if (registry.activeProfileId === 'prod') return prodPartition
  return profilePartition(registry.activeProfileId, registry.activeInstanceUid)
}

/** In-memory secure store with compare-and-delete and key listing (also used by tests). */
export function createMemorySecureStore() {
  const map = new Map()
  return {
    kind: 'memory',
    async get(key) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async delete(key) {
      map.delete(key)
    },
    async deleteIfEquals(key, expectedValue) {
      if (map.has(key) && map.get(key) === expectedValue) {
        map.delete(key)
        return true
      }
      return false
    },
    async keys() {
      return [...map.keys()]
    },
    _size: () => map.size,
  }
}

/**
 * DPAPI / Keychain encrypted-file secure store backed by Electron `safeStorage`.
 * Serializes all file mutations internally so concurrent reads/writes never lose updates.
 */
export function createSafeStorageSecureStore({
  directory,
  safeStorage,
  fsImpl = defaultFs,
  fileName = CREDENTIALS_FILE_NAME,
} = {}) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new TypeError('directory required')
  }
  if (
    !safeStorage ||
    typeof safeStorage.encryptString !== 'function' ||
    typeof safeStorage.decryptString !== 'function'
  ) {
    throw new TypeError('safeStorage with encryptString/decryptString required')
  }
  const filePath = path.join(directory, fileName)
  let queue = Promise.resolve()

  const withLock = (fn) => {
    const next = queue.then(fn, fn)
    queue = next.catch(() => {})
    return next
  }

  async function readAll() {
    let raw
    try {
      raw = await fsImpl.readFile(filePath)
    } catch (err) {
      if (err && err.code === 'ENOENT') return {}
      throw err
    }
    if (!raw || raw.length === 0) return {}
    const decrypted = safeStorage.decryptString(raw)
    const parsed = JSON.parse(decrypted)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  }

  async function writeAll(records) {
    await fsImpl.mkdir(directory, { recursive: true })
    const encrypted = safeStorage.encryptString(JSON.stringify(records))
    const tempPath = `${filePath}.tmp`
    await fsImpl.writeFile(tempPath, encrypted, { mode: 0o600 })
    await fsImpl.rename(tempPath, filePath)
  }

  return {
    kind: 'safeStorage',
    async get(key) {
      return withLock(async () => {
        const records = await readAll()
        return typeof records[key] === 'string' ? records[key] : null
      })
    },
    async set(key, value) {
      return withLock(async () => {
        const records = await readAll()
        records[key] = value
        await writeAll(records)
      })
    },
    async delete(key) {
      return withLock(async () => {
        const records = await readAll()
        if (!Object.hasOwn(records, key)) return
        delete records[key]
        await writeAll(records)
      })
    },
    async deleteIfEquals(key, expectedValue) {
      return withLock(async () => {
        const records = await readAll()
        if (!Object.hasOwn(records, key) || records[key] !== expectedValue) return false
        delete records[key]
        await writeAll(records)
        return true
      })
    },
    async keys() {
      return withLock(async () => Object.keys(await readAll()))
    },
  }
}

/** Delete all stored credentials belonging to a deleted profile (matches profileId or instanceUid). */
export async function purgeProfileCredentials(secureStore, { profileId, instanceUid } = {}) {
  if (!secureStore || typeof secureStore.keys !== 'function') return 0
  const allKeys = await secureStore.keys()
  let removed = 0
  for (const key of allKeys) {
    const parsed = parseSecureRefreshTokenKey(key)
    if (!parsed) continue
    const matchesInstance = instanceUid && parsed.instanceUid === instanceUid
    const matchesProfile = !instanceUid && profileId && parsed.profileId === profileId
    if (matchesInstance || matchesProfile) {
      await secureStore.delete(key)
      removed += 1
    }
  }
  return removed
}

/** Wire automatic credential cleanup whenever a profile is unregistered from `registry`. */
export function bindProfileCredentialCleanup(registry, secureStore) {
  if (!(registry instanceof ProfileOriginRegistry)) throw new TypeError('registry required')
  return registry.onUnregister(({ profileId, instanceUid }) => {
    void purgeProfileCredentials(secureStore, { profileId, instanceUid }).catch(() => {})
  })
}

/**
 * Pending native logins.
 *
 * Security (T2 P1):
 *   - `begin({ profileId, state, codeVerifier })` MUST be called BEFORE opening the browser,
 *     binding the exact `(state, profileId, origin, instanceUid)` tuple.
 *   - `resolveCallback({ state, profileHint })` looks up ONLY by exact `state`. An unknown `state`
 *     can NEVER fall back to `profile_hint` or consume any pending flow.
 *   - A mismatched `(state, profileId, origin)` triad is rejected WITHOUT consuming the flow.
 *   - Unregistering a profile immediately invalidates and removes all its pending flows.
 */
export class AuthFlowRegistry {
  #registry
  #now
  #flows = new Map() // state -> { profileId, instanceUid, origin, codeVerifier, state, createdAt }
  #unsubscribe

  constructor({ registry, now = Date.now } = {}) {
    if (!(registry instanceof ProfileOriginRegistry)) throw new TypeError('registry required')
    this.#registry = registry
    this.#now = now
    this.#unsubscribe = registry.onUnregister(({ profileId, instanceUid }) => {
      this.purgeForProfile({ profileId, instanceUid })
    })
  }

  #sweep() {
    const cutoff = this.#now() - AUTH_FLOW_TTL_MS
    for (const [state, flow] of this.#flows) {
      if (flow.createdAt <= cutoff) this.#flows.delete(state)
    }
  }

  /** Remove all pending flows belonging to a profile / instanceUid. */
  purgeForProfile({ profileId, instanceUid } = {}) {
    let removed = 0
    for (const [state, flow] of this.#flows) {
      if ((instanceUid && flow.instanceUid === instanceUid) || (profileId && flow.profileId === profileId)) {
        this.#flows.delete(state)
        removed += 1
      }
    }
    return removed
  }

  /**
   * Bind `(state, profileId, origin, instanceUid, codeVerifier)` before launching the browser.
   * @returns {{ state: string, profileId: string, instanceUid: string, origin: string }}
   */
  begin({ profileId, state, codeVerifier }) {
    assertProfileId(profileId)
    const profile = this.#registry.getProfile(profileId)
    if (!profile) throw new TypeError('unknown profile id')
    if (typeof state !== 'string' || !STATE_PATTERN.test(state)) {
      throw new TypeError('invalid auth state')
    }
    if (typeof codeVerifier !== 'string' || !VERIFIER_PATTERN.test(codeVerifier)) {
      throw new TypeError('invalid code verifier')
    }
    this.#sweep()
    if (this.#flows.has(state)) {
      throw new TypeError('duplicate auth state')
    }
    while (this.#flows.size >= MAX_PENDING_FLOWS) {
      this.#flows.delete(this.#flows.keys().next().value)
    }
    this.#flows.set(state, {
      profileId,
      instanceUid: profile.instanceUid,
      origin: profile.origin,
      codeVerifier,
      state,
      createdAt: this.#now(),
    })
    return {
      state,
      profileId,
      instanceUid: profile.instanceUid,
      origin: profile.origin,
    }
  }

  /**
   * Verify the exact `(state, profileId, origin, instanceUid)` binding and consume once.
   * Unknown `state` or triad mismatch returns null and NEVER consumes any live flow.
   * @returns {{profileId:string, instanceUid:string, origin:string, codeVerifier:string, state:string}|null}
   */
  resolveCallback({ state, profileHint, requireHint = true } = {}) {
    this.#sweep()
    if (typeof state !== 'string' || !STATE_PATTERN.test(state)) return null
    const flow = this.#flows.get(state)
    if (!flow) return null

    // Confirm the profile instance that started this flow is still registered with the same origin & uid.
    const live = this.#registry.getProfile(flow.profileId)
    if (!live || live.origin !== flow.origin || live.instanceUid !== flow.instanceUid) {
      this.#flows.delete(state)
      return null
    }

    const hasHint = profileHint !== undefined && profileHint !== null && profileHint !== ''
    if (requireHint && !hasHint) return null
    if (hasHint) {
      const canonical = validateProfileOrigin(profileHint)
      if (!canonical || canonical !== flow.origin) return null
      if (this.#registry.profileIdForOrigin(canonical) !== flow.profileId) return null
    }

    this.#flows.delete(state) // single use: replays find nothing
    return {
      profileId: flow.profileId,
      instanceUid: flow.instanceUid,
      origin: flow.origin,
      codeVerifier: flow.codeVerifier,
      state: flow.state,
    }
  }

  pendingCount() {
    this.#sweep()
    return this.#flows.size
  }

  dispose() {
    this.#unsubscribe?.()
  }
}
