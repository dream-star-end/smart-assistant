import {
  DEFAULT_PENDING_DECISIONS_POLL_MS,
  DEFAULT_PENDING_DECISIONS_THROTTLE_MS,
  DEFAULT_PENDING_DECISIONS_WS_POLL_MS,
  PENDING_DECISION_SOURCES,
  createPendingDecisionsController,
  isInteractiveOnlyPendingDecision,
} from './vendor/pendingDecisionsCore.mjs'
import { validateProfileOrigin } from './security-policy.mjs'

const API_PATH = '/api/me/pending-decisions'
const REFRESH_PATH = '/api/auth/refresh'
const ALLOWED_SOURCES = new Set(PENDING_DECISION_SOURCES)
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const SYSTEM_ACTION_RE = /^(?:system_action|system_proposal)(?::|$)/i

function normalizeProfileScope({ profileId, origin, authEpoch }) {
  if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
    throw new TypeError('valid desktop profileId is required')
  }
  const canonicalOrigin = validateProfileOrigin(origin)
  if (!canonicalOrigin) throw new TypeError('valid desktop profile origin is required')
  const epoch = typeof authEpoch === 'number' && Number.isInteger(authEpoch) && authEpoch >= 0 ? authEpoch : 1
  return { profileId, origin: canonicalOrigin, authEpoch: epoch }
}

function isAllowedDecisionId(id) {
  if (typeof id !== 'string') return false
  const trimmed = id.trim()
  if (!trimmed || SYSTEM_ACTION_RE.test(trimmed)) return false
  const colon = trimmed.indexOf(':')
  return colon <= 0 || ALLOWED_SOURCES.has(trimmed.slice(0, colon))
}

const makeBridgeError = (status, message, staleAuth = false) =>
  Object.assign(new Error(message), { status, ...(staleAuth ? { staleAuth: true } : {}) })

/**
 * Desktop shell Pending Decisions bridge backed by `@openclaude/client-core`.
 * Enforces `profileId × authEpoch` isolation via a monotonic composite epoch fence.
 */
export function createDesktopPendingDecisionsBridge({
  profileId = 'prod', origin, clientVersion = '0.5.0', authEpoch = 1,
  getAuthEpoch, getAccessToken, authSession, authCredential, runtimeEnv,
  fetchImpl = globalThis.fetch,
  fallbackPollMs = DEFAULT_PENDING_DECISIONS_POLL_MS,
  wsFallbackPollMs = DEFAULT_PENDING_DECISIONS_WS_POLL_MS,
  throttleMs = DEFAULT_PENDING_DECISIONS_THROTTLE_MS,
  initialActive = false, now, setTimeout, clearTimeout, onResolved,
} = {}) {
  const transportFetch =
    runtimeEnv && typeof runtimeEnv.fetch === 'function' ? (input, init) => runtimeEnv.fetch(input, init) : fetchImpl
  if (typeof transportFetch !== 'function') {
    throw new TypeError('fetch implementation or desktop runtimeEnv is required')
  }

  let scope = normalizeProfileScope({
    profileId, origin,
    authEpoch: typeof getAuthEpoch === 'function' ? getAuthEpoch(profileId) : authEpoch,
  })
  let authenticated = true
  let compositeEpoch = 1
  let lastIsolationKey = `${scope.profileId}:${scope.authEpoch}`
  let cachedAccess = null // { epoch, token }
  let inFlightRefresh = null // { epoch, promise }

  const invalidateAccessCache = () => {
    cachedAccess = null
    inFlightRefresh = null
  }

  const resolveCallerEpoch = () => (typeof getAuthEpoch === 'function' ? getAuthEpoch(scope.profileId) : scope.authEpoch)
  function syncCompositeEpoch() {
    const callerEpoch = resolveCallerEpoch()
    const nextKey = `${scope.profileId}:${callerEpoch}`
    if (nextKey !== lastIsolationKey) {
      lastIsolationKey = nextKey
      scope = { ...scope, authEpoch: callerEpoch }
      compositeEpoch += 1
      invalidateAccessCache()
    }
    return compositeEpoch
  }

  async function exchangeRefreshForAccessToken(reqScope, reqComposite) {
    if (cachedAccess && cachedAccess.epoch === reqComposite) return cachedAccess.token
    if (inFlightRefresh && inFlightRefresh.epoch === reqComposite) return inFlightRefresh.promise
    const promise = (async () => {
      const refreshToken = await authCredential.getRefreshToken(reqScope.profileId)
      if (typeof refreshToken !== 'string' || !refreshToken || !authenticated || syncCompositeEpoch() !== reqComposite) {
        return null
      }
      const res = await transportFetch(`${reqScope.origin}${REFRESH_PATH}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          accept: 'application/json',
          'x-openclaude-client-mode': 'native',
          'x-openclaude-refresh-token': refreshToken,
          'x-openclaude-client-kind': 'desktop',
          'x-openclaude-client-version': String(clientVersion || '0.5.0'),
        },
      })
      if (!res.ok) return null
      let body
      try { body = await res.json() } catch { return null }
      if (typeof body?.access_token !== 'string' || !body.access_token) return null
      if (!authenticated || syncCompositeEpoch() !== reqComposite) return null
      if (typeof body.refresh_token === 'string' && body.refresh_token && typeof authCredential.setRefreshToken === 'function') {
        await authCredential.setRefreshToken(reqScope.profileId, body.refresh_token, typeof body.refresh_exp === 'number' ? body.refresh_exp : undefined)
      }
      cachedAccess = { epoch: reqComposite, token: body.access_token }
      return body.access_token
    })().finally(() => {
      if (inFlightRefresh?.epoch === reqComposite) inFlightRefresh = null
    })
    inFlightRefresh = { epoch: reqComposite, promise }
    return promise
  }

  async function resolveAccessJwt(reqScope, reqComposite) {
    if (typeof getAccessToken === 'function') {
      return getAccessToken({ ...reqScope, isolationKey: lastIsolationKey })
    }
    if (authSession && typeof authSession.getAccessToken === 'function') {
      return authSession.getAccessToken()
    }
    if (authCredential && typeof authCredential.getRefreshToken === 'function') {
      return exchangeRefreshForAccessToken(reqScope, reqComposite)
    }
    return null
  }

  async function requestJson(path, init) {
    const reqComposite = syncCompositeEpoch()
    const reqScope = { ...scope }
    if (!authenticated) throw makeBridgeError(401, 'desktop profile unauthenticated', true)
    const token = await resolveAccessJwt(reqScope, reqComposite)
    if (!token || !authenticated || syncCompositeEpoch() !== reqComposite) {
      throw makeBridgeError(401, 'desktop access token unavailable or stale', true)
    }
    const res = await transportFetch(`${reqScope.origin}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'x-openclaude-client-kind': 'desktop',
        'x-openclaude-client-version': String(clientVersion || '0.5.0'),
        ...(init.headers ?? {}),
      },
    })
    if (res.status === 401 && cachedAccess?.epoch === reqComposite) invalidateAccessCache()
    if (!res.ok) throw makeBridgeError(res.status, `http-${res.status}`, res.status === 401)
    return res.json()
  }

  const controller = createPendingDecisionsController({
    getAuthEpoch: () => syncCompositeEpoch(),
    isAuthenticated: () => authenticated,
    fetchList: () => requestJson(`${API_PATH}?status=pending`, { method: 'GET' }),
    resolveItem: (id, payload) => {
      if (!isAllowedDecisionId(id)) return Promise.reject(makeBridgeError(400, 'blocked-system-action'))
      return requestJson(`${API_PATH}/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, originChannel: payload.originChannel ?? 'desktop' }),
      })
    },
    initialVisible: runtimeEnv?.isBackground ? !runtimeEnv.isBackground() : true,
    initialActive, fallbackPollMs, wsFallbackPollMs, throttleMs, now, setTimeout, clearTimeout, onResolved,
  })

  const offBg = runtimeEnv?.subscribeBackgroundChange?.((bg) => controller.setVisible(!bg)) ?? (() => {})
  const offNet = runtimeEnv?.subscribeNetworkChange?.((on) => { if (on && authenticated) void controller.refresh({ silent: true }) }) ?? (() => {})

  return {
    controller,
    subscribe: controller.subscribe,
    getSnapshot: controller.getSnapshot,
    refresh: controller.refresh,
    resolve: (id, decision, opts = {}) =>
      controller.resolve(id, decision, {
        originChannel: 'desktop',
        idempotencyKey: opts.idempotencyKey ?? `desktop-${scope.profileId}-${id}-${decision}`,
        ...opts,
      }),
    setActive: controller.setActive,
    setVisible: controller.setVisible,
    setWsConnected: controller.setWsConnected,
    setPollIntervalMs: controller.setPollIntervalMs,
    isInteractiveOnly: isInteractiveOnlyPendingDecision,
    getScope: () => {
      const epoch = resolveCallerEpoch()
      return { profileId: scope.profileId, origin: scope.origin, authEpoch: epoch, compositeEpoch, isolationKey: `${scope.profileId}:${epoch}`, authenticated }
    },
    switchProfile({ profileId: nextProfileId, origin: nextOrigin, authEpoch: nextEpoch } = {}) {
      const resolvedEpoch = nextEpoch ?? (typeof getAuthEpoch === 'function' ? getAuthEpoch(nextProfileId) : 1)
      const next = normalizeProfileScope({ profileId: nextProfileId, origin: nextOrigin, authEpoch: resolvedEpoch })
      const nextKey = `${next.profileId}:${next.authEpoch}`
      const changed = !authenticated || nextKey !== lastIsolationKey || next.origin !== scope.origin
      scope = next
      authenticated = true
      if (changed) {
        lastIsolationKey = nextKey
        compositeEpoch += 1
        invalidateAccessCache()
        controller.syncAuthEpoch(compositeEpoch)
      }
      return compositeEpoch
    },
    syncAuthEpoch(nextEpoch) {
      if (typeof nextEpoch === 'number' && Number.isInteger(nextEpoch) && nextEpoch >= 0) {
        scope = { ...scope, authEpoch: nextEpoch }
      }
      return controller.syncAuthEpoch(syncCompositeEpoch())
    },
    clearAuth() {
      if (!authenticated) return compositeEpoch
      authenticated = false
      compositeEpoch += 1
      invalidateAccessCache()
      controller.syncAuthEpoch(compositeEpoch)
      return compositeEpoch
    },
    dispose() { invalidateAccessCache(); offBg(); offNet(); controller.dispose() },
  }
}
