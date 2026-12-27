import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { peekProjection } from '../assistant/peekProjection.js'
import { codexTurnProgram } from '../engine/codexTurnProgram.js'
import { codexPortVerifier } from '../session/turnCodexPort.js'
import { TurnGenerations } from '../session/turnGeneration.js'

const host = { abi: '1'.repeat(64), image: 'sha256:' + 'c'.repeat(64), release: 'rel-111111111111', boot: '2'.repeat(12) }
const abi = 'a'.repeat(64)
const port = 'b'.repeat(64)
const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
function build(id: string, js: string, consumer = port, proof = hash(js)) {
  return Buffer.from('// oc-turn-execution-v1 ' + id + ' ' + hash(id) + '\n' +
    '// oc-codex-attempt-v1 ' + consumer + ' ' + proof + ' ' + Buffer.from(js).toString('base64') +
    '\nthrow new Error("must never load the incompatible core")')
}

const boot = build(host.abi, 'boot')
const update = build(abi, 'candidate')
function fixture(bundle = update, local = boot) {
  const receipt = { ...host, abi, sha256: hash(bundle), version: 1, release: 'rel-222222222222',
    imageReady: true, bundle: '5'.repeat(12) }
  let raw = JSON.stringify(receipt)
  const linked: string[] = []
  let coreLoads = 0
  let onLoad = () => {}
  const lane = new TurnGenerations(host, {
    pointer: async () => raw,
    async load() { coreLoads++; throw Error('incompatible') },
    async canBridge() { return false },
    attemptModule: codexPortVerifier(async file => file.endsWith('/turn-core.mjs') ? local : bundle,
      async (path, bytes) => {
        linked.push(path)
        assert.equal(bytes.toString(), 'candidate')
        onLoad()
        return { codexTurnProgram }
      }),
  }, peekProjection)
  return {
    lane, receipt, linked, coreLoads: () => coreLoads,
    patch: (change: object) => { raw = JSON.stringify({ ...receipt, ...change }) },
    loading: (run: () => void) => { onLoad = run },
  }
}

test('incompatible execution graph: only new independent Codex attempts cross the port; no full readiness', async () => {
  for (const boot of [host.boot, '9'.repeat(12)]) {
    const f = fixture()
    const { lane, receipt } = f
    f.patch({ boot })
    await lane.run('old', async () => {
      await lane.refresh()
      assert.equal(lane.health().state, 'program')
      assert.equal(lane.health().oldCalls, 1)
      assert.equal(lane.health().active, host.release)
      assert.equal(lane.health().codexProgram, receipt.release)
      assert.equal(lane.serves(receipt.release), false)
      assert.equal(lane.pinnedProgram(), undefined)
      await lane.run('old', async () => assert.equal(lane.pinnedProgram(), undefined))
      await lane.run('new', async core => {
        assert.equal(core, undefined)
        assert.equal(lane.peekProjection(), peekProjection)
        assert.equal(lane.pinnedProgram(), codexTurnProgram)
        f.patch({ disabled: true })
        await lane.refresh()
        assert.equal(lane.health().oldCalls, 1)
        assert.equal(lane.pinnedProgram(), codexTurnProgram)
        await lane.run('new', async () => assert.equal(lane.pinnedProgram(), codexTurnProgram))
        await lane.run('third', async () => assert.equal(lane.pinnedProgram(), undefined))
      })
    })
    assert.equal(lane.health().pinnedSessions, 0)
    assert.equal(f.coreLoads(), 0)
    assert.deepEqual(f.linked, ['/run/oc/platform/turn-generations/' + hash('candidate') + '.codex.mjs'])
  }
})

test('port requires an independently sealed boot proof, exact consumer, portable bytes and preheated receipt', async () => {
  for (const f of [
    fixture(update, Buffer.from('legacy')), fixture(Buffer.from('legacy')),
    fixture(build(abi, 'boot')), fixture(build(abi, 'candidate', '9'.repeat(64))),
    fixture(build(abi, 'candidate', port, hash('other'))), fixture(build(host.abi, 'candidate')),
    fixture(build(abi, 'import "node:fs"')), fixture(build(abi, 'process.env')),
    fixture(build(abi, 'x'.repeat(17 * 1024))),
  ]) {
    await f.lane.refresh()
    assert.equal(f.lane.health().state, 'incompatible')
    assert.equal(f.linked.length + f.coreLoads(), 0)
  }
  for (const patch of [{ boot: 'bad' }, { image: 'sha256:' + 'd'.repeat(64) }, { imageReady: false },
    { bundle: 'bad' }, { sha256: hash('bad') }, { release: host.release }]) {
    const f = fixture()
    f.patch(patch)
    await f.lane.refresh()
    assert.equal(f.lane.health().codexProgram, undefined)
    assert.equal(f.linked.length + f.coreLoads(), 0)
  }
})

test('a pointer change during the isolated program link cancels admission without falling through to the full core', async () => {
  const f = fixture()
  f.loading(() => f.patch({ disabled: true }))
  await f.lane.refresh()
  assert.equal(f.lane.health().state, 'boot')
  assert.equal(f.lane.health().codexProgram, undefined)
  assert.equal(f.linked.length, 1)
  assert.equal(f.coreLoads(), 0)
})
