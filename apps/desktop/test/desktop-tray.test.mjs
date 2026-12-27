import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import {
  buildTrayMenuTemplate,
  createDesktopTray,
  hideWindowForTray,
  loadTrayIcon,
  resolveTrayIconCandidates,
  shouldHideInsteadOfClose,
} from '../src/desktop-tray.mjs'

test('shouldHideInsteadOfClose intercepts close when closeToTray is on OR remoteAccess/localBridgeActive is enabled without explicit opt-out', () => {
  assert.equal(shouldHideInsteadOfClose({ closeToTray: true }), true)
  assert.equal(shouldHideInsteadOfClose({ closeToTray: true, isQuitting: false, smokeTest: false }), true)
  assert.equal(shouldHideInsteadOfClose({ closeToTray: false }), false)
  assert.equal(shouldHideInsteadOfClose({ closeToTray: true, isQuitting: true }), false)
  assert.equal(shouldHideInsteadOfClose({ closeToTray: true, smokeTest: true }), false)
  assert.equal(shouldHideInsteadOfClose({}), false)
  // Auto-keep alive in tray when remote access or local bridge is active unless user explicitly opted out.
  assert.equal(shouldHideInsteadOfClose({ closeToTray: false, remoteAccess: true }), true)
  assert.equal(shouldHideInsteadOfClose({ closeToTray: false, localBridgeActive: true }), true)
  assert.equal(
    shouldHideInsteadOfClose({ closeToTray: false, closeToTrayExplicit: true, remoteAccess: true }),
    false,
  )
  assert.equal(
    shouldHideInsteadOfClose({ closeToTray: false, remoteAccess: true, isQuitting: true }),
    false,
  )
})

test('resolveTrayIconCandidates includes packaged PNG, extraResources fallback, ico, and executable on win32, and skips ico/execPath on darwin', () => {
  const moduleDir = '/repo/apps/desktop/src'
  const resourcesPath = '/repo/resources'
  const execPath = 'C:\\Clarvy\\Clarvy.exe'
  assert.deepEqual(
    resolveTrayIconCandidates({
      moduleDir,
      resourcesPath,
      execPath,
      platform: 'win32',
    }),
    [
      path.join(moduleDir, '../../../packages/web-react/public/icons/icon-512.png'),
      path.join(resourcesPath, 'icon-512.png'),
      path.join(resourcesPath, 'extraResources', 'icon-512.png'),
      path.join(moduleDir, '../build/icon.ico'),
      execPath,
    ],
  )
  assert.deepEqual(
    resolveTrayIconCandidates({
      moduleDir,
      resourcesPath,
      execPath: '/Applications/Clarvy.app/Contents/MacOS/Clarvy',
      platform: 'darwin',
    }),
    [
      path.join(moduleDir, '../../../packages/web-react/public/icons/icon-512.png'),
      path.join(resourcesPath, 'icon-512.png'),
      path.join(resourcesPath, 'extraResources', 'icon-512.png'),
    ],
  )
  assert.deepEqual(resolveTrayIconCandidates({}), [])
})

test('loadTrayIcon uses the packaged executable icon on win32, resizes PNG to 18x18 on darwin and 16x16 on win32 fallback, and never throws', async () => {
  const calls = []
  const packed = await loadTrayIcon(
    {
      createFromPath: () => assert.fail('must use getFileIcon in packaged win32 mode'),
      createEmpty: () => ({ empty: true }),
    },
    {
      isPackaged: true,
      platform: 'win32',
      execPath: 'C:\\Clarvy\\Clarvy.exe',
      app: {
        getFileIcon: async (execPath, options) => {
          calls.push([execPath, options])
          return { isEmpty: () => false, source: 'exe' }
        },
      },
    },
  )
  assert.deepEqual(calls, [['C:\\Clarvy\\Clarvy.exe', { size: 'small' }]])
  assert.equal(packed.source, 'exe')

  // macOS skips getFileIcon on Mach-O execPath and resizes PNG to 18x18.
  const darwinResizes = []
  const macIcon = await loadTrayIcon(
    {
      createFromPath: (candidate) => ({
        isEmpty: () => false,
        candidate,
        resize: (dims) => {
          darwinResizes.push(dims)
          return { isEmpty: () => false, source: 'png-resized', dims }
        },
      }),
      createEmpty: () => ({ empty: true }),
    },
    {
      isPackaged: true,
      platform: 'darwin',
      execPath: '/Applications/Clarvy.app/Contents/MacOS/Clarvy',
      resourcesPath: '/Applications/Clarvy.app/Contents/Resources',
      app: {
        getFileIcon: async () => assert.fail('must skip getFileIcon on darwin Mach-O binary'),
      },
    },
  )
  assert.deepEqual(darwinResizes, [{ width: 18, height: 18 }])
  assert.equal(macIcon.source, 'png-resized')

  // Windows fallback PNG resizes to 16x16.
  const winResizes = []
  const winPng = await loadTrayIcon(
    {
      createFromPath: () => ({
        isEmpty: () => false,
        resize: (dims) => {
          winResizes.push(dims)
          return { isEmpty: () => false, source: 'win-png', dims }
        },
      }),
      createEmpty: () => ({ empty: true }),
    },
    {
      isPackaged: false,
      platform: 'win32',
      resourcesPath: 'C:\\Clarvy\\resources',
    },
  )
  assert.deepEqual(winResizes, [{ width: 16, height: 16 }])
  assert.equal(winPng.source, 'win-png')

  const empty = await loadTrayIcon(
    {
      createFromPath: () => {
        throw new Error('missing png')
      },
      createEmpty: () => ({ empty: true }),
    },
    { isPackaged: false, platform: 'win32', moduleDir: '/missing' },
  )
  assert.deepEqual(empty, { empty: true })
})

test('hideWindowForTray exits macOS native fullscreen before hiding to prevent black Space', () => {
  const events = []
  const listeners = new Map()
  const macWin = {
    destroyed: false,
    isDestroyed() {
      return this.destroyed
    },
    isFullScreen: () => true,
    setFullScreen: (flag) => events.push(['setFullScreen', flag]),
    once: (name, fn) => listeners.set(name, fn),
    hide: () => events.push(['hide']),
  }
  assert.equal(hideWindowForTray(macWin, { platform: 'darwin' }), true)
  assert.deepEqual(events, [['setFullScreen', false]])
  assert.equal(listeners.has('leave-full-screen'), true)
  listeners.get('leave-full-screen')()
  assert.deepEqual(events, [
    ['setFullScreen', false],
    ['hide'],
  ])

  // Non-fullscreen or Windows hides immediately.
  const winEvents = []
  const win32Win = {
    isDestroyed: () => false,
    isFullScreen: () => true,
    setFullScreen: () => assert.fail('win32 must not toggle fullscreen'),
    hide: () => winEvents.push('hide'),
  }
  assert.equal(hideWindowForTray(win32Win, { platform: 'win32' }), true)
  assert.deepEqual(winEvents, ['hide'])
})

test('tray exposes the desktop assistant and just one settings entry', () => {
  const calls = []
  const hidden = buildTrayMenuTemplate({
    windowVisible: false,
    closeToTray: false,
    autoLaunch: false,
    localModeEnabled: false,
    localMode: 'cloud',
    onShow: () => calls.push('show'),
    onHide: () => calls.push('hide'),
    onToggleLocalMode: (value) => calls.push(['local', value]),
    onOpenLocalSettings: () => calls.push('openLocalSettings'),
    onOpenPilot: () => calls.push('openPilot'),
    onOpenSettings: () => calls.push('openSettings'),
    onCheckUpdates: () => calls.push('checkUpdates'),
    onShowAbout: () => calls.push('showAbout'),
    onQuit: () => calls.push('quit'),
  })
  assert.equal(hidden.filter((item) => item.type !== 'separator').length, 5)
  assert.equal(hidden[0].label, '显示从简')
  hidden[0].click()
  assert.equal(hidden[1].type, 'separator')
  assert.equal(hidden.some(item => item.label?.startsWith('我的电脑')), false)

  const pilot = hidden.find((item) => item.label === '从简桌面助手')
  const openSettings = hidden.find((item) => item.label === '设置…')
  const about = hidden.find((item) => item.label === '关于从简')
  const quit = hidden.find((item) => item.label === '退出从简')
  assert.ok(pilot && openSettings && about && quit)
  assert.equal(hidden.some((item) => item.label === '开机自启'), false)
  assert.equal(hidden.some((item) => item.label === '关闭时最小化到托盘'), false)

  pilot.click()
  openSettings.click()
  about.click()
  quit.click()

  assert.deepEqual(calls, [
    'show',
    'openPilot',
    'openSettings',
    'showAbout',
    'quit',
  ])

  const visible = buildTrayMenuTemplate({
    windowVisible: true,
    localModeEnabled: true,
    localMode: 'local',
    executionReady: true,
    onHide: () => calls.push('hide'),
  })
  assert.equal(visible[0].label, '隐藏从简')
  assert.equal(visible[2].label, '设置…')
  visible[0].click()
  assert.deepEqual(calls.at(-1), 'hide')
})

test('createDesktopTray rebuilds the menu, shows on click, and forwards all callbacks', () => {
  const menus = []
  const handlers = new Map()
  class FakeTray {
    constructor(icon) {
      this.icon = icon
    }
    setContextMenu(menu) {
      menus.push(menu)
    }
    setToolTip(value) {
      this.tooltip = value
    }
    on(eventName, handler) {
      handlers.set(eventName, handler)
    }
  }
  const trayApi = createDesktopTray({
    Tray: FakeTray,
    Menu: {
      buildFromTemplate: (template) => template,
    },
    icon: { id: 'icon' },
    tooltip: '从简',
    getState: () => ({
      windowVisible: false,
      closeToTray: false,
      autoLaunch: true,
      localModeEnabled: false,
    }),
    onShow: () => menus.push('shown'),
    onHide: () => {},
    onToggleCloseToTray: () => {},
    onToggleAutoLaunch: () => {},
    onToggleLocalMode: () => {},
    onOpenLocalSettings: () => {},
    onOpenSettings: () => {},
    onCheckUpdates: () => {},
    onShowAbout: () => {},
    onQuit: () => {},
  })
  assert.equal(trayApi.tray.icon.id, 'icon')
  assert.equal(trayApi.tray.tooltip, '从简 · 我的电脑：未开启')
  assert.equal(menus[0][0].label, '显示从简')
  handlers.get('click')()
  assert.equal(menus.includes('shown'), true)
})

test('buildTrayMenuTemplate dynamically adapts update label and click action to updateDownload state', () => {
  const calls = []
  const readyWin = buildTrayMenuTemplate({
    windowVisible: true,
    update: { updateAvailable: true, latestVersion: '0.6.0' },
    updateDownload: {
      status: 'ready',
      targetVersion: '0.6.0',
      platformAction: 'install-and-relaunch',
    },
    onInstallUpdate: () => calls.push('install'),
    onOpenSettings: () => calls.push('settings'),
    onCheckUpdates: () => calls.push('check'),
  })
  const installItem = readyWin.find((item) => item.label === '重启并更新 (v0.6.0)')
  assert.ok(installItem)
  installItem.click()

  const downloading = buildTrayMenuTemplate({
    windowVisible: true,
    updateDownload: {
      status: 'downloading',
      percent: 42,
      platformAction: 'open-installer',
    },
    onOpenSettings: () => calls.push('settings'),
    onCheckUpdates: () => calls.push('check'),
  })
  const dlItem = downloading.find((item) => item.label === '正在下载更新 42%')
  assert.ok(dlItem)
  dlItem.click()

  assert.deepEqual(calls, ['install', 'check'])
})

test('a selected computer or registered tunnel alone does not advertise readiness', () => {
  const state = { localMode: 'local', localModeEnabled: true, tunnelState: 'registered' }
  class Tray {
    setContextMenu() {}
    setToolTip(label) { this.label = label }
    on() {}
  }
  let extra = {}
  const api = createDesktopTray({
    Tray, Menu: { buildFromTemplate: items => items },
    getState: () => ({ ...state, ...extra }),
  })
  const label = change => {
    extra = change
    api.rebuild()
    return api.tray.label
  }
  assert.equal(label({}), '我的电脑：正在连接')
  assert.equal(label({ localPhase: 'folder' }), '我的电脑：待选择文件夹')
  assert.equal(label({ localPhase: 'failed' }), '我的电脑：连接异常')
  assert.equal(label({ executionReady: true }), '我的电脑：已就绪')
  assert.equal(label({ executionReady: true, remoteAccess: true }), '我的电脑：已就绪 · 跨设备访问在线')
})
