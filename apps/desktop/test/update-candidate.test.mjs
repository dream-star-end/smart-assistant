import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { checkForDesktopUpdate, compareSemver } from '../src/updateChecker.mjs'
import { createUpdateDownloader } from '../src/updateDownloader.mjs'
import { computeUpdateUiModel } from '../src/shell/shell.mjs'

const data = Buffer.from('isolated installer test')
const sha256 = createHash('sha256').update(data).digest('hex')
const fileName = 'Clarvy-Setup-0.5.3-x64.exe'
const url = 'https://downloads.example.com/' + fileName
const page = 'https://downloads.example.com/releases'
const release = (overrides = {}, options = {}) => checkForDesktopUpdate({
  platform: 'win32', arch: 'x64', currentVersion: '0.5.2',
  origin: 'https://claudeai.chat', ...options,
  fetchImpl: async () => ({ ok: true, json: async () => ({
    version: '0.5.3', configured: true, releasePageUrl: page,
    platforms: { 'win32-x64': { fileName, url, sha256, size: data.length } }, ...overrides,
  }) }),
})

test('RC: compare numeric prereleases and reject malformed version feeds', async () => {
  assert.equal(compareSemver('0.5.3-rc.9', '0.5.3-rc.10'), -1)
  for (const version of [null, 'unknown', '0.5.3-rc..1', '0.5.3+bad..meta']) {
    const bad = await release({ version })
    assert.equal(bad.status, 'error')
    assert.equal(bad.updateAvailable, false)
  }
})

test('RC: required policy never offers an equal or older version for download', async () => {
  for (const version of ['0.5.1', '0.5.2']) {
    const update = await release({ version }, { hostUpdateRequired: true })
    assert.equal(update.required, true)
    assert.equal(update.canDownloadInApp, false)
    assert.equal(update.installerUrl, null)
    const model = computeUpdateUiModel({ update, appVersion: '0.5.2' })
    assert.equal(model.buttons.primary.visible, false)
    assert.doesNotMatch(model.statusText, /升级至 v0.5.[12]/)
  }
})

test('RC: missing Intel build or unverifiable metadata is not a one-click installer', async () => {
  for (const update of [
    await release({}, { platform: 'darwin', arch: 'x64' }),
    await release({}, { platform: 'win32', arch: 'ia32' }),
    await release({}, { origin: 'https://custom.example.com' }),
    await release({ platforms: { 'win32-x64': { url: page + '/index.html', fileName, sha256 } } }),
    await release({ platforms: { 'win32-x64': { url, fileName, sha256: 'invalid' } } }),
    await release({ platforms: { 'win32-x64': { url, fileName: 'Clarvy-0.5.3-arm64.dmg', sha256 } } }),
    await release({ platforms: { 'win32-x64': { url: page, fileName, sha256 } } }),
  ]) {
    assert.equal(update.canDownloadInApp, false)
    const model = computeUpdateUiModel({ update })
    assert.equal(model.buttons.primary.visible, false)
    assert.equal(model.buttons.browserFallback.visible, true)
  }
  assert.equal((await release()).canDownloadInApp, true)
})

test('RC: each Mac architecture selects only its own DMG even without a Windows release', async () => {
  const platforms = {}
  for (const arch of ['arm64', 'x64']) {
    const fileName = `Clarvy-0.5.3-${arch}.dmg`
    platforms['darwin-' + arch] = { url: page + '/' + fileName, fileName, sha256 }
  }
  for (const arch of ['arm64', 'x64']) {
    const update = await release({ platforms, configured: false }, { platform: 'darwin', arch })
    assert.equal(update.canDownloadInApp, true)
    assert.equal(update.installerUrl, platforms['darwin-' + arch].url)
  }
})

async function makeFixture(t, opts = {}) {
  const updatesDir = await mkdtemp(join(tmpdir(), 'clarvy-candidate-'))
  t.after(() => rm(updatesDir, { recursive: true, force: true }))
  const downloader = createUpdateDownloader({ updatesDir, platform: 'win32',
    fetchImpl: async () => new Response(data), ...opts })
  const download = () => downloader.startDownload({ url, fileName, targetVersion: '0.5.3', expectedSha256: sha256 })
  return { downloader, download }
}

test('RC: two clicks before directory creation cannot start two downloads', async t => {
  let requests = 0
  const { download } = await makeFixture(t, { fetchImpl: async () => { requests++; return new Response(data) } })
  const [first, second] = await Promise.all([download(), download()])
  assert.equal(requests, 1)
  assert.equal(first.ok, true)
  assert.equal(second.errorCode, 'DOWNLOAD_IN_PROGRESS')
})

test('RC: switching profiles before the first await clears the pending download', async t => {
  const { downloader, download } = await makeFixture(t)
  const old = download()
  assert.equal(downloader.getState().status, 'downloading')
  await downloader.reset()
  assert.equal((await old).cancelled, true)
  assert.equal(downloader.getState().status, 'idle')
})

test('RC: a length mismatch or missing SHA cannot launch an installer', async t => {
  let launches = 0
  const { downloader } = await makeFixture(t, { spawnImpl: () => { launches++ } })
  const incomplete = await downloader.startDownload({ url, fileName, expectedSha256: sha256, expectedSize: data.length + 1 })
  assert.equal(incomplete.errorCode, 'INCOMPLETE_DOWNLOAD')
  const unmanaged = await downloader.startDownload({ url, fileName })
  assert.equal(unmanaged.state.verified, false)
  assert.equal(computeUpdateUiModel({ updateDownload: unmanaged.state }).buttons.primary.visible, false)
  assert.equal((await downloader.installUpdate()).errorCode, 'INVALID_SHA256')
  assert.equal(launches, 0)
})

test('RC: double install during file verification launches once and does not quit before spawn', async t => {
  const order = []
  const { downloader, download } = await makeFixture(t, { spawnImpl: () => {
    const child = new EventEmitter()
    child.unref = () => {}
    order.push('launch')
    queueMicrotask(() => { order.push('spawn'); child.emit('spawn') })
    return child
  } })
  assert.equal((await download()).ok, true)
  const install = () => downloader.installUpdate({ stopHost: () => order.push('stop'), quitApp: () => order.push('quit') })
  const [a,b] = await Promise.all([install(), install()])
  assert.equal(a.ok, true)
  assert.equal(b.ok, false)
  assert.deepEqual(order, ['launch','spawn','stop','quit'])
})

test('RC: failed OS handoff leaves the host alive and allows recovery', async t => {
  const actions = []
  const { downloader, download } = await makeFixture(t, { spawnImpl: () => {
    const child = new EventEmitter()
    child.on('error', () => {})
    queueMicrotask(() => child.emit('error', new Error('launch refused')))
    return child
  } })
  assert.equal((await download()).ok, true)
  const result = await downloader.installUpdate({ stopHost: () => actions.push('stop'), quitApp: () => actions.push('quit') })
  assert.equal(result.errorCode, 'INSTALL_LAUNCH_FAILED')
  assert.deepEqual(actions, [])
  assert.equal(downloader.getState().status, 'error')
})
