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
  assert.doesNotMatch(code, /registerHooks|sealedTurnSlot|import\s*\(/)
})

// Native ESM in the runtime image (22.15+); the master and its Node 20 CI
// workers must neither install hooks nor import turn code. The virtual disk
// models the immutable mount and deliberately has no real backing path.
test('sealed turn loader links only verified bytes, reuses identities and removes hooks on failure', {
  skip: typeof nodeModule.registerHooks !== 'function' && 'requires the Node 22 container loader',
}, async () => {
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
    const { sealedTurnSource } = await import(pathToFileURL(file).href)
    const source = sealedTurnSource()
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
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
