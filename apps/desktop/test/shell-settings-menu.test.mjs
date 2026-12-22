import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import {
  buildApplicationMenuTemplate,
  buildMoreMenuTemplate,
} from '../src/desktop-menu.mjs'
import {
  SHELL_INVOKE_CHANNELS,
  createLocalHostIpcHandler,
  parseLocalHostCommand,
  parseShellCommand,
} from '../src/ipc-contract.mjs'

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('extended desktop menu includes main settings (CmdOrCtrl+,), local settings, desktop settings, auto-launch, update, and about', () => {
  const calls = []
  const actions = {
    openLocalSettings: () => calls.push('local'),
    openMainSettings: () => calls.push('main-settings'),
    openDesktopSettings: () => calls.push('desktop-settings'),
    openSettings: () => calls.push('settings'),
    toggleAutoLaunch: (v) => calls.push(['autoLaunch', v]),
    checkUpdates: () => calls.push('update'),
    showAbout: () => calls.push('about'),
  }

  const more = buildMoreMenuTemplate({
    platform: 'win32',
    actions,
    navigation: {},
    settings: { autoLaunch: true },
  })
  const labels = more.filter((item) => item.type !== 'separator').map((item) => item.label)
  assert.equal(labels.includes('设置…'), true)
  assert.equal(labels.includes('我的电脑设置…'), true)
  assert.equal(labels.includes('桌面端设置…'), true)
  assert.equal(labels.includes('开机自启'), true)
  assert.equal(labels.includes('检查更新'), true)
  assert.equal(labels.includes('关于从简'), true)

  const mainSettingsItem = more.find((item) => item.id === 'open-settings')
  const desktopSettingsItem = more.find((item) => item.id === 'open-desktop-settings')
  assert.equal(mainSettingsItem.accelerator, 'CmdOrCtrl+,')
  assert.equal(desktopSettingsItem.accelerator, undefined)

  more.find((item) => item.id === 'open-local-settings').click()
  mainSettingsItem.click()
  desktopSettingsItem.click()
  const autoItem = more.find((item) => item.id === 'toggle-auto-launch')
  assert.equal(autoItem.checked, true)
  autoItem.click({ checked: false })
  more.find((item) => item.id === 'check-updates').click()
  more.find((item) => item.id === 'show-about').click()

  assert.deepEqual(calls, ['local', 'main-settings', 'desktop-settings', ['autoLaunch', false], 'update', 'about'])

  const appMenu = buildApplicationMenuTemplate({
    platform: 'win32',
    actions,
    navigation: {},
    settings: { autoLaunch: false },
  })
  const settingsGroup = appMenu.find((group) => group.label === '设置')
  assert.ok(settingsGroup)
  assert.equal(settingsGroup.submenu.some((item) => item.id === 'open-settings'), true)
  assert.equal(settingsGroup.submenu.some((item) => item.id === 'open-desktop-settings'), true)

  // macOS: app menu binds actions.showAbout + 设置… (CmdOrCtrl+,), while 设置 keeps secondary 桌面端设置….
  const macCalls = []
  const macAppMenu = buildApplicationMenuTemplate({
    platform: 'darwin',
    actions: {
      ...actions,
      showAbout: () => macCalls.push('mac-about'),
      openMainSettings: () => macCalls.push('mac-main-settings'),
      openDesktopSettings: () => macCalls.push('mac-desktop-settings'),
    },
    navigation: {},
    settings: { autoLaunch: false },
  })
  const appGroup = macAppMenu.find((group) => group.label === '从简')
  const macSettingsGroup = macAppMenu.find((group) => group.label === '设置')
  assert.ok(appGroup && macSettingsGroup)
  const macAbout = appGroup.submenu.find((item) => item.id === 'app-about')
  const macSettings = appGroup.submenu.find((item) => item.id === 'app-settings')
  const macDesktopSettings = macSettingsGroup.submenu.find((item) => item.id === 'open-desktop-settings')
  assert.ok(macAbout && macSettings && macDesktopSettings)
  assert.equal(macAbout.role, undefined)
  assert.equal(macSettings.label, '设置…')
  assert.equal(macSettings.accelerator, 'CmdOrCtrl+,')
  assert.equal(macSettings.registerAccelerator, false)
  assert.equal(macDesktopSettings.accelerator, undefined)
  macAbout.click()
  macSettings.click()
  macDesktopSettings.click()
  assert.deepEqual(macCalls, ['mac-about', 'mac-main-settings', 'mac-desktop-settings'])
  assert.equal(macSettingsGroup.submenu.some((item) => item.id === 'show-about'), false)
  assert.equal(macSettingsGroup.submenu.some((item) => item.id === 'open-settings'), false)
})

test('parseShellCommand & parseLocalHostCommand support settings modal and remove-workspace', async () => {
  assert.deepEqual(parseShellCommand({ type: 'settings-open' }), { type: 'settings-open' })
  assert.deepEqual(parseShellCommand({ type: 'settings-close' }), { type: 'settings-close' })
  assert.deepEqual(parseShellCommand({ type: 'open-local-settings' }), { type: 'open-local-settings' })
  assert.deepEqual(parseLocalHostCommand({ type: 'remove-workspace', path: 'C:\\work\\proj' }), {
    type: 'remove-workspace',
    path: 'C:\\work\\proj',
  })
  assert.equal(parseLocalHostCommand({ type: 'remove-workspace', path: '' }), null)

  const mainFrame = { url: 'app://clarvy-local/index.html', parent: null }
  const webContents = { mainFrame, isDestroyed: () => false }
  const removed = []
  const handler = createLocalHostIpcHandler({
    getLocalWebContents: () => webContents,
    workspace: {
      removeWorkspace: async (p) => {
        removed.push(p)
        return { ok: true, roots: [] }
      },
    },
    onFallbackCloud: async (reason) => ({ ok: true, mode: 'cloud', reason }),
  })
  const rmRes = await handler(
    { sender: webContents, senderFrame: mainFrame },
    { type: 'remove-workspace', path: 'C:\\work\\proj' },
  )
  assert.equal(rmRes.ok, true)
  assert.deepEqual(removed, ['C:\\work\\proj'])

  const fbRes = await handler(
    { sender: webContents, senderFrame: mainFrame },
    { type: 'fallback-cloud' },
  )
  assert.equal(fbRes.ok, true)
  assert.equal(fbRes.mode, 'cloud')
})

test('shell-preload.cjs exposes narrow Native OAuth, profiles, settings, update, and localSettings APIs safely', async () => {
  const preloadSrc = await readFile(path.join(desktopRoot, 'src/shell-preload.cjs'), 'utf8')
  for (const ch of Object.values(SHELL_INVOKE_CHANNELS)) {
    assert.equal(preloadSrc.includes(ch), true, `missing invoke channel ${ch}`)
  }
  assert.equal(preloadSrc.includes('beginNativeOAuth'), true)
  assert.equal(preloadSrc.includes('profiles: profilesApi'), true)
  assert.equal(preloadSrc.includes('settings: settingsApi'), true)
  assert.equal(preloadSrc.includes('update: updateApi'), true)
  assert.equal(preloadSrc.includes('updateAction(payload)'), true)
  assert.equal(preloadSrc.includes("exposeInMainWorld('clarvyShell'"), true)
  assert.equal(preloadSrc.includes('localSettings: localSettingsApi'), true)
  assert.equal(preloadSrc.includes('clarvy:local-host'), false)
  assert.equal(preloadSrc.includes('clarvyLocalHost'), false)
  assert.equal(preloadSrc.includes("'browser'"), true)

  // Runtime contract proof matching smokeRunner.mjs:313 exact 7-key auroraDesktop surface
  const exposed = {}
  const invoked = []
  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(key, val) {
        exposed[key] = val
      },
    },
    ipcRenderer: {
      send() {},
      on() {},
      removeListener() {},
      invoke(channel, payload) {
        invoked.push({ channel, payload })
        return Promise.resolve({ ok: true })
      },
    },
  }
  const mod = { exports: {} }
  const fn = vm.runInThisContext(
    `(function(require, module, exports) {\n${preloadSrc}\n})`,
    { filename: 'shell-preload.cjs' },
  )
  fn((id) => {
    if (id === 'electron') return mockElectron
    throw new Error(`Unexpected preload require: ${id}`)
  }, mod, mod.exports)

  assert.equal(Object.isFrozen(exposed.auroraDesktop), true)
  assert.deepEqual(Object.keys(exposed.auroraDesktop).sort(), [
    'beginNativeOAuth',
    'localSettings',
    'profiles',
    'send',
    'settings',
    'subscribe',
    'update',
  ])
  assert.equal(Object.isFrozen(exposed.clarvyShell), true)
  assert.deepEqual(Object.keys(exposed.clarvyShell), ['updateAction'])
  await exposed.clarvyShell.updateAction({ action: 'download' })
  await exposed.auroraDesktop.update.install()
  assert.deepEqual(invoked, [
    { channel: SHELL_INVOKE_CHANNELS.update, payload: { action: 'download' } },
    { channel: SHELL_INVOKE_CHANNELS.update, payload: { action: 'install' } },
  ])
})

test('shell settings drawer folds server ops into advanced disclosure, removes stateless OAuth buttons, and uses translucent overlay', async () => {
  const [html, css, shellJs, mainSrc] = await Promise.all([
    readFile(path.join(desktopRoot, 'src/shell/index.html'), 'utf8'),
    readFile(path.join(desktopRoot, 'src/shell/shell.css'), 'utf8'),
    readFile(path.join(desktopRoot, 'src/shell/shell.mjs'), 'utf8'),
    readFile(path.join(desktopRoot, 'src/main.mjs'), 'utf8'),
  ])

  assert.match(html, /<title>从简<\/title>/)
  assert.match(html, /id="advanced-server-disclosure"/)
  assert.match(html, /高级设置 → 连接私有\/企业服务/)
  assert.equal(html.includes('id="native-oauth-browser"'), false)
  assert.equal(html.includes('id="native-oauth-linuxdo"'), false)
  assert.equal(html.includes('id="native-oauth-github"'), false)

  assert.doesNotMatch(html, /command-surface|command-spacer|more-menu-button|downloads-button|settings-button/)
  assert.doesNotMatch(css, /titlebar-area-|app-region|command-surface|inset:\s*44px/)
  assert.match(mainSrc, /new BaseWindow\(nativeWindowOptions\(/)
  assert.match(mainSrc, /shellView\.setVisible\(shouldShowShell\(shellMode\)\)/)
  assert.doesNotMatch(mainSrc, /setTitleBarOverlay|focusShellAppBar/)
  assert.match(shellJs, /document\.body\.dataset\.platform\s*=\s*state\.platform/)
  assert.match(shellJs, /extractServerOrigin/)
  assert.match(shellJs, /OFFLINE_RETRY_DELAYS_MS/)
  assert.match(mainSrc, /classifyDesktopShellTrigger/)
  assert.match(mainSrc, /attachProductContextMenu/)
  assert.match(mainSrc, /platform:\s*process\.platform/)
})

test('Clarvy brand icons: aurora.svg matches 从简 SVG and build/icon.ico is a valid multi-size ICO', async () => {
  const [svg, ico, nsh] = await Promise.all([
    readFile(path.join(desktopRoot, 'src/shell/icons/aurora.svg'), 'utf8'),
    readFile(path.join(desktopRoot, 'build/icon.ico')),
    readFile(path.join(desktopRoot, 'build/installer.nsh'), 'utf8'),
  ])
  assert.equal(svg.includes('aria-label="从简"'), true)
  assert.equal(svg.includes('aria-label="Aurora"'), false)
  assert.equal(nsh.includes('"从简桌面版"'), true)
  assert.equal(nsh.includes('URL:Clarvy Protocol'), false)

  // Standard ICO header: reserved=0 (uint16 LE), type=1 (uint16 LE), count>=4 (uint16 LE)
  assert.equal(ico.readUInt16LE(0), 0)
  assert.equal(ico.readUInt16LE(2), 1)
  const imageCount = ico.readUInt16LE(4)
  assert.ok(imageCount >= 4, `expected multi-resolution ICO with >=4 sizes, got ${imageCount}`)
})
