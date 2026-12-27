import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_DESKTOP_SETTINGS,
  DESKTOP_SETTINGS_FILE,
  DesktopSettingsStore,
  normalizeDesktopSettings,
} from '../src/desktop-settings.mjs'

const BASE_DEFAULTS = {
  closeToTray: false,
  localModeEnabled: false,
  autoLaunch: false,
  activeProfileId: 'prod',
  customProfiles: [],
  profileBindings: [],
  localModeByProfile: {},
  remoteAccessByProfile: {},
  zoomFactorByProfile: {},
  recentWorkspaces: [],
}

test('normalizeDesktopSettings defaults fields safely and preserves backward compatibility', () => {
  assert.deepEqual(normalizeDesktopSettings(undefined), BASE_DEFAULTS)
  assert.deepEqual(normalizeDesktopSettings(DEFAULT_DESKTOP_SETTINGS), BASE_DEFAULTS)
  assert.deepEqual(normalizeDesktopSettings(null), BASE_DEFAULTS)
  assert.deepEqual(normalizeDesktopSettings({ closeToTray: false }), BASE_DEFAULTS)
  assert.deepEqual(normalizeDesktopSettings({ closeToTray: true }), {
    ...BASE_DEFAULTS,
    closeToTray: true,
  })
  assert.deepEqual(normalizeDesktopSettings({ closeToTray: 'true', autoLaunch: 1 }), BASE_DEFAULTS)
  assert.deepEqual(normalizeDesktopSettings({ closeToTray: true, autoLaunch: true, extra: 'drop' }), {
    ...BASE_DEFAULTS,
    closeToTray: true,
    autoLaunch: true,
  })
})

test('normalizeDesktopSettings validates customProfiles, activeProfileId, and profileBindings', () => {
  const normalized = normalizeDesktopSettings({
    activeProfileId: 'dogfood-sg',
    customProfiles: [
      {
        id: 'dogfood-sg',
        name: '个人版 V5',
        origin: 'https://v3-dev.example.com',
        deployEnv: 'dogfood',
        instanceUid: 'uid-dogfood-01',
      },
      { id: 'prod', name: 'spoof', origin: 'https://evil.example.com' },
      { id: 'dup-origin', name: 'dup', origin: 'https://v3-dev.example.com' },
      { id: 'bad-http', name: 'http', origin: 'http://evil.example.com' },
      { id: 'bad__id', name: 'bad', origin: 'https://ok.example.com' },
    ],
    profileBindings: [
      { instanceUid: 'uid-dogfood-01', origin: 'https://v3-dev.example.com' },
      { instanceUid: 'uid-dogfood-01', origin: 'https://tampered.example.com' },
      { instanceUid: 'bad', origin: 'https://x.example.com' },
    ],
  })

  assert.equal(normalized.activeProfileId, 'dogfood-sg')
  assert.deepEqual(normalized.customProfiles, [
    {
      id: 'dogfood-sg',
      name: '个人版 V5',
      origin: 'https://v3-dev.example.com',
      deployEnv: 'dogfood',
      instanceUid: 'uid-dogfood-01',
    },
  ])
  assert.deepEqual(normalized.profileBindings, [
    { instanceUid: 'uid-dogfood-01', origin: 'https://v3-dev.example.com' },
  ])

  const fallbackActive = normalizeDesktopSettings({
    activeProfileId: 'missing-profile',
    customProfiles: [],
  })
  assert.equal(fallbackActive.activeProfileId, 'prod')
})

test('DesktopSettingsStore loads missing, legacy, or corrupt files cleanly', async () => {
  const missing = new DesktopSettingsStore({
    userDataPath: '/tmp/clarvy-desktop-settings-missing',
    fsImpl: {
      readFile: async () => {
        throw Object.assign(new Error('enoent'), { code: 'ENOENT' })
      },
    },
  })
  assert.equal(missing.filePath.endsWith(DESKTOP_SETTINGS_FILE), true)
  assert.deepEqual(await missing.load(), BASE_DEFAULTS)
  assert.equal(missing.closeToTray, false)
  assert.equal(missing.autoLaunch, false)
  assert.equal(missing.activeProfileId, 'prod')

  const legacy = new DesktopSettingsStore({
    userDataPath: '/tmp/clarvy-desktop-settings-legacy',
    fsImpl: {
      readFile: async () => '{"closeToTray":true,"localModeEnabled":true}\n',
    },
  })
  assert.deepEqual(await legacy.load(), {
    ...BASE_DEFAULTS,
    closeToTray: true,
    localModeEnabled: true,
  })

  const corrupt = new DesktopSettingsStore({
    userDataPath: '/tmp/clarvy-desktop-settings-corrupt',
    fsImpl: {
      readFile: async () => '{not-json',
    },
  })
  assert.deepEqual(await corrupt.load(), BASE_DEFAULTS)
})

test('DesktopSettingsStore persists toggles, profiles, and bindings atomically', async () => {
  const files = new Map()
  const fsImpl = {
    mkdir: async () => {},
    writeFile: async (filePath, contents) => {
      files.set(filePath, contents)
    },
    rename: async (from, to) => {
      files.set(to, files.get(from))
      files.delete(from)
    },
    readFile: async (filePath) => {
      if (!files.has(filePath)) throw Object.assign(new Error('enoent'), { code: 'ENOENT' })
      return files.get(filePath)
    },
    rm: async (filePath) => {
      files.delete(filePath)
    },
  }

  const store = new DesktopSettingsStore({
    userDataPath: 'C:\\Users\\test\\AppData\\Roaming\\Clarvy',
    fsImpl,
  })
  assert.deepEqual(await store.load(), BASE_DEFAULTS)
  await store.setCloseToTray(true)
  await store.setLocalModeEnabled(true)
  await store.setAutoLaunch(true)
  await store.upsertCustomProfile(
    {
      id: 'dogfood',
      name: '自用版',
      origin: 'https://v3-dev.example.com',
      deployEnv: 'dogfood',
      instanceUid: 'uid-dogfood-1234',
    },
    {
      profileBindings: [{ instanceUid: 'uid-dogfood-1234', origin: 'https://v3-dev.example.com' }],
    },
  )
  await store.setActiveProfileId('dogfood')
  assert.equal([...files.keys()].some((key) => key.includes('.tmp-')), false)

  const reloaded = new DesktopSettingsStore({
    userDataPath: 'C:\\Users\\test\\AppData\\Roaming\\Clarvy',
    fsImpl,
  })
  const loaded = await reloaded.load()
  assert.equal(loaded.closeToTray, true)
  assert.equal(loaded.localModeEnabled, true)
  assert.equal(loaded.autoLaunch, true)
  assert.equal(loaded.activeProfileId, 'dogfood')
  assert.equal(loaded.customProfiles.length, 1)
  assert.equal(loaded.profileBindings.length, 1)

  await reloaded.removeCustomProfile('dogfood')
  assert.equal(reloaded.activeProfileId, 'prod')
  assert.deepEqual(reloaded.customProfiles, [])
})

test('DesktopSettingsStore constructor requires userDataPath', () => {
  assert.throws(() => new DesktopSettingsStore(), /requires a userDataPath/)
  assert.throws(() => new DesktopSettingsStore({ userDataPath: '' }), /requires a userDataPath/)
})

test('DesktopSettingsStore links remoteAccess with tray persistence unless user explicitly opted out', async () => {
  const files = new Map()
  const fsImpl = {
    mkdir: async () => {},
    writeFile: async (p, c) => { files.set(p, c) },
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from) },
    readFile: async (p) => {
      if (!files.has(p)) throw Object.assign(new Error('enoent'), { code: 'ENOENT' })
      return files.get(p)
    },
    rm: async (p) => { files.delete(p) },
  }
  const store = new DesktopSettingsStore({ userDataPath: '/tmp/clarvy-remote-tray', fsImpl })
  await store.load()
  assert.equal(store.closeToTray, false)
  assert.equal(store.shouldKeepInTray({ localBridgeActive: false }), false)
  assert.equal(store.shouldKeepInTray({ localBridgeActive: true }), true)

  // Enabling remoteAccess automatically enables closeToTray to keep remote access alive
  await store.setRemoteAccessEnabled(true)
  assert.equal(store.getRemoteAccessForProfile(), true)
  assert.equal(store.closeToTray, true)
  assert.equal(store.shouldKeepInTray(), true)

  // Explicit opt-out is respected
  await store.setCloseToTray(false)
  assert.equal(store.closeToTray, false)
  assert.equal(store.closeToTrayExplicit, true)
  assert.equal(store.shouldKeepInTray({ localBridgeActive: true }), false)
})

test('same-server remote access is isolated per device, including a legacy upgrade and re-enrollment', async () => {
  let file
  const fsImpl = {
    mkdir: async () => {}, rename: async () => {},
    writeFile: async (_, data) => { file = data }, readFile: async () => file,
  }
  const store = new DesktopSettingsStore({ userDataPath: 'settings-test', fsImpl })
  await store.setRemoteAccessEnabled(true, 'prod')
  assert.equal(await store.restoreRemoteAccess('prod', 'new', false), false)
  assert.equal(await store.restoreRemoteAccess('prod', 'first', true), true)
  assert.equal(store.getRemoteAccessForProfile(), false)
  assert.equal(await store.restoreRemoteAccess('prod', 'other', true), false)
  await store.setRemoteAccessEnabled(true, 'prod', 'other')
  await store.setRemoteAccessEnabled(false, 'prod', 'first')
  const reloaded = new DesktopSettingsStore({ userDataPath: 'settings-test', fsImpl })
  await reloaded.load()
  assert.equal(await reloaded.restoreRemoteAccess('prod', 'first', true), false)
  assert.equal(await reloaded.restoreRemoteAccess('prod', 'other', true), true)
  assert.equal(await reloaded.restoreRemoteAccess('prod', 'repaired', false), false)
  assert.equal(await reloaded.restoreRemoteAccess('corp', 'other', true), false)
})
