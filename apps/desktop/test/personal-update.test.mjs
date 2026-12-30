import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { targetForTag } from '../scripts/prepare-release.mjs'
import { checkForDesktopUpdate as commercialCheck } from '../src/updateChecker.mjs'

const origin = 'https://personal.example.org'
const tag = 'desktop-v0.5.4-personal-3b4c25c3b559a494'
const currentVersion = '0.5.3'
const repo = 'https://github.com/dream-star-end/smart-assistant/releases'
const data = Buffer.from('installer fixture')
const sha256 = createHash('sha256').update(data).digest('hex')

// Load the same immutable target module as a personal build, not an override
// parameter that a server, user preference or IPC caller could supply.
async function personal(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'clarvy-personal-update-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'src')
  await cp(new URL('../src/', import.meta.url), src, { recursive: true })
  const target = targetForTag(tag, '0.5.4', origin)
  await writeFile(join(src, 'install-target.mjs'),
    `export const installTarget = Object.freeze(${JSON.stringify(target)})\n`)
  const load = name => import(pathToFileURL(join(src, `${name}.mjs`)).href)
  const { checkForDesktopUpdate } = await load('updateChecker')
  const { matchesDownloadedRelease, installationMode } = await load('updateFlow')
  const { prepareNativeInstall } = await load('installer')
  return { dir, target, checkForDesktopUpdate, matchesDownloadedRelease, installationMode, prepareNativeInstall }
}

function query(platform, arch, patch = {}, asset = {}, site = origin) {
  const fileName = platform === 'win32' ? 'Clarvy-Setup-0.5.4-x64.exe' : `Clarvy-0.5.4-${arch}.dmg`
  const url = `${repo}/download/${tag}/${fileName}`
  return {
    platform, arch, origin: site, currentVersion,
    fetchImpl: async () => Response.json({
      edition: 'personal', installOrigin: origin, version: '0.5.4', configured: true,
      releasePageUrl: `${repo}/tag/${tag}`,
      platforms: { [`${platform}-${arch}`]: { fileName, url, sha256, size: data.length, signed: false, ...asset } },
      ...patch,
    }),
  }
}

test('site-bound personal package downloads only its own release and requires installer confirmation', async t => {
  const p = await personal(t)
  for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64']]) {
    const args = query(platform, arch)
    const release = await p.checkForDesktopUpdate(args)
    assert.equal(release.canDownloadInApp, true)
    assert.equal(release.externalOnly, false)
    assert.equal(release.commercialFeed, false)
    assert.equal(release.installerUrl, `${repo}/download/${tag}/${release.fileName}`)
    assert.equal((await commercialCheck(args)).canDownloadInApp, false)
    assert.equal((await p.checkForDesktopUpdate({ ...args, currentVersion: '0.5.4' })).canDownloadInApp, false)
    assert.equal(p.installationMode(release, p.target, 'unsigned', currentVersion), 'manual')
    assert.equal(p.installationMode(release, p.target, 'trusted', currentVersion), 'blocked')
    const state = {
      status: 'ready', verified: true, targetVersion: '0.5.4', expectedSha256: sha256, actualSha256: sha256,
      fileName: release.fileName, filePath: join(p.dir, release.fileName),
    }
    assert.ok(p.matchesDownloadedRelease(release, state, origin))
    assert.equal(p.matchesDownloadedRelease(release, state, 'https://elsewhere.example'), false)
    assert.equal(p.matchesDownloadedRelease({ ...release, installerUrl: `${release.installerUrl}?x` }, state, origin), false)
    if (platform !== 'win32') continue
    await writeFile(state.filePath, data)
    const runtime = { platform, arch, executable: 'C:\\app\\Clarvy.exe', run: async () => ({ stdout: 'unsigned' }) }
    assert.equal(await p.prepareNativeInstall({ state, manualRelease: release }, runtime), null)
    await assert.rejects(p.prepareNativeInstall({ state, automatic: { isPackaged: true, release, currentVersion } }, runtime))
    await assert.rejects(p.prepareNativeInstall({ state, manualRelease: { ...release, installerUrl: 'https://other.example/' } }, runtime))
  }
})

test('personal updates reject wrong origin, edition, repo, tag, version, missing digest or size', async t => {
  const p = await personal(t)
  const url = `${repo}/download/${tag}/Clarvy-Setup-0.5.4-x64.exe`
  for (const args of [
    [{ edition: 'commercial' }], [{ installOrigin: null }], [{ installOrigin: 'https://other.example' }],
    [{ version: '0.6.0' }], [{}, {}, 'https://other.example'], [{}, {}, 'https://claudeai.chat'],
    [{}, { sha256: null }], [{}, { size: 0 }], [{}, { size: 1.5 }], [{}, { signed: undefined }],
    [{}, { url: url.replace('dream-star-end', 'impostor') }], [{}, { url: url.replace(tag, 'desktop-v0.5.4') }],
    [{}, { url: url.replace('3b4c', 'bbbb') }], [{}, { url: `${url}?file=another` }],
  ]) {
    const release = await p.checkForDesktopUpdate(query('win32', 'x64', ...args))
    assert.equal(release.canDownloadInApp, false)
    assert.equal(release.installerUrl, null)
  }
  const prod = 'https://claudeai.chat'
  assert.equal((await p.checkForDesktopUpdate(query('win32', 'x64', {
    edition: 'commercial', installOrigin: prod,
  }, { url: `${prod}/desktop-downloads/0.5.4/Clarvy-Setup-0.5.4-x64.exe` }, prod))).canDownloadInApp, false)
})
