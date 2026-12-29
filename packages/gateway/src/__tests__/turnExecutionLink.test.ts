import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import esbuild from 'esbuild'
import { peekProjection } from '../assistant/peekProjection.js'
import { TurnGenerations, type TurnCore, type TurnSource } from '../session/turnGeneration.js'
import { executionLinkVerifier } from '../session/turnExecutionLink.js'

const base = { release: 'rel-111111111111', abi: '1'.repeat(64), image: 'sha256:' + '4'.repeat(64), boot: 'a'.repeat(12) }
const target = '2'.repeat(64)
const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const artifact = (abi: string, port = '3'.repeat(64)) => Buffer.from('// oc-turn-execution-v1 ' + abi + ' ' + port + '\nexport {}')
const core: TurnCore = {
  peekProjection, submit: async () => {}, runOneTurnWithRetry: async () => {}, _runOneTurn: async () => {},
}

function fixture(candidate = artifact(target), boot = artifact(base.abi)) {
  const receipt = { ...base, version: 1, imageReady: true, bundle: 'c'.repeat(12),
    release: 'rel-222222222222', abi: target, sha256: digestOf(candidate) }
  let raw = JSON.stringify(receipt)
  let imports = 0
  const source: TurnSource = {
    pointer: async () => raw,
    canBridge: executionLinkVerifier(async (file, limit) => {
      assert.equal(limit, 2 * 1024 * 1024)
      if (file === '/opt/openclaude/packages/gateway/dist/turn-core.mjs') return boot
      assert.equal(file, '/run/oc/platform/turn-generations/' + receipt.sha256 + '.mjs')
      return candidate
    }),
    load: async () => { imports++; return core },
  }
  // The boot projection stays on the old side of the seam.
  const Lane: new (host: typeof base, source: TurnSource, projection: typeof peekProjection) => TurnGenerations = TurnGenerations
  const lane = new Lane(base, source, peekProjection)
  return { source, lane, set: (patch: object) => { raw = JSON.stringify({ ...receipt, ...patch }) },
    receipt, imports: () => imports }
}

test('incompatible host, matching execution ports: continuous overlap, one writer and no stale verification', async () => {
  const { lane, receipt, set, imports } = fixture()
  const completed: string[] = []
  let finishA!: () => void
  let finishB!: () => void
  const first = lane.run('A', async generation => {
    assert.equal(generation, undefined)
    await new Promise<void>(resolve => { finishA = resolve })
    assert.equal(lane.pinned(), undefined)
    completed.push('old')
  })
  await Promise.all([lane.refresh(), lane.refresh()])
  assert.equal(imports(), 1)
  assert.equal(lane.health().state, 'bridged')
  assert.equal(lane.health().active, receipt.release)
  assert.equal(lane.serves(receipt.release), false)
  assert.equal(lane.health().oldCalls, 1)
  await lane.run('A', async pinned => { assert.equal(pinned, undefined) })
  const second = lane.run('B', async execution => {
    assert.equal(execution, core)
    await new Promise<void>(resolve => { finishB = resolve })
    assert.equal(lane.pinned(), core)
    completed.push('new')
  })
  finishA()
  await first
  await lane.run('A', async execution => { assert.equal(execution, core) })
  set({ disabled: true })
  await lane.refresh()
  await lane.run('C', async execution => { assert.equal(execution, undefined) })
  await lane.run('B', async execution => { assert.equal(execution, core) })
  finishB()
  await second
  assert.deepEqual(completed, ['old', 'new'])
  assert.equal(lane.health().pinnedSessions, 0)
})

test('both full ABIs, both ports, same image and boot, pinned receipt and candidate bytes are mandatory', async () => {
  const legacy = Buffer.from('export {}')
  for (const pair of [
    [artifact(target, 'b'.repeat(64))], [artifact(base.abi)], [artifact(target), artifact(target)],
    [legacy], [artifact(target), legacy], [artifact(target), Buffer.concat([legacy, artifact(base.abi)])],
  ]) {
    const { lane, imports } = fixture(...pair)
    await lane.refresh()
    assert.equal(lane.health().state, 'incompatible')
    assert.equal(imports(), 0)
  }
  const { lane, receipt, set, imports, source } = fixture()
  for (const patch of [
    { image: 'sha256:' + '9'.repeat(64) }, { boot: 'd'.repeat(12) }, { imageReady: false },
    { bundle: '../other' }, { release: base.release }, { abi: null }, { abi: ['2'.repeat(64)] },
  ]) {
    set(patch)
    await lane.refresh()
    assert.equal(lane.health().active, base.release)
  }
  const tampered = executionLinkVerifier(async path => path.endsWith('turn-core.mjs')
    ? artifact(base.abi) : Buffer.concat([artifact(target), Buffer.from('changed')]))
  assert.equal(await tampered(base.abi, target, receipt.sha256), false)
  assert.equal(await tampered(base.abi, target, '../outside'), false)
  delete source.canBridge
  set({})
  await lane.refresh()
  assert.equal(lane.health().state, 'incompatible')
  assert.equal(imports(), 0)
})

test('independent resident service releases do not stall the pinned execution port', async () => {
  const signature = '5'.repeat(64)
  const capsule = (abi: string, owner = abi, port = signature) => Buffer.from(
    '// oc-turn-execution-v1 ' + abi + ' ' + abi + '\n// oc-codex-attempt-v1 ' +
    signature + ' ' + signature + ' Zg==\n// oc-turn-port-v1 ' + owner + ' ' + port + '\nexport {}')
  const prior = capsule(base.abi)
  const { lane, receipt, set, imports } = fixture(capsule(target), prior)
  const calls: string[] = []
  await lane.run('old', async () => {
    await lane.refresh()
    assert.equal(lane.health().state, 'bridged')
    assert.equal(lane.serves(receipt.release), false, 'not a full host upgrade')
    await lane.run('old', async candidate => assert.equal(candidate, undefined))
    await lane.run('new', async candidate => {
      assert.equal(candidate, core)
      calls.push('sent')
      set({ disabled: true })
      await lane.refresh()
      assert.equal(lane.pinned(), candidate)
      calls.push('terminal')
    })
    assert.equal(lane.pinned(), undefined)
  })
  assert.equal(imports(), 1)
  assert.deepEqual(calls, ['sent', 'terminal'])
  assert.equal(lane.health().pinnedSessions, 0)
  for (const [candidate, boot] of [
    [capsule(target, base.abi), prior], [capsule(target), capsule(base.abi, target)],
    [capsule(target, target, '9'.repeat(64)), prior], [artifact(target), prior],
    [capsule(target), artifact(base.abi)], [Buffer.concat([artifact(target), capsule(target)]), prior],
  ]) {
    const blocked = fixture(candidate, boot)
    await blocked.lane.refresh()
    assert.equal(blocked.lane.health().state, 'incompatible')
    assert.equal(blocked.imports(), 0)
  }
})

test('withdrawal during compatibility verification or module loading never selects stale code', async () => {
  for (const step of ['proof', 'load']) {
    const { lane, imports, set, source } = fixture()
    const verify = source.canBridge!
    const load = source.load
    source.canBridge = async (...args) => {
      const ok = await verify(...args)
      if (step === 'proof') set({ disabled: true })
      return ok
    }
    source.load = async digest => {
      const result = await load(digest)
      set({ disabled: true })
      return result
    }
    await lane.refresh()
    assert.equal(lane.health().active, base.release)
    assert.equal(imports(), step === 'proof' ? 0 : 1)
  }
})

test('static docs, SKILL.md and pure prompt copy do not break execution bridge fingerprint', async t => {
  const linkModUrl = new URL('../../../cli/scripts/turn-execution-link.mjs', import.meta.url).href
  const { executionLink } = (await import(linkModUrl)) as {
    executionLink: (args: {
      root: string
      esbuild: typeof esbuild
      allowed: Set<string>
      residentHash: Buffer
    }) => Promise<{
      add: (path: string, bytes: Buffer, digest: Buffer) => void
      header: (abi: string) => string
    }>
  }
  const root = mkdtempSync(join(tmpdir(), 'turn-link-docs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dist = join(root, 'packages/gateway/dist')
  mkdirSync(join(dist, 'skills/demo'), { recursive: true })
  mkdirSync(join(dist, 'engine'), { recursive: true })
  const files = {
    'packages/gateway/dist/sessionManager.js': 'import { promptText } from "./promptSlots.js"; export const run = () => promptText\n',
    'packages/gateway/dist/turnDispatch.js': 'export const dispatch = () => 1\n',
    'packages/gateway/dist/promptSlots.js': 'export const promptText = "v1"\n',
    'packages/gateway/dist/skills/demo/SKILL.md': '# Skill v1\n',
    'packages/gateway/dist/README.md': '# Docs v1\n',
  }
  const buildHeader = async (overrides: Record<string, string> = {}) => {
    const merged = { ...files, ...overrides }
    for (const [rel, body] of Object.entries(merged)) {
      writeFileSync(join(root, rel), body)
    }
    const link = await executionLink({
      root, esbuild, allowed: new Set(), residentHash: Buffer.from('resident'),
    })
    for (const [rel, body] of Object.entries(merged).sort()) {
      const bytes = Buffer.from(body)
      link.add(join(root, rel), bytes, createHash('sha256').update(bytes).digest())
    }
    return link.header('1'.repeat(64))
  }
  const baseline = await buildHeader()
  assert.match(baseline, /oc-turn-execution-v1/)
  assert.equal(
    await buildHeader({
      'packages/gateway/dist/promptSlots.js': 'export const promptText = "v2 edited copy"\n',
      'packages/gateway/dist/skills/demo/SKILL.md': '# Skill v2 updated\n',
      'packages/gateway/dist/README.md': '# Docs v2 updated\n',
    }),
    baseline,
  )
  assert.notEqual(
    await buildHeader({ 'packages/gateway/dist/turnDispatch.js': 'export const dispatch = () => 2\n' }),
    baseline,
  )
})
