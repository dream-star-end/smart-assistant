import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createFakeElement(id = '') {
  const listeners = new Map()
  const attributes = new Map()
  const classSet = new Set()
  const el = {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    title: '',
    textContent: '',
    dataset: {},
    style: {},
    children: [],
    scrollIntoViewCalls: 0,
    focusCalls: 0,
    classList: {
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classSet.has(c)) classSet.delete(c)
          else classSet.add(c)
        } else if (force) {
          classSet.add(c)
        } else {
          classSet.delete(c)
        }
      },
      contains: (c) => classSet.has(c),
    },
    setAttribute: (k, v) => attributes.set(k, String(v)),
    getAttribute: (k) => attributes.get(k) ?? null,
    addEventListener: (type, fn) => {
      const list = listeners.get(type) || []
      list.push(fn)
      listeners.set(type, list)
    },
    dispatchEvent: async (event) => {
      const list = listeners.get(event.type) || []
      for (const fn of list) {
        await fn(event)
      }
    },
    click: async () => {
      if (el.disabled) return
      await el.dispatchEvent({ type: 'click', preventDefault: () => {} })
    },
    append: (...nodes) => el.children.push(...nodes),
    replaceChildren: (...nodes) => {
      el.children = [...nodes]
    },
    querySelectorAll: () => [],
    contains: () => false,
    focus: () => {
      el.focusCalls += 1
    },
    scrollIntoView: () => {
      el.scrollIntoViewCalls += 1
    },
    remove: () => {},
  }
  return el
}

function setupShellDom() {
  const elements = new Map()
  const ids = [
    'connection-label',
    'connection-status',
    'downloads-badge',
    'downloads-button',
    'downloads-close',
    'downloads-dialog',
    'downloads-empty',
    'downloads-layer',
    'downloads-list',
    'downloads-scrim',
    'loading-track',
    'more-menu-button',
    'offline-message',
    'offline-network',
    'offline-retry',
    'offline-server',
    'offline-settings',
    'offline-title',
    'offline-workspace',
    'retry-label',
    'open-downloads-folder',
    'workspace-title',
    'update-pill',
    'update-pill-label',
    'settings-button',
    'settings-profile-dot',
    'settings-profile-label',
    'settings-layer',
    'settings-scrim',
    'settings-dialog',
    'settings-close',
    'settings-heading',
    'profiles-section',
    'active-env-badge',
    'profiles-list',
    'add-profile-form',
    'profile-origin-input',
    'profile-name-input',
    'add-profile-submit',
    'profile-feedback',
    'update-section',
    'update-platform',
    'app-version-label',
    'update-verify-badge',
    'update-status-text',
    'update-progress-container',
    'update-progress-track',
    'update-progress-fill',
    'update-progress-bytes',
    'update-progress-speed',
    'update-sha-text',
    'check-update-btn',
    'download-update-btn',
    'cancel-update-download-btn',
    'reveal-update-download-btn',
    'open-update-download-btn',
    'update-install-hint',
  ]
  for (const id of ids) elements.set(id, createFakeElement(id))

  const docListeners = new Map()
  const docElement = createFakeElement('html')
  docElement.dataset.auroraFixture = 'unit-test'
  const body = createFakeElement('body')

  globalThis.document = {
    documentElement: docElement,
    body,
    activeElement: null,
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    createElement: (tag) => createFakeElement(tag),
    createDocumentFragment: () => createFakeElement('fragment'),
    addEventListener: (type, fn) => {
      const list = docListeners.get(type) || []
      list.push(fn)
      docListeners.set(type, list)
    },
  }
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.getComputedStyle = () => ({ width: '0px', height: '0px' })
  if (!globalThis.navigator) {
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true,
    })
  }
  return elements
}

setupShellDom()
const {
  OFFLINE_RETRY_DELAYS_MS,
  computeUpdateUiModel,
  extractServerOrigin,
  formatBytesToMb,
  formatSpeed,
  formatUpdateDownloadError,
  initializeShell,
  normalizeUpdateDownloadState,
} = await import('../src/shell/shell.mjs')

test('index.html preserves existing update IDs and adds in-app download UI elements without innerHTML', async () => {
  const [html, shellJs] = await Promise.all([
    readFile(path.join(desktopRoot, 'src/shell/index.html'), 'utf8'),
    readFile(path.join(desktopRoot, 'src/shell/shell.mjs'), 'utf8'),
  ])

  for (const id of [
    'update-pill',
    'update-pill-label',
    'settings-heading',
    'update-section',
    'app-version-label',
    'update-status-text',
    'update-sha-text',
    'check-update-btn',
    'download-update-btn',
    'open-update-download-btn',
    'update-progress-container',
    'update-verify-badge',
    'cancel-update-download-btn',
    'reveal-update-download-btn',
    'update-install-hint',
  ]) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, `expected one DOM id #${id}`)
  }

  assert.equal(shellJs.includes('innerHTML'), false, 'shell.mjs must never use innerHTML')
})

test('formatters and normalizeUpdateDownloadState handle edge values safely', () => {
  assert.equal(formatBytesToMb(0), '0.0 MB')
  assert.equal(formatBytesToMb(10.5 * 1024 * 1024), '10.5 MB')
  assert.equal(formatBytesToMb(-1), '0.0 MB')

  assert.equal(formatSpeed(0), '')
  assert.equal(formatSpeed(8.4 * 1024 * 1024), '8.4 MB/s')
  assert.equal(formatSpeed(512 * 1024), '512 KB/s')

  const normalized = normalizeUpdateDownloadState({
    status: 'downloading',
    percent: 142.4,
    downloadedBytes: -5,
    totalBytes: -10,
    platformAction: 'install-and-relaunch',
  })
  assert.equal(normalized.status, 'downloading')
  assert.equal(normalized.percent, 100)
  assert.equal(normalized.downloadedBytes, 0)
  assert.equal(normalized.totalBytes, null)
  assert.equal(normalized.platformAction, 'install-and-relaunch')

  assert.match(formatUpdateDownloadError({ errorCode: 'SHA256_MISMATCH' }), /完整性校验未通过/)
  assert.equal(formatUpdateDownloadError({ errorCode: 'SHA256_MISMATCH' }).includes('SHA-256'), false)
  assert.match(formatUpdateDownloadError({ errorCode: 'STALL_TIMEOUT' }), /超时/)
  for (const code of [
    'INVALID_URL',
    'HTTPS_REQUIRED',
    'INVALID_REDIRECT',
    'HTTP_ERROR',
    'INVALID_SHA256',
    'INVALID_UPDATES_DIR',
    'FS_ERROR',
    'EMPTY_BODY',
    'NETWORK_ERROR',
    'INSTALL_IN_PROGRESS',
    'NOT_READY',
    'INVALID_FILE_PATH',
    'FILE_READ_ERROR',
    'OPEN_INSTALLER_UNAVAILABLE',
    'REVEAL_UNAVAILABLE',
    'ABORTED',
  ]) {
    const msg = formatUpdateDownloadError({ errorCode: code })
    assert.match(msg, /[\u4e00-\u9fa5]/, `missing Chinese message for ${code}`)
    assert.equal(msg.includes(code), false)
  }

  assert.equal(extractServerOrigin('https://corp.example.com/chat/123?foo=1#bar'), 'https://corp.example.com')
  assert.equal(extractServerOrigin('  https://corp.example.com:8443/login  '), 'https://corp.example.com:8443')
  assert.deepEqual(OFFLINE_RETRY_DELAYS_MS, [3000, 6000, 12000, 30000])
})

test('computeUpdateUiModel maps all updateDownload states accurately', () => {
  const update = {
    status: 'recommended',
    updateAvailable: true,
    required: false,
    latestVersion: '0.6.0',
    downloadUrl: 'https://claudeai.chat/dl/Clarvy-0.6.0.exe',
    sha256: 'a'.repeat(64),
  }

  // idle with available update
  const idleModel = computeUpdateUiModel({ appVersion: '0.5.0', update, updateDownload: null })
  assert.equal(idleModel.pill.visible, true)
  assert.equal(idleModel.pill.label, '发现新版本 v0.6.0')
  assert.equal(idleModel.progress.visible, false)
  assert.equal(idleModel.buttons.primary.visible, true)
  assert.equal(idleModel.buttons.primary.text, '立即更新')
  assert.equal(idleModel.buttons.primary.action, 'download')
  assert.equal(idleModel.buttons.browserFallback.visible, true)
  assert.equal(idleModel.buttons.browserFallback.text, '浏览器下载')

  // downloading determinate
  const dlModel = computeUpdateUiModel({
    appVersion: '0.5.0',
    update,
    updateDownload: {
      status: 'downloading',
      targetVersion: '0.6.0',
      downloadedBytes: 45 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024,
      percent: 45,
      bytesPerSecond: 8.4 * 1024 * 1024,
      platformAction: 'install-and-relaunch',
    },
  })
  assert.equal(dlModel.pill.label, '正在下载 45%')
  assert.equal(dlModel.pill.state, 'downloading')
  assert.equal(dlModel.progress.visible, true)
  assert.equal(dlModel.progress.indeterminate, false)
  assert.equal(dlModel.progress.percent, 45)
  assert.equal(dlModel.progress.bytesText, '45.0 MB / 100.0 MB')
  assert.equal(dlModel.progress.speedText, '45% · 8.4 MB/s')
  assert.equal(dlModel.buttons.primary.disabled, true)
  assert.equal(dlModel.buttons.primary.text, '下载中…')
  assert.equal(dlModel.buttons.cancel.visible, true)

  // downloading indeterminate
  const dlUnknownModel = computeUpdateUiModel({
    appVersion: '0.5.0',
    update,
    updateDownload: {
      status: 'downloading',
      targetVersion: '0.6.0',
      downloadedBytes: 12 * 1024 * 1024,
      totalBytes: null,
      percent: null,
      bytesPerSecond: 2 * 1024 * 1024,
    },
  })
  assert.equal(dlUnknownModel.pill.label, '正在下载更新…')
  assert.equal(dlUnknownModel.progress.visible, true)
  assert.equal(dlUnknownModel.progress.indeterminate, true)
  assert.equal(dlUnknownModel.progress.bytesText, '已下载 12.0 MB')
  assert.equal(dlUnknownModel.progress.speedText, '2.0 MB/s')

  // verifying
  const verifyModel = computeUpdateUiModel({
    appVersion: '0.5.0',
    update,
    updateDownload: {
      status: 'verifying',
      targetVersion: '0.6.0',
      downloadedBytes: 100 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024,
      percent: 100,
    },
  })
  assert.equal(verifyModel.pill.label, '正在校验更新…')
  assert.equal(verifyModel.progress.visible, true)
  assert.equal(verifyModel.buttons.primary.disabled, true)
  assert.equal(verifyModel.buttons.primary.text, '准备中…')
  assert.equal(verifyModel.buttons.cancel.visible, true)

  // ready Windows + verified SHA-256
  const readyWinModel = computeUpdateUiModel({
    appVersion: '0.5.0',
    update,
    updateDownload: {
      status: 'ready',
      targetVersion: '0.6.0',
      downloadedBytes: 100 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024,
      percent: 100,
      actualSha256: 'a'.repeat(64),
      verified: true,
      platformAction: 'install-and-relaunch',
    },
  })
  assert.equal(readyWinModel.pill.state, 'ready')
  assert.equal(readyWinModel.pill.label, 'v0.6.0 已就绪 · 重启并更新')
  assert.equal(readyWinModel.progress.visible, true)
  assert.equal(readyWinModel.verifyBadge.visible, false)
  assert.equal(readyWinModel.shaText, '')
  assert.equal(readyWinModel.buttons.primary.text, '重启并更新')
  assert.equal(readyWinModel.buttons.primary.action, 'install')
  assert.equal(readyWinModel.buttons.reveal.visible, false)
  assert.equal(readyWinModel.installHint, '')

  // ready macOS + unverified (no SHA-256 provided)
  const readyMacModel = computeUpdateUiModel({
    appVersion: '0.5.0',
    update,
    updateDownload: {
      status: 'ready',
      targetVersion: '0.6.0',
      downloadedBytes: 120 * 1024 * 1024,
      totalBytes: 120 * 1024 * 1024,
      percent: 100,
      verified: false,
      platformAction: 'open-installer',
    },
  })
  assert.equal(readyMacModel.verifyBadge.visible, false)
  assert.equal(readyMacModel.buttons.primary.text, '重启并更新')
  assert.match(readyMacModel.installHint, /拖入「应用程序」/)

  // installing
  const installingModel = computeUpdateUiModel({
    appVersion: '0.5.0',
    update,
    updateDownload: { status: 'installing', targetVersion: '0.6.0' },
  })
  assert.equal(installingModel.progress.visible, false)
  assert.equal(installingModel.buttons.primary.disabled, true)
  assert.equal(installingModel.buttons.primary.text, '正在更新…')

  // error
  const errorModel = computeUpdateUiModel({
    appVersion: '0.5.0',
    update,
    updateDownload: {
      status: 'error',
      errorCode: 'SHA256_MISMATCH',
      error: 'hash mismatch',
    },
  })
  assert.equal(errorModel.progress.visible, false)
  assert.equal(errorModel.statusTone, 'error')
  assert.match(errorModel.statusText, /完整性校验未通过/)
  assert.equal(errorModel.statusText.includes('SHA-256'), false)
  assert.equal(errorModel.buttons.primary.text, '立即更新')
  assert.equal(errorModel.buttons.primary.action, 'download')
  assert.equal(errorModel.buttons.browserFallback.visible, true)
})

test('initializeShell renders state pushes and invokes clarvyShell.updateAction / auroraDesktop.update', async () => {
  const elements = setupShellDom()
  const sentCommands = []
  const updateActions = []
  let pushState = null

  globalThis.clarvyShell = {
    updateAction: async (payload) => {
      updateActions.push(payload)
      return { ok: true }
    },
  }
  globalThis.auroraDesktop = {
    send: (cmd) => {
      sentCommands.push(cmd)
      return true
    },
    subscribe: (listener) => {
      pushState = listener
      return () => {}
    },
  }

  initializeShell()
  assert.deepEqual(sentCommands, [{ type: 'ready' }])

  pushState({ shellMode: 'settings', settingsPanel: 'servers' })
  assert.equal(elements.get('settings-heading').textContent, '切换服务器')
  assert.equal(elements.get('profiles-section').hidden, false)
  assert.equal(elements.get('update-section').hidden, true)
  assert.equal(elements.get('app-version-label').hidden, true)
  assert.equal(elements.get('update-pill').hidden, true)
  pushState({
    shellMode: 'settings',
    settingsPanel: 'update',
    appVersion: '0.5.0',
    update: {
      status: 'recommended',
      updateAvailable: true,
      required: false,
      latestVersion: '0.6.0',
      downloadUrl: 'https://claudeai.chat/dl/Clarvy-0.6.0.exe',
      sha256: 'b'.repeat(64),
    },
    updateDownload: {
      status: 'idle',
    },
  })

  assert.equal(elements.get('update-pill').hidden, false)
  assert.equal(elements.get('update-pill-label').textContent, '发现新版本 v0.6.0')
  assert.equal(elements.get('download-update-btn').hidden, false)
  assert.equal(elements.get('download-update-btn').textContent, '立即更新')
  assert.equal(elements.get('open-update-download-btn').hidden, false)
  assert.equal(elements.get('open-update-download-btn').textContent, '浏览器下载')
  assert.equal(elements.get('update-platform').hidden, true)

  assert.equal(elements.get('app-version-label').hidden, true)
  assert.equal(elements.get('settings-heading').textContent, '版本更新')
  assert.equal(elements.get('update-section').hidden, false)
  assert.equal(elements.get('profiles-section').hidden, true)
  assert.equal(elements.get('active-env-badge').hidden, true)
  assert.deepEqual(sentCommands, [{ type: 'ready' }])

  await elements.get('download-update-btn').click()
  assert.deepEqual(updateActions.at(-1), { action: 'download' })

  pushState({
    shellMode: 'settings',
    settingsPanel: 'update',
    appVersion: '0.5.0',
    update: {
      status: 'recommended',
      updateAvailable: true,
      required: false,
      latestVersion: '0.6.0',
      downloadUrl: 'https://claudeai.chat/dl/Clarvy-0.6.0.exe',
    },
    updateDownload: {
      status: 'downloading',
      targetVersion: '0.6.0',
      downloadedBytes: 50 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024,
      percent: 50,
      bytesPerSecond: 10 * 1024 * 1024,
    },
  })

  assert.equal(elements.get('update-progress-container').hidden, false)
  assert.equal(elements.get('update-progress-fill').style.width, '50%')
  assert.equal(elements.get('update-progress-track').getAttribute('aria-valuenow'), '50')
  assert.equal(elements.get('download-update-btn').disabled, true)
  assert.equal(elements.get('cancel-update-download-btn').hidden, false)

  await elements.get('cancel-update-download-btn').click()
  assert.deepEqual(updateActions.at(-1), { action: 'cancel-download' })

  pushState({
    shellMode: 'settings',
    settingsPanel: 'update',
    appVersion: '0.5.0',
    update: {
      status: 'recommended',
      updateAvailable: true,
      required: false,
      latestVersion: '0.6.0',
      downloadUrl: 'https://claudeai.chat/dl/Clarvy-0.6.0.exe',
    },
    updateDownload: {
      status: 'ready',
      targetVersion: '0.6.0',
      downloadedBytes: 100 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024,
      percent: 100,
      verified: true,
      actualSha256: 'b'.repeat(64),
      platformAction: 'install-and-relaunch',
    },
  })

  assert.equal(elements.get('update-pill').dataset.state, 'ready')
  assert.equal(elements.get('update-verify-badge').hidden, true)
  assert.equal(elements.get('update-sha-text').hidden, true)
  assert.equal(elements.get('download-update-btn').disabled, false)
  assert.equal(elements.get('download-update-btn').textContent, '重启并更新')
  assert.equal(elements.get('reveal-update-download-btn').hidden, true)

  await elements.get('download-update-btn').click()
  assert.deepEqual(updateActions.at(-1), { action: 'install' })

  // Server switching must still work offline, even without a previous custom profile.
  pushState({
    shellMode: 'offline',
    loading: { active: false },
    activeProfile: { id: 'prod', name: '从简官方云端', origin: 'https://claudeai.chat', deployEnv: 'prod' },
    profiles: [{ id: 'prod', name: '从简官方云端', origin: 'https://claudeai.chat', builtin: true, active: true }],
    error: { kind: 'offline', message: '网络连接不可用，请检查后重试。' },
  })
  assert.equal(elements.get('offline-server').hidden, true)
  assert.equal(elements.get('offline-settings').hidden, false)
  await elements.get('offline-settings').click()
  assert.deepEqual(sentCommands.at(-1), { type: 'settings-open' })

  pushState({
    shellMode: 'offline',
    loading: { active: false },
    activeProfile: { id: 'corp', name: '企业专有版', origin: 'https://ai.corp.example', deployEnv: 'custom' },
    profiles: [
      { id: 'prod', name: '从简官方云端', origin: 'https://claudeai.chat', builtin: true, active: false },
      { id: 'corp', name: '企业专有版', origin: 'https://ai.corp.example', builtin: false, active: true },
    ],
    error: { kind: 'offline', message: '网络连接不可用，请检查后重试。' },
  })
  assert.equal(elements.get('offline-server').hidden, false)
  assert.equal(elements.get('offline-server').textContent, 'https://ai.corp.example')
  assert.equal(elements.get('offline-settings').hidden, false)
  // Leave offline mode to clear backoff timer cleanly
  pushState({ shellMode: 'toolbar' })

  // Fallback to auroraDesktop.update.* when clarvyShell is absent
  globalThis.clarvyShell = undefined
  const legacyCalls = []
  globalThis.auroraDesktop.update = {
    check: async () => legacyCalls.push('check'),
    openDownload: async () => legacyCalls.push('open-download'),
  }
  pushState({
    shellMode: 'settings',
    settingsPanel: 'update',
    appVersion: '0.5.0',
    update: {
      status: 'recommended',
      updateAvailable: true,
      required: false,
      latestVersion: '0.6.0',
      downloadUrl: 'https://claudeai.chat/dl/Clarvy-0.6.0.exe',
    },
    updateDownload: { status: 'idle' },
  })
  await elements.get('check-update-btn').click()
  await elements.get('open-update-download-btn').click()
  assert.deepEqual(legacyCalls, ['check', 'open-download'])
})
