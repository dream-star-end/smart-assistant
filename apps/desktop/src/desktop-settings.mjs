import * as defaultFs from 'node:fs/promises'
import path from 'node:path'

import {
  PINNED_APP_ORIGIN,
  ProfileOriginRegistry,
  validateProfileOrigin,
} from './security-policy.mjs'

export const DESKTOP_SETTINGS_FILE = 'desktop-settings.json'
export const DEFAULT_PROFILE_ID = 'prod'
export const MAX_CUSTOM_PROFILES = 24
export const MAX_PROFILE_NAME_LENGTH = 64
export const MAX_DEPLOY_ENV_LENGTH = 32
export const MAX_RECENT_WORKSPACES = 10 // limit-registered: desktop.settings.max_recent_workspaces
export const ZOOM_FACTOR_MIN = 0.5
export const ZOOM_FACTOR_MAX = 3 // limit-registered: desktop.settings.zoom_factor_max
export const DEFAULT_ZOOM_FACTOR = 1

export const DEFAULT_DESKTOP_SETTINGS = Object.freeze({
  closeToTray: false,
  localModeEnabled: false,
  autoLaunch: false,
  activeProfileId: DEFAULT_PROFILE_ID,
  customProfiles: Object.freeze([]),
  profileBindings: Object.freeze([]),
  localModeByProfile: Object.freeze({}),
  remoteAccessByProfile: Object.freeze({}),
  zoomFactorByProfile: Object.freeze({}),
  recentWorkspaces: Object.freeze([]),
})

function normalizeProfileName(value, fallback) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim().slice(0, MAX_PROFILE_NAME_LENGTH)
  return trimmed.length > 0 ? trimmed : fallback
}

function normalizeDeployEnv(value) {
  if (typeof value !== 'string') return 'custom'
  const trimmed = value.trim().toLowerCase().slice(0, MAX_DEPLOY_ENV_LENGTH)
  return trimmed.length > 0 ? trimmed : 'custom'
}

export function normalizeCustomProfiles(value) {
  if (!Array.isArray(value)) return []
  const seenIds = new Set([DEFAULT_PROFILE_ID])
  const seenOrigins = new Set([PINNED_APP_ORIGIN])
  const profiles = []

  for (const entry of value) {
    if (profiles.length >= MAX_CUSTOM_PROFILES) break
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!ProfileOriginRegistry.isValidProfileId(id) || seenIds.has(id)) continue
    const origin = validateProfileOrigin(entry.origin)
    if (!origin || seenOrigins.has(origin)) continue

    const normalized = {
      id,
      name: normalizeProfileName(entry.name, id),
      origin,
      deployEnv: normalizeDeployEnv(entry.deployEnv),
    }
    if (ProfileOriginRegistry.isValidInstanceUid(entry.instanceUid)) {
      normalized.instanceUid = entry.instanceUid
    }
    seenIds.add(id)
    seenOrigins.add(origin)
    profiles.push(normalized)
  }

  return profiles
}

export function normalizeProfileBindings(value) {
  if (!Array.isArray(value)) return []
  const seenUids = new Set()
  const bindings = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const instanceUid = typeof entry.instanceUid === 'string' ? entry.instanceUid.trim() : ''
    if (!ProfileOriginRegistry.isValidInstanceUid(instanceUid) || seenUids.has(instanceUid)) continue
    const origin = validateProfileOrigin(entry.origin)
    if (!origin) continue
    seenUids.add(instanceUid)
    bindings.push({ instanceUid, origin })
  }
  return bindings
}

function normalizeProfileBoolMap(value, validProfileIds) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, entry] of Object.entries(value)) {
    if (typeof key !== 'string' || (validProfileIds && !validProfileIds.has(key))) continue
    if (typeof entry === 'boolean') out[key] = entry
  }
  return out
}

export function normalizeZoomFactor(value, fallback = DEFAULT_ZOOM_FACTOR) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(ZOOM_FACTOR_MIN, Math.min(ZOOM_FACTOR_MAX, Number(value.toFixed(2))))
}

function normalizeProfileZoomMap(value, validProfileIds) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, entry] of Object.entries(value)) {
    if (typeof key !== 'string' || (validProfileIds && !validProfileIds.has(key))) continue
    if (typeof entry !== 'number' || !Number.isFinite(entry)) continue
    const normalized = normalizeZoomFactor(entry)
    if (normalized !== DEFAULT_ZOOM_FACTOR) out[key] = normalized
  }
  return out
}

export function normalizeRecentWorkspaces(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const entry of value) {
    if (out.length >= MAX_RECENT_WORKSPACES) break
    const rawPath = typeof entry === 'string' ? entry : entry?.path
    if (typeof rawPath !== 'string') continue
    const trimmed = rawPath.trim()
    if (!trimmed || trimmed.length > 4096) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const fallbackName = path.basename(trimmed.replace(/[\\/]+$/, '')) || trimmed
    const name =
      typeof entry === 'object' && entry && typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim().slice(0, 128)
        : fallbackName.slice(0, 128)
    const lastOpenedAt =
      typeof entry === 'object' && entry && typeof entry.lastOpenedAt === 'number' && Number.isFinite(entry.lastOpenedAt)
        ? entry.lastOpenedAt
        : 0
    out.push({ path: trimmed, name, lastOpenedAt })
  }
  return out
}

export function normalizeDesktopSettings(value) {
  const src = value != null && typeof value === 'object' ? value : {}
  const installOrigin = validateProfileOrigin(src.installOrigin)
  const customProfiles = normalizeCustomProfiles(src.customProfiles)
  const profileBindings = normalizeProfileBindings(src.profileBindings)
  const rawActiveId = typeof src.activeProfileId === 'string' ? src.activeProfileId.trim() : ''
  const validProfileIds = new Set([DEFAULT_PROFILE_ID, ...customProfiles.map((p) => p.id)])
  const activeProfileId = validProfileIds.has(rawActiveId) ? rawActiveId : DEFAULT_PROFILE_ID
  const localModeByProfile = normalizeProfileBoolMap(src.localModeByProfile, validProfileIds)
  const remoteAccessByProfile = normalizeProfileBoolMap(src.remoteAccessByProfile, validProfileIds)
  const remoteDevices = normalizeProfileBoolMap(src.remoteDevices)
  const zoomFactorByProfile = normalizeProfileZoomMap(src.zoomFactorByProfile, validProfileIds)
  const recentWorkspaces = normalizeRecentWorkspaces(src.recentWorkspaces)

  return {
    ...(installOrigin ? { installOrigin } : {}),
    closeToTray: src.closeToTray === true,
    ...(src.closeToTrayExplicit === true ? { closeToTrayExplicit: true } : {}),
    localModeEnabled: src.localModeEnabled === true,
    autoLaunch: src.autoLaunch === true,
    activeProfileId,
    customProfiles,
    profileBindings,
    localModeByProfile,
    remoteAccessByProfile,
    ...(Object.keys(remoteDevices).length ? { remoteDevices } : {}),
    zoomFactorByProfile,
    recentWorkspaces,
  }
}

function cloneSettings(settings) {
  return {
    ...(settings.installOrigin ? { installOrigin: settings.installOrigin } : {}),
    closeToTray: settings.closeToTray === true,
    ...(settings.closeToTrayExplicit === true ? { closeToTrayExplicit: true } : {}),
    localModeEnabled: settings.localModeEnabled === true,
    autoLaunch: settings.autoLaunch === true,
    activeProfileId: settings.activeProfileId,
    customProfiles: settings.customProfiles.map((profile) => ({ ...profile })),
    profileBindings: settings.profileBindings.map((binding) => ({ ...binding })),
    localModeByProfile: { ...(settings.localModeByProfile || {}) },
    remoteAccessByProfile: { ...(settings.remoteAccessByProfile || {}) },
    ...(settings.remoteDevices ? { remoteDevices: { ...settings.remoteDevices } } : {}),
    zoomFactorByProfile: { ...(settings.zoomFactorByProfile || {}) },
    recentWorkspaces: (settings.recentWorkspaces || []).map((item) => ({ ...item })),
  }
}

// Apply a new installer once, before any window, enrollment or bootstrap.
// Reuse an existing profile by exact origin, never by display name or id.
// A later manual switch must survive restarts and same-site upgrades.
export function installTargetPatch(settings, { edition, origin }) {
  const personal = edition === 'personal'
  if (typeof origin !== 'string' || !origin.startsWith('https://') ||
      validateProfileOrigin(origin) !== origin ||
      (personal ? origin === PINNED_APP_ORIGIN : edition !== 'commercial' || origin !== PINNED_APP_ORIGIN)) {
    throw new Error('Invalid desktop install target')
  }
  if (settings.installOrigin === origin) return
  // The previous, unmarked version was commercial. Keep its manual profile selection.
  if (!personal && !settings.installOrigin) {
    return { installOrigin: origin }
  }
  const customProfiles = [...settings.customProfiles]
  let id = DEFAULT_PROFILE_ID
  if (personal) {
    const existing = customProfiles.find(profile => profile.origin === origin)
    if (existing) {
      id = existing.id
    } else {
      if (customProfiles.length >= MAX_CUSTOM_PROFILES) throw new Error('Desktop profile limit reached')
      id = 'personal'
      for (let i = 1; customProfiles.some(profile => profile.id === id); i++) id = `personal-${i}`
      customProfiles.push({ id, name: '个人版', origin, deployEnv: 'dogfood' })
    }
  }
  return { installOrigin: origin, customProfiles, activeProfileId: id, localModeEnabled: false }
}

export class DesktopSettingsStore {
  constructor(options = {}) {
    const {
      userDataPath,
      fileName = DESKTOP_SETTINGS_FILE,
      fsImpl = defaultFs,
      onError = () => {},
    } = options
    if (typeof userDataPath !== 'string' || userDataPath.length === 0) {
      throw new TypeError('DesktopSettingsStore requires a userDataPath')
    }

    this.filePath = path.join(userDataPath, fileName)
    this.fs = fsImpl
    this.onError = onError
    this.settings = normalizeDesktopSettings(DEFAULT_DESKTOP_SETTINGS)
    this.writeChain = Promise.resolve()
    this.writeSerial = 0
  }

  async load() {
    try {
      const raw = await this.fs.readFile(this.filePath, 'utf8')
      this.settings = normalizeDesktopSettings(JSON.parse(raw))
    } catch {
      this.settings = normalizeDesktopSettings(DEFAULT_DESKTOP_SETTINGS)
    }
    return cloneSettings(this.settings)
  }

  async applyInstallTarget(target) {
    const patch = installTargetPatch(this.settings, target)
    if (patch) await this.update(patch)
  }

  snapshot() {
    return cloneSettings(this.settings)
  }

  get closeToTray() {
    return this.settings.closeToTray === true
  }

  get closeToTrayExplicit() {
    return this.settings.closeToTrayExplicit === true
  }

  shouldKeepInTray({ profileId = this.settings.activeProfileId, localBridgeActive = false } = {}) {
    if (this.settings.closeToTray === true) return true
    if (this.settings.closeToTrayExplicit === true) return false
    return this.getRemoteAccessForProfile(profileId) === true || localBridgeActive === true
  }

  get localModeEnabled() {
    return this.settings.localModeEnabled === true
  }

  get autoLaunch() {
    return this.settings.autoLaunch === true
  }

  get activeProfileId() {
    return this.settings.activeProfileId
  }

  get customProfiles() {
    return this.settings.customProfiles.map((profile) => ({ ...profile }))
  }

  get profileBindings() {
    return this.settings.profileBindings.map((binding) => ({ ...binding }))
  }

  get recentWorkspaces() {
    return (this.settings.recentWorkspaces || []).map((item) => ({ ...item }))
  }

  getLocalModeForProfile(profileId = this.settings.activeProfileId) {
    if (Object.hasOwn(this.settings.localModeByProfile || {}, profileId)) {
      return this.settings.localModeByProfile[profileId] === true
    }
    return profileId === this.settings.activeProfileId ? this.settings.localModeEnabled === true : false
  }

  getRemoteAccessForProfile(profileId = this.settings.activeProfileId) {
    return this.settings.remoteAccessByProfile?.[profileId] === true
  }

  getZoomFactorForProfile(profileId = this.settings.activeProfileId) {
    if (Object.hasOwn(this.settings.zoomFactorByProfile || {}, profileId)) {
      return normalizeZoomFactor(this.settings.zoomFactorByProfile[profileId])
    }
    return DEFAULT_ZOOM_FACTOR
  }

  async update(patch = {}) {
    this.settings = normalizeDesktopSettings({ ...this.settings, ...patch })
    await this.#persist()
    return cloneSettings(this.settings)
  }

  async setZoomFactor(value, profileId = this.settings.activeProfileId) {
    const normalized = normalizeZoomFactor(value)
    const nextMap = { ...(this.settings.zoomFactorByProfile || {}) }
    if (normalized === DEFAULT_ZOOM_FACTOR) {
      delete nextMap[profileId]
    } else {
      nextMap[profileId] = normalized
    }
    return this.update({ zoomFactorByProfile: nextMap })
  }

  async setCloseToTray(value) {
    return this.update({ closeToTray: value === true, closeToTrayExplicit: true })
  }

  async setLocalModeEnabled(value, profileId = this.settings.activeProfileId) {
    const enabled = value === true
    const nextMap = { ...(this.settings.localModeByProfile || {}), [profileId]: enabled }
    return this.update({
      localModeEnabled: profileId === this.settings.activeProfileId ? enabled : this.settings.localModeEnabled,
      localModeByProfile: nextMap,
    })
  }

  // A profile can be used by multiple people. New or re-enrolled devices
  // never inherit another account's grant from pre-0.6.2 profile settings.
  async restoreRemoteAccess(profileId, deviceId, existing) {
    if (!deviceId) return false
    if (this.getRemoteAccessForProfile(profileId)) {
      if (!existing) return false
      await this.setRemoteAccessEnabled(true, profileId, deviceId)
    }
    return this.settings.remoteDevices?.[`${profileId}:${deviceId}`] === true
  }

  async setRemoteAccessEnabled(value, profileId = this.settings.activeProfileId, deviceId = null) {
    const enabled = value === true
    const nextMap = { ...(this.settings.remoteAccessByProfile || {}), [profileId]: enabled }
    const autoTray = enabled && this.settings.closeToTrayExplicit !== true ? { closeToTray: true } : {}
    if (!deviceId) return this.update({ remoteAccessByProfile: nextMap, ...autoTray })
    delete nextMap[profileId]
    const remoteDevices = { ...this.settings.remoteDevices }
    const key = `${profileId}:${deviceId}`
    if (enabled) remoteDevices[key] = true
    else delete remoteDevices[key]
    return this.update({ remoteAccessByProfile: nextMap, remoteDevices, ...autoTray })
  }

  async recordRecentWorkspace(rootPath, now = Date.now()) {
    if (typeof rootPath !== 'string' || !rootPath.trim()) return cloneSettings(this.settings)
    const trimmed = rootPath.trim()
    const name = path.basename(trimmed.replace(/[\\/]+$/, '')) || trimmed
    const next = [
      { path: trimmed, name, lastOpenedAt: now },
      ...(this.settings.recentWorkspaces || []).filter(
        (entry) => entry.path.toLowerCase() !== trimmed.toLowerCase(),
      ),
    ].slice(0, MAX_RECENT_WORKSPACES)
    return this.update({ recentWorkspaces: next })
  }

  async removeRecentWorkspace(rootPath) {
    if (typeof rootPath !== 'string' || !rootPath.trim()) return cloneSettings(this.settings)
    const needle = rootPath.trim().toLowerCase()
    const next = (this.settings.recentWorkspaces || []).filter(
      (entry) => entry.path.toLowerCase() !== needle,
    )
    return this.update({ recentWorkspaces: next })
  }

  async setAutoLaunch(value) {
    return this.update({ autoLaunch: value === true })
  }

  async setActiveProfileId(profileId) {
    return this.update({ activeProfileId: profileId })
  }

  async setProfileBindings(bindings) {
    return this.update({ profileBindings: bindings })
  }

  async upsertCustomProfile(profile, { profileBindings } = {}) {
    const normalized = normalizeCustomProfiles([profile])[0]
    if (!normalized) {
      throw new TypeError('invalid custom profile')
    }
    const nextProfiles = this.settings.customProfiles.filter((entry) => entry.id !== normalized.id)
    nextProfiles.push(normalized)
    return this.update({
      customProfiles: nextProfiles,
      ...(profileBindings !== undefined ? { profileBindings } : {}),
    })
  }

  async removeCustomProfile(profileId, { profileBindings } = {}) {
    if (profileId === DEFAULT_PROFILE_ID) return cloneSettings(this.settings)
    const nextProfiles = this.settings.customProfiles.filter((entry) => entry.id !== profileId)
    const nextActiveId =
      this.settings.activeProfileId === profileId
        ? DEFAULT_PROFILE_ID
        : this.settings.activeProfileId
    return this.update({
      customProfiles: nextProfiles,
      activeProfileId: nextActiveId,
      ...(profileBindings !== undefined ? { profileBindings } : {}),
    })
  }

  async #persist() {
    const payload = `${JSON.stringify(this.settings)}\n`
    const task = this.writeChain.then(async () => {
      const directory = path.dirname(this.filePath)
      const temporaryPath = `${this.filePath}.tmp-${process.pid}-${++this.writeSerial}`
      await this.fs.mkdir(directory, { recursive: true })
      try {
        await this.fs.writeFile(temporaryPath, payload, {
          encoding: 'utf8',
          mode: 0o600,
        })
        await this.fs.rename(temporaryPath, this.filePath)
      } catch (error) {
        await this.fs.rm?.(temporaryPath, { force: true }).catch?.(() => {})
        throw error
      }
    })
    this.writeChain = task.catch((error) => {
      this.onError(error)
    })
    await this.writeChain
  }
}
