import {
  PINNED_APP_ORIGIN,
  PINNED_APP_URL,
  classifyTopLevelNavigation,
  withProfileRegistry,
} from './security-policy.mjs'

export const OPENCLAUDE_PROTOCOL = 'openclaude'
const OPENCLAUDE_SCHEME = `${OPENCLAUDE_PROTOCOL}:`
const MAX_DEEP_LINK_LENGTH = 8192
// biome-ignore lint/suspicious/noControlCharactersInRegex: deep-link parsing rejects ASCII controls.
const URL_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ENROLL_CODE_PATTERN = /^[0-9a-f]{64}$/i
const AUTH_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/
const AUTH_STATE_PATTERN = /^nat_[0-9a-f]{32}$/
const AUTH_ERROR_PATTERN = /^[a-z_]{1,48}$/
const CHAT_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const SETTINGS_SECTION_PATTERN = /^[a-z_-]{1,32}$/
const MAX_PROFILE_HINT_LENGTH = 256
const DEFAULT_NATIVE_REDIRECT_URI = 'openclaude://auth/callback'

export function findOpenClaudeUrlInArgv(argv) {
  if (!Array.isArray(argv)) return null
  for (const argument of argv) {
    if (typeof argument === 'string' && argument.startsWith(`${OPENCLAUDE_PROTOCOL}:`)) {
      return argument
    }
  }
  return null
}

/**
 * @param {string} raw
 * @param {{ appOrigin?: string, registry?: import('./security-policy.mjs').ProfileOriginRegistry,
 *           authFlows?: import('./profileRegistry.mjs').AuthFlowRegistry }} [options]
 *   `open` links resolve against `appOrigin` ?? the registry's ACTIVE profile origin ?? PINNED_APP_ORIGIN.
 *   `auth/callback` links are only honoured when routed through `authFlows` (state/hint → profile).
 */
export function parseOpenClaudeDeepLink(raw, { appOrigin, registry, authFlows } = {}) {
  const openOrigin = appOrigin ?? registry?.activeOrigin ?? PINNED_APP_ORIGIN
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_DEEP_LINK_LENGTH) {
    return { action: 'ignore', reason: 'invalid-url' }
  }
  if (raw !== raw.trim() || URL_CONTROL_CHARACTERS.test(raw)) {
    return { action: 'ignore', reason: 'invalid-url' }
  }

  let url
  try {
    url = new URL(raw)
  } catch {
    return { action: 'ignore', reason: 'invalid-url' }
  }

  if (url.protocol !== OPENCLAUDE_SCHEME) {
    return { action: 'ignore', reason: 'unsupported-scheme' }
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { action: 'ignore', reason: 'credentials' }
  }

  if (url.hostname === 'enroll') {
    return parseEnrollCallback(url)
  }
  if (url.hostname === 'auth') {
    return parseAuthCallback(url, authFlows)
  }
  if (url.hostname === 'chat') {
    return parseChatDeepLink(url, { openOrigin, registry })
  }
  if (url.hostname === 'settings') {
    return parseSettingsDeepLink(url, { openOrigin, registry })
  }
  if (url.hostname === 'new') {
    return parseNewDeepLink(url, { openOrigin, registry })
  }

  if (url.hostname !== 'open' || (url.pathname !== '' && url.pathname !== '/')) {
    return { action: 'ignore', reason: 'unsupported-host' }
  }

  const paths = url.searchParams.getAll('path')
  if (paths.length !== 1) {
    return { action: 'ignore', reason: 'invalid-path' }
  }

  const pathValue = paths[0]
  if (
    typeof pathValue !== 'string' ||
    !pathValue.startsWith('/') ||
    pathValue.startsWith('//') ||
    pathValue.includes('\\')
  ) {
    return { action: 'ignore', reason: 'invalid-path' }
  }

  return resolveOpenTarget(pathValue, { openOrigin, registry })
}

function resolveOpenTarget(pathValue, { openOrigin, registry }) {
  let target
  try {
    target = new URL(pathValue, `${openOrigin}/`)
  } catch {
    return { action: 'ignore', reason: 'invalid-path' }
  }

  if (target.origin !== openOrigin) {
    return { action: 'ignore', reason: 'unpinned-origin' }
  }

  const classification = withProfileRegistry(registry, () =>
    classifyTopLevelNavigation({
      windowKind: 'main',
      currentUrl: openOrigin === PINNED_APP_ORIGIN ? PINNED_APP_URL : `${openOrigin}/`,
      targetUrl: target.href,
      appOrigin: openOrigin,
    }),
  )
  if (classification !== 'allow') {
    return { action: 'ignore', reason: 'navigation-denied', classification }
  }

  return { action: 'open', targetUrl: target.href }
}

function parseChatDeepLink(url, { openOrigin, registry }) {
  if (url.port !== '') return { action: 'ignore', reason: 'port' }
  if (url.hash !== '') return { action: 'ignore', reason: 'hash' }
  if (url.search !== '') return { action: 'ignore', reason: 'invalid-query' }
  const match = /^\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname)
  if (!match || !CHAT_SESSION_ID_PATTERN.test(match[1])) {
    return { action: 'ignore', reason: 'invalid-session-id' }
  }
  return resolveOpenTarget(`/s/${match[1]}`, { openOrigin, registry })
}

const SETTINGS_SECTION_ALIASES = Object.freeze({
  desktop_devices: 'about',
  desktop: 'about',
  devices: 'about',
})

function parseSettingsDeepLink(url, { openOrigin, registry }) {
  if (url.port !== '') return { action: 'ignore', reason: 'port' }
  if (url.hash !== '') return { action: 'ignore', reason: 'hash' }
  if (url.pathname !== '' && url.pathname !== '/') {
    return { action: 'ignore', reason: 'invalid-path' }
  }
  const keys = [...url.searchParams.keys()]
  if (keys.length === 0) {
    return resolveOpenTarget('/?panel=settings', { openOrigin, registry })
  }
  if (keys.length !== 1 || keys[0] !== 'section') {
    return { action: 'ignore', reason: 'invalid-query' }
  }
  const section = url.searchParams.get('section')
  if (typeof section !== 'string' || !SETTINGS_SECTION_PATTERN.test(section)) {
    return { action: 'ignore', reason: 'invalid-section' }
  }
  const normalizedSection = SETTINGS_SECTION_ALIASES[section] ?? section
  return resolveOpenTarget(`/?panel=settings&section=${normalizedSection}`, {
    openOrigin,
    registry,
  })
}

function parseNewDeepLink(url, { openOrigin, registry }) {
  if (url.port !== '') return { action: 'ignore', reason: 'port' }
  if (url.hash !== '') return { action: 'ignore', reason: 'hash' }
  if (url.pathname !== '' && url.pathname !== '/') {
    return { action: 'ignore', reason: 'invalid-path' }
  }
  if (url.search !== '') {
    return { action: 'ignore', reason: 'invalid-query' }
  }
  return resolveOpenTarget('/?new=1', { openOrigin, registry })
}

function parseEnrollCallback(url) {
  if (url.port !== '') {
    return { action: 'ignore', reason: 'port' }
  }
  if (url.hash !== '') {
    return { action: 'ignore', reason: 'hash' }
  }
  if (url.pathname !== '/callback' && url.pathname !== '/callback/') {
    return { action: 'ignore', reason: 'unsupported-host' }
  }
  if (url.pathname.includes('//')) {
    return { action: 'ignore', reason: 'invalid-path' }
  }

  const keys = [...url.searchParams.keys()]
  const uniqueKeys = new Set(keys)
  if (uniqueKeys.size !== keys.length) {
    return { action: 'ignore', reason: 'invalid-query' }
  }
  if (keys.length !== 2 || !uniqueKeys.has('enrollment_id') || !uniqueKeys.has('code')) {
    return { action: 'ignore', reason: 'invalid-query' }
  }

  const enrollmentIds = url.searchParams.getAll('enrollment_id')
  const codes = url.searchParams.getAll('code')
  if (enrollmentIds.length !== 1 || codes.length !== 1) {
    return { action: 'ignore', reason: 'invalid-query' }
  }

  const enrollmentId = enrollmentIds[0]
  const code = codes[0]
  if (typeof enrollmentId !== 'string' || !UUID_PATTERN.test(enrollmentId)) {
    return { action: 'ignore', reason: 'invalid-enrollment-id' }
  }
  if (typeof code !== 'string' || !ENROLL_CODE_PATTERN.test(code)) {
    return { action: 'ignore', reason: 'invalid-code' }
  }

  return {
    action: 'enroll-callback',
    enrollmentId: enrollmentId.toLowerCase(),
    code: code.toLowerCase(),
  }
}

/**
 * `openclaude://auth/callback?code=<auth_code>&state=<nat_state>&profile_hint=<origin>`
 * (or `?error=<code>&state=<nat_state>[&profile_hint=<origin>]`). Strict shape, then routed to the
 * exact `(state, profileId, origin, instanceUid)` bound before opening the browser (single use).
 * Unknown `state` or any triad mismatch is rejected without consuming any pending flow.
 */
function parseAuthCallback(url, authFlows) {
  if (url.port !== '') return { action: 'ignore', reason: 'port' }
  if (url.hash !== '') return { action: 'ignore', reason: 'hash' }
  if (url.pathname !== '/callback') return { action: 'ignore', reason: 'unsupported-host' }
  if (!authFlows || typeof authFlows.resolveCallback !== 'function') {
    return { action: 'ignore', reason: 'no-auth-flow' }
  }

  const keys = [...url.searchParams.keys()]
  if (new Set(keys).size !== keys.length) return { action: 'ignore', reason: 'invalid-query' }
  const isError = url.searchParams.has('error')
  const allowed = isError ? ['error', 'state', 'profile_hint'] : ['code', 'state', 'profile_hint']
  const required = isError ? ['error', 'state'] : ['code', 'state', 'profile_hint']
  if (!keys.every((key) => allowed.includes(key)) || !required.every((key) => keys.includes(key))) {
    return { action: 'ignore', reason: 'invalid-query' }
  }

  const state = url.searchParams.get('state')
  if (typeof state !== 'string' || !AUTH_STATE_PATTERN.test(state)) {
    return { action: 'ignore', reason: 'invalid-state' }
  }
  let profileHint
  if (url.searchParams.has('profile_hint')) {
    profileHint = url.searchParams.get('profile_hint')
    if (!profileHint || profileHint.length > MAX_PROFILE_HINT_LENGTH) {
      return { action: 'ignore', reason: 'invalid-profile-hint' }
    }
  }
  if (isError) {
    const error = url.searchParams.get('error')
    if (typeof error !== 'string' || !AUTH_ERROR_PATTERN.test(error)) {
      return { action: 'ignore', reason: 'invalid-error' }
    }
    const routed = authFlows.resolveCallback({ state, profileHint, requireHint: false })
    if (!routed) return { action: 'ignore', reason: 'unknown-auth-state' }
    return {
      action: 'auth-callback-error',
      profileId: routed.profileId,
      instanceUid: routed.instanceUid,
      origin: routed.origin,
      state,
      error,
    }
  }
  const code = url.searchParams.get('code')
  if (typeof code !== 'string' || !AUTH_CODE_PATTERN.test(code)) {
    return { action: 'ignore', reason: 'invalid-code' }
  }
  const routed = authFlows.resolveCallback({ state, profileHint, requireHint: true })
  if (!routed) return { action: 'ignore', reason: 'unknown-auth-state' }
  return {
    action: 'auth-exchange',
    profileId: routed.profileId,
    instanceUid: routed.instanceUid,
    origin: routed.origin,
    code,
    state,
    codeVerifier: routed.codeVerifier,
    flowKind: routed.flowKind ?? 'session',
    ...(routed.redirectUri && routed.redirectUri !== DEFAULT_NATIVE_REDIRECT_URI
      ? { redirectUri: routed.redirectUri }
      : {}),
    ...(routed.accessToken ? { accessToken: routed.accessToken } : {}),
  }
}

/**
 * Shared deep-link dispatcher used by Electron main (`main.mjs`) and unit tests so auth callbacks,
 * enrollment callbacks, and profile-scoped `open` links go through one auditable path.
 */
export function dispatchOpenClaudeDeepLink(
  raw,
  { appOrigin, registry, authFlows, onAuthExchange, onAuthError, onEnroll, onOpen, onIgnore } = {},
) {
  const parsed = parseOpenClaudeDeepLink(raw, { appOrigin, registry, authFlows })
  if (parsed.action === 'auth-exchange') {
    if (typeof onAuthExchange === 'function') {
      onAuthExchange(parsed)
      return { handled: true, parsed }
    }
    onIgnore?.('auth-exchange-unhandled')
    return { handled: false, parsed }
  }
  if (parsed.action === 'auth-callback-error') {
    if (typeof onAuthError === 'function') {
      onAuthError(parsed)
      return { handled: true, parsed }
    }
    onIgnore?.('auth-error-unhandled')
    return { handled: false, parsed }
  }
  if (parsed.action === 'enroll-callback') {
    if (typeof onEnroll === 'function') {
      onEnroll(parsed)
      return { handled: true, parsed }
    }
    onIgnore?.('enroll-not-ready')
    return { handled: false, parsed }
  }
  if (parsed.action === 'open') {
    if (typeof onOpen === 'function') {
      onOpen(parsed)
      return { handled: true, parsed }
    }
    onIgnore?.('open-unhandled')
    return { handled: false, parsed }
  }
  onIgnore?.(parsed.reason)
  return { handled: false, parsed }
}

/**
 * Buffers macOS `app.on('open-url')` callbacks received before `app.whenReady()` completes
 * initialization, then flushes them in FIFO order once `markReady()` is invoked. Subsequent
 * `open-url` deliveries are routed immediately through `onUrl`.
 */
export function createOpenUrlQueue({ onUrl, maxPending = 16 } = {}) {
  if (typeof onUrl !== 'function') {
    throw new TypeError('onUrl handler required')
  }
  const limit = Number.isInteger(maxPending) && maxPending > 0 ? maxPending : 16
  let ready = false
  const pending = []

  function enqueue(url) {
    if (typeof url !== 'string' || url.length === 0) return false
    if (ready) {
      return Boolean(onUrl(url))
    }
    if (pending.length >= limit) {
      pending.shift()
    }
    pending.push(url)
    return true
  }

  function markReady() {
    if (ready) return []
    ready = true
    const queued = pending.splice(0, pending.length)
    const results = []
    for (const url of queued) {
      results.push({ url, handled: Boolean(onUrl(url)) })
    }
    return results
  }

  return {
    enqueue,
    markReady,
    pendingCount: () => pending.length,
    isReady: () => ready,
    attachToApp(electronApp) {
      if (!electronApp || typeof electronApp.on !== 'function') return () => {}
      const listener = (event, url) => {
        if (event && typeof event.preventDefault === 'function') {
          event.preventDefault()
        }
        enqueue(url)
      }
      electronApp.on('open-url', listener)
      return () => {
        electronApp.removeListener?.('open-url', listener)
      }
    },
  }
}
