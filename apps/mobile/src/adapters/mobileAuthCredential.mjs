const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const KEY_PREFIX = 'openclaude.mobile.rt|'
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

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

export function normalizeMobileOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0) {
    throw new TypeError('invalid origin')
  }
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    throw new TypeError('invalid origin')
  }
  const isHttps = parsed.protocol === 'https:'
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  if (!isHttps && !isLoopbackHttp) {
    throw new TypeError('origin must use https (or loopback http)')
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('origin must not include credentials')
  }
  return parsed.origin
}

function assertProfileId(profileId) {
  if (typeof profileId !== 'string' || !PROFILE_ID_PATTERN.test(profileId)) {
    throw new TypeError('invalid profileId')
  }
}

function assertUserId(userId) {
  if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) {
    throw new TypeError('invalid userId')
  }
}

/**
 * Injective Keychain/Keystore storage key isolated by `(profileId, origin, userId)`.
 * Length-prefixed encoding prevents collisions across arbitrary valid identifiers.
 */
export function buildMobileRefreshTokenKey({ profileId, origin, userId }) {
  assertProfileId(profileId)
  const canonicalOrigin = normalizeMobileOrigin(origin)
  assertUserId(userId)
  return `${KEY_PREFIX}${encodePart(profileId)}|${encodePart(canonicalOrigin)}|${encodePart(userId)}`
}

export function parseMobileRefreshTokenKey(key) {
  if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX)) return null
  const parts = decodeParts(key.slice(KEY_PREFIX.length), 3)
  if (!parts) return null
  const [profileId, origin, userId] = parts
  try {
    assertProfileId(profileId)
    const canonical = normalizeMobileOrigin(origin)
    if (canonical !== origin) return null
    assertUserId(userId)
  } catch {
    return null
  }
  return { profileId, origin, userId }
}

/** In-memory Keychain/Keystore bridge for pure-Node testing and local harness runs. */
export function createMemorySecureStorageBridge() {
  const store = new Map()
  return {
    kind: 'memory-secure-bridge',
    async get({ key }) {
      return { value: store.has(key) ? store.get(key) : null }
    },
    async set({ key, value }) {
      store.set(key, String(value))
    },
    async remove({ key }) {
      store.delete(key)
    },
    async keys() {
      return { keys: [...store.keys()] }
    },
  }
}

/**
 * Mobile AuthCredentialAdapter backed by an injected Keychain (iOS) / Keystore (Android)
 * plugin bridge. Supports either explicit `{ profileId, origin, userId }` scope objects or
 * a `profileId` string resolved via `resolveScope(profileId)`.
 */
export function createMobileAuthCredentialAdapter({
  bridge = createMemorySecureStorageBridge(),
  resolveScope,
  now = () => Date.now(),
} = {}) {
  if (
    !bridge ||
    typeof bridge.get !== 'function' ||
    typeof bridge.set !== 'function' ||
    typeof bridge.remove !== 'function'
  ) {
    throw new TypeError('secure storage bridge with get/set/remove is required')
  }

  function resolveKey(scopeOrProfileId, explicitUserId) {
    if (scopeOrProfileId && typeof scopeOrProfileId === 'object') {
      return buildMobileRefreshTokenKey({
        ...scopeOrProfileId,
        ...(explicitUserId !== undefined ? { userId: explicitUserId } : {}),
      })
    }
    if (typeof scopeOrProfileId === 'string' && typeof resolveScope === 'function') {
      const resolved = resolveScope(scopeOrProfileId)
      if (!resolved || typeof resolved !== 'object') {
        throw new TypeError(`unable to resolve credential scope for profileId: ${scopeOrProfileId}`)
      }
      return buildMobileRefreshTokenKey({
        profileId: resolved.profileId ?? scopeOrProfileId,
        origin: resolved.origin,
        userId: explicitUserId ?? resolved.userId,
      })
    }
    throw new TypeError(
      'credential scope { profileId, origin, userId } or resolveScope(profileId) required',
    )
  }

  async function readRaw(key) {
    const result = await bridge.get({ key })
    const raw = typeof result === 'string' ? result : result?.value ?? null
    if (typeof raw !== 'string' || raw.length === 0) return null
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed.token !== 'string' || parsed.token.length === 0) return null
      return {
        token: parsed.token,
        exp: typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp : null,
      }
    } catch {
      return null
    }
  }

  return {
    mode: /** @type {'token'} */ ('token'),

    async getRefreshTokenRecord(scopeOrProfileId, userId) {
      const key = resolveKey(scopeOrProfileId, userId)
      const record = await readRaw(key)
      if (!record) return null
      if (record.exp !== null && record.exp <= now()) {
        await bridge.remove({ key })
        return null
      }
      return record
    },

    async getRefreshToken(scopeOrProfileId, userId) {
      const record = await this.getRefreshTokenRecord(scopeOrProfileId, userId)
      return record ? record.token : null
    },

    async setRefreshToken(scopeOrProfileId, token, exp, userId) {
      if (typeof token !== 'string' || token.length === 0) {
        throw new TypeError('refresh token must be a non-empty string')
      }
      if (exp !== undefined && (typeof exp !== 'number' || !Number.isFinite(exp))) {
        throw new TypeError('exp must be a finite number when provided')
      }
      const key = resolveKey(scopeOrProfileId, userId)
      const payload = JSON.stringify({
        token,
        ...(exp !== undefined ? { exp } : {}),
      })
      await bridge.set({ key, value: payload })
    },

    async clearRefreshToken(scopeOrProfileId, userId) {
      const key = resolveKey(scopeOrProfileId, userId)
      await bridge.remove({ key })
    },

    async purgeProfileCredentials({ profileId, origin } = {}) {
      if (typeof bridge.keys !== 'function') return 0
      assertProfileId(profileId)
      const canonicalOrigin = origin ? normalizeMobileOrigin(origin) : null
      const listed = await bridge.keys()
      const allKeys = Array.isArray(listed) ? listed : Array.isArray(listed?.keys) ? listed.keys : []
      let removed = 0
      for (const key of allKeys) {
        const parsed = parseMobileRefreshTokenKey(key)
        if (!parsed) continue
        if (parsed.profileId !== profileId) continue
        if (canonicalOrigin && parsed.origin !== canonicalOrigin) continue
        await bridge.remove({ key })
        removed += 1
      }
      return removed
    },
  }
}
