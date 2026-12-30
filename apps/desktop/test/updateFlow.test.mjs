import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createUpdateRecovery, installationMode, installReceipt, matchesDownloadedRelease } from '../src/updateFlow.mjs'
import { checkForDesktopUpdate } from '../src/updateChecker.mjs'
import { computeUpdateUiModel } from '../src/shell/shell.mjs'
import { resolveUpdateMenuPresentation } from '../src/desktop-menu.mjs'

const origin = 'https://claudeai.chat'
const target = { edition: 'commercial', origin }
const version = '0.7.1'
const fileName = 'Clarvy-0.7.1-arm64.dmg'
const url = `${origin}/desktop-downloads/${version}/${fileName}`
const sha256 = '6'.repeat(64)
const ready = {
  status: 'ready', verified: true, fileName, actualSha256: sha256, expectedSha256: sha256,
  targetVersion: version, platformAction: 'open-installer',
}
const release = (patch = {}) => checkForDesktopUpdate({
  origin, currentVersion: '0.7.0', platform: 'darwin', arch: 'arm64',
  fetchImpl: async (_, options) => {
    assert.equal(options.redirect, 'error')
    return Response.json({
      edition: 'commercial', installOrigin: origin, version, configured: true,
      platforms: { 'darwin-arm64': { fileName, url, sha256, size: 100, signed: true } }, ...patch,
    })
  },
})

test('only signed official upgrades of a trusted commercial install may request native replacement', async () => {
  const record = await release()
  const mode = (patch, status = 'trusted', installed = target) =>
    installationMode({ ...record, ...patch }, installed, status, '0.7.0')
  assert.equal(mode({}), 'automatic')
  assert.equal(mode({}, 'unsigned'), 'manual')
  assert.equal(mode({}, 'invalid'), 'blocked')
  assert.equal(mode({}, 'unsupported'), 'manual')
  assert.equal(mode({ signed: false }), 'blocked')
  assert.equal(mode({ signed: false }, 'unsigned'), 'manual')
  assert.equal(mode({}, 'trusted', { edition: 'personal', origin }), 'manual')
  for (const patch of [{ size: 0 }, { commercialFeed: false }, { installerUrl: `https://other.example/${fileName}` }]) {
    assert.equal(mode(patch), 'manual')
  }
  assert.equal(mode({ currentVersion: '0.5.0' }), 'blocked')
  for (const bad of [{ edition: 'personal' }, { installOrigin: 'https://elsewhere.example' }]) {
    assert.equal((await release(bad)).canDownloadInApp, false)
  }
  assert.ok(matchesDownloadedRelease(record, ready, origin))
  assert.equal(matchesDownloadedRelease(record, { ...ready, expectedSha256: '7'.repeat(64) }, origin), false)
  assert.equal(matchesDownloadedRelease(record, ready, 'https://other.example'), false)
})

test('menu and shell describe actual install mode, not a browser or an automatic replacement for unsigned builds', async () => {
  for (const installMode of ['automatic', 'manual', 'blocked']) {
    const state = { update: { ...await release(), installMode, signed: installMode === 'automatic' }, updateDownload: ready }
    const ui = computeUpdateUiModel(state)
    const menu = resolveUpdateMenuPresentation(state)
    assert.equal(ui.buttons.browserFallback.visible, false)
    if (installMode === 'automatic') {
      assert.match(menu.label, /重启并更新/)
      assert.equal(ui.installHint, '')
    } else if (installMode === 'manual') {
      assert.match(menu.label, /打开更新安装包/)
      assert.equal(ui.buttons.primary.text, '打开安装包')
      assert.match(ui.installHint, /未签名/)
    } else {
      assert.equal(menu.mode, 'open-settings')
      assert.equal(ui.buttons.primary.visible, false)
    }
  }
})

test('retry is bounded and coalesces network events, cancellation and profile switches fence late timers', () => {
  let calls = 0
  const jobs = []
  const flow = createUpdateRecovery(() => calls++, {
    schedule: (fn, delay) => { jobs.push({ fn, delay }); return jobs.length }, clear: () => {},
  })
  flow.failed('SHA256_MISMATCH')
  flow.failed('UPDATE_TRUST_FAILED')
  assert.equal(jobs.length, 0)
  flow.failed('NETWORK_ERROR')
  flow.failed('HTTP_ERROR')
  assert.equal(jobs.length, 1)
  flow.reconnect()
  jobs[0].fn()
  assert.equal(calls, 0)
  assert.equal(jobs[1].delay, 2000)
  jobs[1].fn()
  for (const expected of [120000, 600000, 1800000]) {
    flow.failed('STALL_TIMEOUT')
    assert.equal(jobs.at(-1).delay, expected)
    jobs.at(-1).fn()
  }
  flow.failed('HTTP_ERROR')
  assert.equal(calls, 4)
  assert.equal(jobs.length, 5)
  flow.reconnect()
  flow.pause(version)
  jobs.at(-1).fn()
  assert.equal(calls, 4)
  assert.equal(flow.allows(version), false)
  assert.equal(flow.allows('0.7.2'), true)
  flow.reset()
  assert.equal(flow.allows(version), true)
})

test('the next launch reads the installed version once, never relaunching a failed handoff', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'clarvy-receipt-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const receipt = installReceipt(dir)
  for (const current of ['0.7.0', '0.7.1', '0.7.2']) {
    await receipt.mark(version)
    assert.deepEqual(await installReceipt(dir).consume(current), { version, updated: current !== '0.7.0' })
    assert.equal(await receipt.consume(current), null)
  }
  await writeFile(join(dir, 'pending-update.json'), '{')
  assert.equal(await receipt.consume(version), null)
})
