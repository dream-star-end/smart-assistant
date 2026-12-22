'use strict'

const { contextBridge, ipcRenderer } = require('electron')

const COMMAND_CHANNEL = 'aurora:shell-command'
const STATE_CHANNEL = 'aurora:shell-state'
const NATIVE_OAUTH_CHANNEL = 'openclaude:native-oauth-begin'
const PROFILES_CHANNEL = 'openclaude:shell-profiles'
const SETTINGS_CHANNEL = 'openclaude:shell-settings'
const UPDATE_CHANNEL = 'openclaude:shell-update'
const LOCAL_SETTINGS_CHANNEL = 'openclaude:shell-local-settings'

const COMMAND_TYPES = new Set([
  'back',
  'downloads-close',
  'downloads-open',
  'focus-product',
  'forward',
  'home',
  'open-local-settings',
  'open-more-menu',
  'open-pilot',
  'open-downloads-folder',
  'ready',
  'reload',
  'settings-close',
  'settings-open',
  'show-download',
  'zoom-in',
  'zoom-out',
  'zoom-reset',
])
const DOWNLOAD_COMMAND_TYPES = new Set(['show-download'])
const OPAQUE_DOWNLOAD_ID = /^[A-Za-z0-9_-]{1,128}$/
const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/
const OAUTH_PROVIDERS = new Set(['browser', 'linuxdo', 'github'])
const UPDATE_ACTIONS = new Set([
  'check',
  'download',
  'cancel-download',
  'install',
  'reveal-download',
  'open-download',
])

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function normalizeCommand(value) {
  if (!isPlainRecord(value) || !COMMAND_TYPES.has(value.type)) return null

  const keys = Object.keys(value)
  if (DOWNLOAD_COMMAND_TYPES.has(value.type)) {
    if (
      keys.length !== 2 ||
      !keys.includes('id') ||
      typeof value.id !== 'string' ||
      !OPAQUE_DOWNLOAD_ID.test(value.id)
    ) {
      return null
    }
    return Object.freeze({ type: value.type, id: value.id })
  }

  if (keys.length !== 1) return null
  return Object.freeze({ type: value.type })
}

function freezeClone(value, depth = 0) {
  if (depth > 8) return null
  if (value == null || ['string', 'number', 'boolean'].includes(typeof value)) return value
  if (typeof value !== 'object') return null
  if (Array.isArray(value)) {
    return Object.freeze(value.slice(0, 100).map((entry) => freezeClone(entry, depth + 1)))
  }
  if (!isPlainRecord(value)) return null

  const result = Object.create(null)
  for (const [key, entry] of Object.entries(value).slice(0, 100)) {
    result[key] = freezeClone(entry, depth + 1)
  }
  return Object.freeze(result)
}

function requireValidProfileId(profileId) {
  if (typeof profileId !== 'string' || !PROFILE_ID_PATTERN.test(profileId) || profileId.includes('__')) {
    throw new TypeError('Invalid profile id')
  }
  return profileId
}

function requireBoundedString(value, name, maxLength = 512) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new TypeError(`${name} is out of bounds`)
  }
  return trimmed
}

const profilesApi = Object.freeze({
  list() {
    return ipcRenderer.invoke(PROFILES_CHANNEL, Object.freeze({ action: 'list' }))
  },
  switchProfile(profileId) {
    const id = requireValidProfileId(profileId)
    return ipcRenderer.invoke(PROFILES_CHANNEL, Object.freeze({ action: 'switch', profileId: id }))
  },
  addProfile(input) {
    if (!isPlainRecord(input)) throw new TypeError('Profile input must be an object')
    const origin = requireBoundedString(input.origin, 'origin', 512)
    const payload = { action: 'add', origin }
    if (typeof input.id === 'string' && input.id.trim().length > 0) {
      payload.id = requireValidProfileId(input.id.trim())
    }
    if (typeof input.name === 'string' && input.name.trim().length > 0) {
      payload.name = input.name.trim().slice(0, 64)
    }
    if (typeof input.deployEnv === 'string' && input.deployEnv.trim().length > 0) {
      payload.deployEnv = input.deployEnv.trim().slice(0, 32)
    }
    return ipcRenderer.invoke(PROFILES_CHANNEL, Object.freeze(payload))
  },
  removeProfile(profileId) {
    const id = requireValidProfileId(profileId)
    return ipcRenderer.invoke(PROFILES_CHANNEL, Object.freeze({ action: 'remove', profileId: id }))
  },
  probeOrigin(origin) {
    const target = requireBoundedString(origin, 'origin', 512)
    return ipcRenderer.invoke(PROFILES_CHANNEL, Object.freeze({ action: 'probe', origin: target }))
  },
})

const settingsApi = Object.freeze({
  get() {
    return ipcRenderer.invoke(SETTINGS_CHANNEL, Object.freeze({ action: 'get' }))
  },
  setAutoLaunch(enabled) {
    return ipcRenderer.invoke(
      SETTINGS_CHANNEL,
      Object.freeze({ action: 'set-auto-launch', enabled: enabled === true }),
    )
  },
  setCloseToTray(enabled) {
    return ipcRenderer.invoke(
      SETTINGS_CHANNEL,
      Object.freeze({ action: 'set-close-to-tray', enabled: enabled === true }),
    )
  },
  setRemoteAccess(enabled) {
    return ipcRenderer.invoke(
      SETTINGS_CHANNEL,
      Object.freeze({ action: 'set-remote-access', enabled: enabled === true }),
    )
  },
})

function invokeUpdateAction(action) {
  if (typeof action !== 'string' || !UPDATE_ACTIONS.has(action)) {
    throw new TypeError('Unsupported update action')
  }
  return ipcRenderer.invoke(UPDATE_CHANNEL, Object.freeze({ action }))
}

const updateApi = Object.freeze({
  check() {
    return invokeUpdateAction('check')
  },
  download() {
    return invokeUpdateAction('download')
  },
  cancelDownload() {
    return invokeUpdateAction('cancel-download')
  },
  install() {
    return invokeUpdateAction('install')
  },
  revealDownload() {
    return invokeUpdateAction('reveal-download')
  },
  openDownload() {
    return invokeUpdateAction('open-download')
  },
  action(actionName) {
    return invokeUpdateAction(actionName)
  },
})

const localSettingsApi = Object.freeze({
  open() {
    return ipcRenderer.invoke(LOCAL_SETTINGS_CHANNEL, Object.freeze({ action: 'open' }))
  },
})

function updateAction(payload) {
  const action = isPlainRecord(payload)
    ? payload.action
    : typeof payload === 'string'
      ? payload
      : null
  return invokeUpdateAction(action)
}

const api = Object.freeze({
  send(command) {
    const normalized = normalizeCommand(command)
    if (!normalized) throw new TypeError('Unsupported Clarvy desktop command')
    ipcRenderer.send(COMMAND_CHANNEL, normalized)
    return true
  },

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('State listener must be a function')
    let active = true
    const handler = (_event, state) => {
      if (active) listener(freezeClone(state))
    }
    ipcRenderer.on(STATE_CHANNEL, handler)

    return Object.freeze(function unsubscribe() {
      if (!active) return
      active = false
      ipcRenderer.removeListener(STATE_CHANNEL, handler)
    })
  },

  beginNativeOAuth(provider = 'browser', profileId) {
    const normalizedProvider = typeof provider === 'string' ? provider.trim().toLowerCase() : 'browser'
    if (!OAUTH_PROVIDERS.has(normalizedProvider)) {
      throw new TypeError('Unsupported OAuth provider')
    }
    const payload = { provider: normalizedProvider }
    if (profileId !== undefined && profileId !== null && profileId !== '') {
      payload.profileId = requireValidProfileId(profileId)
    }
    return ipcRenderer.invoke(NATIVE_OAUTH_CHANNEL, Object.freeze(payload))
  },

  profiles: profilesApi,
  settings: settingsApi,
  update: updateApi,
  localSettings: localSettingsApi,
})

contextBridge.exposeInMainWorld('auroraDesktop', api)
contextBridge.exposeInMainWorld('clarvyShell', Object.freeze({ updateAction }))
