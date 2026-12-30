import { build } from 'esbuild'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import nodeModule from 'node:module'

const loader = new URL('../../packages/gateway/src/session/turnGeneration.ts', import.meta.url)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

test('selfhost daemons contain no slot resolver, native hooks or code-loading branch', async () => {
  const result = await build({
    entryPoints: [fileURLToPath(loader)],
    platform: 'node', target: 'node20', format: 'esm',
    bundle: true, write: false, define: { __OC_SELFHOST_DAEMON__: 'true' },
  })
  const code = result.outputFiles[0].text
  assert.match(code, /turn generations require the container gateway/)
  assert.doesNotMatch(code, /registerHooks|sealedTurnSlot|compileFunction|import\s*\(/)
})

// Native ESM in the runtime image (22.15+); the master and its Node 20 CI
// workers must neither install hooks nor import turn code. The virtual disk
// models the immutable mount and deliberately has no real backing path.
async function withLoader(run) {
  const dir = await mkdtemp(join(tmpdir(), 'turn-esm-'))
  try {
    const file = join(dir, 'loader.mjs')
    // Include the real execution-link verifier. Only the disk mount is a
    // fixture; the sealed slot itself must remain a native dynamic import.
    const result = await build({
      entryPoints: [fileURLToPath(loader)],
      bundle: true, write: false, format: 'esm', platform: 'node', target: 'node20',
      external: ['./sealedTurnSlot.js'],
    })
    const code = result.outputFiles[0].text
    assert.match(code, /sealedTurnSlot\.js/)
    assert.ok(code.includes('from "node:fs/promises"'))
    await writeFile(file, code.replace('from "node:fs/promises"', 'from "./mount.mjs"'))
    await writeFile(join(dir, 'mount.mjs'), [
      'export const disk = new Map()',
      'export const attrs = { uid: 0, mode: 0o444, isFile: () => true }',
      'export const lstat = async key => ({ ...attrs, size: disk.get(key).length })',
      'export const readFile = async key => { const value = disk.get(key); disk.delete(key); return value }',
    ].join('\n'))
    const { disk, attrs } = await import(pathToFileURL(join(dir, 'mount.mjs')).href)
    const { sealedTurnSource, TurnGenerations } = await import(pathToFileURL(file).href)
    await run({ source: sealedTurnSource(), TurnGenerations, disk, attrs, dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('sealed turn loader links only verified bytes, reuses identities and removes hooks on failure', {
  skip: typeof nodeModule.registerHooks !== 'function' && 'requires the Node 22 container loader',
}, () => withLoader(async ({ source, disk, attrs, dir }) => {
    const load = (code, digest = hash(code)) => {
      const path = '/run/oc/platform/turn-generations/' + digest + '.mjs'
      disk.set(path, Buffer.from(code))
      return source.load(digest)
    }
    const one = 'export const value = 1'
    const two = 'export const value = 2'
    await assert.rejects(source.load('../turn'), /invalid digest/)
    await assert.rejects(load(two, hash(one)), /invalid turn core/)
    attrs.uid = 1000
    await assert.rejects(load(one), /unsealed turn artifact/)
    attrs.uid = 0
    attrs.mode = 0o666
    await assert.rejects(load(one), /unsealed turn artifact/)
    attrs.mode = 0o444
    const first = await load(one)
    assert.equal(first.value, 1)
    assert.equal((await load(two)).value, 2)
    assert.equal(await load(one), first)
    await assert.rejects(load('throw new Error("reject generation")'), /reject generation/)
    assert.equal((await load("import { sep } from 'node:path'; export { sep }")).sep, sep)
    const host = '1'.repeat(64), target = '2'.repeat(64)
    const artifact = (abi, body) => Buffer.from(
      '// oc-turn-execution-v1 ' + abi + ' ' + hash(abi) + '\n// oc-codex-attempt-v1 ' +
      hash('consumer') + ' ' + hash(body) + ' ' + Buffer.from(body).toString('base64') +
      '\nthrow new Error("incompatible graph was evaluated")')
    const capsule = artifact(target, 'export const codexTurnProgram = {images() {return []}, complete() {return 42}}')
    disk.set('/opt/openclaude/packages/gateway/dist/turn-core.mjs', artifact(host, 'export {}'))
    disk.set('/run/oc/platform/turn-generations/' + hash(capsule) + '.mjs', capsule)
    const selected = await source.attemptModule(host, target, hash(capsule))
    assert.equal((await selected.load()).complete(), 42)
    assert.equal(await selected.load(), await selected.load())
    assert.equal(disk.size, 0)
    await assert.rejects(import(pathToFileURL(join(dir, 'sealedTurnSlot.js')).href), { code: 'ERR_MODULE_NOT_FOUND' })
}))

test('receipt churn reuses a sealed core without reusing permission or relaxing the 12 namespace cap',
  () => withLoader(async ({ source, TurnGenerations, disk }) => {
    const base = { release: 'rel-000000000000', image: 'sha256:' + hash('image'), boot: 'a'.repeat(12), abi: hash('boot') }
    const proof = hash('owner')
    const body = 'export const submit=()=>1,runOneTurnWithRetry=()=>1,_runOneTurn=()=>1,peekProjection={select(){},project(){}}'
    function artifact(n, content, port = proof) {
      const abi = hash(String(n))
      const program = Buffer.from('export const value=' + n)
      const header = '// oc-turn-execution-v1 ' + abi + ' ' + port + '\n' +
        '// oc-codex-attempt-v1 ' + hash('consumer') + ' ' + hash(program) + ' ' + program.toString('base64') + '\n' +
        '// oc-turn-port-v1 ' + abi + ' ' + hash('port' + n) + '\n'
      return { abi, bytes: Buffer.from(header + content) }
    }
    const corePath = id => '/run/oc/platform/turn-generations/' + id + '.mjs'
    const boot = Buffer.from('// oc-turn-execution-v1 ' + base.abi + ' ' + proof + '\nexport {}')
    let raw
    let candidate
    let changed = false
    const checked = {
      ...source, pointer: async () => raw,
      async canBridge(...args) {
        disk.set('/opt/openclaude/packages/gateway/dist/turn-core.mjs', boot)
        disk.set(corePath(args[2]), candidate)
        return source.canBridge(...args)
      },
      async prepareCore(id) {
        disk.set(corePath(id), changed ? Buffer.concat([candidate, Buffer.from('!')]) : candidate)
        const prepared = await source.prepareCore(id)
        // The CI host may lack native hooks. Test the authentic pre-link
        // decision there; the actual ESM path is exercised on Node 22.
        if (typeof nodeModule.registerHooks !== 'function') prepared.load = async () => fake
        return prepared
      },
      // The simulated read consumes the file; each independent verifier
      // gets its own view of the same immutable, pre-driver release.
      async scheduler(...args) {
        disk.set('/opt/openclaude/packages/gateway/dist/turn-core.mjs', boot)
        return source.scheduler(...args)
      },
      attemptModule: undefined,
    }
    const fake = { submit() {}, runOneTurnWithRetry() {}, _runOneTurn() {}, peekProjection: {select() {}, project() {}} }
    const lane = new TurnGenerations(base, checked, fake.peekProjection)
    async function publish(n, content = body, port = proof) {
      const { abi, bytes } = artifact(n, content, port)
      candidate = bytes
      const release = 'rel-' + String(n).padStart(12, '0')
      raw = JSON.stringify({ ...base, release, abi, sha256: hash(candidate), version: 1, imageReady: true, bundle: 'b'.repeat(12) })
      await lane.refresh()
      return lane.health()
    }
    assert.equal((await publish(1)).state, 'bridged')
    const first = await lane.run('a', async core => core)
    for (let i = 2; i <= 16; i++) {
      const current = await publish(i)
      assert.equal(current.active, 'rel-' + String(i).padStart(12, '0'))
      assert.equal(current.imports, 1)
      assert.equal(await lane.run('b', async core => core), first)
    }
    assert.equal((await publish(17, body, hash('wrong proof'))).state, 'incompatible')
    changed = true
    assert.equal((await publish(18)).state, 'rejected')
    changed = false
    assert.equal((await publish(19, '// oc-turn-port-v1 not-a-receipt\n' + body)).imports, 2)
    for (let i = 20; i < 30; i++) assert.equal((await publish(i, body + ';export const n=' + i)).imports, i - 17)
    assert.equal((await publish(30, body + ';throw Error()')).state, 'capacity')
    assert.equal((await publish(1)).state, 'bridged')
    assert.equal(await lane.run('a', async core => core), first)
    assert.equal(lane.health().imports, 12)
  }))

test('factory generations cross an image and boot change, drain independently and do not consume native slots', {
  skip: typeof nodeModule.registerHooks !== 'function' && 'requires the Node 22 container loader',
}, () => withLoader(async ({ source, TurnGenerations, disk }) => {
  const base = { release: 'rel-000000000000', image: 'sha256:' + hash('old'), boot: 'a'.repeat(12), abi: hash('abi') }
  const boot = Buffer.from('export const turnHostBindings=Object.freeze({owner:{tag: "resident"}})')
  disk.set('/opt/openclaude/packages/gateway/dist/turn-core.mjs', boot)
  let raw
  const lane = new TurnGenerations(base, {
    ...source, pointer: async () => raw,
    async scheduler(...args) {
      // The factory has already consumed this fixture's one-shot boot file.
      disk.set('/opt/openclaude/packages/gateway/dist/turn-core.mjs', boot)
      return source.scheduler(...args)
    },
  }, {})
  async function publish(n, key = 'owner', bad = false, patch = {}) {
    const factory = Buffer.from('const {tag}=require(' + JSON.stringify(key) + ');' +
      'module.exports={submit:()=>tag+' + n + ',runOneTurnWithRetry(){},_runOneTurn(){},peekProjection:{select(){},project(){}}}')
    // The native path is a negative control: it must never run across images.
    const code = Buffer.from('throw Error("foreign ESM")\n// oc-factory-v1 ' +
      hash(bad ? 'other' : factory) + ' ' + factory.toString('base64') + '\n')
    const sha256 = hash(code)
    disk.set('/run/oc/platform/turn-generations/' + sha256 + '.mjs', code)
    raw = JSON.stringify({ ...base, version: 1, imageReady: true, bundle: '3'.repeat(12), sha256,
      release: 'rel-' + String(n).padStart(12, '0'), image: 'sha256:' + hash('image-' + n), boot: 'f'.repeat(12), ...patch })
    await lane.refresh()
    return lane.health()
  }
  assert.equal((await publish(1)).state, 'portable')
  await lane.run('A', async old => {
    assert.equal(old.submit(), 'resident1')
    for (let i = 2; i <= 24; i++) {
      const health = await publish(i)
      assert.equal(health.imports, 0)
      assert.equal(health.liveFactories, 2)
      assert.equal(health.portableDigest, JSON.parse(raw).sha256)
      assert.equal(lane.serves(health.active), false)
      await lane.run('B', async next => assert.equal(next.submit(), 'resident' + i))
      await lane.run('A', async repeated => assert.equal(repeated, old))
    }
    await lane.run('C', async latest => {
      await publish(1)
      assert.equal(lane.pinned(), latest)
      await lane.run('D', async restored => assert.equal(restored, old))
    })
    assert.equal(lane.health().liveFactories, 1)
    assert.equal((await publish(25, 'missing')).state, 'incompatible')
    assert.equal((await publish(26, 'owner', true)).state, 'rejected')
    assert.equal((await publish(27, 'owner', false, { imageReady: false })).state, 'incompatible')
    assert.equal(lane.pinned(), old)
  })
  assert.equal(lane.health().imports, 0)
  assert.equal(lane.health().liveFactories, undefined)
  assert.equal(lane.health().pinnedSessions, 0)
  assert.equal(lane.health().oldCalls, 0)
}))
