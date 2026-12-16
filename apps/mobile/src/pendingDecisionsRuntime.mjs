import {
  DEFAULT_PENDING_DECISIONS_POLL_MS,
  DEFAULT_PENDING_DECISIONS_THROTTLE_MS,
  DEFAULT_PENDING_DECISIONS_WS_POLL_MS,
  PENDING_DECISION_SOURCES,
  createPendingDecisionsController,
  isInteractiveOnlyPendingDecision,
} from '@openclaude/client-core'
import { normalizeMobileOrigin } from './adapters/mobileAuthCredential.mjs'
import { MOBILE_DEEP_LINK_SCHEME } from './adapters/mobileRuntimeEnv.mjs'

export const MOBILE_DECISION_ROUTE_PREFIX = '/m/decision/'
const API_PATH = '/api/me/pending-decisions'
const REFRESH_PATH = '/api/auth/refresh'
const ALLOWED_SOURCES = new Set(PENDING_DECISION_SOURCES)
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control chars in deep links.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const SYSTEM_ACTION_RE = /^(?:system_action|system_proposal)(?::|$)/i

function validateDecisionId(rawId) {
  if (typeof rawId !== 'string') return { ok: false, reason: 'invalid-decision-id' }
  const id = rawId.trim()
  if (!id || id !== rawId || CONTROL_CHARS.test(id) || id.includes('..') || /[/?#\\]/.test(id)) {
    return { ok: false, reason: 'invalid-decision-id' }
  }
  if (SYSTEM_ACTION_RE.test(id)) return { ok: false, reason: 'blocked-system-action' }
  const colon = id.indexOf(':')
  const source = colon > 0 ? id.slice(0, colon) : null
  if (source !== null && !ALLOWED_SOURCES.has(source)) return { ok: false, reason: 'unsupported-source' }
  return { ok: true, decisionId: id, source }
}

export function buildMobileDecisionDeepLink(decisionId, { origin, scheme = false } = {}) {
  const checked = validateDecisionId(decisionId)
  if (!checked.ok) throw new TypeError(`invalid mobile decision id: ${checked.reason}`)
  const encoded = encodeURIComponent(checked.decisionId)
  if (scheme) return `${MOBILE_DEEP_LINK_SCHEME}://m/decision/${encoded}`
  const route = `${MOBILE_DECISION_ROUTE_PREFIX}${encoded}`
  return origin ? `${normalizeMobileOrigin(origin)}${route}` : route
}

export function parseMobileDecisionDeepLink(raw) {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim() || CONTROL_CHARS.test(raw)) {
    return { ok: false, reason: 'invalid-url' }
  }
  let origin = null
  let encodedSegment = null
  if (raw.startsWith('/')) {
    const pathname = raw.split(/[?#]/, 1)[0]
    if (!pathname.startsWith(MOBILE_DECISION_ROUTE_PREFIX)) return { ok: false, reason: 'unsupported-route' }
    encodedSegment = pathname.slice(MOBILE_DECISION_ROUTE_PREFIX.length)
  } else {
    let url
    try { url = new URL(raw) } catch { return { ok: false, reason: 'invalid-url' } }
    if (url.username || url.password || url.hash) return { ok: false, reason: 'invalid-url-parts' }
    if (url.protocol === `${MOBILE_DEEP_LINK_SCHEME}:`) {
      if (url.hostname === 'm' && url.pathname.startsWith('/decision/')) encodedSegment = url.pathname.slice(10)
      else if (url.hostname === 'decision' && url.pathname.startsWith('/')) encodedSegment = url.pathname.slice(1)
      else return { ok: false, reason: 'unsupported-route' }
    } else {
      try { origin = normalizeMobileOrigin(url.origin) } catch { return { ok: false, reason: 'unsupported-scheme' } }
      if (!url.pathname.startsWith(MOBILE_DECISION_ROUTE_PREFIX)) return { ok: false, reason: 'unsupported-route' }
      encodedSegment = url.pathname.slice(MOBILE_DECISION_ROUTE_PREFIX.length)
    }
  }
  if (!encodedSegment || encodedSegment.includes('/')) return { ok: false, reason: 'invalid-decision-id' }
  let decoded
  try { decoded = decodeURIComponent(encodedSegment) } catch { return { ok: false, reason: 'invalid-decision-id' } }
  const checked = validateDecisionId(decoded)
  if (!checked.ok) return checked
  return {
    ok: true,
    decisionId: checked.decisionId,
    source: checked.source,
    route: `${MOBILE_DECISION_ROUTE_PREFIX}${encodeURIComponent(checked.decisionId)}`,
    origin,
  }
}

function normalizeScope(scope) {
  if (!scope) return null
  if (typeof scope !== 'object' || !scope.profileId || !scope.userId) {
    throw new TypeError('mobile scope requires { profileId, origin, userId }')
  }
  return { profileId: String(scope.profileId), origin: normalizeMobileOrigin(scope.origin), userId: String(scope.userId) }
}

const makeHttpError = (status, message, staleAuth = false) =>
  Object.assign(new Error(message), { status, ...(staleAuth ? { staleAuth: true } : {}) })

export function createMobilePendingDecisionsRuntime({
  authCredential, runtimeEnv, scope = null, getAccessToken, authSession,
  fallbackPollMs = DEFAULT_PENDING_DECISIONS_POLL_MS,
  wsFallbackPollMs = DEFAULT_PENDING_DECISIONS_WS_POLL_MS,
  throttleMs = DEFAULT_PENDING_DECISIONS_THROTTLE_MS,
  initialActive = false, now, setTimeout, clearTimeout, onResolved,
} = {}) {
  if (!authCredential || typeof authCredential.getRefreshToken !== 'function') {
    throw new TypeError('mobile authCredential adapter is required')
  }
  if (!runtimeEnv || typeof runtimeEnv.fetch !== 'function' || typeof runtimeEnv.isBackground !== 'function') {
    throw new TypeError('mobile runtimeEnv adapter is required')
  }

  let activeScope = normalizeScope(scope)
  let authEpoch = activeScope ? 1 : 0
  let cachedAccess = null // { epoch, token }
  let inFlightRefresh = null // { epoch, promise }
  const scopeKey = (s) => (s ? `${s.profileId}|${s.origin}|${s.userId}` : '')
  const invalidateAccessCache = () => {
    cachedAccess = null
    inFlightRefresh = null
  }

  async function exchangeRefreshForAccessToken(reqScope, reqEpoch) {
    if (cachedAccess && cachedAccess.epoch === reqEpoch) return cachedAccess.token
    if (inFlightRefresh && inFlightRefresh.epoch === reqEpoch) return inFlightRefresh.promise
    const promise = (async () => {
      const refreshToken = await authCredential.getRefreshToken(reqScope)
      if (typeof refreshToken !== 'string' || !refreshToken || authEpoch !== reqEpoch) return null
      const res = await runtimeEnv.fetch(`${reqScope.origin}${REFRESH_PATH}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          accept: 'application/json',
          'x-openclaude-client-mode': 'native',
          'x-openclaude-refresh-token': refreshToken,
        },
      })
      if (!res.ok) return null
      let body
      try { body = await res.json() } catch { return null }
      if (typeof body?.access_token !== 'string' || !body.access_token || authEpoch !== reqEpoch) return null
      if (typeof body.refresh_token === 'string' && body.refresh_token && typeof authCredential.setRefreshToken === 'function') {
        await authCredential.setRefreshToken(reqScope, body.refresh_token, typeof body.refresh_exp === 'number' ? body.refresh_exp : undefined)
      }
      cachedAccess = { epoch: reqEpoch, token: body.access_token }
      return body.access_token
    })().finally(() => {
      if (inFlightRefresh?.epoch === reqEpoch) inFlightRefresh = null
    })
    inFlightRefresh = { epoch: reqEpoch, promise }
    return promise
  }

  async function resolveAccessJwt(reqScope, reqEpoch) {
    if (typeof getAccessToken === 'function') return getAccessToken(reqScope)
    if (authSession && typeof authSession.getAccessToken === 'function') return authSession.getAccessToken()
    return exchangeRefreshForAccessToken(reqScope, reqEpoch)
  }

  async function requestJson(reqScope, reqEpoch, path, init) {
    if (!reqScope || authEpoch !== reqEpoch) throw makeHttpError(401, 'mobile auth scope changed', true)
    const token = await resolveAccessJwt(reqScope, reqEpoch)
    if (!token || authEpoch !== reqEpoch) throw makeHttpError(401, 'mobile access token unavailable or stale', true)
    const res = await runtimeEnv.fetch(`${reqScope.origin}${path}`, {
      ...init,
      headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    })
    if (res.status === 401 && cachedAccess?.epoch === reqEpoch) invalidateAccessCache()
    if (!res.ok) throw makeHttpError(res.status, `http-${res.status}`, res.status === 401)
    return res.json()
  }

  const controller = createPendingDecisionsController({
    getAuthEpoch: () => authEpoch,
    isAuthenticated: () => activeScope !== null,
    fetchList: () => requestJson(activeScope, authEpoch, `${API_PATH}?status=pending`, { method: 'GET' }),
    resolveItem: (id, payload) => {
      const checked = validateDecisionId(id)
      if (!checked.ok) return Promise.reject(makeHttpError(400, checked.reason))
      return requestJson(activeScope, authEpoch, `${API_PATH}/${encodeURIComponent(checked.decisionId)}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, originChannel: payload.originChannel ?? 'mobile' }),
      })
    },
    initialVisible: !runtimeEnv.isBackground(),
    initialActive, fallbackPollMs, wsFallbackPollMs, throttleMs, now, setTimeout, clearTimeout, onResolved,
  })

  const offBg = runtimeEnv.subscribeBackgroundChange?.((bg) => controller.setVisible(!bg)) ?? (() => {})
  const offNet = runtimeEnv.subscribeNetworkChange?.((on) => { if (on && activeScope) void controller.refresh({ silent: true }) }) ?? (() => {})

  return {
    controller,
    subscribe: controller.subscribe,
    getSnapshot: controller.getSnapshot,
    refresh: controller.refresh,
    resolve: (id, decision, opts = {}) =>
      controller.resolve(id, decision, { originChannel: 'mobile', idempotencyKey: opts.idempotencyKey ?? `mobile-${id}-${decision}`, ...opts }),
    setActive: controller.setActive,
    setWsConnected: controller.setWsConnected,
    setPollIntervalMs: controller.setPollIntervalMs,
    getScope: () => (activeScope ? { ...activeScope } : null),
    getAuthEpoch: () => authEpoch,
    switchScope(nextScope) {
      const normalized = normalizeScope(nextScope)
      if (scopeKey(normalized) === scopeKey(activeScope)) return authEpoch
      activeScope = normalized
      authEpoch += 1
      invalidateAccessCache()
      controller.syncAuthEpoch(authEpoch)
      return authEpoch
    },
    routeDecisionDeepLink(raw) {
      const parsed = parseMobileDecisionDeepLink(raw)
      if (!parsed.ok) return parsed
      if (parsed.origin && activeScope && parsed.origin !== activeScope.origin) {
        return { ok: false, reason: 'origin-mismatch', decisionId: parsed.decisionId }
      }
      const item = controller.getSnapshot().items.find((entry) => entry.id === parsed.decisionId) ?? null
      return {
        ok: true, decisionId: parsed.decisionId, source: item?.source ?? parsed.source, route: parsed.route, item,
        interactiveOnly: item ? isInteractiveOnlyPendingDecision(item) : parsed.source === 'browser_handoff',
      }
    },
    dispose() { invalidateAccessCache(); offBg(); offNet(); controller.dispose() },
  }
}
