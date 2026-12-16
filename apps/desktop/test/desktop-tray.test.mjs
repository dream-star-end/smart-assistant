import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import {
  buildTrayMenuTemplate,
  createDesktopTray,
  loadTrayIcon,
  resolveTrayIconCandidates,
  shouldHideInsteadOfClose,
} from '../src/desktop-tray.mjs'

test('shouldHideInsteadOfClose only intercepts close when the persisted toggle is on', () => {
  assert.equal(shouldHideInsteadOfClose({ closeToTray: true }), true)
  assert.equal(shouldHideInsteadOfClose({ closeToTray: true, isQuitting: false, smokeTest: false }), true)
  assert.equal(shouldHideInsteadOfClose({ closeToTray: false }), false)
  assert.equal(shouldHideInsteadOfClose({ closeToTray: true, isQuitting: true }), false)
  assert.equal(shouldHideInsteadOfClose({ closeToTray: true, smokeTest: true }), false)
  assert.equal(shouldHideInsteadOfClose({}), false)
})

test('resolveTrayIconCandidates includes packaged PNG, extraResources fallback, ico, and executable', () => {
  const moduleDir = '/repo/apps/desktop/src'
  const resourcesPath = '/repo/resources'
  const execPath = 'C:\\Clarvy\\Clarvy.exe'
  assert.deepEqual(
    resolveTrayIconCandidates({
      moduleDir,
      resourcesPath,
      execPath,
    }),
    [
      path.join(moduleDir, '../../../packages/web-react/public/icons/icon-512.png'),
      path.join(resourcesPath, 'icon-512.png'),
      path.join(resourcesPath, 'extraResources', 'icon-512.png'),
      path.join(moduleDir, '../build/icon.ico'),
      execPath,
    ],
  )
  assert.deepEqual(resolveTrayIconCandidates({}), [])
})

test('loadTrayIcon uses the packaged executable icon and never throws on empty candidates', async () => {
  const calls = []
  const packed = await loadTrayIcon(
    {
      createFromPath: () => assert.fail('must use getFileIcon in packaged mode'),
      createEmpty: () => ({ empty: true }),
    },
    {
      isPackaged: true,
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

  const empty = await loadTrayIcon(
    {
      createFromPath: () => {
        throw new Error('missing png')
      },
      createEmpty: () => ({ empty: true }),
    },
    { isPackaged: false, moduleDir: '/missing' },
  )
  assert.deepEqual(empty, { empty: true })
})

test('buildTrayMenuTemplate exposes show/hide, tray toggle, local mode, dedicated settings entries, and quit', () => {
  const calls = []
  const hidden = buildTrayMenuTemplate({
    windowVisible: false,
    closeToTray: false,
    autoLaunch: false,
    localModeEnabled: false,
    localMode: 'cloud',
    onShow: () => calls.push('show'),
    onHide: () => calls.push('hide'),
    onToggleCloseToTray: (value) => calls.push(['toggle', value]),
    onToggleAutoLaunch: (value) => calls.push(['autoLaunch', value]),
    onToggleLocalMode: (value) => calls.push(['local', value]),
    onOpenLocalSettings: () => calls.push('openLocalSettings'),
    onOpenDownloads: () => calls.push('openDownloads'),
    onOpenSettings: () => calls.push('openSettings'),
    onCheckUpdates: () => calls.push('checkUpdates'),
    onShowAbout: () => calls.push('showAbout'),
    onQuit: () => calls.push('quit'),
  })
  assert.equal(hidden[0].label, '显示主窗口')
  hidden[0].click()
  assert.equal(hidden[1].type, 'checkbox')
  assert.equal(hidden[1].label, '关闭时最小化到托盘')
  assert.equal(hidden[1].checked, false)
  hidden[1].click({ checked: true })
  assert.equal(hidden[2].type, 'separator')
  assert.equal(hidden[3].type, 'checkbox')
  assert.equal(hidden[3].label, '本地模式:关')
  hidden[3].click({ checked: true })

  const openLocal = hidden.find((item) => item.label === '本地模式与工作区设置…')
  const openSettings = hidden.find((item) => item.label === '服务器与设置…')
  const autoLaunch = hidden.find((item) => item.label === '开机自启')
  const checkUpdates = hidden.find((item) => item.label === '检查更新')
  const about = hidden.find((item) => item.label === '关于从简')
  const quit = hidden.find((item) => item.label === '退出')
  assert.ok(openLocal && openSettings && autoLaunch && checkUpdates && about && quit)
  assert.equal(autoLaunch.type, 'checkbox')
  assert.equal(autoLaunch.checked, false)

  openLocal.click()
  hidden.find(item => item.label === '下载记录').click()
  openSettings.click()
  autoLaunch.click({ checked: true })
  checkUpdates.click()
  about.click()
  quit.click()

  assert.deepEqual(calls, [
    'show',
    ['toggle', true],
    ['local', true],
    'openLocalSettings',
    'openDownloads',
    'openSettings',
    ['autoLaunch', true],
    'checkUpdates',
    'showAbout',
    'quit',
  ])

  const visible = buildTrayMenuTemplate({
    windowVisible: true,
    closeToTray: true,
    autoLaunch: true,
    onHide: () => calls.push('hide'),
  })
  assert.equal(visible[0].label, '隐藏主窗口')
  visible[0].click()
  assert.equal(visible[1].checked, true)
  assert.equal(visible.find((item) => item.label === '开机自启')?.checked, true)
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
    tooltip: 'Clarvy',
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
  assert.ok(typeof trayApi.tray.tooltip === 'string')
  assert.equal(menus[0][0].label, '显示主窗口')
  assert.equal(menus[0].find((item) => item.label === '开机自启')?.checked, true)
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
  const installItem = readyWin.find((item) => item.label === '立即安装更新 (v0.6.0)')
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

  assert.deepEqual(calls, ['install', 'settings'])
})
