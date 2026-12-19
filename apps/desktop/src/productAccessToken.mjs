import {
  listProfileCredentials,
  purgeProfileCredentials,
  secureRefreshTokenKey,
} from './profileRegistry.mjs'
import { validateProfileOrigin } from './security-policy.mjs'

/**
 * Product WebContentsView keeps the access JWT in renderer memory.
 * Refresh is the same cookie path as web-react `POST /api/auth/refresh`
 * (HttpOnly __Host-* cookie on the product partition).
 */
export function createSessionCookieFetch(electronSession) {
  if (!electronSession || typeof electronSession.fetch !== 'function') {
    return globalThis.fetch.bind(globalThis)
  }
  return (url, init = {}) => electronSession.fetch(url, { ...init, credentials: 'include' })
}

export async function refreshProductAccessToken({
  publicOrigin,
  fetchImpl = globalThis.fetch,
} = {}) {
  const origin = String(publicOrigin || '').replace(/\/$/, '')
  if (!origin) return { ok: false, error: 'publicOrigin required' }
  const response = await fetchImpl(`${origin}/api/auth/refresh`, {
    method: 'POST',
    headers: { accept: 'application/json' },
  })
  if (!response.ok) {
    return { ok: false, status: response.status }
  }
  let body
  try {
    body = await response.json()
  } catch {
    return { ok: false, error: 'invalid-json' }
  }
  if (typeof body?.access_token !== 'string' || !body.access_token) {
    return { ok: false, error: 'missing-token' }
  }
  return {
    ok: true,
    accessToken: body.access_token,
    accessExp: typeof body.access_exp === 'number' ? body.access_exp : undefined,
  }
}

// ─── Native (header/body) channel — OCV5-1168 ───────────────────────────────
// Used for multi-profile / native sessions where the HttpOnly cookie jar is not shared: the refresh
// token lives in OS secure storage under a `(profileId, instanceUid, userId)`-isolated key and
// travels only in `X-OpenClaude-Refresh-Token`; the server rotates it in the JSON response.
//
// Security (T2 P1):
//   - Concurrent refreshes for the same `(profileId, instanceUid, origin, userId)` are serialized.
//   - A `401 REFRESH_RACE` never deletes the stored token.
//   - Terminal `401` deletion uses compare-and-delete (only removes if the stored token is still
//     the exact failed token), so a late 401 can never wipe a newer rotated token.

const NATIVE_HEADERS = Object.freeze({
  accept: 'application/json',
  'x-openclaude-client-mode': 'native',
})

const refreshQueues = new Map() // lockKey -> Promise<void>

function serializeRefresh(lockKey, task) {
  const previous = refreshQueues.get(lockKey) ?? Promise.resolve()
  const run = previous.then(task, task)
  const cleanup = run.then(
    () => {
      if (refreshQueues.get(lockKey) === cleanup) refreshQueues.delete(lockKey)
    },
    () => {
      if (refreshQueues.get(lockKey) === cleanup) refreshQueues.delete(lockKey)
    },
  )
  refreshQueues.set(lockKey, cleanup)
  return run
}

function resolveLiveProfile(registry, profileId, expectedInstanceUid) {
  const profile = registry?.getProfile?.(profileId)
  if (!profile || typeof profile.origin !== 'string' || typeof profile.instanceUid !== 'string') {
    return null
  }
  if (expectedInstanceUid !== undefined && profile.instanceUid !== expectedInstanceUid) {
    return null
  }
  return profile
}

async function deleteTokenIfUnchanged(secureStore, key, expectedToken) {
  if (typeof secureStore.deleteIfEquals === 'function') {
    return secureStore.deleteIfEquals(key, expectedToken)
  }
  const current = await secureStore.get(key)
  if (current === expectedToken) {
    await secureStore.delete(key)
    return true
  }
  return false
}

/**
 * POST /api/auth/refresh as native. Serialized per `(profileId, instanceUid, origin, userId)`;
 * persists the ROTATED refresh token before returning and never lets a race / stale 401 wipe a
 * newer token.
 */
export async function refreshNativeProductAccessToken({
  registry,
  profileId,
  instanceUid,
  userId,
  secureStore,
  fetchImpl = globalThis.fetch,
} = {}) {
  const initialProfile = resolveLiveProfile(registry, profileId, instanceUid)
  if (!initialProfile) return { ok: false, error: 'unknown-profile' }

  let key
  try {
    key = secureRefreshTokenKey(profileId, String(userId), initialProfile.instanceUid, initialProfile.origin)
  } catch {
    return { ok: false, error: 'invalid-key' }
  }
  const lockKey = key

  return serializeRefresh(lockKey, async () => {
    // Re-check profile liveness after waiting in the queue (could have been unregistered).
    const liveProfile = resolveLiveProfile(registry, profileId, initialProfile.instanceUid)
    if (!liveProfile || liveProfile.origin !== initialProfile.origin) {
      return { ok: false, error: 'unknown-profile' }
    }
    const refreshToken = await secureStore.get(key)
    if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
      return { ok: false, error: 'no-refresh-token' }
    }
    const response = await fetchImpl(`${liveProfile.origin}/api/auth/refresh`, {
      method: 'POST',
      redirect: 'error',
      headers: { ...NATIVE_HEADERS, 'x-openclaude-refresh-token': refreshToken },
    })
    if (!response.ok) {
      let errorCode
      try {
        const errBody = await response.json()
        if (typeof errBody?.error?.code === 'string') errorCode = errBody.error.code
      } catch {
        /* non-JSON error body */
      }
      if (response.status === 401) {
        if (errorCode === 'REFRESH_RACE') {
          return { ok: false, status: 401, errorCode, retryable: true }
        }
        await deleteTokenIfUnchanged(secureStore, key, refreshToken)
      }
      return {
        ok: false,
        status: response.status,
        ...(errorCode ? { errorCode } : {}),
      }
    }
    let body
    try {
      body = await response.json()
    } catch {
      return { ok: false, error: 'invalid-json' }
    }
    if (typeof body?.access_token !== 'string' || !body.access_token) {
      return { ok: false, error: 'missing-token' }
    }
    if (typeof body.refresh_token !== 'string' || !body.refresh_token) {
      return { ok: false, error: 'missing-refresh-token' }
    }
    // Never write back credentials for a profile that was deleted or logged out mid-flight.
    const stillLive = resolveLiveProfile(registry, profileId, initialProfile.instanceUid)
    if (!stillLive || stillLive.origin !== initialProfile.origin) {
      return { ok: false, error: 'profile-removed' }
    }
    const currentStored = await secureStore.get(key)
    if (currentStored !== refreshToken) {
      if (currentStored === null) {
        void revokeNativeRefreshToken({
          origin: liveProfile.origin,
          refreshToken: body.refresh_token,
          fetchImpl,
        })
        return { ok: false, error: 'session-cleared' }
      }
      return { ok: false, error: 'token-superseded' }
    }
    await secureStore.set(key, body.refresh_token)
    return {
      ok: true,
      accessToken: body.access_token,
      accessExp: typeof body.access_exp === 'number' ? body.access_exp : undefined,
      refreshExp: typeof body.refresh_exp === 'number' ? body.refresh_exp : undefined,
    }
  })
}

/**
 * POST /api/auth/oauth/exchange for a routed `auth-exchange` deep link.
 * Handles BOTH valid server terminal shapes:
 *   - Session login (`{ access_token, refresh_token, user }`): stores rotated token under the
 *     `(profileId, instanceUid, userId)` key of the profile that started the login.
 *   - Account link (`{ linked, user }`, e.g. GitHub): returns `{ ok: true, kind: 'link', ... }`
 *     without requiring or overwriting any refresh token.
 */
export async function exchangeNativeOAuthCode({
  registry,
  profileId,
  instanceUid,
  code,
  codeVerifier,
  redirectUri = 'openclaude://auth/callback',
  device,
  accessToken,
  secureStore,
  fetchImpl = globalThis.fetch,
} = {}) {
  const profile = resolveLiveProfile(registry, profileId, instanceUid)
  if (!profile) return { ok: false, error: 'unknown-profile' }
  const payload = {
    code,
    code_verifier: codeVerifier,
    redirect_uri:
      typeof redirectUri === 'string' && redirectUri.length > 0
        ? redirectUri
        : 'openclaude://auth/callback',
  }
  if (device) {
    payload.device_id = device.deviceId
    payload.device_public_key = device.publicKey
    if (device.certPem && device.certProof && device.certProofAt) {
      payload.device_cert_pem = device.certPem
      payload.device_cert_proof = device.certProof
      payload.device_cert_proof_at = device.certProofAt
    }
  }
  const headers = { ...NATIVE_HEADERS, 'content-type': 'application/json' }
  if (typeof accessToken === 'string' && accessToken.length > 0) {
    headers.authorization = `Bearer ${accessToken}`
  }
  const response = await fetchImpl(`${profile.origin}/api/auth/oauth/exchange`, {
    method: 'POST',
    redirect: 'error',
    headers,
    body: JSON.stringify(payload),
  })
  if (!response.ok) return { ok: false, status: response.status }
  let body
  try {
    body = await response.json()
  } catch {
    return { ok: false, error: 'invalid-json' }
  }
  const userId = body?.user?.id
  if (typeof userId !== 'string' && typeof userId !== 'number') {
    return { ok: false, error: 'missing-user' }
  }
  const normalizedUserId = String(userId)

  // Terminal state 1: account-linking confirmation (e.g. GitHub).
  if (typeof body?.linked === 'string' && body.linked.length > 0) {
    return {
      ok: true,
      kind: 'link',
      linked: body.linked,
      profileId,
      instanceUid: profile.instanceUid,
      userId: normalizedUserId,
      user: body.user,
    }
  }

  // Terminal state 2: native login session.
  if (
    typeof body?.access_token !== 'string' ||
    !body.access_token ||
    typeof body?.refresh_token !== 'string' ||
    !body.refresh_token
  ) {
    return { ok: false, error: 'missing-token' }
  }
  let storageKey
  try {
    storageKey = secureRefreshTokenKey(profileId, normalizedUserId, profile.instanceUid, profile.origin)
  } catch {
    return { ok: false, error: 'invalid-user' }
  }
  const stillLive = resolveLiveProfile(registry, profileId, profile.instanceUid)
  if (!stillLive || stillLive.origin !== profile.origin) {
    return { ok: false, error: 'profile-removed' }
  }
  await secureStore.set(storageKey, body.refresh_token)
  return {
    ok: true,
    kind: 'session',
    profileId,
    instanceUid: profile.instanceUid,
    origin: profile.origin,
    userId: normalizedUserId,
    accessToken: body.access_token,
    accessExp: typeof body.access_exp === 'number' ? body.access_exp : undefined,
    refreshExp: typeof body.refresh_exp === 'number' ? body.refresh_exp : undefined,
    user: body.user,
  }
}

/**
 * Establish an embedded WebView HttpOnly cookie session (`oc_rt` + `oc_session`) from a
 * completed Native PKCE exchange, without consuming or rotating the native DPAPI refresh token.
 * Calls `POST ${origin}/api/auth/native/web-session` first; falls back to legacy
 * `POST ${origin}/api/auth/session` only when the server returns 404.
 */
export async function establishNativeWebSession({
  origin,
  accessToken,
  refreshToken,
  fetchImpl = globalThis.fetch,
} = {}) {
  const canonical = validateProfileOrigin(origin)
  if (!canonical) return { ok: false, error: 'invalid-origin' }
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    return { ok: false, error: 'missing-access-token' }
  }

  const nativeHeaders = {
    accept: 'application/json',
    'x-openclaude-client-mode': 'native',
    authorization: `Bearer ${accessToken}`,
  }
  if (typeof refreshToken === 'string' && refreshToken.length > 0) {
    nativeHeaders['x-openclaude-refresh-token'] = refreshToken
  }

  const response = await fetchImpl(`${canonical}/api/auth/native/web-session`, {
    method: 'POST',
    headers: nativeHeaders,
  })
  if (response.ok) {
    return { ok: true, endpoint: 'native-web-session', status: response.status }
  }

  if (response.status === 404) {
    const legacy = await fetchImpl(`${canonical}/api/auth/session`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
    })
    return {
      ok: legacy.ok === true,
      endpoint: 'legacy-session',
      status: legacy.status,
    }
  }

  return { ok: false, endpoint: 'native-web-session', status: response.status }
}

/**
 * Resolve a fresh product access token for the active profile (e.g. for runtime-manifest fetch
 * or routing-mode sync). Prefers native refresh token renewal when a native session exists, and
 * falls back to the product partition's HttpOnly cookie refresh.
 */
export async function resolveActiveProductAccessToken({
  registry,
  profileId = registry?.activeProfileId,
  userId,
  secureStore,
  sessionFetch,
  nativeFetch = globalThis.fetch,
} = {}) {
  const profile = resolveLiveProfile(registry, profileId)
  if (!profile) return { ok: false, error: 'unknown-profile' }

  if (secureStore && (typeof userId === 'string' || typeof userId === 'number') && String(userId).length > 0) {
    const refreshed = await refreshNativeProductAccessToken({
      registry,
      profileId,
      instanceUid: profile.instanceUid,
      userId: String(userId),
      secureStore,
      fetchImpl: nativeFetch,
    })
    if (refreshed.ok) {
      return { ...refreshed, channel: 'native' }
    }
  }

  if (typeof sessionFetch === 'function') {
    const cookieResult = await refreshProductAccessToken({
      publicOrigin: profile.origin,
      fetchImpl: sessionFetch,
    })
    if (cookieResult.ok) {
      return { ...cookieResult, channel: 'cookie' }
    }
    return { ...cookieResult, channel: 'cookie' }
  }

  return { ok: false, error: 'no-token-channel' }
}

// limit-registered: desktop.auth.native_logout_timeout_ms
export const NATIVE_LOGOUT_TIMEOUT_MS = 5000

/**
 * Revoke a Native DPAPI refresh token on the server via `POST ${origin}/api/auth/logout`
 * using the native header contract (`X-OpenClaude-Client-Mode: native` +
 * `X-OpenClaude-Refresh-Token`). Never throws; returns `{ ok, status?, error? }`.
 */
export async function revokeNativeRefreshToken({
  origin,
  refreshToken,
  fetchImpl = globalThis.fetch,
  timeoutMs = NATIVE_LOGOUT_TIMEOUT_MS,
} = {}) {
  const canonical = validateProfileOrigin(origin)
  if (!canonical) return { ok: false, error: 'invalid-origin' }
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
    return { ok: false, error: 'missing-refresh-token' }
  }
  try {
    const init = {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...NATIVE_HEADERS,
        'x-openclaude-refresh-token': refreshToken,
      },
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof AbortSignal?.timeout === 'function') {
      init.signal = AbortSignal.timeout(timeoutMs)
    }
    const response = await fetchImpl(`${canonical}/api/auth/logout`, init)
    return { ok: response.ok === true, status: response.status }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'network-error',
    }
  }
}

/**
 * Clear and revoke Native DPAPI refresh token(s) + in-memory session state for a profile.
 *
 * Order of operations:
 *   1. Synchronously evict in-memory `lastNativeUserIdByProfile` and `nativeAuthController`
 *      session state BEFORE any await so concurrent callers (Pilot, GitHub link) cannot reuse
 *      logged-out or mismatched-user tokens.
 *   2. Snapshot stored Native RTs matching `(profileId, instanceUid, origin)` (optionally excluding
 *      `excludeUserId`) and immediately purge them from `secureStore` before any network call.
 *   3. Asynchronously send `POST ${origin}/api/auth/logout` (native headers, bounded timeout,
 *      swallowed network errors) so server RT revocation never blocks local cleanup.
 */
export async function clearNativeProfileSession({
  registry,
  profileId = registry?.activeProfileId,
  instanceUid,
  origin,
  secureStore,
  lastNativeUserIdByProfile,
  nativeAuthController,
  fetchImpl = globalThis.fetch,
  timeoutMs = NATIVE_LOGOUT_TIMEOUT_MS,
  excludeUserId,
} = {}) {
  const liveProfile = typeof profileId === 'string' ? registry?.getProfile?.(profileId) : null
  const resolvedInstanceUid = instanceUid ?? liveProfile?.instanceUid
  const resolvedOrigin = origin ?? liveProfile?.origin
  const excluded =
    excludeUserId !== undefined && excludeUserId !== null && String(excludeUserId).length > 0
      ? String(excludeUserId)
      : null

  // 1. Synchronously clear in-memory tracking & cached session access_token.
  if (typeof profileId === 'string' && profileId.length > 0) {
    if (lastNativeUserIdByProfile && typeof lastNativeUserIdByProfile.get === 'function') {
      const tracked = lastNativeUserIdByProfile.get(profileId)
      if (excluded === null || (tracked !== undefined && String(tracked) !== excluded)) {
        lastNativeUserIdByProfile.delete(profileId)
      }
    }
    if (nativeAuthController && typeof nativeAuthController.clearProfileSession === 'function') {
      const cached = nativeAuthController.getSessionAccessToken?.(profileId)
      if (excluded === null || (cached && String(cached.userId) !== excluded)) {
        nativeAuthController.clearProfileSession(profileId)
      }
    }
  }

  if (!secureStore || (!profileId && !resolvedInstanceUid)) {
    return { removed: 0, revokedCount: 0, revokePromise: Promise.resolve([]) }
  }

  const scope = {
    profileId,
    instanceUid: resolvedInstanceUid,
    origin: resolvedOrigin,
    excludeUserId: excluded ?? undefined,
  }

  // 2. Read stored Native RTs then immediately purge local storage before network I/O.
  let entries = []
  try {
    entries = await listProfileCredentials(secureStore, scope)
  } catch {
    entries = []
  }
  let removed = 0
  try {
    removed = await purgeProfileCredentials(secureStore, scope)
  } catch {
    removed = 0
  }

  // 3. Fire-and-forget server-side revocation (bounded timeout, errors ignored).
  const revokePromise = Promise.all(
    entries.map((entry) =>
      revokeNativeRefreshToken({
        origin: entry.origin,
        refreshToken: entry.refreshToken,
        fetchImpl,
        timeoutMs,
      }).catch(() => ({ ok: false, error: 'network-error' })),
    ),
  )
  void revokePromise.catch(() => {})

  return {
    removed,
    revokedCount: entries.length,
    revokePromise,
  }
}

