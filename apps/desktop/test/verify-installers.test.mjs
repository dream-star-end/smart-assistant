import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { verifyInstallers } from '../scripts/verify-installers.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'clarvy-dist-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  async function put(name, content) {
    const file = join(root, name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  return { put, check: target => verifyInstallers(root, target, '0.5.3') }
}

test('mac: reject missing Intel, incorrect CPU, corrupt archive and extra old versions', async t => {
  const { put, check } = await fixture(t)
  const app = 'Clarvy.app/Contents/MacOS/Clarvy'
  const dmg = Buffer.alloc(512)
  dmg.write('koly')
  const arm = Buffer.from('cffaedfe0c000001', 'hex')
  async function pack(arch) {
    await put(`Clarvy-0.5.3-${arch}.zip`, Buffer.from('504b0304', 'hex'))
    await put(`Clarvy-0.5.3-${arch}.dmg`, dmg)
  }
  await pack('arm64')
  await put('mac-arm64/' + app, arm)
  await assert.rejects(check('mac'), /Missing candidate: .*x64/)
  await pack('x64')
  await put('mac/' + app, arm)
  await assert.rejects(check('mac'), /architecture/)
  await put('mac/' + app, Buffer.from('cffaedfe07000001', 'hex'))
  assert.equal((await check('mac')).length, 4)
  await put('Clarvy-0.5.3-x64.dmg', Buffer.alloc(512))
  await assert.rejects(check('mac'), /format/)
  await pack('x64')
  await put('Clarvy-0.5.2-x64.dmg', dmg)
  await assert.rejects(check('mac'), /Stale/)
})

test('win: require current installer, non-empty file and x64 payload, not just the NSIS name', async t => {
  const { put, check } = await fixture(t)
  const name = 'Clarvy-Setup-0.5.3-x64.exe'
  const app = 'win-unpacked/Clarvy.exe'
  await put(name, '')
  await assert.rejects(check('win'), /truncated/)
  await put(name, 'MZ')
  const pe = Buffer.alloc(128)
  pe.write('MZ')
  pe.writeUInt32LE(64, 0x3c)
  pe.write('PE', 64)
  await put(app, pe)
  await assert.rejects(check('win'), /architecture/)
  pe.writeUInt16LE(0x8664, 68)
  await put(app, pe)
  assert.deepEqual(await check('win'), [name])
})
