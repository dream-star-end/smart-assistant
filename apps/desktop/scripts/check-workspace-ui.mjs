/** Chromium check of the product preferences card and packaged native panels with simulated OS operations.
 * From a provisioned repo: node apps/desktop/scripts/check-workspace-ui.mjs [output-dir]
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { build as viteBuild } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { createDesktopPreferencesBridge } from '../src/desktop-preferences.mjs'
import { classifyDesktopShellTrigger, ProfileOriginRegistry, withProfileRegistry } from '../src/security-policy.mjs'

const root = fileURLToPath(new URL('../../../packages/web-react/', import.meta.url))
const bundle = await build({
  stdin: {
    contents: `
      import { createRoot } from 'react-dom/client'
      import { DesktopPreferencesCard } from './src/components/settings/DesktopPreferencesCard'
      import { getClientEnvironment } from './src/lib/desktopClientEnv'
      createRoot(document.getElementById('preferences')).render(
        <DesktopPreferencesCard env={getClientEnvironment()} release={null} activationBlocked={false} />
      )`,
    resolveDir: root, loader: 'tsx',
  },
  bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
  alias: { 'node:crypto': path.join(root, 'browser-tests/stubs/node-crypto.js') },
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.MODE': '"production"' },
})
const cssDir = await mkdtemp(path.join(tmpdir(), 'clarvy-preferences-'))
let styles
try {
  await viteBuild({
    root, configFile: false, logLevel: 'silent', plugins: [tailwindcss()],
    build: { outDir: cssDir, cssCodeSplit: false, rollupOptions: { input: path.join(root, 'browser-tests/preview-styles.ts') } },
  })
  const assets = path.join(cssDir, 'assets')
  const css = (await readdir(assets)).find(name => name.endsWith('.css'))
  styles = await readFile(path.join(assets, css), 'utf8')
} finally {
  await rm(cssDir, { recursive: true, force: true })
}

const output = process.argv[2]
if (output) await mkdir(output, { recursive: true })
const browser = await chromium.launch({ executablePath: process.env.OC_E2E_BROWSER })
try {
  const page = await browser.newPage({ locale: 'zh-CN', userAgent: 'ClarvyDesktop/0.6.2 (win32; x64)' })
  page.setDefaultTimeout(8000)
  const errors = []
  const icons = []
  page.on('response', res => { if (res.url().endsWith('.svg') && res.ok()) icons.push(res.url()) })
  page.on('pageerror', err => { errors.push(err.message); console.error(err.message) })
  const capture = async name => {
    await page.evaluate(() => document.fonts.ready)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    if (output) await page.screenshot({ path: path.join(output, name + '.png'), fullPage: true })
  }
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.host !== 'ui.invalid') return route.abort()
    if (url.pathname === '/product') {
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><meta charset="utf-8"><style>${styles}</style><body class="bg-bg">
          <div id="preferences" class="mx-auto max-w-3xl p-4"></div></body>`,
      })
    }
    const file = url.pathname.slice(1)
    if (!/^(index\.html|shell\.css|shell\.mjs|icons\/[a-z0-9_-]+\.svg)$/.test(file)) return route.abort()
    const body = (await readFile(new URL('../src/shell/' + file, import.meta.url), 'utf8')).replaceAll('app://aurora-shell/', '/')
    const mime = { '.html': 'text/html', '.css': 'text/css', '.mjs': 'text/javascript', '.svg': 'image/svg+xml' }
    return route.fulfill({ contentType: mime[path.extname(file)], body })
  })
  const surface = { page, origin: 'https://ui.invalid' }
  const registry = new ProfileOriginRegistry()
  registry.register('work', surface.origin)
  const preferences = {
    phase: 'paused', signedIn: true, remoteAccess: false, autoLaunch: false, closeToTray: true,
    permissionMode: 'default', workspaceItems: [], message: '',
  }
  const operations = []
  let receipt
  const bridge = createDesktopPreferencesBridge({
    owner: () => surface,
    snapshot: () => preferences,
    perform: async (op, target) => {
      operations.push(op)
      if (op === 'connect') preferences.phase = 'folder'
      if (op === 'add-folder') {
        preferences.phase = 'ready'
        preferences.workspaceItems = [{ path: path.resolve('private', 'demo'), valid: true }]
      }
      if (op === 'remove-folder') {
        assert.equal(target, preferences.workspaceItems[0].path)
        preferences.workspaceItems = []
        preferences.phase = 'folder'
      }
      if (op === 'pause') preferences.phase = 'paused'
      if (op === 'remote-on') preferences.remoteAccess = true
      if (op === 'full-access') preferences.permissionMode = 'bypassPermissions'
      if (op === 'automatic') preferences.permissionMode = 'default'
      if (op === 'autostart-on') return { ok: false, message: '设置未保存' }
      return { ok: true }
    },
    reply: (_ctx, result) => { receipt = result },
  })
  await page.exposeFunction('nativeAction', async target => {
    const action = withProfileRegistry(registry, () => classifyDesktopShellTrigger({
      currentUrl: surface.origin, appOrigin: surface.origin, targetUrl: new URL(target, surface.origin).href,
    }))
    assert.equal(action?.action, 'preferences')
    receipt = null
    await bridge(action)
    assert.ok(receipt)
    assert.ok(!JSON.stringify(receipt).includes('private'))
    return receipt
  })
  await page.addInitScript(() => {
    window.events = []
    if (location.pathname === '/product') {
      window.open = target => {
        window.nativeAction(target).then(detail => {
          window.dispatchEvent(new CustomEvent('clarvy:desktop-preferences', { detail }))
        })
        return null
      }
      return
    }
    window.auroraDesktop = {
      subscribe: cb => { window.paint = cb },
      send: payload => {
        window.events.push(payload.type)
        return true
      },
      updateAction: async ({ action }) => {
        window.events.push(action)
        if (action === 'check') throw Error('IPC failed')
        return { ok: false, cancelled: true }
      },
      profiles: { removeProfile: async () => { window.events.push('remove'); return { ok: true } } },
    }
  })
  const clicks = () => page.evaluate(() => window.events)
  await page.setViewportSize({ width: 760, height: 740 })
  await page.goto('https://ui.invalid/product')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  const button = name => page.getByRole('button', { name, exact: true })
  await button('启用这台电脑').click()
  await page.getByText('等待添加文件夹').waitFor()
  await button('添加文件夹').click()
  await page.getByText('已就绪').waitFor()
  await page.getByText('demo', { exact: true }).waitFor()
  const radio = page.getByRole('radio')
  assert.deepEqual(await radio.allTextContents(), ['自动审批', '完全允许'])
  assert.equal(await radio.first().getAttribute('aria-checked'), 'true')
  await capture('settings')
  await radio.last().click()
  await page.getByRole('radio', { name: '完全允许', checked: true }).waitFor()
  await radio.first().click()
  await page.getByRole('radio', { name: '自动审批', checked: true }).waitFor()
  await page.getByRole('switch', { name: '允许同账号跨设备访问' }).click()
  await page.getByRole('switch', { name: '允许同账号跨设备访问', checked: true }).waitFor()
  const auto = page.getByRole('switch', { name: '开机自动启动' })
  await auto.click()
  await page.getByText('设置未保存').waitFor()
  assert.equal(await auto.isChecked(), false)
  await page.setViewportSize({ width: 440, height: 540 })
  await page.locator('html').evaluate(node => node.classList.add('dark'))
  await button('检查更新').click()
  await page.getByText('服务器与诊断').click()
  await button('管理服务器').click()
  await capture('settings-narrow')
  await button('移除授权 demo').click()
  await page.getByText('等待添加文件夹').waitFor()
  assert.equal(await page.getByText('demo', { exact: true }).count(), 0)
  await button('添加文件夹').click()
  await button('暂停').click()
  await page.getByText('已暂停').waitFor()
  assert.deepEqual(operations, [
    'connect', 'add-folder', 'full-access', 'automatic', 'remote-on', 'autostart-on',
    'update', 'servers', 'remove-folder', 'add-folder', 'pause',
  ])
  await page.setViewportSize({ width: 960, height: 740 })
  await page.goto('https://ui.invalid/index.html')
  const profile = { id: 'work', name: '个人工作区', origin: 'https://team.example.com', active: true }
  const state = { appVersion: '0.5.2', activeProfile: profile, profiles: [profile], shellMode: 'settings',
    settingsPanel: 'servers', theme: { mode: 'light' }, network: 'online', loading: { active: false } }
  const paint = s => page.evaluate(value => window.paint(value), { ...state, ...s })
  await paint({})
  await page.locator('#settings-dialog').waitFor()
  await capture('servers')
  assert.equal(await page.locator('.command-surface, #more-menu-button, #downloads-button').count(), 0)
  assert.equal((await page.locator('#settings-layer').boundingBox()).y, 0)
  assert.equal(await page.locator('#profiles-section').isVisible(), true)
  assert.equal(await page.locator('#update-section').isVisible(), false)
  assert.equal(await page.locator('#setting-auto-launch, #open-local-settings-btn').count(), 0)
  assert.ok(icons.some(url => url.includes('dismiss_')), 'settings close icon loaded')
  const remove = page.locator('.profile-actions button')
  await remove.click()
  await paint({})
  assert.equal(await remove.innerText(), '确认移除')
  assert.deepEqual(await clicks(), ['ready'])
  await remove.click()
  assert.deepEqual(await clicks(), ['ready', 'remove'])
  state.settingsPanel = 'update'
  await paint({})
  assert.equal(await page.locator('#profiles-section').isVisible(), false)
  assert.equal(await page.locator('#update-section').isVisible(), true)
  const release = {
    latestVersion: '0.5.3', status: 'recommended', newerRelease: true, updateAvailable: true,
    installerUrl: 'https://downloads.example.com/Clarvy-Setup-0.5.3-x64.exe',
    downloadUrl: 'https://downloads.example.com/Clarvy-Setup-0.5.3-x64.exe',
    releasePageUrl: 'https://downloads.example.com/releases',
    platformKey: 'win32-x64', size: 98 * 1024 * 1024, canDownloadInApp: true, sha256: 'a'.repeat(64),
    notes: '网络恢复后自动重连。安装前再次校验文件。',
  }
  const primary = page.locator('#download-update-btn')
  const browserLink = page.locator('#open-update-download-btn')
  await paint({ update: release })
  assert.equal(await page.locator('#app-version-label').isVisible(), false)
  assert.match(await page.locator('#update-pill').innerText(), /发现新版本 v0.5.3/)
  assert.equal(await page.locator('#update-sha-text').isVisible(), false)
  await capture('windows')
  await page.locator('#update-details summary').click()
  assert.equal(await page.locator('#update-sha-text').isVisible(), false)
  assert.equal(await page.locator('#update-notes').innerText(), release.notes)
  await page.locator('#update-details summary').click()
  await paint({ update: release, checkingUpdate: true })
  assert.equal(await primary.isDisabled(), true)
  await paint({ update: release })
  await primary.click()
  assert.doesNotMatch(await page.locator('#update-status-text').innerText(), /失败/)
  await page.locator('#check-update-btn').click()
  assert.match(await page.locator('#update-status-text').innerText(), /无法检查/)
  await page.setViewportSize({ width: 440, height: 540 })
  await paint({ theme: { mode: 'dark' }, update: { ...release, platformKey: 'darwin-arm64' },
    updateDownload: { status: 'ready', platformAction: 'open-installer', verified: true, targetVersion: '0.5.3', downloadedBytes: release.size } })
  assert.equal(await page.locator('#app-version-label').isVisible(), false)
  assert.match(await page.locator('#update-install-hint').innerText(), /应用程序/)
  assert.equal(await primary.innerText(), '重启并更新')
  await capture('mac')
  await paint({ updateDownload: null, update: { ...release, platformKey: 'darwin-x64',
    installerUrl: null, downloadUrl: release.releasePageUrl, canDownloadInApp: false, size: null, sha256: null } })
  assert.equal(await primary.isVisible(), false)
  assert.equal(await browserLink.innerText(), '查看发布页')
  await paint({ update: null, activeProfile: { ...profile, id: 'new', origin: 'https://new.example.com' } })
  assert.equal(await browserLink.isVisible(), false)
  assert.equal(await page.locator('#update-details').isVisible(), false)
  assert.equal(await page.locator('#update-pill').isVisible(), false)
  const reconnect = () => page.evaluate(() => {
    for (const event of ['offline', 'online', 'online']) window.dispatchEvent(new Event(event))
  })
  const reloads = async () => (await clicks()).filter(type => type === 'reload').length
  await reconnect()
  for (const [width, height] of [[520, 360], [1280, 800]]) {
    await page.setViewportSize({ width, height })
    await paint({ shellMode: 'downloads' })
    const layer = await page.locator('#downloads-layer').boundingBox()
    assert.deepEqual(layer, { x: 0, y: 0, width, height })
    const card = await page.locator('#downloads-dialog').boundingBox()
    assert.ok(card.x >= 0 && card.y >= 0 && card.x + card.width <= width && card.y + card.height <= height)
    assert.equal(await page.locator('#downloads-empty').isVisible(), true)
    await capture('downloads-' + width)
    await paint({ shellMode: 'toolbar', error: null })
    assert.equal(await page.locator('body button:visible').count(), 0)
  }
  await reconnect()
  const offline = { shellMode: 'offline', error: { kind: 'load-failed' }, network: 'unknown' }
  await paint(offline)
  assert.equal((await page.locator('#offline-workspace').boundingBox()).y, 0)
  assert.equal(await page.locator('#offline-server').innerText(), profile.origin)
  await page.locator('#offline-settings').click()
  assert.equal((await clicks()).at(-1), 'settings-open')
  await paint({ ...offline, loading: { active: true } })
  assert.equal(await page.locator('#offline-retry').isDisabled(), true)
  await reconnect()
  assert.equal(await reloads(), 0, 'a loading or hidden recovery screen must not reload')
  // Both load-failed and offline retry on a network transition, not on repeated online events.
  await paint(offline)
  await reconnect()
  assert.equal(await reloads(), 1, 'load failure should recover exactly once')
  await paint({ ...offline, error: { kind: 'offline' }, network: 'offline' })
  await reconnect()
  assert.equal(await reloads(), 2, 'offline recovery should retry exactly once')
  await paint({ ...offline, error: { kind: 'offline' }, loading: { active: true } })
  await reconnect()
  assert.equal(await reloads(), 2, 'no additional retry when already loading')
  assert.deepEqual(errors, [])
  console.log('PASS: unified settings, connect, folder grant/revoke, both approval modes, remote access, rollback, server picker, updates and offline recovery')
} finally {
  await browser.close()
}
