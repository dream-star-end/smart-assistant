// A closed set of turn functions. Never duplicate the engine registry, authority,
// dispatch inbox, model policy, cancellation/error classes or any storage handle.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { executionLink } from './turn-execution-link.mjs'
import { driverReceipt } from './turn-driver.mjs'
import { turnFactory } from './turn-factory.mjs'

const modules = [
  'session/turnExecutorEntry', 'ccbMessageParser', 'engine/codexTurnProgram',
  'sessionSubmit', 'sessionTurnRunner', 'session/submitContextPrep', 'session/recallTrace',
  'session/turnEvents', 'session/turnTerminal', 'session/turnFinalizer',
  'session/turnCompletedPersist', 'session/turnRetryLoop', 'session/runnerFailure',
  'session/submitLifecycle', 'inbound/appDevelopmentMode', 'inbound/buildModeSkills',
  'inbound/buildModeContext', 'assistant/peekProjection', 'contracts/peekProjection',
]
// A private unit is shipped *inside* a generation, never resolved relative to
// the running container's old dist tree. New units need no loader change. An
// import from a resident consumer or an orphaned unit fails the build below.
const units = /^session\/turnUnits\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.js$/

// A host importing a hot helper directly would silently keep using its boot
// copy. Only these explicit dispatch points may cross into the closed set.
const bootEdges = new Map([
  // index re-exports the standalone boot parser. Only the owner constructs
  // instances for CCB and Codex, under the selected attempt's binding.
  ['index', new Set(['ccbMessageParser'])],
  ['engine/turnStreamOwner', new Set(['ccbMessageParser'])],
  // Standalone or boot turns have no queued override. The native host is
  // otherwise byte-pinned, including RPC, retry, Stop and usage settlement.
  ['engine/codexTurnExecution', new Set(['engine/codexTurnProgram'])],
  ['sessionManager', new Set(['sessionSubmit', 'sessionTurnRunner'])],
  ['session/turnGeneration', new Set(['assistant/peekProjection'])],
])

export function checkTurnImports(root, outputs) {
  const dist = join(root, 'packages/gateway/dist')
  const hot = new Set(modules.map(name => name + '.js'))
  const versioned = path => hot.has(path) || units.test(path)
  for (const [output, { imports }] of Object.entries(outputs)) {
    const file = resolve(root, output)
    const from = relative(dist, file).split(sep).join('/')
    if (versioned(from)) continue
    for (const entry of imports) {
      if (!entry.path.startsWith('.')) continue
      const resolved = relative(dist, resolve(dirname(file), entry.path)).split(sep).join('/')
      const to = resolved.replace(/\.(?:js|ts)$/, '')
      if (versioned(to + '.js') && !bootEdges.get(from.replace(/\.js$/, ''))?.has(to)) {
        throw new Error('Unpinned turn import: ' + from + ' -> ' + to)
      }
    }
  }
}

export async function buildTurnGeneration({ root, esbuild, walk }) {
  const dist = join(root, 'packages/gateway/dist')
  const allowed = new Set(modules.map(name => join(dist, name + '.js')))
  const privateDir = join(dist, 'session/turnUnits')
  if (existsSync(privateDir)) {
    for (const path of walk(privateDir, () => true)) {
      if (!units.test(relative(dist, path).split(sep).join('/'))) {
        throw new Error('Unsupported turn unit: ' + path)
      }
      allowed.add(path)
    }
  }
  const bundle = contents => esbuild.build({
    stdin: {
      contents,
      resolveDir: dist, sourcefile: 'turn-entry.js',
    },
    absWorkingDir: root, bundle: true, write: false, platform: 'node',
    format: 'esm', target: 'node20', metafile: true, legalComments: 'none',
    // A reclaimable generation has no loader beyond its statically linked
    // boot bindings. Reject opaque edges before the bundler rewrites them.
    supported: { 'import-meta': false },
    logOverride: {
      'empty-import-meta': 'error', 'unsupported-dynamic-import': 'error',
      'unsupported-require-call': 'error', 'indirect-require': 'error',
    },
    plugins: [{
      name: 'pin-state-to-boot',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path, resolveDir, kind }) => {
          if (kind !== 'import-statement' && kind !== 'dynamic-import') {
            throw new Error('Unsupported turn import: ' + kind)
          }
          if (path.startsWith('node:')) return { path, external: true }
          let target
          if (path === '@openclaude/protocol' || path === '@openclaude/storage') {
            target = join(root, 'packages', path.split('/')[1], 'dist/index.js')
          } else if (path.startsWith('.')) {
            target = resolve(resolveDir, path)
          } else {
            throw new Error('Unknown turn import: ' + path)
          }
          if (allowed.has(target)) return { path: target }
          const rel = relative(root, target)
          if (!rel.startsWith('packages' + sep) || !existsSync(target)) {
            throw new Error('Unresolved turn host dependency: ' + rel)
          }
          // Identical URL to the precompiled gateway. Native Node ESM cache is
          // the only owner of state; no relative load from a mutable symlink.
          return { path: pathToFileURL('/opt/openclaude/' + rel).href, external: true }
        })
      },
    }],
  })
  const build = await bundle(
    'export { submit } from "./sessionSubmit.js";' +
    'export { runOneTurnWithRetry } from "./sessionTurnRunner.js";' +
    'export { _runOneTurn } from "./session/turnExecutorEntry.js";' +
    'export { peekProjection } from "./assistant/peekProjection.js";',
  )
  const inputs = new Set(Object.keys(build.metafile.inputs).map(p => resolve(root, p)))
  for (const path of allowed) {
    if (!inputs.has(path)) throw new Error('Unreachable turn module: ' + path)
  }
  // Any change to the host ABI or installed dependencies requires the normal
  // container drain. No "compatible" flag supplied by the candidate is trusted.
  // The two entry modules also export helpers still called directly by
  // SessionManager. Hash their tree-shaken closure, not just the filenames:
  // a change to session creation must not masquerade as a hot submit edit.
  const resident = await bundle(
    'export { _getOrCreateExclusive, getOrCreate, finishIdleUnderLock, recordExternalTurn,' +
    ' beginExternalTurn, _resumeIdFor, _resolveDurableResumeId } from "./sessionSubmit.js";' +
    'export { LogicalTurnInterruptError, isNativeEngineTransientContinuationSafe } from "./sessionTurnRunner.js";',
  )
  const residentHash = createHash('sha256').update(resident.outputFiles[0].contents).digest()
  const hash = createHash('sha256').update('turn-core-v2\0').update(residentHash)
  // A repeat build must not feed its previous output into the host ABI.
  const artifact = join(dist, 'turn-core.mjs')
  const abiFile = join(dist, 'turn-core.abi')
  const files = ['package-lock.json', 'package.json', 'claude-code-best/dist/cli.js'].map(p => join(root, p))
  for (const pkg of ['gateway', 'protocol', 'storage', 'kernel', 'plugin-sdk', 'cli', 'mcp-memory']) {
    const base = join(root, 'packages', pkg)
    files.push(join(base, 'package.json'))
    if (existsSync(join(base, 'dist'))) files.push(...walk(join(base, 'dist'), () => true))
  }
  const link = await executionLink({ root, esbuild, allowed, residentHash })
  for (const path of files.sort()) {
    if (allowed.has(path) || path === artifact || path === abiFile || !existsSync(path)) continue
    const bytes = readFileSync(path)
    const digest = createHash('sha256').update(bytes).digest()
    hash.update(relative(root, path)).update('\0').update(digest)
    link.add(path, bytes, digest)
  }
  const abi = hash.digest('hex')
  // Bound to the very bytes covered by the sealed publication receipt. Never
  // publish a second mutable pointer or reuse a previous release's host ABI.
  const header = link.header(abi)
  const driver = header ? await driverReceipt(root, esbuild, build.metafile) : ''
  const bytes = await turnFactory(esbuild, build, header, driver)
  writeFileSync(artifact, bytes)
  writeFileSync(abiFile, abi + '\n')
  return artifact
}
