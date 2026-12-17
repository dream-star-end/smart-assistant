/** Chromium check of the actual packaged surfaces, with only native IPC replaced.
 * From a provisioned repo: node apps/desktop/scripts/check-workspace-ui.mjs [output-dir]
 */
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { resolveLocalHostAsset } from '../src/enroll.mjs'

const output = process.argv[2]
if (output) await mkdir(output, { recursive: true })
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ locale: 'zh-CN' })
  page.setDefaultTimeout(8000)
  const errors = []
  const icons = []
  page.on('response', res => { if (res.url().endsWith('.svg') && res.ok()) icons.push(res.url()) })
  page.on('pageerror', err => errors.push(err.message))
  const capture = async name => {
    await page.evaluate(() => document.fonts.ready)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    if (output) await page.screenshot({ path: path.join(output, name + '.png'), fullPage: true })
  }
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.host !== 'ui.invalid') return route.abort()
    if (url.pathname.startsWith('/local/')) {
      const asset = resolveLocalHostAsset('app://clarvy-local/' + url.pathname.slice(7))
      return asset ? route.fulfill({ contentType: asset.mime, body: asset.body }) : route.abort()
    }
    const file = url.pathname.slice(1)
    if (!/^(index\.html|shell\.css|shell\.mjs|icons\/[a-z0-9_-]+\.svg)$/.test(file)) return route.abort()
    const body = (await readFile(new URL('../src/shell/' + file, import.meta.url), 'utf8')).replaceAll('app://aurora-shell/', '/')
    const mime = { '.html': 'text/html', '.css': 'text/css', '.mjs': 'text/javascript', '.svg': 'image/svg+xml' }
    return route.fulfill({ contentType: mime[path.extname(file)], body })
  })
  await page.addInitScript(() => {
    window.events = []
    window.local = { activeProfileName: '个人工作区', activeOrigin: 'https://team.example.com', bootstrapReady: true, workspaces: [] }
    window.clarvyLocalHost = {
      onStatusChange: cb => { window.showStatus = change => cb(Object.assign(window.local, change)) },
      invoke: async payload => {
        window.events.push(payload.type)
        if (payload.type === 'choose-workspace') {
          const path = 'C:/Projects/clarvy'
          window.local.workspaces = [path]
          return { ok: true, path, roots: [path] }
        }
        return { ok: true, status: window.local }
      },
    }
    window.auroraDesktop = {
      subscribe: cb => { window.paint = cb },
      send: payload => {
        if (payload.type === 'reload') window.events.push('reload')
        return true
      },
      updateAction: async ({ action }) => {
        window.events.push(action)
        if (action === 'check') throw Error('IPC failed')
        return { ok: false, cancelled: true }
      },
      settings: { setAutoLaunch: async () => ({ ok: false }) },
      profiles: { removeProfile: async () => { window.events.push('remove'); return { ok: true } } },
    }
  })
  const status = s => page.evaluate(change => window.showStatus(change), s)
  const clicks = () => page.evaluate(() => window.events.filter(e => e !== 'get-status'))
  const title = () => page.locator('#connection-title').innerText()
  await page.setViewportSize({ width: 560, height: 700 })
  await page.goto('https://ui.invalid/local/index.html')
  assert.match(await title(), /首次设置/)
  await capture('pair')
  await page.locator('#start-enroll').click()
  assert.deepEqual(await clicks(), ['start-enroll'])
  await status({ hasIdentity: true, phase: 'enrolled', tunnelState: 'offline' })
  assert.match(await title(), /尚未连接/)
  await page.locator('#start-enroll').click()
  assert.deepEqual(await clicks(), ['start-enroll', 'connect-local'])
  await status({ tunnelState: 'registered' })
  assert.doesNotMatch(await title(), /已连接/)
  await status({ gatewayState: { running: true } })
  assert.match(await title(), /授权目录/)
  await page.locator('#choose-workspace').click()
  await page.getByText('C:/Projects/clarvy').waitFor()
  assert.equal(await title(), '本机已连接')
  assert.equal(await page.locator('.steps [data-done=true]').count(), 3)
  await capture('connected')
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 440, height: 520 })
  await status({ hostError: { message: '暂时无法连接' }, tunnelState: 'offline' })
  assert.match(await title(), /中断/)
  assert.equal(await page.locator('#status').innerText(), '')
  await capture('recovery')
  await status({ bootstrapDisabled: true, hostError: null })
  assert.equal(await page.locator('#start-enroll').isVisible(), false)
  await page.locator('#fallback-cloud').click()
  assert.deepEqual(await clicks(), ['start-enroll', 'connect-local', 'choose-workspace', 'fallback-cloud'])

  await page.setViewportSize({ width: 960, height: 740 })
  await page.emulateMedia({ colorScheme: 'light' })
  await status({ nativeState: 'folder', signedIn: true, hasIdentity: true, hostError: null,
    bootstrapDisabled: false, workspaces: [], tunnelState: 'offline' })
  assert.equal(await title(), '打开项目开始工作')
  assert.equal(await page.locator('#start-enroll').isVisible(), false)
  assert.equal(await page.locator('#choose-workspace').isEnabled(), true)
  assert.equal(await page.locator('#status').innerText(), '')
  assert.equal(await page.locator('#fallback-cloud').isVisible(), false)
  await capture('native-open-project')
  await status({ nativeState: 'ready', tunnelState: 'registered', gatewayState: { running: true },
    workspaces: ['C:/Projects/clarvy'] })
  assert.equal(await title(), '本机就绪')
  assert.match(await page.locator('#mode-status').innerText(), /仅限这台电脑/)
  assert.equal(await page.locator('#status').innerText(), '')
  await capture('native-ready')
  await status({ nativeState: 'failed', tunnelState: 'offline' })
  assert.match(await title(), /未连接/)
  assert.equal(await page.locator('#start-enroll').isEnabled(), true)
  await page.goto('https://ui.invalid/index.html')
  const profile = { id: 'work', name: '个人工作区', origin: 'https://team.example.com', active: true }
  const state = { appVersion: '0.5.2', activeProfile: profile, profiles: [profile], shellMode: 'settings',
    settings: { localConnected: true }, theme: { mode: 'light' }, network: 'online', loading: { active: false } }
  const paint = s => page.evaluate(value => window.paint(value), { ...state, ...s })
  await paint({})
  await page.locator('#settings-dialog').waitFor()
  await capture('settings')
  assert.equal(await page.locator('.command-surface, #more-menu-button, #downloads-button').count(), 0)
  assert.equal((await page.locator('#settings-layer').boundingBox()).y, 0)
  await page.locator('#app-version-label').click()
  assert.ok(await page.locator('#update-section').evaluate(node => node === document.activeElement))
  assert.ok(icons.some(url => url.includes('dismiss_')), 'settings close icon loaded')
  await page.locator('#setting-auto-launch').click()
  await page.locator('#preferences-feedback').getByText(/未保存/).waitFor()
  assert.equal(await page.locator('#setting-auto-launch').isChecked(), false)
  const remove = page.locator('.profile-actions button')
  await remove.click()
  await paint({})
  assert.equal(await remove.innerText(), '确认移除')
  assert.deepEqual(await clicks(), [])
  await remove.click()
  assert.deepEqual(await clicks(), ['remove'])
  // Open a clean instance so previous rollback/removal feedback does not pollute the update UI.
  await page.reload()
  await paint({})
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
  await page.locator('#update-pill').click()
  assert.match(await page.locator('#update-platform').innerText(), /Windows.*98.0 MB/)
  assert.equal(await page.locator('#update-sha-text').isVisible(), false)
  await capture('windows')
  await page.locator('#update-details summary').click()
  assert.match(await page.locator('#update-sha-text').innerText(), /a{64}/)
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
    updateDownload: { status: 'ready', verified: true, targetVersion: '0.5.3', downloadedBytes: release.size } })
  assert.equal(await page.locator('#app-version-label').isVisible(), false)
  await page.locator('#update-pill').click()
  assert.match(await page.locator('#update-platform').innerText(), /Apple/)
  assert.equal(await primary.innerText(), '打开安装包')
  await capture('mac')
  await paint({ updateDownload: null, update: { ...release, platformKey: 'darwin-x64',
    installerUrl: null, downloadUrl: release.releasePageUrl, canDownloadInApp: false, size: null, sha256: null } })
  assert.match(await page.locator('#update-platform').innerText(), /Intel/)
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
  await paint({ ...offline, loading: { active: true } })
  assert.equal(await page.locator('#offline-retry').isDisabled(), true)
  await reconnect()
  await paint(offline)
  await reconnect()
  assert.equal(await reloads(), 0)
  await paint({ ...offline, error: { kind: 'offline' }, network: 'offline' })
  await reconnect()
  assert.equal(await reloads(), 1)
  await paint({ ...offline, error: { kind: 'offline' }, loading: { active: true } })
  await reconnect()
  assert.equal(await reloads(), 1)
  assert.deepEqual(errors, [])
  console.log('PASS: pair → reconnect → grant → recover; settings rollback, remove confirmation, version actions, offline-only retry')
} finally {
  await browser.close()
}
