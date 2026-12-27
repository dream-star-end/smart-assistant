export const PINNED_APP_URL = 'https://claudeai.chat/'
export const PINNED_APP_ORIGIN = 'https://claudeai.chat'
export const OAUTH_CALLBACK_PATHS = Object.freeze([
  '/api/auth/github/callback',
  '/api/connectors/oauth/callback',
  '/api/auth/linuxdo/callback',
])

const OAUTH_CALLBACK_URLS = new Set(
  OAUTH_CALLBACK_PATHS.map((pathname) => `${PINNED_APP_ORIGIN}${pathname}`),
)
const MAX_OAUTH_STATE_LENGTH = 512
const MAX_EXTERNAL_URL_LENGTH = 8192
const MAX_WINDOWS_FILENAME_LENGTH = 240
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

// biome-ignore lint/suspicious/noControlCharactersInRegex: URL validation intentionally rejects ASCII controls.
const URL_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const ENCODED_LINE_BREAK = /%0a|%0d/i
// biome-ignore lint/suspicious/noControlCharactersInRegex: Windows filename sanitization intentionally removes control ranges.
const WINDOWS_INVALID_CHARACTERS = /[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/g
const INVISIBLE_DIRECTIONAL_CHARACTERS = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g
const WINDOWS_RESERVED_BASENAME =
  /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com(?:[1-9]|[¹²³])|lpt(?:[1-9]|[¹²³]))$/i

const DANGEROUS_WINDOWS_EXTENSIONS = new Set([
  '.ade',
  '.adp',
  '.app',
  '.application',
  '.appref-ms',
  '.appx',
  '.appxbundle',
  '.ahk',
  '.au3',
  '.bash',
  '.bat',
  '.cdxml',
  '.chm',
  '.cjs',
  '.cmd',
  '.com',
  '.cpl',
  '.dll',
  '.docm',
  '.drv',
  '.exe',
  '.gadget',
  '.hta',
  '.inf',
  '.ins',
  '.iso',
  '.isp',
  '.jar',
  '.jnlp',
  '.js',
  '.jse',
  '.lnk',
  '.mde',
  '.msc',
  '.msi',
  '.msp',
  '.mst',
  '.msix',
  '.msixbundle',
  '.mjs',
  '.pif',
  '.pl',
  '.potm',
  '.ppam',
  '.pptm',
  '.ps1',
  '.ps1xml',
  '.psc1',
  '.psd1',
  '.psm1',
  '.pssc',
  '.py',
  '.pyc',
  '.pyo',
  '.pyw',
  '.pyz',
  '.pyzw',
  '.reg',
  '.rb',
  '.scf',
  '.scr',
  '.sct',
  '.sh',
  '.shb',
  '.sldm',
  '.sys',
  '.url',
  '.vbe',
  '.vbs',
  '.vhd',
  '.vhdx',
  '.ws',
  '.wsc',
  '.wsf',
  '.wsh',
  '.xbap',
  '.xlam',
  '.xll',
  '.xlsb',
  '.xlsm',
  '.xltm',
  '.zsh',
])

function parseUrl(value) {
  if (value instanceof URL) {
    try {
      return new URL(value.href)
    } catch {
      return null
    }
  }
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return null
  if (URL_CONTROL_CHARACTERS.test(value)) return null
  try {
    return new URL(value)
  } catch {
    return null
  }
}

function hasCredentials(url) {
  return url.username.length > 0 || url.password.length > 0
}

/**
 * Strict ServerProfile origin validation (OCV5-1168): `https:` for any host, or `http:` only for an
 * explicit loopback host (localhost / 127.0.0.1 / [::1]). Bare origins only — no credentials, path,
 * query or hash. Returns the canonical origin or null (fail-closed).
 */
export function validateProfileOrigin(value) {
  const url = parseUrl(value)
  if (
    !url ||
    hasCredentials(url) ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.hostname === ''
  ) {
    return null
  }
  if (url.protocol === 'https:') return url.origin
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return url.origin
  return null
}

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/
const INSTANCE_UID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/
export const BUILTIN_PROD_INSTANCE_UID = 'prod-builtin-v1'

/**
 * Explicit allow-list of server origins this desktop client may treat as "the app" (prod, dogfood,
 * user-added). Nothing is trusted implicitly: an origin is usable only if a profile registered it
 * (built-in `prod` = PINNED_APP_ORIGIN is always present and cannot be removed).
 *
 * Security (T2 P1): every profile registration receives an immutable, non-reusable `instanceUid`.
 * Deleting a profile and re-registering the same `profileId` with a different origin always mints
 * a new `instanceUid` AND triggers unregister cleanup listeners, so credentials and pending auth
 * flows from the deleted profile can never leak to the new origin.
 */
export class ProfileOriginRegistry {
  #profiles = new Map() // profileId -> { origin, instanceUid }
  #usedInstanceUids = new Set()
  #revokedInstanceUids = new Set()
  #instanceOrigins = new Map() // instanceUid -> canonical origin (persisted binding guard across restarts)
  #builtin = new Set()
  #unregisterListeners = new Set()
  #activeId

  constructor({ persistedBindings } = {}) {
    this.#profiles.set('prod', {
      origin: PINNED_APP_ORIGIN,
      instanceUid: BUILTIN_PROD_INSTANCE_UID,
    })
    this.#usedInstanceUids.add(BUILTIN_PROD_INSTANCE_UID)
    this.#instanceOrigins.set(BUILTIN_PROD_INSTANCE_UID, PINNED_APP_ORIGIN)
    this.#builtin.add('prod')
    this.#activeId = 'prod'
    if (Array.isArray(persistedBindings)) {
      this.loadPersistedBindings(persistedBindings)
    }
  }

  static isValidProfileId(id) {
    return typeof id === 'string' && PROFILE_ID_PATTERN.test(id) && !id.includes('__')
  }

  static isValidInstanceUid(uid) {
    return typeof uid === 'string' && INSTANCE_UID_PATTERN.test(uid)
  }

  /**
   * Load persisted `(instanceUid -> origin)` bindings on startup so a tampered profile store can
   * never rebind an existing `instanceUid` to a different origin across restarts.
   */
  loadPersistedBindings(entries) {
    if (!Array.isArray(entries)) throw new TypeError('persistedBindings must be an array')
    for (const entry of entries) {
      if (!entry || !ProfileOriginRegistry.isValidInstanceUid(entry.instanceUid)) {
        throw new TypeError('invalid persisted instanceUid')
      }
      const canonical = validateProfileOrigin(entry.origin)
      if (!canonical) throw new TypeError('invalid persisted origin')
      const prev = this.#instanceOrigins.get(entry.instanceUid)
      if (prev !== undefined && prev !== canonical) {
        throw new TypeError('persisted instanceUid conflicts with existing origin binding')
      }
      this.#instanceOrigins.set(entry.instanceUid, canonical)
    }
  }

  /** Snapshot of all known `(instanceUid -> origin)` bindings for persistence across restarts. */
  exportPersistedBindings() {
    return [...this.#instanceOrigins].map(([instanceUid, origin]) => ({ instanceUid, origin }))
  }

  /** Subscribe to profile removal (used to purge credentials and pending auth flows). */
  onUnregister(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    this.#unregisterListeners.add(listener)
    return () => {
      this.#unregisterListeners.delete(listener)
    }
  }

  /**
   * Register (or restore across restart) a profile origin.
   * Throws on invalid id/origin/uid, id/origin conflicts, or any attempt to point an existing
   * `instanceUid` at a different origin.
   */
  register(profileId, origin, { builtin = false, instanceUid, restore = false } = {}) {
    if (!ProfileOriginRegistry.isValidProfileId(profileId)) {
      throw new TypeError('invalid profile id')
    }
    const canonical = validateProfileOrigin(origin)
    if (!canonical) {
      throw new TypeError('profile origin must be https, or http on an explicit loopback host')
    }
    const existing = this.#profiles.get(profileId)
    if (existing !== undefined) {
      if (existing.origin !== canonical) {
        throw new TypeError('profile id is already registered with a different origin')
      }
      if (instanceUid !== undefined && instanceUid !== existing.instanceUid) {
        throw new TypeError('profile id is already registered with a different instanceUid')
      }
      if (builtin) this.#builtin.add(profileId)
      return canonical
    }
    for (const [id, entry] of this.#profiles) {
      if (entry.origin === canonical && id !== profileId) {
        throw new TypeError('origin is already registered by another profile')
      }
    }
    const uid = instanceUid ?? globalThis.crypto.randomUUID()
    if (!ProfileOriginRegistry.isValidInstanceUid(uid)) {
      throw new TypeError('invalid profile instanceUid')
    }
    if (this.#revokedInstanceUids.has(uid)) {
      throw new TypeError('profile instanceUid was removed and cannot be reused')
    }
    const persistedOrigin = this.#instanceOrigins.get(uid)
    if (persistedOrigin !== undefined && persistedOrigin !== canonical) {
      throw new TypeError('profile instanceUid is bound to a different origin')
    }
    if (this.#usedInstanceUids.has(uid) && !restore) {
      throw new TypeError('profile instanceUid cannot be reused')
    }
    for (const entry of this.#profiles.values()) {
      if (entry.instanceUid === uid) {
        throw new TypeError('profile instanceUid is already active')
      }
    }
    this.#usedInstanceUids.add(uid)
    this.#instanceOrigins.set(uid, canonical)
    this.#profiles.set(profileId, { origin: canonical, instanceUid: uid })
    if (builtin) this.#builtin.add(profileId)
    return canonical
  }

  #removeProfile(profileId) {
    const existing = this.#profiles.get(profileId)
    if (this.#builtin.has(profileId) || !existing) return null
    this.#profiles.delete(profileId)
    this.#revokedInstanceUids.add(existing.instanceUid)
    if (this.#activeId === profileId) this.#activeId = 'prod'
    return {
      profileId,
      origin: existing.origin,
      instanceUid: existing.instanceUid,
    }
  }

  /**
   * Remove a profile and await ALL cleanup listeners (credential purge, flow purge, etc.).
   * Never swallows cleanup failures so callers know if stale credentials could not be wiped.
   */
  async unregisterProfile(profileId) {
    const event = this.#removeProfile(profileId)
    if (!event) return false
    const errors = []
    const pending = []
    for (const listener of this.#unregisterListeners) {
      try {
        const res = listener(event)
        if (res && typeof res.then === 'function') pending.push(res)
      } catch (err) {
        errors.push(err)
      }
    }
    if (pending.length > 0) {
      const settled = await Promise.allSettled(pending)
      for (const s of settled) if (s.status === 'rejected') errors.push(s.reason)
    }
    if (errors.length > 0) {
      throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'profile cleanup failed')
    }
    return true
  }

  /** Synchronous removal for non-async callers; still invokes all cleanup listeners without swallowing sync errors. */
  unregister(profileId) {
    const event = this.#removeProfile(profileId)
    if (!event) return false
    const errors = []
    for (const listener of this.#unregisterListeners) {
      try {
        listener(event)
      } catch (err) {
        errors.push(err)
      }
    }
    if (errors.length > 0) {
      throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'profile cleanup failed')
    }
    return true
  }

  hasProfile(profileId) {
    return this.#profiles.has(profileId)
  }

  originOf(profileId) {
    return this.#profiles.get(profileId)?.origin ?? null
  }

  instanceUidOf(profileId) {
    return this.#profiles.get(profileId)?.instanceUid ?? null
  }

  getProfile(profileId) {
    const entry = this.#profiles.get(profileId)
    if (!entry) return null
    return {
      id: profileId,
      origin: entry.origin,
      instanceUid: entry.instanceUid,
      builtin: this.#builtin.has(profileId),
      active: profileId === this.#activeId,
    }
  }

  profileIdForOrigin(value) {
    const url = parseUrl(value)
    if (!url || hasCredentials(url)) return null
    for (const [id, entry] of this.#profiles) if (entry.origin === url.origin) return id
    return null
  }

  /** True only for an origin some registered profile owns (exact origin match). */
  hasOrigin(value) {
    return this.profileIdForOrigin(value) !== null
  }

  setActive(profileId) {
    if (!this.#profiles.has(profileId)) throw new TypeError('unknown profile id')
    this.#activeId = profileId
  }

  get activeProfileId() {
    return this.#activeId
  }

  get activeOrigin() {
    return this.#profiles.get(this.#activeId).origin
  }

  get activeInstanceUid() {
    return this.#profiles.get(this.#activeId).instanceUid
  }

  list() {
    return [...this.#profiles].map(([id, entry]) => ({
      id,
      origin: entry.origin,
      instanceUid: entry.instanceUid,
      builtin: this.#builtin.has(id),
      active: id === this.#activeId,
    }))
  }
}

/** Process-wide registry consulted by the navigation/permission/download classifiers. */
export const defaultProfileOriginRegistry = new ProfileOriginRegistry()

let consultedRegistry = defaultProfileOriginRegistry

/**
 * Run a SYNCHRONOUS classification against a specific registry instead of the process-wide one
 * (e.g. deep-link parsing with an explicitly supplied registry). Always restored, never re-entrant
 * across awaits.
 */
export function withProfileRegistry(registry, fn) {
  if (!(registry instanceof ProfileOriginRegistry)) return fn()
  const previous = consultedRegistry
  consultedRegistry = registry
  try {
    return fn()
  } finally {
    consultedRegistry = previous
  }
}

function normalizeAppOrigin(value = PINNED_APP_ORIGIN, registry = consultedRegistry) {
  const url = parseUrl(value)
  if (
    !url ||
    hasCredentials(url) ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    !['http:', 'https:'].includes(url.protocol)
  ) {
    return null
  }
  if (url.origin === PINNED_APP_ORIGIN) return PINNED_APP_ORIGIN
  // Legacy dev behaviour: explicit loopback hosts stay accepted without registration.
  if (LOOPBACK_HOSTS.has(url.hostname)) return url.origin
  // Any other origin must be an explicitly registered https ServerProfile origin.
  return url.protocol === 'https:' && registry.hasOrigin(url.origin) ? url.origin : null
}

function isExactAppOriginValue(value, appOrigin) {
  const trustedOrigin = normalizeAppOrigin(appOrigin)
  const url = parseUrl(value)
  return Boolean(
    trustedOrigin &&
      url &&
      !hasCredentials(url) &&
      url.origin === trustedOrigin &&
      url.pathname === '/' &&
      url.search === '' &&
      url.hash === '',
  )
}

export function isSafeExternalUrl(
  value,
  { allowMailto = true, allowLoopbackHttp = false } = {},
) {
  if (typeof value !== 'string' || value.length > MAX_EXTERNAL_URL_LENGTH) return false
  const url = parseUrl(value)
  if (!url) return false

  if (url.protocol === 'https:') {
    return !hasCredentials(url) && url.hostname.length > 0
  }
  if (allowLoopbackHttp && url.protocol === 'http:') {
    return !hasCredentials(url) && LOOPBACK_HOSTS.has(url.hostname)
  }
  if (allowMailto && url.protocol === 'mailto:') {
    return (
      url.pathname.length > 0 &&
      !URL_CONTROL_CHARACTERS.test(value) &&
      !ENCODED_LINE_BREAK.test(value)
    )
  }
  return false
}

/**
 * Guarded wrapper around OS `shell.openExternal`: enforces `isSafeExternalUrl` before invoking
 * `open`, returning `false` and invoking `onBlocked` without launching unsafe protocols.
 */
export function openSafeExternalUrl(
  targetUrl,
  {
    open,
    allowMailto = true,
    allowLoopbackHttp = false,
    onBlocked,
  } = {},
) {
  if (!isSafeExternalUrl(targetUrl, { allowMailto, allowLoopbackHttp })) {
    onBlocked?.(targetUrl)
    return false
  }
  if (typeof open === 'function') open(targetUrl)
  return true
}

function isPinnedBlobUrl(value, appOrigin = PINNED_APP_ORIGIN) {
  const trustedOrigin = normalizeAppOrigin(appOrigin)
  const blobUrl = parseUrl(value)
  if (
    !trustedOrigin ||
    !blobUrl ||
    blobUrl.protocol !== 'blob:' ||
    blobUrl.origin !== trustedOrigin
  )
    return false

  const serialized = blobUrl.href.slice('blob:'.length)
  const innerUrl = parseUrl(serialized)
  return Boolean(
    innerUrl &&
      ['http:', 'https:'].includes(innerUrl.protocol) &&
      innerUrl.origin === trustedOrigin &&
      !hasCredentials(innerUrl),
  )
}

function isOAuthCallbackPath(pathname) {
  return OAUTH_CALLBACK_PATHS.includes(pathname)
}

function hasSingleBoundedState(url) {
  const states = url.searchParams.getAll('state')
  if (states.length !== 1) return false
  const state = states[0]
  return (
    state.length > 0 &&
    state.length <= MAX_OAUTH_STATE_LENGTH &&
    state === state.trim() &&
    !URL_CONTROL_CHARACTERS.test(state)
  )
}

function hasExactOAuthRedirect(url, appOrigin) {
  const trustedOrigin = normalizeAppOrigin(appOrigin)
  if (!trustedOrigin) return false
  const redirects = url.searchParams.getAll('redirect_uri')
  const callbackUrls =
    trustedOrigin === PINNED_APP_ORIGIN
      ? OAUTH_CALLBACK_URLS
      : new Set(OAUTH_CALLBACK_PATHS.map((pathname) => `${trustedOrigin}${pathname}`))
  return redirects.length === 1 && callbackUrls.has(redirects[0])
}

function hasSupportedResponseType(url) {
  const responseTypes = url.searchParams.getAll('response_type')
  return (
    responseTypes.length <= 1 &&
    (responseTypes.length === 0 || ['', 'code'].includes(responseTypes[0]))
  )
}

function isOAuthStart(currentUrl, targetUrl, appOrigin) {
  const trustedOrigin = normalizeAppOrigin(appOrigin)
  if (!trustedOrigin || !isPinnedOrigin(currentUrl, trustedOrigin)) return false
  const target = parseUrl(targetUrl)
  if (
    !target ||
    target.href.length > MAX_EXTERNAL_URL_LENGTH ||
    target.protocol !== 'https:' ||
    hasCredentials(target) ||
    target.origin === trustedOrigin
  ) {
    return false
  }
  return (
    hasSingleBoundedState(target) &&
    hasExactOAuthRedirect(target, trustedOrigin) &&
    hasSupportedResponseType(target)
  )
}

function truncateUtf16(value, maxLength) {
  if (value.length <= maxLength) return value
  let result = value.slice(0, maxLength)
  const finalCodeUnit = result.charCodeAt(result.length - 1)
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) result = result.slice(0, -1)
  return result
}

function truncateWindowsFilename(value) {
  if (value.length <= MAX_WINDOWS_FILENAME_LENGTH) return value

  const finalDot = value.lastIndexOf('.')
  const extension = finalDot > 0 && value.length - finalDot <= 32 ? value.slice(finalDot) : ''
  const stem = extension ? value.slice(0, finalDot) : value
  const stemLimit = MAX_WINDOWS_FILENAME_LENGTH - extension.length
  const shortenedStem = truncateUtf16(stem, stemLimit).replace(/[ .]+$/g, '')
  return `${shortenedStem || 'download'}${extension}`
}

function protectWindowsReservedName(value) {
  const firstDot = value.indexOf('.')
  const basename = (firstDot === -1 ? value : value.slice(0, firstDot)).replace(/[ .]+$/g, '')
  return WINDOWS_RESERVED_BASENAME.test(basename) ? `_${value}` : value
}

/**
 * Packaged builds follow the active registered profile origin (strict HTTPS + registered profile
 * whitelist; fail-closed to PINNED_APP_URL). Development overrides fail closed and are limited to
 * explicit loopback hostnames; no DNS names that merely resolve to loopback are trusted.
 */
export function resolveStartUrl({ isPackaged, devUrl, registry = defaultProfileOriginRegistry } = {}) {
  if (isPackaged || devUrl == null || devUrl === '') {
    const activeOrigin = typeof registry?.activeOrigin === 'string' ? registry.activeOrigin : ''
    if (activeOrigin && registry?.hasOrigin?.(activeOrigin) === true) {
      const canonical = validateProfileOrigin(activeOrigin)
      const parsed = canonical ? parseUrl(canonical) : null
      if (parsed && (!isPackaged || parsed.protocol === 'https:')) {
        return `${canonical}/`
      }
    }
    return PINNED_APP_URL
  }

  const url = parseUrl(devUrl)
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    hasCredentials(url) ||
    !LOOPBACK_HOSTS.has(url.hostname)
  ) {
    throw new TypeError('development URL must be http(s) on an explicit loopback host')
  }
  return url.href
}

export function isPinnedOrigin(value, appOrigin = PINNED_APP_ORIGIN) {
  const trustedOrigin = normalizeAppOrigin(appOrigin)
  const trustedUrl = trustedOrigin ? parseUrl(trustedOrigin) : null
  const url = parseUrl(value)
  return Boolean(
    trustedOrigin &&
      trustedUrl &&
      url &&
      url.protocol === trustedUrl.protocol &&
      url.origin === trustedOrigin &&
      !hasCredentials(url),
  )
}

export function isOAuthReturn(value, appOrigin = PINNED_APP_ORIGIN) {
  const url = parseUrl(value)
  return Boolean(
    url && isPinnedOrigin(url, appOrigin) && isOAuthCallbackPath(url.pathname) && url.hash === '',
  )
}

export function isOAuthFinalLanding(value, appOrigin = PINNED_APP_ORIGIN) {
  const url = parseUrl(value)
  return Boolean(url && isPinnedOrigin(url, appOrigin) && !isOAuthCallbackPath(url.pathname))
}

/**
 * @returns {'allow'|'oauth'|'external'|'oauth-return'|'oauth-final'|'deny'}
 */
export function classifyTopLevelNavigation({
  windowKind = 'main',
  currentUrl,
  targetUrl,
  appOrigin = PINNED_APP_ORIGIN,
} = {}) {
  const trustedOrigin = normalizeAppOrigin(appOrigin)
  const target = parseUrl(targetUrl)
  if (!trustedOrigin || !target) return 'deny'

  if (windowKind === 'auth') {
    if (hasCredentials(target)) return 'deny'
    if (isOAuthReturn(target, trustedOrigin)) return 'oauth-return'
    if (isPinnedOrigin(target, trustedOrigin) && isOAuthCallbackPath(target.pathname)) return 'deny'
    if (isOAuthFinalLanding(target, trustedOrigin)) return 'oauth-final'
    if (target.protocol !== 'https:') return 'deny'
    return 'allow'
  }

  if (windowKind !== 'main') return 'deny'
  if (isPinnedOrigin(target, trustedOrigin)) return 'allow'
  if (isOAuthStart(currentUrl, target, trustedOrigin)) return 'oauth'
  if (isPinnedOrigin(currentUrl, trustedOrigin) && isSafeExternalUrl(targetUrl)) return 'external'
  return 'deny'
}

const PREFERENCE_COMMANDS = new Set([
  'refresh', 'connect', 'pause', 'remote-on', 'remote-off', 'autostart-on', 'autostart-off',
  'tray-on', 'tray-off', 'automatic', 'full-access', 'add-folder', 'diagnostics', 'servers',
  'update', 'rebind', 'remove-folder', 'relocate-folder',
])
const PREFERENCE_TOKEN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

function parsePreferenceAction(target) {
  const params = target.searchParams
  const op = params.get('op')
  const request = params.get('request')
  const scope = params.get('scope')
  const folder = params.get('folder')
  const needsFolder = op === 'remove-folder' || op === 'relocate-folder'
  if (target.hash || !PREFERENCE_COMMANDS.has(op) || !PREFERENCE_TOKEN.test(request)) return null
  if (op === 'refresh' ? scope !== null : !PREFERENCE_TOKEN.test(scope)) return null
  if (needsFolder ? !PREFERENCE_TOKEN.test(folder) : folder !== null) return null
  if (params.size !== 2 + Number(needsFolder) + Number(op !== 'refresh')) return null
  return { action: 'preferences', op, request, scope, folder }
}

const DESKTOP_TRIGGER_SIMPLE_ACTIONS = Object.freeze({
  '/__desktop/auth/browser-login': 'browser-login',
  '/__desktop/settings': 'open-settings',
  '/__desktop/downloads': 'open-downloads',
  '/__desktop/local-host': 'open-local-host',
  '/__desktop/pilot': 'open-pilot',
  '/__desktop/computer-stop': 'computer-stop',
  '/__desktop/check-update': 'check-update',
})
const DESKTOP_OPEN_PROJECT_PATH = '/__desktop/open-project'
const DESKTOP_PROJECT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/
const DESKTOP_OPEN_IN_BROWSER_PATH = '/__desktop/open-in-browser'
const MAX_DESKTOP_OPEN_PATH_LENGTH = 4096

/**
 * Zero-preload desktop shell action classifier for `productView.webContents.setWindowOpenHandler`.
 * Only accepts exact same-origin `/__desktop/*` allowlisted triggers originating from the pinned
 * main product window. Returns an action descriptor or `null` (fail-closed).
 */
export function classifyDesktopShellTrigger({
  windowKind = 'main',
  currentUrl,
  targetUrl,
  appOrigin = PINNED_APP_ORIGIN,
} = {}) {
  const trustedOrigin = normalizeAppOrigin(appOrigin)
  if (!trustedOrigin || windowKind !== 'main') return null
  if (!isPinnedOrigin(currentUrl, trustedOrigin)) return null

  const target = parseUrl(targetUrl)
  if (!target || !isPinnedOrigin(target, trustedOrigin)) return null

  if (target.pathname === '/__desktop/preferences') return parsePreferenceAction(target)

  if (Object.hasOwn(DESKTOP_TRIGGER_SIMPLE_ACTIONS, target.pathname)) {
    return { action: DESKTOP_TRIGGER_SIMPLE_ACTIONS[target.pathname] }
  }

  if (target.pathname === '/__desktop/open-folder-project') {
    return target.search || target.hash ? null : { action: 'open-folder-project' }
  }

  if (target.pathname === DESKTOP_OPEN_PROJECT_PATH) {
    const projectIds = target.searchParams.getAll('projectId')
    const actions = target.searchParams.getAll('action')
    if (projectIds.length === 0) {
      if (actions.length > 0) return null
      return { action: 'open-project' }
    }
    if (projectIds.length !== 1 || actions.length > 1) return null
    const projectId = projectIds[0]
    if (!DESKTOP_PROJECT_ID_PATTERN.test(projectId)) return null
    const subAction = actions[0] || ''
    if (!subAction) return { action: 'bind-project-folder', projectId }
    if (subAction === 'unbind') return { action: 'unbind-project-folder', projectId }
    if (subAction === 'reveal') return { action: 'reveal-project-folder', projectId }
    return null
  }

  if (target.pathname === DESKTOP_OPEN_IN_BROWSER_PATH) {
    const paths = target.searchParams.getAll('path')
    if (paths.length !== 1) return null
    const rawPath = paths[0]
    if (
      typeof rawPath !== 'string' ||
      rawPath.length === 0 ||
      rawPath.length > MAX_DESKTOP_OPEN_PATH_LENGTH ||
      !rawPath.startsWith('/') ||
      rawPath.includes('//') ||
      rawPath.includes('\\') ||
      URL_CONTROL_CHARACTERS.test(rawPath)
    ) {
      return null
    }
    let resolved
    try {
      resolved = new URL(rawPath, `${trustedOrigin}/`)
    } catch {
      return null
    }
    if (
      hasCredentials(resolved) ||
      resolved.origin !== trustedOrigin ||
      !isPinnedOrigin(resolved, trustedOrigin) ||
      resolved.pathname.startsWith('/__desktop/')
    ) {
      return null
    }
    return { action: 'open-in-browser', targetUrl: resolved.href }
  }

  return null
}

/**
 * Renderer-created windows never inherit privileges. Main-page blobs get a restricted viewer;
 * ordinary links (including short-lived signed media URLs) are delegated to the system browser.
 * @returns {'blob-view'|'external'|'deny'}
 */
export function classifyWindowOpen({
  windowKind = 'main',
  currentUrl,
  targetUrl,
  appOrigin = PINNED_APP_ORIGIN,
} = {}) {
  const trustedOrigin = normalizeAppOrigin(appOrigin)
  if (!trustedOrigin || windowKind !== 'main' || !isPinnedOrigin(currentUrl, trustedOrigin))
    return 'deny'
  if (isPinnedBlobUrl(targetUrl, trustedOrigin)) return 'blob-view'
  if (isSafeExternalUrl(targetUrl)) return 'external'
  return 'deny'
}

/** @returns {'allow'|'deny'} */
export function classifyPermission({
  permission,
  requestingOrigin,
  embeddingOrigin,
  isMainWindow,
  isMainFrame,
  mediaTypes,
  appOrigin = PINNED_APP_ORIGIN,
} = {}) {
  const trustedOrigin = normalizeAppOrigin(appOrigin)
  if (
    !trustedOrigin ||
    isMainWindow !== true ||
    isMainFrame !== true ||
    !isExactAppOriginValue(requestingOrigin, trustedOrigin) ||
    !isExactAppOriginValue(embeddingOrigin, trustedOrigin)
  ) {
    return 'deny'
  }

  if (permission === 'clipboard-sanitized-write') return 'allow'
  if (permission === 'notifications') return 'allow'
  if (
    permission === 'media' &&
    Array.isArray(mediaTypes) &&
    mediaTypes.length > 0 &&
    mediaTypes.every((mediaType) => mediaType === 'audio')
  ) {
    return 'allow'
  }
  return 'deny'
}

/** @returns {'allow'|'deny'} */
export function classifyDownload(targetUrl, appOrigin = PINNED_APP_ORIGIN) {
  const trustedOrigin = normalizeAppOrigin(appOrigin)
  const url = parseUrl(targetUrl)
  if (!trustedOrigin || !url) return 'deny'
  if (isPinnedOrigin(url, trustedOrigin)) return 'allow'
  return isPinnedBlobUrl(url, trustedOrigin) ? 'allow' : 'deny'
}

export function sanitizeWindowsFilename(input) {
  let value = typeof input === 'string' ? input : ''
  try {
    value = value.normalize('NFC')
  } catch {
    value = ''
  }

  value = value
    .replace(WINDOWS_INVALID_CHARACTERS, '_')
    .replace(INVISIBLE_DIRECTIONAL_CHARACTERS, '_')
    .trim()
    .replace(/[ .]+$/g, '')

  if (value === '' || value === '.' || value === '..') value = 'download'
  value = protectWindowsReservedName(value)
  value = truncateWindowsFilename(value).replace(/[ .]+$/g, '')
  if (value === '') value = 'download'
  return protectWindowsReservedName(value)
}

/** @returns {'dangerous'|'safe'} */
export function downloadRisk(filename) {
  let canonical = typeof filename === 'string' ? filename : ''
  try {
    canonical = canonical.normalize('NFKC')
  } catch {
    canonical = ''
  }
  canonical = sanitizeWindowsFilename(canonical).toLowerCase()
  const finalDot = canonical.lastIndexOf('.')
  const extension = finalDot >= 0 ? canonical.slice(finalDot) : ''
  return DANGEROUS_WINDOWS_EXTENSIONS.has(extension) ? 'dangerous' : 'safe'
}
