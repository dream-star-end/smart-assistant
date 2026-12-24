import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'

import { clearBootstrapCache } from '../src/desktopBootstrap.mjs'
import {
  buildProductDropBridgeScript,
  classifyDroppedLocalPath,
  forwardDroppedLocalFile,
  mimeTypeForFilename,
} from '../src/desktop-drop.mjs'
import { buildApplicationMenuTemplate } from '../src/desktop-menu.mjs'
import { DesktopSettingsStore } from '../src/desktop-settings.mjs'
import { buildTrayMenuTemplate, loadTrayIcon } from '../src/desktop-tray.mjs'
import { resolveLocalHostAsset } from '../src/enroll.mjs'
import { extractZipSafelyAsync, RuntimeCorruptError } from '../src/host/runtime/fetchArtifact.mjs'
import { createProjectRootsStore, formatProjectRootsPayload } from '../src/host/workspace/projectRoots.mjs'
import { createLocalHostIpcHandler, LOCAL_HOST_ORIGIN, parseLocalHostCommand } from '../src/ipc-contract.mjs'
import { validateProjectRoot } from '../src/nativeLocal.mjs'
import { createPowerEventBridge } from '../src/powerEvents.mjs'
import { classifyDesktopShellTrigger } from '../src/security-policy.mjs'
import { formatOAuthError } from '../src/shell/shell.mjs'

function buildSimpleZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0

  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[i] = c >>> 0
  }
  const crc32 = (buf) => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8')
    const compressed = entry.deflate ? deflateRawSync(raw) : raw
    const method = entry.deflate ? 8 : 0
    const crc = crc32(raw)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    localParts.push(local, compressed)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x0314, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(entry.externalAttr || 0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centralParts.push(central)

    offset += local.length + compressed.length
  }

  const cd = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, cd, eocd])
}

test('clearBootstrapCache removes cached bootstrap.json idempotently', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'clarvy-bs-clear-'))
  try {
    const cacheFile = path.join(dir, 'bootstrap.json')
    await writeFile(cacheFile, '{"v":1}', 'utf8')
    assert.equal(await clearBootstrapCache(cacheFile), true)
    await assert.rejects(() => readFile(cacheFile, 'utf8'))
    assert.equal(await clearBootstrapCache(cacheFile), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('validateProjectRoot returns structured error codes and Chinese messages', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'clarvy-val-root-'))
  try {
    const home = path.join(dir, 'home')
    const protectedDir = path.join(dir, 'protected')
    const validProj = path.join(home, 'projects', 'demo')
    const filePath = path.join(validProj, 'readme.md')
    await mkdir(validProj, { recursive: true })
    await mkdir(protectedDir, { recursive: true })
    await writeFile(filePath, 'hi', 'utf8')

    const opts = { home, protectedRoots: [protectedDir] }
    const okRes = await validateProjectRoot(validProj, opts)
    assert.equal(okRes.ok, true)

    const missingRes = await validateProjectRoot(path.join(home, 'does-not-exist'), opts)
    assert.equal(missingRes.ok, false)
    assert.equal(missingRes.code, 'NOT_FOUND')
    assert.match(missingRes.message, /找不到/)

    const fileRes = await validateProjectRoot(filePath, opts)
    assert.equal(fileRes.ok, false)
    assert.equal(fileRes.code, 'NOT_DIRECTORY')

    const homeRes = await validateProjectRoot(home, opts)
    assert.equal(homeRes.ok, false)
    assert.equal(homeRes.code, 'HOME_OR_DRIVE_ROOT')

    const protRes = await validateProjectRoot(protectedDir, opts)
    assert.equal(protRes.ok, false)
    assert.equal(protRes.code, 'PROTECTED_ROOT')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createProjectRootsStore writes v1 JSON atomically and supports bind/unbind/replace/remove', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'clarvy-proj-roots-'))
  try {
    const filePath = path.join(dir, 'project-roots.json')
    const store = createProjectRootsStore({ filePath, platform: 'linux' })

    const bound = await store.bindProject('proj_alpha', '/work/alpha')
    assert.equal(bound.ok, true)
    assert.equal(bound.folderName, 'alpha')

    const raw = JSON.parse(await readFile(filePath, 'utf8'))
    assert.deepEqual(raw, { version: 1, projects: { proj_alpha: '/work/alpha' } })

    const payload = formatProjectRootsPayload(raw.projects, { platform: 'linux' })
    assert.deepEqual(payload, [{ project_id: 'proj_alpha', folder_name: 'alpha', path: '/work/alpha' }])

    const replaced = await store.replacePath('/work/alpha', '/work/alpha-v2')
    assert.equal(replaced.changed, true)
    assert.equal(await store.getProjectPath('proj_alpha'), '/work/alpha-v2')

    const unbound = await store.unbindProject('proj_alpha')
    assert.equal(unbound.ok, true)
    assert.equal(unbound.removed, true)
    assert.deepEqual(await store.listProjectRoots(), [])

    assert.equal((await store.bindProject('bad id with spaces', '/work/x')).ok, false)
    assert.equal((await store.bindProject('proj_ok', 'relative/path')).ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('classifyDesktopShellTrigger parses project folder bind/unbind/reveal and fails closed', () => {
  const origin = 'https://claudeai.chat'
  assert.deepEqual(
    classifyDesktopShellTrigger({
      currentUrl: `${origin}/`,
      targetUrl: `${origin}/__desktop/open-project`,
      appOrigin: origin,
    }),
    { action: 'open-project' },
  )
  assert.deepEqual(
    classifyDesktopShellTrigger({
      currentUrl: `${origin}/p/proj-1`,
      targetUrl: `${origin}/__desktop/open-project?projectId=proj-1`,
      appOrigin: origin,
    }),
    { action: 'bind-project-folder', projectId: 'proj-1' },
  )
  assert.deepEqual(
    classifyDesktopShellTrigger({
      currentUrl: `${origin}/p/proj-1`,
      targetUrl: `${origin}/__desktop/open-project?projectId=proj-1&action=unbind`,
      appOrigin: origin,
    }),
    { action: 'unbind-project-folder', projectId: 'proj-1' },
  )
  assert.deepEqual(
    classifyDesktopShellTrigger({
      currentUrl: `${origin}/p/proj-1`,
      targetUrl: `${origin}/__desktop/open-project?projectId=proj-1&action=reveal`,
      appOrigin: origin,
    }),
    { action: 'reveal-project-folder', projectId: 'proj-1' },
  )
  // Invalid projectId or unknown action fails closed
  assert.equal(
    classifyDesktopShellTrigger({
      currentUrl: `${origin}/`,
      targetUrl: `${origin}/__desktop/open-project?projectId=../evil`,
      appOrigin: origin,
    }),
    null,
  )
  assert.equal(
    classifyDesktopShellTrigger({
      currentUrl: `${origin}/`,
      targetUrl: `${origin}/__desktop/open-project?projectId=proj-1&action=delete-all`,
      appOrigin: origin,
    }),
    null,
  )
})

test('parseLocalHostCommand & IPC handler support rebind-device, relocate-workspace, set-remote-access, copy-diagnostics', async () => {
  assert.deepEqual(parseLocalHostCommand({ type: 'rebind-device' }), { type: 'rebind-device' })
  assert.deepEqual(parseLocalHostCommand({ type: 'copy-diagnostics' }), { type: 'copy-diagnostics' })
  assert.deepEqual(parseLocalHostCommand({ type: 'relocate-workspace', path: '/old/dir' }), {
    type: 'relocate-workspace',
    path: '/old/dir',
  })
  assert.deepEqual(parseLocalHostCommand({ type: 'set-remote-access', enabled: true }), {
    type: 'set-remote-access',
    enabled: true,
  })
  assert.equal(parseLocalHostCommand({ type: 'set-remote-access', enabled: 'yes' }), null)

  const mainFrame = { parent: null, url: `${LOCAL_HOST_ORIGIN}/index.html` }
  const wc = { mainFrame, isDestroyed: () => false }
  const event = { sender: wc, senderFrame: mainFrame }
  const called = []
  const handler = createLocalHostIpcHandler({
    getLocalWebContents: () => wc,
    onRebindDevice: async () => {
      called.push('rebind')
      return { ok: true }
    },
    onSetRemoteAccess: async (enabled) => {
      called.push(['remote', enabled])
      return { ok: true, remoteAccess: enabled }
    },
    onCopyDiagnostics: async () => {
      called.push('diag')
      return { ok: true }
    },
    workspace: {
      relocateWorkspace: async (p) => {
        called.push(['relocate', p])
        return { ok: true }
      },
    },
  })

  assert.deepEqual(await handler(event, { type: 'rebind-device' }), { ok: true })
  assert.deepEqual(await handler(event, { type: 'set-remote-access', enabled: true }), {
    ok: true,
    remoteAccess: true,
  })
  assert.deepEqual(await handler(event, { type: 'copy-diagnostics' }), { ok: true })
  assert.deepEqual(await handler(event, { type: 'relocate-workspace', path: '/a/b' }), { ok: true })
  assert.deepEqual(called, ['rebind', ['remote', true], 'diag', ['relocate', '/a/b']])
})

test('DesktopSettingsStore persists per-profile localMode, remoteAccess, and recentWorkspaces', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'clarvy-settings-ux-'))
  try {
    const store = new DesktopSettingsStore({ userDataPath: dir })
    await store.load()
    await store.upsertCustomProfile({ id: 'corp', name: '公司', origin: 'https://corp.example.com' })
    await store.setLocalModeEnabled(true, 'prod')
    await store.setLocalModeEnabled(false, 'corp')
    await store.setRemoteAccessEnabled(true, 'prod')
    await store.recordRecentWorkspace('/work/proj-a', 100)
    await store.recordRecentWorkspace('/work/proj-b', 200)
    await store.recordRecentWorkspace('/work/proj-a', 300)

    const reloaded = new DesktopSettingsStore({ userDataPath: dir })
    await reloaded.load()
    assert.equal(reloaded.getLocalModeForProfile('prod'), true)
    assert.equal(reloaded.getLocalModeForProfile('corp'), false)
    assert.equal(reloaded.getRemoteAccessForProfile('prod'), true)
    assert.equal(reloaded.getRemoteAccessForProfile('corp'), false)
    assert.deepEqual(
      reloaded.recentWorkspaces.map((r) => r.path),
      ['/work/proj-a', '/work/proj-b'],
    )
    await reloaded.removeRecentWorkspace('/work/proj-b')
    assert.deepEqual(
      reloaded.recentWorkspaces.map((r) => r.path),
      ['/work/proj-a'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('macOS menu has Window menu & recent folders; tray marks macOS template image', async () => {
  const opened = []
  const macMenu = buildApplicationMenuTemplate({
    platform: 'darwin',
    recentWorkspaces: [{ path: '/work/demo', name: 'demo' }],
    actions: {
      openProject: () => {},
      openRecentProject: (p) => opened.push(p),
      openSettings: () => {},
    },
  })
  assert.ok(macMenu.some((group) => group.role === 'windowMenu' && group.label === '窗口'))
  const fileGroup = macMenu.find((group) => group.label === '文件')
  const recentItem = fileGroup.submenu.find((item) => item.id === 'recent-projects')
  assert.ok(recentItem)
  recentItem.submenu[0].click()
  assert.deepEqual(opened, ['/work/demo'])

  const trayItems = buildTrayMenuTemplate({
    recentWorkspaces: [{ path: '/work/demo', name: 'demo' }],
    onOpenRecentProject: (p) => opened.push(p),
  })
  const trayRecent = trayItems.find((item) => item.label === '最近打开的文件夹')
  assert.ok(trayRecent)
  trayRecent.submenu[0].click()
  assert.deepEqual(opened, ['/work/demo', '/work/demo'])

  let templateMarked = false
  const fakeNativeImage = {
    createFromPath() {
      return {
        isEmpty: () => false,
        resize() {
          return {
            isEmpty: () => false,
            setTemplateImage(flag) {
              templateMarked = flag === true
            },
          }
        },
      }
    },
    createEmpty: () => ({ isEmpty: () => true }),
  }
  await loadTrayIcon(fakeNativeImage, {
    platform: 'darwin',
    resourcesPath: '/tmp',
    moduleDir: '/tmp',
  })
  assert.equal(templateMarked, true)
})

test('powerEvents network polling stays off until enabled and pauses during suspend', () => {
  const powerMonitor = new EventEmitter()
  const bridge = createPowerEventBridge({ pollIntervalMs: 1000 })
  bridge.attachElectron({
    powerMonitor,
    net: { isOnline: () => true },
    startPolling: false,
  })
  assert.equal(bridge.isPolling, false)
  bridge.setPollingActive(true)
  assert.equal(bridge.isPolling, true)
  powerMonitor.emit('suspend')
  assert.equal(bridge.isPolling, false)
  powerMonitor.emit('resume')
  assert.equal(bridge.isPolling, true)
  bridge.setPollingActive(false)
  assert.equal(bridge.isPolling, false)
  bridge.detach()
})

test('extractZipSafelyAsync extracts deflated entries asynchronously and blocks zip-slip', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'clarvy-async-zip-'))
  try {
    const goodZip = path.join(dir, 'good.zip')
    await writeFile(
      goodZip,
      buildSimpleZip([
        { name: 'bin/tool.mjs', data: 'export const ok = true\n', deflate: true },
        { name: 'README.txt', data: 'hello async zip', deflate: false },
      ]),
    )
    const outGood = path.join(dir, 'out-good')
    const files = await extractZipSafelyAsync(goodZip, outGood)
    assert.deepEqual(files.sort(), ['README.txt', 'bin/tool.mjs'])
    assert.equal(await readFile(path.join(outGood, 'README.txt'), 'utf8'), 'hello async zip')

    const evilZip = path.join(dir, 'evil.zip')
    await writeFile(evilZip, buildSimpleZip([{ name: '../escape.txt', data: 'boom' }]))
    await assert.rejects(
      () => extractZipSafelyAsync(evilZip, path.join(dir, 'out-evil')),
      RuntimeCorruptError,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('enroll.mjs 我的电脑 window removes 5 probe badges/refresh button and preserves rebind, remote toggle, copy diagnostics', () => {
  const html = resolveLocalHostAsset('app://clarvy-local/index.html').body
  const js = resolveLocalHostAsset('app://clarvy-local/local.mjs').body
  assert.match(html, /<h1>我的电脑<\/h1>/)
  assert.match(html, /id="rebind-device"/)
  assert.match(html, /重新绑定这台电脑/)
  assert.match(html, /id="remote-access-toggle"/)
  assert.match(html, /id="copy-diagnostics"/)
  assert.equal(html.includes('id="badge-profile"'), false)
  assert.equal(html.includes('id="badge-bootstrap"'), false)
  assert.equal(html.includes('id="badge-pairing"'), false)
  assert.equal(html.includes('id="badge-tunnel"'), false)
  assert.equal(html.includes('id="badge-gateway"'), false)
  assert.equal(html.includes('id="refresh-local"'), false)
  assert.equal(html.includes('模型密钥'), false)
  assert.equal(html.includes('引擎命令行工具'), false)
  assert.match(js, /relocate-workspace/)
  assert.match(js, /重新选择位置/)
  assert.equal(js.includes('本地网关：运行中\' + portSuffix'), false)
})

test('formatOAuthError maps English OAuth error codes to Chinese messages', () => {
  for (const code of [
    'unknown-profile',
    'missing-authorize-location',
    'invalid-authorize-url',
    'invalid-start-response',
    'access-token-required',
    'exchange-failed',
    'access_denied',
  ]) {
    const msg = formatOAuthError(code)
    assert.match(msg, /[\u4e00-\u9fa5]/)
    assert.equal(msg.includes(code), false)
  }
})

test('P0-5 & P1-2: desktop surfaces unify cobalt-blue + neutral-gray tokens and remove terracotta & legacy copy', async () => {
  const [shellCss, oauthSrc, bootstrapSrc] = await Promise.all([
    readFile(new URL('../src/shell/shell.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/oauthLoopback.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/desktopBootstrap.mjs', import.meta.url), 'utf8'),
  ])
  const enrollHtml = resolveLocalHostAsset('app://clarvy-local/index.html').body
  const enrollJs = resolveLocalHostAsset('app://clarvy-local/local.mjs').body

  for (const [name, src] of [
    ['shell.css', shellCss],
    ['enroll.html', enrollHtml],
    ['oauthLoopback.mjs', oauthSrc],
  ]) {
    assert.equal(/#a5421c|#df7e59|#faf9f6|#141416/i.test(src), false, `legacy palette token remained in ${name}`)
  }
  assert.match(shellCss, /--accent:\s*#0b66c3/)
  assert.match(shellCss, /--accent:\s*#66b0ff/)
  assert.match(shellCss, /--canvas:\s*#f8f8f7/)
  assert.match(shellCss, /--canvas:\s*#161618/)
  assert.match(shellCss, /--surface:\s*#1e1e21/)
  assert.match(enrollHtml, /--accent:\s*#0b66c3/)
  assert.match(enrollHtml, /--accent:\s*#66b0ff/)
  assert.match(enrollHtml, /:root\[data-theme="dark"\]/)
  assert.match(enrollHtml, /id="approve-op-session"/)
  assert.match(enrollJs, /dataset\.theme\s*=\s*st\.themeMode/)
  assert.equal(enrollHtml.includes('设备管理'), false)
  assert.equal(enrollJs.includes('设备管理'), false)
  assert.equal(bootstrapSrc.includes('本机工作区'), false)
})

test('P0-3 & P1-2: IPC contract supports session-scoped approve-op and /__desktop/pilot trigger', () => {
  assert.deepEqual(
    parseLocalHostCommand({ type: 'approve-op', id: 'op-123', scope: 'session' }),
    { type: 'approve-op', id: 'op-123', scope: 'session' },
  )
  assert.equal(parseLocalHostCommand({ type: 'approve-op', id: 'op-123', scope: 'global' }), null)
  assert.deepEqual(
    classifyDesktopShellTrigger({
      windowKind: 'main',
      currentUrl: 'https://claudeai.chat/',
      targetUrl: 'https://claudeai.chat/__desktop/pilot',
      appOrigin: 'https://claudeai.chat',
    }),
    { action: 'open-pilot' },
  )
})

test('P0-4: desktop-drop classifies folders vs files and forwards regular files to product webContents', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'clarvy-drop-test-'))
  try {
    const subDir = path.join(dir, 'my-proj')
    const sampleFile = path.join(dir, 'notes.pdf')
    await mkdir(subDir)
    await writeFile(sampleFile, Buffer.from('%PDF-1.4 test'))

    assert.deepEqual(await classifyDroppedLocalPath(subDir), { kind: 'directory', path: subDir })
    const fileClass = await classifyDroppedLocalPath(sampleFile)
    assert.equal(fileClass.kind, 'file')
    assert.equal(fileClass.path, sampleFile)
    assert.equal(mimeTypeForFilename('report.pdf'), 'application/pdf')
    assert.equal(mimeTypeForFilename('photo.png'), 'image/png')
    assert.equal(mimeTypeForFilename('unknown.xyz'), 'application/octet-stream')

    const executed = []
    const fakeWc = {
      isDestroyed: () => false,
      executeJavaScript: async (script) => {
        executed.push(script)
        return true
      },
    }
    const res = await forwardDroppedLocalFile(sampleFile, fakeWc)
    assert.equal(res.ok, true)
    assert.equal(res.name, 'notes.pdf')
    assert.equal(res.mimeType, 'application/pdf')
    assert.equal(executed.length, 1)
    assert.match(executed[0], /notes\.pdf/)
    assert.match(executed[0], /application\/pdf/)

    const bridgeScript = buildProductDropBridgeScript()
    assert.match(bridgeScript, /webkitGetAsEntry/)
    assert.match(bridgeScript, /isDirectory/)
    assert.match(bridgeScript, /stopImmediatePropagation/)
    assert.match(bridgeScript, /clarvy:desktop-file-drop/)
    assert.match(bridgeScript, /clarvy:desktop-drag-intent/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('U6: shell.css aligns 4-tier dark graphite + thin scrollbars + discrete weights, main.mjs wires /__desktop/downloads, and drop bridge publishes folder drag intent', async () => {
  const [shellCss, mainSrc] = await Promise.all([
    readFile(new URL('../src/shell/shell.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/main.mjs', import.meta.url), 'utf8'),
  ])

  // 1. Neutral gray/graphite + cobalt-blue token alignment & 0 non-discrete weights
  assert.match(shellCss, /--elevated:\s*#ffffff/)
  assert.match(shellCss, /--elevated:\s*#28282c/)
  assert.match(shellCss, /--surface-hover:\s*#28282c/)
  assert.match(shellCss, /\*::-webkit-scrollbar\s*\{\s*width:\s*7px/)
  assert.equal(/font-weight:\s*(?:450|510|540|550|560|580|620|650|660|680|720)\b/.test(shellCss), false)

  // 2. /__desktop/downloads trigger routes to openDownloadsPanel -> downloads-open -> setShellMode('downloads')
  assert.match(mainSrc, /case 'open-downloads':\s*\n\s*return openDownloadsPanel\(\)/)
  assert.match(mainSrc, /function openDownloadsPanel\(\)[\s\S]*return executeShellCommand\(\{\s*type:\s*'downloads-open'\s*\}\)/)
  assert.match(mainSrc, /case 'downloads-open':[\s\S]*setShellMode\('downloads'\)/)

  // 3. Drop bridge script publishes clarvy:desktop-drag-intent ('directory' -> null) in VM
  const { default: vm } = await import('node:vm')
  const listeners = new Map()
  const intents = []
  let dragendFired = 0
  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type
      this.detail = init.detail
    }
  }
  class FakeEvent {
    constructor(type) {
      this.type = type
    }
  }
  const fakeWindow = {
    addEventListener(type, fn, capture) {
      const key = `${type}:${capture ? 'cap' : 'bub'}`
      const arr = listeners.get(key) || []
      arr.push(fn)
      listeners.set(key, arr)
    },
    dispatchEvent(evt) {
      if (evt.type === 'clarvy:desktop-drag-intent') intents.push(evt.detail?.kind)
      if (evt.type === 'dragend') dragendFired += 1
      return true
    },
  }
  const sandbox = {
    window: fakeWindow,
    document: { dispatchEvent: () => true, querySelectorAll: () => [], querySelector: () => null },
    CustomEvent: FakeCustomEvent,
    Event: FakeEvent,
  }
  vm.runInNewContext(buildProductDropBridgeScript(), sandbox)

  const dirDragEvent = {
    dataTransfer: {
      types: ['Files'],
      items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }) }],
    },
    stopImmediatePropagationCalls: 0,
    preventDefaultCalls: 0,
    stopImmediatePropagation() {
      this.stopImmediatePropagationCalls += 1
    },
    preventDefault() {
      this.preventDefaultCalls += 1
    },
  }
  for (const fn of listeners.get('dragenter:cap') || []) fn(dirDragEvent)
  assert.equal(fakeWindow.__clarvyDesktopDragIntent, 'directory')
  assert.deepEqual(intents, ['directory'])

  for (const fn of listeners.get('drop:cap') || []) fn(dirDragEvent)
  assert.equal(fakeWindow.__clarvyDesktopDragIntent, null)
  assert.deepEqual(intents, ['directory', null])
  assert.equal(dragendFired, 1)
  assert.equal(dirDragEvent.stopImmediatePropagationCalls, 1)
  assert.equal(dirDragEvent.preventDefaultCalls, 0)
})
