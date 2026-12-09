import { secureRefreshTokenKey } from './profileRegistry.mjs'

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
// Used for non-default ServerProfiles / mobile-style sessions where the HttpOnly cookie jar is not
// shared: the refresh token lives in OS secure storage under a (profileId, userId)-isolated key and
// travels only in `X-OpenClaude-Refresh-Token`; the server rotates it in the JSON response.

const NATIVE_HEADERS = Object.freeze({
  accept: 'application/json',
  'x-openclaude-client-mode': 'native',
})

function resolveProfileOrigin(registry, profileId) {
  const origin = registry?.originOf?.(profileId)
  return typeof origin === 'string' ? origin : null
}

/**
 * POST /api/auth/refresh as native. Persists the ROTATED refresh token before returning; a rotation
 * that cannot be persisted fails closed (the old token is already spent server-side).
 */
export async function refreshNativeProductAccessToken({
  registry,
  profileId,
  userId,
  secureStore,
  fetchImpl = globalThis.fetch,
} = {}) {
  const origin = resolveProfileOrigin(registry, profileId)
  if (!origin) return { ok: false, error: 'unknown-profile' }
  const key = secureRefreshTokenKey(profileId, userId)
  const refreshToken = await secureStore.get(key)
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
    return { ok: false, error: 'no-refresh-token' }
  }
  const response = await fetchImpl(`${origin}/api/auth/refresh`, {
    method: 'POST',
    redirect: 'error',
    headers: { ...NATIVE_HEADERS, 'x-openclaude-refresh-token': refreshToken },
  })
  if (!response.ok) {
    if (response.status === 401) await secureStore.delete(key)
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
  if (typeof body.refresh_token !== 'string' || !body.refresh_token) {
    return { ok: false, error: 'missing-refresh-token' }
  }
  await secureStore.set(key, body.refresh_token)
  return {
    ok: true,
    accessToken: body.access_token,
    accessExp: typeof body.access_exp === 'number' ? body.access_exp : undefined,
    refreshExp: typeof body.refresh_exp === 'number' ? body.refresh_exp : undefined,
  }
}

/**
 * POST /api/auth/oauth/exchange for a routed `auth-exchange` deep link. The tokens are stored under
 * the key of the profile that STARTED the login and the user the server returned.
 */
export async function exchangeNativeOAuthCode({
  registry,
  profileId,
  code,
  codeVerifier,
  device,
  secureStore,
  fetchImpl = globalThis.fetch,
} = {}) {
  const origin = resolveProfileOrigin(registry, profileId)
  if (!origin) return { ok: false, error: 'unknown-profile' }
  const payload = { code, code_verifier: codeVerifier, redirect_uri: 'openclaude://auth/callback' }
  if (device) {
    payload.device_id = device.deviceId
    payload.device_public_key = device.publicKey
  }
  const response = await fetchImpl(`${origin}/api/auth/oauth/exchange`, {
    method: 'POST',
    redirect: 'error',
    headers: { ...NATIVE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!response.ok) return { ok: false, status: response.status }
  let body
  try {
    body = await response.json()
  } catch {
    return { ok: false, error: 'invalid-json' }
  }
  if (typeof body?.access_token !== 'string' || typeof body?.refresh_token !== 'string') {
    return { ok: false, error: 'missing-token' }
  }
  const userId = body.user?.id
  if (typeof userId !== 'string' && typeof userId !== 'number') return { ok: false, error: 'missing-user' }
  let storageKey
  try {
    storageKey = secureRefreshTokenKey(profileId, String(userId))
  } catch {
    return { ok: false, error: 'invalid-user' }
  }
  await secureStore.set(storageKey, body.refresh_token)
  return {
    ok: true,
    profileId,
    userId: String(userId),
    accessToken: body.access_token,
    accessExp: typeof body.access_exp === 'number' ? body.access_exp : undefined,
    user: body.user,
  }
}
