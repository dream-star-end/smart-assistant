/**
 * Multi-instance ServerProfile support for the desktop client (OCV5-1168).
 *
 *  - Unambiguous length-prefixed storage keys (injective across all valid ids; e.g. ('a_', '1')
 *    and ('a', '_1') can never collide).
 *  - Credential keys bind BOTH a non-reusable `instanceUid` AND the canonical `origin`, so even
 *    across restarts a credential stored for one origin can never be read for another origin.
 *  - Profile deletion awaits credential & pending-flow purge without swallowing cleanup errors.
 *  - AuthFlowRegistry binds the exact `(state, profileId, origin, instanceUid, flowKind, accessToken?)`
 *    tuple BEFORE opening the browser; `createNativeAuthController` implements the real begin →
 *    deep-link callback → exchange → session access_token injection / GitHub link lifecycle.
 */
import { createHash, randomBytes } from 'node:crypto'
import * as defaultFs from 'node:fs/promises'
import path from 'node:path'

import { isLoopbackOAuthRedirectUri, startOAuthLoopbackServer } from './oauthLoopback.mjs'
import { ProfileOriginRegistry, isSafeExternalUrl, validateProfileOrigin } from './security-policy.mjs'

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const STATE_PATTERN = /^nat_[0-9a-f]{32}$/
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/
const VALID_FLOW_KINDS = new Set(['session', 'link'])
export const AUTH_FLOW_TTL_MS = 10 * 60 * 1000
const MAX_PENDING_FLOWS = 8
const CREDENTIALS_FILE_NAME = 'profile-credentials.enc'
export const NATIVE_REDIRECT_URI = 'openclaude://auth/callback'

export function isAllowedNativeRedirectUri(uri) {
  return uri === NATIVE_REDIRECT_URI || isLoopbackOAuthRedirectUri(uri)
}

function assertProfileId(profileId) {
  if (!ProfileOriginRegistry.isValidProfileId(profileId)) throw new TypeError('invalid profile id')
}

function assertInstanceUid(instanceUid) {
  if (!ProfileOriginRegistry.isValidInstanceUid(instanceUid)) {
    throw new TypeError('invalid profile instanceUid')
  }
}

function assertProfileOrigin(origin) {
  const canonical = validateProfileOrigin(origin)
  if (!canonical) throw new TypeError('invalid profile origin')
  return canonical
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
 * Native secure-storage (DPAPI / Keychain) key bound to `(profileId, instanceUid, origin, userId)`.
 * Encoding BOTH `instanceUid` AND canonical `origin` ensures cross-restart isolation: even if an
 * `instanceUid` or `profileId` were replayed against a different origin, the credential key never
 * resolves to another origin's refresh token.
 */
export function secureRefreshTokenKey(profileId, userId, instanceUid, origin) {
  assertProfileId(profileId)
  assertUserId(userId)
  assertInstanceUid(instanceUid)
  const canonicalOrigin = assertProfileOrigin(origin)
  return `openclaude.rt|${encodePart(profileId)}|${encodePart(instanceUid)}|${encodePart(canonicalOrigin)}|${encodePart(userId)}`
}

/** Alias matching architecture docs. */
export const buildProfileRefreshTokenKey = secureRefreshTokenKey

/** Exact inverse of secureRefreshTokenKey; returns null on any malformed / trailing input. */
export function parseSecureRefreshTokenKey(key) {
  const prefix = 'openclaude.rt|'
  if (typeof key !== 'string' || !key.startsWith(prefix)) return null
  const parts = decodeParts(key.slice(prefix.length), 4)
  if (!parts) return null
  const [profileId, instanceUid, origin, userId] = parts
  try {
    assertProfileId(profileId)
    assertInstanceUid(instanceUid)
    const canonical = assertProfileOrigin(origin)
    if (canonical !== origin) return null
    assertUserId(userId)
  } catch {
    return null
  }
  return { profileId, instanceUid, origin, userId }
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

function matchesProfileCredentialScope(
  parsed,
  { profileId, instanceUid, origin, excludeUserId } = {},
) {
  if (!parsed) return false
  if (
    excludeUserId !== undefined &&
    excludeUserId !== null &&
    String(excludeUserId).length > 0 &&
    parsed.userId === String(excludeUserId)
  ) {
    return false
  }
  if (instanceUid) return parsed.instanceUid === instanceUid
  if (profileId && origin) return parsed.profileId === profileId && parsed.origin === origin
  if (profileId && !origin) return parsed.profileId === profileId
  return false
}

/**
 * List stored refresh tokens matching a profile scope (used before purge so logout can revoke on
 * the server without keeping stale entries on disk).
 */
export async function listProfileCredentials(
  secureStore,
  { profileId, instanceUid, origin, excludeUserId } = {},
) {
  if (
    !secureStore ||
    typeof secureStore.keys !== 'function' ||
    typeof secureStore.get !== 'function'
  ) {
    throw new TypeError('secureStore with keys() and get() required')
  }
  const allKeys = await secureStore.keys()
  const entries = []
  for (const key of allKeys) {
    const parsed = parseSecureRefreshTokenKey(key)
    if (!matchesProfileCredentialScope(parsed, { profileId, instanceUid, origin, excludeUserId })) {
      continue
    }
    const refreshToken = await secureStore.get(key)
    if (typeof refreshToken === 'string' && refreshToken.length > 0) {
      entries.push({ key, ...parsed, refreshToken })
    }
  }
  return entries
}

/**
 * Delete all stored credentials belonging to a profile (optionally excluding `excludeUserId`).
 * Never swallows storage errors.
 */
export async function purgeProfileCredentials(
  secureStore,
  { profileId, instanceUid, origin, excludeUserId } = {},
) {
  if (!secureStore || typeof secureStore.keys !== 'function') {
    throw new TypeError('secureStore with keys() required for credential purge')
  }
  const allKeys = await secureStore.keys()
  let removed = 0
  for (const key of allKeys) {
    const parsed = parseSecureRefreshTokenKey(key)
    if (!matchesProfileCredentialScope(parsed, { profileId, instanceUid, origin, excludeUserId })) {
      continue
    }
    await secureStore.delete(key)
    removed += 1
  }
  return removed
}

/**
 * Wire automatic credential cleanup whenever a profile is unregistered from `registry`.
 * Returns the purge Promise directly (no silent catch!) so `await registry.unregisterProfile(id)`
 * awaits completion and propagates any storage I/O failure.
 */
export function bindProfileCredentialCleanup(registry, secureStore) {
  if (!(registry instanceof ProfileOriginRegistry)) throw new TypeError('registry required')
  return registry.onUnregister(({ profileId, instanceUid, origin }) =>
    purgeProfileCredentials(secureStore, { profileId, instanceUid, origin }),
  )
}

/**
 * Pending native logins and account-link flows.
 *
 * Security (T2 R1 + R2):
 *   - `begin({ profileId, state, codeVerifier, flowKind, accessToken? })` MUST be called BEFORE
 *     opening the browser, binding the exact `(state, profileId, origin, instanceUid, flowKind)`.
 *   - `resolveCallback({ state, profileHint })` looks up ONLY by exact `state`. An unknown `state`
 *     can NEVER fall back to `profile_hint` or consume any pending flow.
 *   - A mismatched `(state, profileId, origin)` triad is rejected WITHOUT consuming the flow.
 *   - Unregistering a profile immediately invalidates and removes all its pending flows.
 */
export class AuthFlowRegistry {
  #registry
  #now
  #flows = new Map() // state -> { profileId, instanceUid, origin, codeVerifier, state, flowKind, accessToken?, createdAt }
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
   * Bind `(state, profileId, origin, instanceUid, codeVerifier, flowKind, redirectUri, accessToken?)`
   * before launching the browser. For `flowKind === 'link'` (GitHub), `accessToken` is required so
   * the deferred exchange authenticates as the initiating user.
   */
  begin({
    profileId,
    state,
    codeVerifier,
    flowKind = 'session',
    accessToken,
    redirectUri = NATIVE_REDIRECT_URI,
  }) {
    assertProfileId(profileId)
    const profile = this.#registry.getProfile(profileId)
    if (!profile) throw new TypeError('unknown profile id')
    if (typeof state !== 'string' || !STATE_PATTERN.test(state)) {
      throw new TypeError('invalid auth state')
    }
    if (typeof codeVerifier !== 'string' || !VERIFIER_PATTERN.test(codeVerifier)) {
      throw new TypeError('invalid code verifier')
    }
    if (!VALID_FLOW_KINDS.has(flowKind)) {
      throw new TypeError('invalid flowKind')
    }
    if (!isAllowedNativeRedirectUri(redirectUri)) {
      throw new TypeError('invalid redirectUri')
    }
    if (flowKind === 'link' && (typeof accessToken !== 'string' || accessToken.length === 0)) {
      throw new TypeError('link flow requires initiating accessToken')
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
      flowKind,
      redirectUri,
      ...(typeof accessToken === 'string' && accessToken.length > 0 ? { accessToken } : {}),
      createdAt: this.#now(),
    })
    return {
      state,
      profileId,
      instanceUid: profile.instanceUid,
      origin: profile.origin,
      flowKind,
      redirectUri,
    }
  }

  /**
   * Verify the exact `(state, profileId, origin, instanceUid)` binding and consume once.
   * Unknown `state` or triad mismatch returns null and NEVER consumes any live flow.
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
      flowKind: flow.flowKind,
      redirectUri: flow.redirectUri,
      ...(flow.accessToken ? { accessToken: flow.accessToken } : {}),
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

/** Generate an RFC 7636 PKCE verifier + canonical 43-char S256 challenge. */
export function generatePkcePair() {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url')
  return { codeVerifier, codeChallenge }
}

/**
 * Desktop main-process native OAuth controller (T2 R2):
 *   - `beginNativeOAuthLogin`: calls `/api/auth/{linuxdo,github}/start` as native, extracts `state`,
 *     registers `(state, profileId, origin, instanceUid, codeVerifier, flowKind, accessToken?)` in
 *     `authFlows` BEFORE opening the external browser.
 *   - `handleAuthExchange`: exchanges a routed `openclaude://auth/callback` via `exchangeCode`,
 *     forwarding the initiating Bearer token on GitHub `link` flows, injecting the returned
 *     `accessToken` into the per-profile session token cache + `onSessionAccessToken` hook on
 *     login, and dispatching `onLinkComplete` on link.
 */
export function createNativeAuthController({
  registry,
  authFlows,
  secureStore,
  exchangeCode,
  fetchImpl = globalThis.fetch,
  openExternal,
  startLoopbackServer = startOAuthLoopbackServer,
  loopbackTimeoutMs,
  onFocusWindow,
  onSessionAccessToken,
  onLinkComplete,
  onAuthError,
  onNavigate,
} = {}) {
  if (!(registry instanceof ProfileOriginRegistry)) throw new TypeError('registry required')
  if (!(authFlows instanceof AuthFlowRegistry)) throw new TypeError('authFlows required')
  if (typeof exchangeCode !== 'function') throw new TypeError('exchangeCode required')

  const sessionTokens = new Map() // profileId -> { instanceUid, origin, userId, accessToken, accessExp }
  const activeLoopbacks = new Map() // state -> { profileId, instanceUid, handle }
  const profileClearEpochs = new Map() // profileId -> number

  function closeLoopbackForState(state) {
    if (!state) return
    const entry = activeLoopbacks.get(state)
    if (!entry) return
    activeLoopbacks.delete(state)
    void Promise.resolve(entry.handle?.close?.()).catch(() => {})
  }

  function closeAllLoopbacks() {
    for (const [state, entry] of activeLoopbacks) {
      activeLoopbacks.delete(state)
      void Promise.resolve(entry.handle?.close?.()).catch(() => {})
    }
  }

  function clearProfileSession(profileId) {
    if (typeof profileId !== 'string' || profileId.length === 0) return false
    profileClearEpochs.set(profileId, (profileClearEpochs.get(profileId) ?? 0) + 1)
    const hadToken = sessionTokens.delete(profileId)
    let closedLoopbacks = 0
    for (const [state, entry] of activeLoopbacks) {
      if (entry.profileId === profileId) {
        closeLoopbackForState(state)
        closedLoopbacks += 1
      }
    }
    const purgedFlows = authFlows.purgeForProfile({ profileId })
    return hadToken || closedLoopbacks > 0 || purgedFlows > 0
  }

  const unsub = registry.onUnregister(({ profileId, instanceUid }) => {
    const cur = sessionTokens.get(profileId)
    if (cur && cur.instanceUid === instanceUid) sessionTokens.delete(profileId)
    for (const [state, entry] of activeLoopbacks) {
      if (entry.profileId === profileId || (instanceUid && entry.instanceUid === instanceUid)) {
        closeLoopbackForState(state)
      }
    }
  })

  function getSessionAccessToken(profileId) {
    const entry = sessionTokens.get(profileId)
    if (!entry) return null
    const live = registry.getProfile(profileId)
    if (!live || live.instanceUid !== entry.instanceUid || live.origin !== entry.origin) {
      sessionTokens.delete(profileId)
      return null
    }
    return { ...entry }
  }

  async function handleLoopbackCallback(cbPayload) {
    if (!cbPayload || typeof cbPayload !== 'object') return
    closeLoopbackForState(cbPayload.state)
    if (cbPayload.kind === 'error') {
      const routed = authFlows.resolveCallback({
        state: cbPayload.state,
        profileHint: cbPayload.profileHint,
        requireHint: false,
      })
      if (!routed) return
      onAuthError?.({ ok: false, error: cbPayload.error }, routed)
      return
    }
    if (cbPayload.kind === 'code') {
      const routed = authFlows.resolveCallback({
        state: cbPayload.state,
        profileHint: cbPayload.profileHint,
        requireHint: false,
      })
      if (!routed) return
      await handleAuthExchange({
        ...routed,
        code: cbPayload.code,
      })
    }
  }

  async function beginNativeOAuthLogin({
    profileId = registry.activeProfileId,
    provider = 'browser',
    accessToken,
    openBrowser = true,
  } = {}) {
    const profile = registry.getProfile(profileId)
    if (!profile) return { ok: false, error: 'unknown-profile' }
    if (provider !== 'browser' && provider !== 'linuxdo' && provider !== 'github') {
      return { ok: false, error: 'unsupported-provider' }
    }
    const { codeVerifier, codeChallenge } = generatePkcePair()

    if (provider === 'browser') {
      const state = `nat_${randomBytes(16).toString('hex')}`
      let redirectUri = NATIVE_REDIRECT_URI
      let callbackMode = 'deep-link'
      let loopbackHandle = null

      if (typeof startLoopbackServer === 'function') {
        try {
          const started = await startLoopbackServer({
            expectedState: state,
            ...(Number.isFinite(loopbackTimeoutMs) ? { timeoutMs: loopbackTimeoutMs } : {}),
            onFocusWindow,
            onTimeout: () => {
              activeLoopbacks.delete(state)
            },
            onCallback: (cbPayload) => handleLoopbackCallback(cbPayload),
          })
          if (started && isLoopbackOAuthRedirectUri(started.redirectUri)) {
            loopbackHandle = started
            redirectUri = started.redirectUri
            callbackMode = 'loopback'
            activeLoopbacks.set(state, {
              profileId,
              instanceUid: profile.instanceUid,
              handle: started,
            })
          } else {
            await started?.close?.()
          }
        } catch {
          redirectUri = NATIVE_REDIRECT_URI
          callbackMode = 'deep-link'
          loopbackHandle = null
        }
      }

      try {
        authFlows.begin({
          profileId,
          state,
          codeVerifier,
          flowKind: 'session',
          redirectUri,
        })
      } catch (error) {
        closeLoopbackForState(state)
        if (loopbackHandle) await Promise.resolve(loopbackHandle.close?.()).catch(() => {})
        throw error
      }

      const authorizeParams = new URLSearchParams({
        client_mode: 'native',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        redirect_uri: redirectUri,
        state,
      })
      const authorizeUrl = `${profile.origin}/auth/native/authorize?${authorizeParams.toString()}`
      if (openBrowser && typeof openExternal === 'function') {
        openExternal(authorizeUrl)
      }
      return {
        ok: true,
        provider: 'browser',
        flowKind: 'session',
        callbackMode,
        redirectUri,
        profileId,
        instanceUid: profile.instanceUid,
        origin: profile.origin,
        state,
        authorizeUrl,
      }
    }

    if (provider === 'github') {
      const token = accessToken || getSessionAccessToken(profileId)?.accessToken
      if (typeof token !== 'string' || token.length === 0) {
        return { ok: false, error: 'access-token-required' }
      }
      const res = await fetchImpl(`${profile.origin}/api/auth/github/start`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-openclaude-client-mode': 'native',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          redirect_uri: NATIVE_REDIRECT_URI,
        }),
      })
      if (!res.ok) return { ok: false, status: res.status }
      const body = await res.json()
      if (typeof body?.authorizeUrl !== 'string' || typeof body?.state !== 'string') {
        return { ok: false, error: 'invalid-start-response' }
      }
      if (!isSafeExternalUrl(body.authorizeUrl, { allowMailto: false })) {
        return { ok: false, error: 'invalid-authorize-url' }
      }
      authFlows.begin({
        profileId,
        state: body.state,
        codeVerifier,
        flowKind: 'link',
        accessToken: token,
        redirectUri: NATIVE_REDIRECT_URI,
      })
      if (openBrowser && typeof openExternal === 'function') {
        openExternal(body.authorizeUrl)
      }
      return {
        ok: true,
        flowKind: 'link',
        profileId,
        instanceUid: profile.instanceUid,
        origin: profile.origin,
        state: body.state,
        authorizeUrl: body.authorizeUrl,
      }
    }

    // linuxdo login flow: GET start with redirect: 'manual' to capture server-minted `nat_` state BEFORE opening browser.
    const startParams = new URLSearchParams({
      client_mode: 'native',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      redirect_uri: NATIVE_REDIRECT_URI,
    })
    const res = await fetchImpl(`${profile.origin}/api/auth/linuxdo/start?${startParams.toString()}`, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'x-openclaude-client-mode': 'native' },
    })
    const location = res.headers?.get?.('location') ?? res.headers?.location ?? ''
    if (!location) return { ok: false, status: res.status, error: 'missing-authorize-location' }
    if (!isSafeExternalUrl(location, { allowMailto: false })) {
      return { ok: false, error: 'invalid-authorize-url' }
    }
    let authorizeUrl
    let state
    try {
      const parsedLoc = new URL(location)
      authorizeUrl = parsedLoc.href
      state = parsedLoc.searchParams.get('state') ?? ''
    } catch {
      return { ok: false, error: 'invalid-authorize-location' }
    }
    authFlows.begin({
      profileId,
      state,
      codeVerifier,
      flowKind: 'session',
      redirectUri: NATIVE_REDIRECT_URI,
    })
    if (openBrowser && typeof openExternal === 'function') {
      openExternal(authorizeUrl)
    }
    return {
      ok: true,
      flowKind: 'session',
      profileId,
      instanceUid: profile.instanceUid,
      origin: profile.origin,
      state,
      authorizeUrl,
    }
  }

  async function handleAuthExchange(parsed, { device } = {}) {
    closeLoopbackForState(parsed?.state)
    const startEpoch = profileClearEpochs.get(parsed?.profileId) ?? 0
    const exchanged = await exchangeCode({
      registry,
      profileId: parsed.profileId,
      instanceUid: parsed.instanceUid,
      code: parsed.code,
      codeVerifier: parsed.codeVerifier,
      redirectUri: parsed.redirectUri || NATIVE_REDIRECT_URI,
      accessToken: parsed.accessToken,
      device,
      secureStore,
      fetchImpl,
    })
    if (!exchanged.ok) {
      onAuthError?.(exchanged, parsed)
      return exchanged
    }
    if ((profileClearEpochs.get(parsed.profileId) ?? 0) !== startEpoch) {
      if (exchanged.kind === 'session' && secureStore && typeof secureStore.delete === 'function') {
        try {
          const key = secureRefreshTokenKey(
            parsed.profileId,
            exchanged.userId,
            parsed.instanceUid,
            parsed.origin,
          )
          await secureStore.delete(key)
        } catch {
          /* ignore best-effort cleanup failure */
        }
      }
      return { ok: false, error: 'session-cleared' }
    }
    if (exchanged.kind === 'link') {
      await onLinkComplete?.(exchanged, parsed)
      if (registry.activeProfileId === parsed.profileId) {
        onNavigate?.(`${parsed.origin}/?github_linked=1`, exchanged)
      }
      return exchanged
    }
    // Session login: inject access_token into per-profile session store + notify main process BEFORE navigating.
    const live = registry.getProfile(parsed.profileId)
    if (live && live.instanceUid === parsed.instanceUid && live.origin === parsed.origin) {
      sessionTokens.set(parsed.profileId, {
        instanceUid: parsed.instanceUid,
        origin: parsed.origin,
        userId: exchanged.userId,
        accessToken: exchanged.accessToken,
        accessExp: exchanged.accessExp,
      })
    }
    await onSessionAccessToken?.(exchanged, parsed)
    if (registry.activeProfileId === parsed.profileId) {
      onNavigate?.(`${parsed.origin}/?source=native_oauth`, exchanged)
    }
    return exchanged
  }

  return {
    beginNativeOAuthLogin,
    handleAuthExchange,
    getSessionAccessToken,
    clearProfileSession,
    closeLoopbackForState,
    activeLoopbackCount: () => activeLoopbacks.size,
    dispose() {
      closeAllLoopbacks()
      unsub?.()
    },
  }
}
