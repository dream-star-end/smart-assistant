import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildApplicationMenuTemplate } from '../src/desktop-menu.mjs'
import { hideWindowForTray, loadTrayIcon } from '../src/desktop-tray.mjs'
import { installLocalRequests } from '../src/nativeLocal.mjs'
import { createDesktopPendingDecisionsBridge } from '../src/pendingDecisionsBridge.mjs'
import { checkForDesktopUpdate } from '../src/updateChecker.mjs'
import { handleDesktopShortcut } from '../src/windows-integration.mjs'

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('P1-01: darwin shortcuts never hijack Option+Arrow or Ctrl+R and support Cmd+[/]', () => {
  const hits = []
  const actions = {
    back: () => hits.push('back'),
    forward: () => hits.push('forward'),
    reload: () => hits.push('reload'),
    zoomIn: () => hits.push('zoomIn'),
    zoomOut: () => hits.push('zoomOut'),
    zoomReset: () => hits.push('zoomReset'),
  }
  assert.equal(handleDesktopShortcut({ type: 'keyDown', alt: true, key: 'ArrowLeft' }, actions, 'darwin'), false)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', alt: true, key: 'ArrowRight' }, actions, 'darwin'), false)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', control: true, key: 'r' }, actions, 'darwin'), false)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', control: true, key: '0' }, actions, 'darwin'), false)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', meta: true, key: '[' }, actions, 'darwin'), true)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', meta: true, key: ']' }, actions, 'darwin'), true)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', meta: true, key: 'r' }, actions, 'darwin'), true)
  assert.deepEqual(hits, ['back', 'forward', 'reload'])
})

test('P1-02: darwin tray icon skips Mach-O getFileIcon, resizes PNG, exits fullscreen before hide, and deduplicates app menu', async () => {
  let resizedTo = null
  const icon = await loadTrayIcon(
    {
      createFromPath: () => ({
        isEmpty: () => false,
        resize: (size) => {
          resizedTo = size
          return { isEmpty: () => false, size }
        },
      }),
      createEmpty: () => ({ isEmpty: () => true }),
    },
    {
      isPackaged: true,
      platform: 'darwin',
      execPath: '/Applications/Clarvy.app/Contents/MacOS/Clarvy',
      resourcesPath: '/Applications/Clarvy.app/Contents/Resources',
      app: { getFileIcon: async () => assert.fail('darwin must not call getFileIcon on Mach-O binary') },
    },
  )
  assert.deepEqual(resizedTo, { width: 18, height: 18 })
  assert.deepEqual(icon.size, { width: 18, height: 18 })

  const sequence = []
  let leaveHandler = null
  const fullscreenWin = {
    isDestroyed: () => false,
    isFullScreen: () => true,
    setFullScreen: (v) => sequence.push(['fullscreen', v]),
    once: (evt, fn) => {
      if (evt === 'leave-full-screen') leaveHandler = fn
    },
    hide: () => sequence.push(['hide']),
  }
  hideWindowForTray(fullscreenWin, { platform: 'darwin', shouldHide: () => true })
  assert.deepEqual(sequence, [['fullscreen', false]])
  leaveHandler()
  assert.deepEqual(sequence, [
    ['fullscreen', false],
    ['hide'],
  ])

  const called = []
  const menu = buildApplicationMenuTemplate({
    platform: 'darwin',
    actions: {
      showAbout: () => called.push('about'),
      openSettings: () => called.push('settings'),
      openLocalSettings: () => called.push('local'),
    },
  })
  const appMenu = menu.find((group) => group.label === '从简')
  const settingsMenu = menu.find((group) => group.label === '设置')
  appMenu.submenu.find((i) => i.id === 'app-about').click()
  appMenu.submenu.find((i) => i.id === 'app-settings').click()
  assert.deepEqual(called, ['about', 'settings'])
  assert.equal(settingsMenu, undefined)
  assert.equal(appMenu.submenu.filter(i => i.id === 'app-settings').length, 1)
})

test('P1-04: updateChecker enforces externalOnly on non-prod origins while main pushes capability hint to web', async () => {
  const res = await checkForDesktopUpdate({
    origin: 'https://custom.example.com',
    currentVersion: '0.5.2',
    platform: 'win32',
    arch: 'x64',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        version: '0.5.3',
        configured: true,
        releasePageUrl: 'https://github.com/dream-star-end/smart-assistant/releases/latest',
        platforms: {
          'win32-x64': {
            url: 'https://evil.example.com/Clarvy-Setup-0.5.3-x64.exe',
            fileName: 'Clarvy-Setup-0.5.3-x64.exe',
            sha256: 'a'.repeat(64),
          },
        },
      }),
    }),
  })
  assert.equal(res.externalOnly, true)
  assert.equal(res.canDownloadInApp, false)
  assert.equal(res.installerUrl, null)
  assert.equal(res.downloadUrl, 'https://github.com/dream-star-end/smart-assistant/releases/latest')

  const mainSrc = await readFile(path.join(desktopRoot, 'src/main.mjs'), 'utf8')
  assert.match(mainSrc, /clarvy:desktop-update-state/)
  assert.match(mainSrc, /canDownloadInApp:\s*upd\.canDownloadInApp\s*===\s*true/)
  assert.match(mainSrc, /externalOnly:\s*upd\.externalOnly\s*===\s*true/)
})

test('P1-05 & P1-06: main.mjs validates establishNativeWebSession, signals auth failures, and closes auxiliary windows cleanly', async () => {
  const mainSrc = await readFile(path.join(desktopRoot, 'src/main.mjs'), 'utf8')

  // P1-05: check establishNativeWebSession ok flag, avoid blind /?native_login=1 jump on failure, notify web
  assert.match(mainSrc, /webSessionFailedExchanges\.set\(exchanged/)
  assert.match(mainSrc, /webSessionFailedExchanges\.has\(exchanged\)/)
  assert.match(mainSrc, /clarvy:native-auth-failed/)
  assert.match(mainSrc, /notifyNativeAuthFailed\(/)

  // P1-06: close authWindow and viewerWindows on profile switch and main close; guard OAuth return origin
  assert.match(mainSrc, /function closeAuxiliaryWindows\(/)
  assert.match(mainSrc, /if \(appOrigin !== activePublicOrigin\(\)\)/)
  assert.doesNotMatch(mainSrc, /localHostWindow|presentApprovalWindow|LOCAL_HOST_URL/)
  assert.match(mainSrc, /installAuxiliaryWindowRecovery\(viewer\)/)
  assert.match(mainSrc, /installAuxiliaryWindowRecovery\(oauth\)/)
  assert.match(mainSrc, /hideWindowForTray\(window,/)
})

test('P1-07 & P1-11: nativeLocal syncs web routing-mode for current device and parses WS device query param safely', () => {
  const origin = 'https://claudeai.chat'
  const deviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  let onBeforeSendHeaders, onBeforeRequest, onCompleted
  const ses = {
    webRequest: {
      onBeforeSendHeaders(_f, fn) { onBeforeSendHeaders = fn },
      onBeforeRequest(_f, fn) { onBeforeRequest = fn },
      onCompleted(_f, fn) { onCompleted = fn },
      onErrorOccurred() {},
    },
  }
  const wc = { session: ses, id: 42, isDestroyed: () => false, getURL: () => origin + '/settings' }
  const synced = []
  installLocalRequests(ses, {
    origin,
    current: () => wc,
    observe: () => {},
    logout: () => {},
    getView: () => ({ id: deviceId, state: 'ready', proof: 'secret-proof' }),
    onRoutingMode: (change) => synced.push(change),
  })

  // P1-11: extra query params still attach proof, while duplicate device params are blocked.
  let wsHeaders
  onBeforeSendHeaders(
    {
      webContentsId: 42,
      method: 'GET',
      url: `wss://claudeai.chat/ws/user-chat-bridge?device=${deviceId}&session=s1`,
      resourceType: 'webSocket',
      requestHeaders: { origin },
    },
    (res) => { wsHeaders = res.requestHeaders },
  )
  assert.equal(wsHeaders['X-Clarvy-Local-Proof'], 'secret-proof')

  let dupHeaders
  onBeforeSendHeaders(
    {
      webContentsId: 42,
      method: 'GET',
      url: `wss://claudeai.chat/ws/user-chat-bridge?device=${deviceId}&device=${otherId}`,
      resourceType: 'webSocket',
      requestHeaders: { origin },
    },
    (res) => { dupHeaders = res.requestHeaders },
  )
  assert.equal(dupHeaders['X-Clarvy-Local-Proof'], undefined)

  // P1-07: routing-mode POST 200 triggers local sync for this machine only.
  onBeforeRequest(
    {
      id: 101,
      webContentsId: 42,
      method: 'POST',
      url: origin + '/api/desktop/routing-mode',
      uploadData: [{ bytes: Buffer.from(JSON.stringify({ mode: 'cloud', device_id: deviceId })) }],
    },
    () => {},
  )
  onCompleted({ id: 101, webContentsId: 42, method: 'POST', url: origin + '/api/desktop/routing-mode', statusCode: 200 })

  onBeforeRequest(
    {
      id: 102,
      webContentsId: 42,
      method: 'POST',
      url: origin + '/api/desktop/routing-mode',
      uploadData: [{ bytes: Buffer.from(JSON.stringify({ mode: 'cloud', device_id: otherId })) }],
    },
    () => {},
  )
  onCompleted({ id: 102, webContentsId: 42, method: 'POST', url: origin + '/api/desktop/routing-mode', statusCode: 200 })

  assert.deepEqual(synced, [{ mode: 'cloud', deviceId }])
})

test('P1-08: pendingDecisionsBridge contains no unlocked /api/auth/refresh rotation and rejects raw authCredential', async () => {
  const bridgeSrc = await readFile(path.join(desktopRoot, 'src/pendingDecisionsBridge.mjs'), 'utf8')
  assert.equal(bridgeSrc.includes('/api/auth/refresh'), false)
  assert.equal(bridgeSrc.includes('x-openclaude-refresh-token'), false)
  assert.match(bridgeSrc, /refreshNativeProductAccessToken/)

  let fetchCalled = false
  const bridge = createDesktopPendingDecisionsBridge({
    profileId: 'prod',
    origin: 'https://claudeai.chat',
    authCredential: {
      getRefreshToken: async () => 'rt-should-never-be-used',
      setRefreshToken: async () => assert.fail('must never write RT outside productAccessToken.mjs'),
    },
    fetchImpl: async () => {
      fetchCalled = true
      return { ok: true, status: 200, json: async () => ({ items: [] }) }
    },
    fallbackPollMs: 0,
  })
  const res = await bridge.refresh()
  assert.notEqual(res.status, 'ok')
  assert.equal(fetchCalled, false)
  bridge.dispose()
})
