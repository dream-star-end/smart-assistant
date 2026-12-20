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

export const DEFAULT_DESKTOP_SETTINGS = Object.freeze({
  closeToTray: false,
  localModeEnabled: false,
  autoLaunch: false,
  activeProfileId: DEFAULT_PROFILE_ID,
  customProfiles: Object.freeze([]),
  profileBindings: Object.freeze([]),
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

export function normalizeDesktopSettings(value) {
  const src = value != null && typeof value === 'object' ? value : {}
  const installOrigin = validateProfileOrigin(src.installOrigin)
  const customProfiles = normalizeCustomProfiles(src.customProfiles)
  const profileBindings = normalizeProfileBindings(src.profileBindings)
  const rawActiveId = typeof src.activeProfileId === 'string' ? src.activeProfileId.trim() : ''
  const validProfileIds = new Set([DEFAULT_PROFILE_ID, ...customProfiles.map((p) => p.id)])
  const activeProfileId = validProfileIds.has(rawActiveId) ? rawActiveId : DEFAULT_PROFILE_ID

  return {
    ...(installOrigin ? { installOrigin } : {}),
    closeToTray: src.closeToTray === true,
    localModeEnabled: src.localModeEnabled === true,
    autoLaunch: src.autoLaunch === true,
    activeProfileId,
    customProfiles,
    profileBindings,
  }
}

function cloneSettings(settings) {
  return {
    ...(settings.installOrigin ? { installOrigin: settings.installOrigin } : {}),
    closeToTray: settings.closeToTray === true,
    localModeEnabled: settings.localModeEnabled === true,
    autoLaunch: settings.autoLaunch === true,
    activeProfileId: settings.activeProfileId,
    customProfiles: settings.customProfiles.map((profile) => ({ ...profile })),
    profileBindings: settings.profileBindings.map((binding) => ({ ...binding })),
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

  async update(patch = {}) {
    this.settings = normalizeDesktopSettings({ ...this.settings, ...patch })
    await this.#persist()
    return cloneSettings(this.settings)
  }

  async setCloseToTray(value) {
    return this.update({ closeToTray: value === true })
  }

  async setLocalModeEnabled(value) {
    return this.update({ localModeEnabled: value === true })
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
