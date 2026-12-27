import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DESKTOP_COMMANDS,
  applyNavigationEnabled,
  buildApplicationMenuTemplate,
  buildCommandMenuItem,
  buildMoreMenuTemplate,
  resolveUpdateMenuPresentation,
} from '../src/desktop-menu.mjs'
import { assertDesktopMenuContract } from '../src/smoke-harness.mjs'

function actionsSpy() {
  const calls = []
  const actions = Object.fromEntries(
    DESKTOP_COMMANDS.map((command) => [
      command.actionName,
      () => {
        calls.push(command.actionName)
      },
    ]),
  )
  return { actions, calls }
}

test('command descriptors are closed and contain no URL or path fields', () => {
  assert.deepEqual(
    DESKTOP_COMMANDS.map((command) => command.id),
    ['back', 'forward', 'reload', 'home', 'zoom-in', 'zoom-out', 'zoom-reset', 'open-downloads', 'open-downloads-folder'],
  )
  for (const command of DESKTOP_COMMANDS) {
    assert.equal('url' in command, false)
    assert.equal('path' in command, false)
    assert.equal(typeof command.actionName, 'string')
  }
})

test('Windows menu items show accelerators but do not register them', () => {
  const { actions, calls } = actionsSpy()
  const item = buildCommandMenuItem(DESKTOP_COMMANDS[2], {
    platform: 'win32',
    actions,
    navigation: {},
  })
  assert.equal(item.accelerator, 'CmdOrCtrl+R')
  assert.equal(item.registerAccelerator, false)
  item.click()
  assert.deepEqual(calls, ['reload'])
})

test('macOS only declares native desktop accelerators, never registers web navigation', () => {
  const item = buildCommandMenuItem(DESKTOP_COMMANDS[2], { platform: 'darwin', actions: {} })
  assert.equal('accelerator' in item, false)
  assert.equal('registerAccelerator' in item, false)

  const more = buildMoreMenuTemplate({ platform: 'darwin', actions: {}, navigation: {} })
  const application = buildApplicationMenuTemplate({
    platform: 'darwin',
    actions: {},
    navigation: {},
  })
  const darwinItems = [
    ...more.filter((entry) => entry.type !== 'separator'),
    ...application.flatMap((group) => group.submenu),
  ]
  for (const entry of darwinItems) {
    if (entry.id === 'open-downloads') assert.equal(entry.accelerator, 'CmdOrCtrl+J')
    else assert.equal('accelerator' in entry, false, entry.id)
  }
})

test('Linux menu items keep visible accelerators without registering them', () => {
  const item = buildCommandMenuItem(DESKTOP_COMMANDS[0], {
    platform: 'linux',
    actions: {},
    navigation: { canGoBack: true },
  })
  assert.equal(item.accelerator, 'Alt+Left')
  assert.equal(item.registerAccelerator, false)
  assert.equal(item.enabled, true)
})

test('More and application menus share descriptors and update enabled state by id', () => {
  const more = buildMoreMenuTemplate({
    platform: 'win32',
    actions: {},
    navigation: { canGoBack: false, canGoForward: true },
  })
  const labels = more.filter((item) => item.type !== 'separator').map((item) => item.label)
  assert.deepEqual(labels, [
    '后退',
    '前进',
    '重新加载',
    '主页',
    '放大',
    '缩小',
    '重置缩放',
    '下载记录',
    '打开下载文件夹',
  ])
  assert.equal(more[0].enabled, false)
  assert.equal(more[1].enabled, true)

  const application = buildApplicationMenuTemplate({
    platform: 'win32',
    actions: {},
    navigation: { canGoBack: false, canGoForward: false },
  })
  assert.deepEqual(
    application.map((group) => group.label),
    ['文件', '编辑', '查看'],
  )
  const winEditGroup = application.find((group) => group.label === '编辑')
  assert.deepEqual(
    winEditGroup.submenu.filter((item) => item.role).map((item) => item.role),
    ['undo', 'redo', 'cut', 'copy', 'paste', 'delete', 'selectAll'],
  )

  const items = new Map()
  const menu = {
    getMenuItemById: (id) => items.get(id),
  }
  items.set('back', { enabled: false })
  items.set('forward', { enabled: false })
  applyNavigationEnabled(menu, { canGoBack: true, canGoForward: false })
  assert.equal(items.get('back').enabled, true)
  assert.equal(items.get('forward').enabled, false)
})

test('macOS application menu includes App and standard Edit role groups without breaking More menu contract', () => {
  const application = buildApplicationMenuTemplate({
    platform: 'darwin',
    actions: {},
    navigation: {},
  })
  assert.deepEqual(
    application.map((group) => group.label),
    ['从简', '文件', '编辑', '查看', '窗口'],
  )
  const editGroup = application.find((group) => group.label === '编辑')
  const editRoles = editGroup.submenu.filter((item) => item.role).map((item) => item.role)
  assert.deepEqual(editRoles, [
    'undo',
    'redo',
    'cut',
    'copy',
    'paste',
    'pasteAndMatchStyle',
    'delete',
    'selectAll',
  ])
  for (const group of application) {
    for (const item of group.submenu) {
      if (item.id !== 'open-downloads') assert.equal('accelerator' in item, false)
    }
  }

  // Without local-first actions, only settings, update and about extend the nine base items.
  const more = buildMoreMenuTemplate({
    platform: 'darwin',
    includeDesktopExtras: true,
    actions: {},
    navigation: {},
  })
  assert.equal(more.filter((item) => typeof item.click === 'function').length, 12)
})

test('native File opens a project without exposing a separate cross-device action', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const calls = []
    const actions = {
      openProject: () => calls.push('project'),
      openMainSettings: () => calls.push('settings'),
      remoteAccess: () => calls.push('remote'),
    }
    const more = buildMoreMenuTemplate({ platform, actions })
    assertDesktopMenuContract(more, platform)
    assert.throws(() => assertDesktopMenuContract(more.filter(item => item.id !== 'open-settings'), platform))
    const groups = buildApplicationMenuTemplate({ platform, actions })
    const project = groups.find(g => g.label === '文件').submenu.find(item => item.id === 'open-project')
    assert.equal(project?.accelerator, 'CmdOrCtrl+O')
    assert.equal(project.registerAccelerator, false)
    project.click()
    assert.deepEqual(calls, ['project'])
    const items = groups.flatMap(group => group.submenu)
    assert.equal(items.some(item => item.id === 'remote-access'), false)
    const settings = items.filter(item => item.label === '设置…')
    assert.equal(settings.length, 1)
    settings[0].click()
    assert.deepEqual(calls, ['project', 'settings'])
  }
})

test('desktop menu dynamically updates check-updates label and click action from updateDownload state', () => {
  assert.deepEqual(resolveUpdateMenuPresentation({}), { label: '检查更新', mode: 'check' })
  assert.deepEqual(
    resolveUpdateMenuPresentation({ update: { updateAvailable: true, latestVersion: '0.6.0' } }),
    { label: '发现新版本 v0.6.0…', mode: 'open-settings' },
  )
  assert.deepEqual(
    resolveUpdateMenuPresentation({ updateDownload: { status: 'downloading', percent: 67 } }),
    { label: '正在下载更新 67%', mode: 'open-settings' },
  )
  assert.deepEqual(
    resolveUpdateMenuPresentation({ updateDownload: { status: 'verifying' } }),
    { label: '正在校验更新…', mode: 'open-settings' },
  )
  assert.deepEqual(
    resolveUpdateMenuPresentation({
      updateDownload: {
        status: 'ready',
        targetVersion: '0.6.0',
        platformAction: 'open-installer',
      },
    }),
    { label: '打开更新安装包 (v0.6.0)', mode: 'install' },
  )

  const calls = []
  const more = buildMoreMenuTemplate({
    platform: 'darwin',
    actions: {
      openSettings: () => calls.push('openSettings'),
      installUpdate: () => calls.push('installUpdate'),
      checkUpdates: () => calls.push('checkUpdates'),
    },
    updateDownload: {
      status: 'ready',
      targetVersion: '0.6.0',
      platformAction: 'open-installer',
    },
  })
  const item = more.find((entry) => entry.id === 'check-updates')
  assert.equal(item.label, '打开更新安装包 (v0.6.0)')
  item.click()
  assert.deepEqual(calls, ['installUpdate'])
  const progress = buildMoreMenuTemplate({
    actions: {
      openSettings: () => calls.push('openSettings'),
      checkUpdates: () => calls.push('checkUpdates'),
    },
    updateDownload: { status: 'downloading', percent: 30 },
  })
  progress.find(item => item.id === 'check-updates').click()
  assert.deepEqual(calls, ['installUpdate', 'checkUpdates'])
})
