import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { compileFunction } from 'node:vm'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import * as esbuild from 'esbuild'
import { buildTurnGeneration, checkTurnImports } from '../../packages/cli/scripts/build-turn-generation.mjs'
import { turnFactory } from '../../packages/cli/scripts/turn-factory.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../../', import.meta.url))

function unpackFactory(code) {
  const parts = /\n\/\/ oc-factory-v1 ([a-f0-9]{64}) ([A-Za-z0-9+/]+=*)\n$/.exec(code)
  assert.ok(parts)
  const bytes = Buffer.from(parts[2], 'base64')
  assert.equal(createHash('sha256').update(bytes).digest('hex'), parts[1])
  return compileFunction(bytes.toString(), ['module', 'exports', 'require'])
}

test('factory and native entry agree, including lazy dependencies and live host bindings', async () => {
  const build = await esbuild.build({
    stdin: { contents: [
      'import __ocBoot0 from "node:path";',
      'import { readFile } from "node:fs";',
      'export const submit = async () => [__ocBoot0.sep, readFile, (await import("node:util")).default.format];',
    ].join('\n') },
    bundle: true, format: 'esm', platform: 'node', write: false, metafile: true,
  })
  const bytes = await turnFactory(esbuild, build, '// test-header\n')
  const native = await import('data:text/javascript;base64,' + bytes.toString('base64'))
  const bindings = native.turnHostBindings
  assert.ok(Object.isFrozen(bindings))
  assert.deepEqual(Object.keys(bindings), ['node:fs', 'node:path', 'node:util'])
  assert.equal(bindings['node:fs'], await import('node:fs'))
  const factory = unpackFactory(bytes.toString())
  function activate(lookup) {
    const mod = { exports: {} }
    factory(mod, mod.exports, lookup)
    return mod.exports
  }
  assert.throws(() => activate(k => k === 'node:util' ? undefined : bindings[k]), /Unbound/)
  const core = activate(k => bindings[k])
  assert.deepEqual(await core.submit(), await native.submit())
  const fs = { readFile: null }
  const other = activate(k => k === 'node:fs' ? fs : bindings[k])
  fs.readFile = function updated() {}
  assert.equal((await other.submit())[1], fs.readFile)
  assert.deepEqual(await core.submit(), await native.submit())
  await assert.rejects(turnFactory(esbuild, build, ' '.repeat(2 * 1024 * 1024)), /exceeds/)
})

test('resident consumers cannot call a generation helper outside the dispatch points', () => {
  const edge = (from, to) => checkTurnImports(repo, {
    ['packages/gateway/dist/' + from + '.js']: { imports: [{ path: to }] },
  })
  edge('sessionManager', './sessionSubmit.js')
  edge('session/turnUnits/a', './detail/b.js')
  assert.throws(() => edge('engine/codexAdapter', '../session/turnUnits/detail/b.js'), /Unpinned/)
  edge('engine/turnStreamOwner', '../ccbMessageParser.js')
  edge('engine/codexTurnExecution', './codexTurnProgram.js')
  assert.throws(() => edge('engine/codexAppServerRunner', './codexTurnProgram.js'), /Unpinned/)
  assert.throws(() => edge('engine/codexAdapter', './codexTurnProgram'), /Unpinned/)
  assert.throws(() => edge('engine/codexAdapter', '../ccbMessageParser.js'), /Unpinned/)
  assert.throws(() => edge('engine/ccbAdapter', '../ccbMessageParser'), /Unpinned/)
  edge('session/turnGeneration', '../assistant/peekProjection.js')
  edge('session/submitContextPrep', '../inbound/appDevelopmentMode.js')
  assert.throws(() => edge('inbound/finalizeInbound', './appDevelopmentMode.js'), /Unpinned/)
  assert.throws(() => edge('routes/assistant', '../assistant/peekProjection'), /Unpinned/)
  assert.throws(() => edge('sessionManager', './session/submitLifecycle.js'), /Unpinned/)
})

test('hot edits change the artifact; session creation, admission and error identity remain ABI inputs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'oc-turn-abi-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dist = join(root, 'packages/gateway/dist')
  for (const dir of ['inbound', 'session', 'assistant', 'contracts', 'routes', 'engine']) mkdirSync(join(dist, dir), { recursive: true })
  const put = (name, body) => writeFileSync(join(dist, name + '.js'), body)
  const resident = n => `
    export const getOrCreate = () => ${n}, _getOrCreateExclusive = getOrCreate,
      finishIdleUnderLock = getOrCreate, recordExternalTurn = getOrCreate,
      beginExternalTurn = getOrCreate, _resumeIdFor = getOrCreate, _resolveDurableResumeId = getOrCreate;
    export { submit } from './session/submitContextPrep.js';`
  put('sessionSubmit', resident(1))
  put('ccbMessageParser', 'export class CcbMessageParser { parse() { return 1 } }')
  put('engine/turnStreamOwner', 'export const withTurnStream = () => 1')
  put('engine/codexTurnProgram', 'export const codexTurnProgram = { complete: () => 1 }')
  put('engine/codexTurnExecution', 'export const nativeHost = 1')
  put('turnStreamAccounting', 'export const bindTurnAccounting = () => 1')
  put('session/turnExecutorEntry', `
    import { CcbMessageParser } from '../ccbMessageParser.js'
    import { codexTurnProgram } from '../engine/codexTurnProgram.js'
    import { withTurnStream } from '../engine/turnStreamOwner.js'
    import { _runOneTurn as run } from '../sessionTurnRunner.js'
    export function _runOneTurn(owner) { return withTurnStream(owner, CcbMessageParser, run, codexTurnProgram) }
  `)
  put('sessionManager', 'export { submit } from "./sessionSubmit.js"')
  put('turnDispatch', 'import "./engine/codexTurnExecution.js"; export const dispatch = 1')
  put('routes/workspaceApi', 'export const list = () => 1')
  const port = result => {
    const match = /^\/\/ oc-turn-execution-v1 ([a-f0-9]{64}) ([a-f0-9]{64})\n/.exec(result.code)
    assert.ok(match)
    assert.equal(match[1], result.abi.trim())
    return match[2]
  }
  put('sessionTurnRunner', `
    export const runOneTurnWithRetry = () => 1, _runOneTurn = runOneTurnWithRetry,
      isNativeEngineTransientContinuationSafe = () => true, LogicalTurnInterruptError = Error;
  `)
  const helpers = ['turnEvents', 'turnTerminal', 'turnFinalizer', 'turnCompletedPersist',
    'turnRetryLoop', 'runnerFailure', 'submitLifecycle', 'recallTrace']
  for (const name of helpers) put('session/' + name, 'export const ' + name + ' = () => 1')
  put('session/submitContextPrep', helpers.map(x => `import { ${x} } from './${x}.js';`).join('\n') +
    `import { prompt } from '../inbound/appDevelopmentMode.js';
    export const submit = () => [${helpers.join(',')}, prompt()];`)
  put('inbound/appDevelopmentMode', `import { skill } from './buildModeSkills.js';
    import { context } from './buildModeContext.js'; export const prompt = () => skill() + context();`)
  put('inbound/buildModeContext', 'export const context = () => "cwd"')
  put('inbound/buildModeSkills', 'export const skill = () => "app"')
  put('assistant/peekProjection', 'export { peekProjection } from "../contracts/peekProjection.js"')
  put('contracts/peekProjection', 'export const peekProjection = { select: () => 1, project: () => 1 }')
  put('inbound/buildModeAdmission', 'export const admit = () => false')
  put('session/turnIdleTimeoutError', 'export class TurnIdleTimeoutError extends Error {}')
  const walk = dir => readdirSync(dir, { withFileTypes: true })
    .flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])
  async function compile() {
    const file = await buildTurnGeneration({ root, esbuild, walk })
    return { abi: readFileSync(join(dist, 'turn-core.abi'), 'utf8'), code: readFileSync(file, 'utf8') }
  }
  let old = await compile()
  assert.throws(() => unpackFactory(old.code)({ exports: {} }, {}, () => undefined),
    /Unbound turn dependency: file:\/\/\/opt\/openclaude\/packages\/gateway\/dist\/engine\/turnStreamOwner.js/)
  assert.deepEqual(await compile(), old)
  const attempt = result => result.code.split('\n')[1].match(/^\/\/ oc-codex-attempt-v1 ([a-f0-9]{64}) ([a-f0-9]{64}) /)
  assert.ok(attempt(old))
  put('engine/codexTurnProgram', "import 'node:fs'; export const codexTurnProgram = { complete: () => 1 }")
  assert.equal(attempt(await compile()), null, 'a port with dependencies cannot travel alone')
  put('engine/codexTurnProgram', 'export const codexTurnProgram = { complete: () => 1 }')
  for (const [name, body] of [
    ['inbound/buildModeSkills', 'export const skill = () => "website"'],
    ['contracts/peekProjection', 'export const peekProjection = { select: () => 2, project: () => 1 }'],
    ['ccbMessageParser', 'export class CcbMessageParser { parse() { return 2 } }'],
    ['engine/codexTurnProgram', 'export const codexTurnProgram = { complete: () => 2 }'],
    ['session/submitLifecycle', 'export const submitLifecycle = () => 2'],
    ['session/recallTrace', 'export const recallTrace = () => 2'],
  ]) {
    put(name, body)
    const next = await compile()
    assert.equal(next.abi, old.abi, name)
    assert.equal(port(next), port(old), name)
    assert.notEqual(next.code, old.code, name)
    assert.equal(attempt(next)[1], attempt(old)[1])
    assert.equal(attempt(next)[2] !== attempt(old)[2], name === 'engine/codexTurnProgram')
    old = next
  }
  // B introduces an executable helper that does not exist anywhere in A.
  // A boot URL for this dependency would strand all new submits until drain.
  mkdirSync(join(dist, 'session/turnUnits'))
  put('session/turnUnits/detail', 'export const detail = () => "new-private-implementation"')
  put('session/recallTrace', 'export { detail as recallTrace } from "./turnUnits/detail.js"')
  const expanded = await compile()
  assert.equal(expanded.abi, old.abi)
  assert.equal(port(expanded), port(old))
  assert.match(expanded.code, /new-private-implementation/)
  assert.doesNotMatch(expanded.code, /file:\/\/\/opt\/openclaude\/.*turnUnits/)
  old = expanded
  put('routes/workspaceApi', 'export const list = () => 2')
  const disjoint = await compile()
  assert.notEqual(disjoint.abi, old.abi)
  assert.equal(port(disjoint), port(old))
  old = disjoint
  const execution = result => {
    const proof = result.code.match(/^\/\/ oc-turn-port-v1 ([a-f0-9]{64}) ([a-f0-9]{64})$/m)
    assert.ok(proof)
    assert.equal(proof[1], result.abi.trim())
    return proof[2]
  }
  put('assistant/clusterRuntime', 'export const launch = () => 1')
  const service = await compile()
  assert.notEqual(service.abi, old.abi)
  assert.notEqual(port(service), port(old))
  assert.equal(execution(service), execution(old))
  old = service
  // An ordinarily independent module cannot escape the proof once the
  // session host reaches it, including through a dynamic literal import.
  for (const [name, body] of [
    ['turnDispatch', 'import "./engine/codexTurnExecution.js"; export const dispatch = () => import("./assistant/clusterRuntime.js")'],
    ['assistant/clusterRuntime', 'export const launch = () => 2'],
    ['turnDispatch', 'import "./engine/codexTurnExecution.js"; export const dispatch = () => import("./routes/workspaceApi.js")'],
    ['routes/workspaceApi', 'export const list = () => 3'],
    ['sessionSubmit', resident(2)],
    ['engine/turnStreamOwner', 'export const withTurnStream = () => 2'],
    ['engine/codexTurnExecution', 'export const nativeHost = 2'],
    ['turnStreamAccounting', 'export const bindTurnAccounting = () => 2'],
    ['inbound/buildModeAdmission', 'export const admit = () => true'],
    ['session/turnIdleTimeoutError', 'export class TurnIdleTimeoutError extends TypeError {}'],
  ]) {
    put(name, body)
    const next = await compile()
    assert.notEqual(next.abi, old.abi, name)
    assert.notEqual(port(next), port(old), name)
    assert.notEqual(execution(next), execution(old), name)
    assert.equal(attempt(next)[1] !== attempt(old)[1],
      ['engine/codexTurnExecution', 'engine/turnStreamOwner'].includes(name))
    old = next
  }
  for (const [body, reason] of [
    ['v => import(v)', /not a string literal/],
    ['() => import.meta.url', /import.meta/],
    ['v => require.resolve(v)', /Unlinked turn require/],
  ]) {
    put('session/recallTrace', 'import "./turnUnits/detail.js"; export const recallTrace = ' + body)
    await assert.rejects(compile(), reason)
  }
})
const deploy = readFileSync(join(repo, 'scripts/deploy-v5-selfhost.sh'), 'utf8')
const build = deploy.match(/^build_platform_bundle\(\) \{[\s\S]*?^\}/m)?.[0]
assert.ok(build)

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'oc-seed-launch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sealed = join(root, 'sealed release')
  const platform = 'packages/commercial/agent-sandbox/platform-runtime'
  const source = join(root, 'platform')
  const cli = join(sealed, platform, 'entrypoint/validatePlatformSeedCli.ts')
  cpSync(join(repo, platform, 'entrypoint'), join(sealed, platform, 'entrypoint'), { recursive: true })
  cpSync(join(repo, platform, 'seed'), join(source, 'seed'), { recursive: true })
  mkdirSync(join(source, 'prompts'))
  symlinkSync(join(repo, 'node_modules'), join(sealed, 'node_modules'), 'dir')
  writeFileSync(join(sealed, 'package.json'), '{"type":"module"}')
  const marker = join(root, 'finalized')
  function run() {
    const script = [
      build, 'log() { :; }', 'die() { echo "$*" >&2; exit 73; }',
      'npx() { echo "unexpected workspace npx" >&2; return 97; }',
      'node() { [[ "$PWD" == "$BUILT_MASTER_RELEASE" && "$TSX_DISABLE_CACHE" == 1 ]] || return 98; command node "$@"; }',
      'oc_hotcfg_finalize_bundle() { touch "$MARKER"; echo 0123456789ab; }',
      'build_platform_bundle fake',
    ].join('\n')
    return spawnSync('bash', ['-eu', '-o', 'pipefail', '-c', script], {
      cwd: root, encoding: 'utf8', timeout: 30000,
      env: {
        PATH: process.env.PATH, HOME: root, TMPDIR: root, REPO_ROOT: root,
        BUILT_MASTER_RELEASE: sealed, SEED_CLI: cli, PLATFORM_SRC: source,
        PLATFORM_FROM_HEAD: '0', DRY: '0', MARKER: marker, OC_HOTCFG_PLATFORM_ROOT: join(root, 'platform-root'),
      },
    })
  }
  return { run, marker, cli, seed: join(source, 'seed/platform-seed.yaml') }
}

test('sealed validator runs against the staged seed using the release loader, not workspace npx', t => {
  const f = fixture(t)
  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /\[validate-platform-seed\] OK:/)
  assert.ok(existsSync(f.marker))
})

test('invalid staged seed still fails before finalization', t => {
  const f = fixture(t)
  writeFileSync(f.seed, 'schemaVersion: -1\n')
  const result = f.run()
  assert.equal(result.status, 73, result.stderr)
  assert.match(result.stderr, /platform-seed schema invalid/)
  assert.equal(existsSync(f.marker), false)
})

test('a missing pinned CLI never falls back to a workspace copy', t => {
  const f = fixture(t)
  rmSync(f.cli)
  const result = f.run()
  assert.equal(result.status, 73, result.stderr)
  assert.doesNotMatch(result.stderr, /unexpected workspace npx/)
  assert.equal(existsSync(f.marker), false)
})
