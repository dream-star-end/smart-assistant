import { createHash, randomBytes } from 'node:crypto'
import { normalizeMobileOrigin } from './mobileAuthCredential.mjs'

export const MOBILE_DEEP_LINK_SCHEME = 'openclaude'
export const MOBILE_AUTH_CALLBACK_URI = 'openclaude://auth/callback'

const MAX_URL_LENGTH = 8192
// biome-ignore lint/suspicious/noControlCharactersInRegex: deep-link parser rejects ASCII control characters.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const AUTH_CODE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/
const AUTH_STATE_PATTERN = /^[A-Za-z0-9_-]{8,128}$/
const AUTH_ERROR_PATTERN = /^[a-z0-9_.-]{1,64}$/i
const MAX_PROFILE_HINT_LENGTH = 256
const DEFAULT_AUTH_TIMEOUT_MS = 120_000

/** Generate an RFC 7636 PKCE verifier + canonical S256 challenge. */
export function generateMobilePkcePair() {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url')
  return { codeVerifier, codeChallenge }
}

/**
 * Parse and validate an incoming `openclaude://auth/callback?...` deep link.
 * Rejects control characters, wrong scheme/host/path, duplicate query keys, or malformed fields.
 */
export function parseMobileAuthCallbackUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    return { ok: false, reason: 'invalid-url' }
  }
  if (rawUrl !== rawUrl.trim() || CONTROL_CHARS.test(rawUrl)) {
    return { ok: false, reason: 'invalid-url' }
  }
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'invalid-url' }
  }
  if (url.protocol !== `${MOBILE_DEEP_LINK_SCHEME}:`) {
    return { ok: false, reason: 'unsupported-scheme' }
  }
  if (url.username || url.password || url.port || url.hash) {
    return { ok: false, reason: 'invalid-url-parts' }
  }
  if (url.hostname !== 'auth' || url.pathname !== '/callback') {
    return { ok: false, reason: 'unsupported-route' }
  }

  const keys = [...url.searchParams.keys()]
  if (new Set(keys).size !== keys.length) {
    return { ok: false, reason: 'duplicate-query-key' }
  }

  const isError = url.searchParams.has('error')
  const allowed = isError ? ['error', 'state', 'profile_hint'] : ['code', 'state', 'profile_hint']
  const required = isError ? ['error', 'state'] : ['code', 'state', 'profile_hint']
  if (!keys.every((k) => allowed.includes(k)) || !required.every((k) => keys.includes(k))) {
    return { ok: false, reason: 'invalid-query' }
  }

  const state = url.searchParams.get('state') ?? ''
  if (!AUTH_STATE_PATTERN.test(state)) {
    return { ok: false, reason: 'invalid-state' }
  }

  let profileHint = null
  if (url.searchParams.has('profile_hint')) {
    const rawHint = url.searchParams.get('profile_hint') ?? ''
    if (rawHint.length === 0 || rawHint.length > MAX_PROFILE_HINT_LENGTH) {
      return { ok: false, reason: 'invalid-profile-hint' }
    }
    try {
      profileHint = normalizeMobileOrigin(rawHint)
    } catch {
      return { ok: false, reason: 'invalid-profile-hint' }
    }
  }

  if (isError) {
    const error = url.searchParams.get('error') ?? ''
    if (!AUTH_ERROR_PATTERN.test(error)) {
      return { ok: false, reason: 'invalid-error' }
    }
    return { ok: true, kind: 'error', state, error, profileHint }
  }

  const code = url.searchParams.get('code') ?? ''
  if (!AUTH_CODE_PATTERN.test(code)) {
    return { ok: false, reason: 'invalid-code' }
  }
  return { ok: true, kind: 'code', state, code, profileHint }
}

/**
 * Mobile RuntimeEnvAdapter with injected Capacitor plugin bridges (App, Browser, Network).
 * Zero hard dependency on native SDKs; 100% unit-testable in pure Node.
 */
export function createMobileRuntimeEnvAdapter({
  clientVersion = '0.1.0',
  clientBuildId,
  platform = 'ios',
  appPlugin,
  browserPlugin,
  networkPlugin,
  fetchImpl = globalThis.fetch,
  createWebSocket,
  initialBackground = false,
  initialOnline = true,
} = {}) {
  let background = Boolean(initialBackground)
  let online = Boolean(initialOnline)
  const pendingAuth = new Map() // state -> { profileId, origin, codeVerifier, resolve, timer }
  const cleanupHandles = []
  const backgroundListeners = new Set()
  const networkListeners = new Set()
  const lifecycleListeners = new Map() // event -> Set<() => void>

  function registerListener(plugin, eventName, handler) {
    if (!plugin || typeof plugin.addListener !== 'function') return
    const handle = plugin.addListener(eventName, handler)
    if (handle && typeof handle.then === 'function') {
      void handle.then((resolved) => {
        if (resolved && typeof resolved.remove === 'function') cleanupHandles.push(resolved)
      })
    } else if (handle && typeof handle.remove === 'function') {
      cleanupHandles.push(handle)
    }
  }

  registerListener(appPlugin, 'appStateChange', (state) => {
    if (state && typeof state.isActive === 'boolean') {
      const next = !state.isActive
      background = next
      for (const listener of backgroundListeners) listener(next)
      if (state.isActive) {
        for (const listener of lifecycleListeners.get('focus') ?? []) listener()
      }
    }
  })

  registerListener(networkPlugin, 'networkStatusChange', (status) => {
    if (status && typeof status.connected === 'boolean') {
      online = status.connected
      for (const listener of networkListeners) listener(online)
    }
  })

  function handleDeepLink(rawUrl) {
    const parsed = parseMobileAuthCallbackUrl(rawUrl)
    if (!parsed.ok) {
      return { handled: false, reason: parsed.reason }
    }
    const flow = pendingAuth.get(parsed.state)
    if (!flow) {
      return { handled: false, reason: 'unknown-state' }
    }
    // Fail-closed: if profile_hint is present (always required for code callbacks), it must match
    // the exact origin bound when initiating the PKCE flow; never consume a live flow on mismatch.
    if (parsed.profileHint && parsed.profileHint !== flow.origin) {
      return { handled: false, reason: 'origin-mismatch' }
    }

    pendingAuth.delete(parsed.state)
    if (flow.timer) clearTimeout(flow.timer)
    if (browserPlugin && typeof browserPlugin.close === 'function') {
      void Promise.resolve(browserPlugin.close()).catch(() => {})
    }

    const result =
      parsed.kind === 'code'
        ? {
            ok: true,
            code: parsed.code,
            state: parsed.state,
            codeVerifier: flow.codeVerifier,
            profileId: flow.profileId,
            origin: flow.origin,
          }
        : {
            ok: false,
            error: parsed.error,
            state: parsed.state,
            profileId: flow.profileId,
            origin: flow.origin,
          }
    flow.resolve(result)
    return { handled: true, result }
  }

  registerListener(appPlugin, 'appUrlOpen', (event) => {
    const url = typeof event === 'string' ? event : event?.url
    if (typeof url === 'string' && url.length > 0) {
      handleDeepLink(url)
    }
  })

  async function openSystemBrowserAuth({
    authorizeUrl,
    state,
    profileId,
    origin,
    codeVerifier,
    timeoutMs = DEFAULT_AUTH_TIMEOUT_MS,
  }) {
    if (!browserPlugin || typeof browserPlugin.open !== 'function') {
      throw new TypeError('browserPlugin with open({ url }) is required for system browser PKCE')
    }
    if (typeof authorizeUrl !== 'string' || !authorizeUrl.startsWith('https://')) {
      throw new TypeError('authorizeUrl must be an https URL')
    }
    if (typeof state !== 'string' || !AUTH_STATE_PATTERN.test(state)) {
      throw new TypeError('valid state required')
    }
    if (typeof profileId !== 'string' || profileId.length === 0) {
      throw new TypeError('profileId required')
    }
    const canonicalOrigin = normalizeMobileOrigin(origin)
    if (typeof codeVerifier !== 'string' || codeVerifier.length < 43) {
      throw new TypeError('valid PKCE codeVerifier required')
    }
    if (pendingAuth.has(state)) {
      throw new TypeError('duplicate pending auth state')
    }

    let resolvePromise
    const promise = new Promise((resolve) => {
      resolvePromise = resolve
    })

    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            if (!pendingAuth.has(state)) return
            pendingAuth.delete(state)
            resolvePromise({ ok: false, error: 'auth_timeout', state, profileId, origin: canonicalOrigin })
          }, timeoutMs)
        : null
    timer?.unref?.()

    pendingAuth.set(state, {
      profileId,
      origin: canonicalOrigin,
      codeVerifier,
      resolve: resolvePromise,
      timer,
    })

    try {
      await browserPlugin.open({ url: authorizeUrl })
    } catch (error) {
      pendingAuth.delete(state)
      if (timer) clearTimeout(timer)
      throw error
    }

    return promise
  }

  return {
    clientKind: /** @type {'mobile'} */ ('mobile'),
    clientVersion,
    ...(clientBuildId ? { clientBuildId } : {}),
    platform,

    isBackground() {
      return background
    },

    isOnline() {
      return online
    },

    fetch(input, init = {}) {
      if (typeof fetchImpl !== 'function') {
        throw new TypeError('fetch implementation unavailable')
      }
      const headers = new Headers(init?.headers ?? undefined)
      if (!headers.has('x-openclaude-client-kind')) {
        headers.set('x-openclaude-client-kind', 'mobile')
      }
      if (!headers.has('x-openclaude-client-version')) {
        headers.set('x-openclaude-client-version', clientVersion)
      }
      if (!headers.has('x-openclaude-client-mode')) {
        headers.set('x-openclaude-client-mode', 'native')
      }
      return fetchImpl(input, { ...init, headers })
    },

    createWebSocket(url, protocols) {
      if (typeof createWebSocket === 'function') {
        return createWebSocket(url, protocols)
      }
      if (typeof globalThis.WebSocket === 'function') {
        return new globalThis.WebSocket(url, protocols)
      }
      throw new TypeError('WebSocket factory unavailable')
    },

    subscribeBackgroundChange(listener) {
      if (typeof listener !== 'function') return () => {}
      backgroundListeners.add(listener)
      return () => {
        backgroundListeners.delete(listener)
      }
    },

    subscribeNetworkChange(listener) {
      if (typeof listener !== 'function') return () => {}
      networkListeners.add(listener)
      return () => {
        networkListeners.delete(listener)
      }
    },

    subscribeLifecycleEvent(event, listener) {
      if (typeof listener !== 'function') return () => {}
      let set = lifecycleListeners.get(event)
      if (!set) {
        set = new Set()
        lifecycleListeners.set(event, set)
      }
      set.add(listener)
      return () => {
        set.delete(listener)
      }
    },

    emitLifecycleEvent(event) {
      for (const listener of lifecycleListeners.get(event) ?? []) listener()
    },

    openSystemBrowserAuth,
    handleDeepLink,
    pendingAuthCount: () => pendingAuth.size,

    dispose() {
      backgroundListeners.clear()
      networkListeners.clear()
      lifecycleListeners.clear()
      for (const [state, flow] of pendingAuth) {
        if (flow.timer) clearTimeout(flow.timer)
        flow.resolve({ ok: false, error: 'disposed', state, profileId: flow.profileId, origin: flow.origin })
      }
      pendingAuth.clear()
      for (const handle of cleanupHandles.splice(0)) {
        try {
          handle.remove()
        } catch {
          /* ignore listener removal error */
        }
      }
    },
  }
}
