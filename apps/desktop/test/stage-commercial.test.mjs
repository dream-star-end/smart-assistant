import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseEnv } from 'node:util'
import { releaseVerification, stageCommercial, verifyCommercial } from '../scripts/stage-commercial.mjs'

async function fixture(t) {
  const artifacts = await mkdtemp(join(tmpdir(), 'desktop-commercial-'))
  t.after(() => rm(artifacts, { recursive: true, force: true }))
  for (const os of ['win', 'mac']) {
    const dir = join(artifacts, os)
    await mkdir(dir)
    const names = os === 'win' ? ['Clarvy-Setup-0.7.0-x64.exe'] : ['Clarvy-0.7.0-arm64.dmg', 'Clarvy-0.7.0-x64.dmg']
    for (const name of names) await writeFile(join(dir, name), name)
    await writeFile(join(dir, os === 'win' ? 'SHA256SUMS.txt' : 'SHA256SUMS-mac.txt'),
      `${names.map(name => `${createHash('sha256').update(name).digest('hex')}  ${name}`).join('\r\n')}\r\n`)
  }
  return { artifacts, destination: join(artifacts, 'out'), tag: 'desktop-v0.7.0', version: '0.7.0' }
}

test('commercial promotion prepares one immutable set of direct URLs, hashes and a first-party fallback', async t => {
  const options = await fixture(t)
  await stageCommercial(options)
  const env = parseEnv(await readFile(join(options.destination, 'desktop-release.env'), 'utf8'))
  const base = 'https://claudeai.chat/desktop-downloads/0.7.0/'
  const dir = join(options.destination, 'desktop-downloads', '0.7.0')
  const index = await readFile(join(dir, 'index.html'), 'utf8')
  assert.doesNotMatch(index, /github/i)
  assert.match(index, /未签名内测版/)
  assert.equal(env.OC_DESKTOP_WIN_SIGNED, '0')
  assert.equal(env.OC_DESKTOP_MAC_SIGNED, '0')
  assert.equal((await readdir(dir)).length, 4)
  for (const [key, name] of [['WIN', 'Clarvy-Setup-0.7.0-x64.exe'], ['MAC_ARM64', 'Clarvy-0.7.0-arm64.dmg'], ['MAC_X64', 'Clarvy-0.7.0-x64.dmg']]) {
    const prefix = `OC_DESKTOP_${key}`
    const value = await readFile(join(dir, name))
    assert.equal(env[prefix + (key === 'WIN' ? '_DOWNLOAD_URL' : '_URL')], base + name)
    assert.equal(env[`${prefix}_SHA256`], createHash('sha256').update(value).digest('hex'))
    assert.equal(env[`${prefix}_SIZE`], String(value.length))
    assert.ok(index.includes(`href="./${name}"`))
    if (key === 'WIN') assert.equal(env.OC_DESKTOP_WIN_SHA512, createHash('sha512').update(value).digest('base64'))
  }
  await assert.rejects(stageCommercial(options))
  assert.equal(await readFile(join(dir, 'index.html'), 'utf8'), index)
})

test('no partial promotion for a personal tag, version mismatch or broken last file', async t => {
  const options = await fixture(t)
  for (const tag of ['desktop-v0.7.0-personal-7cd23bab701178e0', 'desktop-v0.8.0']) {
    await assert.rejects(stageCommercial({ ...options, tag }), /commercial/)
  }
  await writeFile(join(options.artifacts, 'mac', 'Clarvy-0.7.0-x64.dmg'), 'wrong')
  await assert.rejects(stageCommercial(options), /Invalid installer/)
  assert.deepEqual((await readdir(options.artifacts)).sort(), ['mac', 'win'])
})

test('promotion checks actual direct attachment bytes and rejects redirects, HTML and hash mismatches', async t => {
  const options = await fixture(t)
  await stageCommercial(options)
  const headers = { 'content-disposition': 'attachment' }
  const seen = []
  await verifyCommercial(options.destination, async (url, init) => {
    assert.equal(init.redirect, 'error')
    assert.equal(new URL(url).origin, 'https://claudeai.chat')
    const file = new URL(url).pathname.split('/').at(-1)
    seen.push(file)
    return new Response(file, { headers })
  })
  assert.equal(seen.length, 3)
  for (const response of [new Response(null, { status: 302 }), new Response('<html>'),
    new Response('Clarvy-Setup-0.6.0-x64.exe', { headers })]) {
    await assert.rejects(verifyCommercial(options.destination, async () => response),
      /direct attachment|verification failed/)
  }
})

test('requiring signatures fails closed on missing, mixed or stale native verification receipts', async t => {
  const options = await fixture(t)
  const sha = name => createHash('sha256').update(name).digest('hex')
  const receipts = {
    WIN: sha('Clarvy-Setup-0.7.0-x64.exe'),
    MAC_ARM64: sha('Clarvy-0.7.0-arm64.dmg'),
    MAC_X64: sha('Clarvy-0.7.0-x64.dmg'),
  }
  assert.equal(releaseVerification('unsigned'), null)
  assert.throws(() => releaseVerification('unsigned', receipts))
  assert.throws(() => releaseVerification('signed'))
  assert.throws(() => releaseVerification('signed', { ...receipts, WIN: '' }))
  assert.throws(() => releaseVerification('enabled', receipts))
  await assert.rejects(stageCommercial({ ...options, verified: true }), /evidence mismatch/)
  const stale = releaseVerification('signed', { ...receipts, MAC_X64: receipts.MAC_ARM64 })
  await assert.rejects(stageCommercial({ ...options, verified: stale }), /evidence mismatch/)
  assert.deepEqual((await readdir(options.artifacts)).sort(), ['mac', 'win'])
  await stageCommercial({ ...options, verified: releaseVerification('signed', receipts) })
  const env = parseEnv(await readFile(join(options.destination, 'desktop-release.env'), 'utf8'))
  assert.equal(env.OC_DESKTOP_WIN_SIGNED, '1')
  assert.equal(env.OC_DESKTOP_MAC_SIGNED, '1')
  assert.doesNotMatch(await readFile(join(options.destination, 'desktop-downloads', '0.7.0', 'index.html'), 'utf8'), /未签名/)
})
