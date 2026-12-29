#!/usr/bin/env node
// Only installed into a newly created, private worktree .bin directory.
// Delegate every argument to the local TypeScript CLI, offloading cold
// web-ts / root-ts typechecks to the personal build pool when available.
// Never wrap CI, clean, watch, diagnostics, backend single-package or
// nonstandard CLI options.
const fs = require('node:fs')
const path = require('node:path')
const {spawnSync} = require('node:child_process')
const root = path.resolve(__dirname, '../..')
const tsc = path.join(root, 'node_modules/typescript/bin/tsc')
const args = process.argv.slice(2)
const execHeapArgs = []
for (let i = 0; i < process.execArgv.length; i++) {
  const arg = process.execArgv[i]
  if (/^--max[-_](?:old[-_]space|heap)[-_]size=/.test(arg)) {
    execHeapArgs.push(arg)
  } else if (/^--max[-_](?:old[-_]space|heap)[-_]size$/.test(arg)) {
    execHeapArgs.push(arg)
    if (i + 1 < process.execArgv.length) execHeapArgs.push(process.execArgv[++i])
  }
}
const hasExplicitHeap =
  /--max[-_](?:old[-_]space|heap)[-_]size(?:=|\s|$)/.test(process.env.NODE_OPTIONS || '') ||
  execHeapArgs.length > 0
const defaultHeapArgs =
  !hasExplicitHeap && !process.env.CI && !process.env.GITHUB_ACTIONS
    ? ['--max-old-space-size=4608']
    : []
const childHeapArgs = execHeapArgs.length > 0 ? execHeapArgs : defaultHeapArgs

const webReactDir = path.join(root, 'packages/web-react')
const webTsconfig = path.join(webReactDir, 'tsconfig.json')
const webBuildInfo = path.join(webReactDir, 'tsconfig.tsbuildinfo')

const DISALLOWED_OPTS = new Set([
  '--watch', '-w', '--clean', '--version', '-v', '--help', '-h',
  '--init', '--showconfig', '--listfiles', '--listemittedfiles',
  '--generatetrace', '--diagnostics', '--extendeddiagnostics',
  '--dry', '-d', '--force', '-f', '--all',
])

function samePath(a, b) {
  if (a === b) return true
  try {
    return fs.realpathSync(a) === fs.realpathSync(b)
  } catch {
    return false
  }
}

function isWebReactTarget(baseDir, target) {
  if (!target || target.startsWith('-')) return false
  const resolved = path.resolve(baseDir, target)
  return samePath(resolved, webReactDir) || samePath(resolved, webTsconfig)
}

function matchPoolProfile(cwd, cliArgs) {
  for (const arg of cliArgs) {
    const flag = arg.split('=')[0].toLowerCase()
    if (DISALLOWED_OPTS.has(flag)) return null
  }
  const inWebReact = samePath(cwd, webReactDir)
  const inRoot = !inWebReact && samePath(cwd, root)
  if (!inWebReact && !inRoot) return null

  if (cliArgs[0] === '-b' || cliArgs[0] === '--build') {
    let verboseCount = 0
    const targets = []
    for (let i = 1; i < cliArgs.length; i++) {
      const a = cliArgs[i]
      if (a === '--verbose') {
        verboseCount++
        if (verboseCount > 1) return null
      } else if (a.startsWith('-')) {
        return null
      } else {
        targets.push(a)
      }
    }
    if (inWebReact) {
      if (targets.length === 0) return 'web-ts'
      if (targets.length === 1 && isWebReactTarget(webReactDir, targets[0])) return 'web-ts'
      return null
    }
    if (targets.length === 0) return 'root-ts'
    if (targets.length === 1 && isWebReactTarget(root, targets[0])) return 'web-ts'
    return null
  }

  let project = null
  let sawNoEmit = false
  for (let i = 0; i < cliArgs.length; i++) {
    const a = cliArgs[i]
    if (a === '--noEmit') {
      if (sawNoEmit) return null
      sawNoEmit = true
    } else if (a === '-p' || a === '--project') {
      if (project !== null || i + 1 >= cliArgs.length) return null
      project = cliArgs[++i]
    } else {
      return null
    }
  }
  if (inWebReact) {
    if (project === null) return 'web-ts'
    if (isWebReactTarget(webReactDir, project)) return 'web-ts'
    return null
  }
  if (project !== null && isWebReactTarget(root, project)) {
    return 'web-ts'
  }
  return null
}

function rootOutputsAbsent() {
  const dirs = [path.join(root, 'packages'), path.join(root, 'packages/channels')]
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue
    for (const child of fs.readdirSync(dir, {withFileTypes: true})) {
      if ((child.isDirectory() || child.isSymbolicLink()) &&
          fs.lstatSync(path.join(dir, child.name, 'dist-types'), {throwIfNoEntry: false})) {
        return false
      }
    }
  }
  return true
}

function isUnixSocket(p) {
  if (!p) return false
  try {
    return fs.statSync(p).isSocket()
  } catch {
    return false
  }
}

function tryPoolOffload(profile) {
  if (process.env.CI || process.env.GITHUB_ACTIONS ||
      process.env.OC_V5_WORKTREE_AUTO_POOL === '0' ||
      process.env.OC_V5_WORKTREE_AUTO_POOL_ACTIVE === '1') {
    return false
  }
  const poolScript = path.join(root, 'scripts/v5-build-pool.py')
  if (!fs.existsSync(poolScript)) return false
  const hostBin = process.env.OC_V5_POOL_HOST_BIN || '/home/agent/.local/bin/host'
  const poolSock = process.env.OC_V5_POOL_SOCK || '/run/oc-v5-pool/guest.sock'
  let poolArgs = null
  if (fs.existsSync(hostBin)) {
    poolArgs = ['-I', '-B', poolScript, '--remote-only', '--allow-dirty', profile]
  } else if (isUnixSocket(poolSock)) {
    poolArgs = ['-I', '-B', poolScript, '--host-direct', '--remote-only', '--allow-dirty', profile]
  }
  if (!poolArgs) return false
  const r = spawnSync('python3', poolArgs, {
    cwd: root,
    stdio: 'inherit',
    env: {...process.env, OC_V5_WORKTREE_AUTO_POOL_ACTIVE: '1'},
  })
  return !r.error && r.status === 0
}

const inCi = Boolean(process.env.CI || process.env.GITHUB_ACTIONS)
const profile = inCi ? null : matchPoolProfile(process.cwd(), args)

if (profile === 'web-ts' && process.env.OC_V5_WORKTREE_SKIP_WEB_TSC === '1') {
  process.exit(0)
}

if (profile === 'web-ts') {
  const forcePool = process.env.OC_V5_WORKTREE_AUTO_POOL_FORCE === '1'
  if (forcePool || !fs.lstatSync(webBuildInfo, {throwIfNoEntry: false})) {
    if (tryPoolOffload('web-ts')) process.exit(0)
  }
} else if (profile === 'root-ts') {
  const forcePool = process.env.OC_V5_WORKTREE_AUTO_POOL_FORCE === '1'
  if (forcePool || rootOutputsAbsent()) {
    if (tryPoolOffload('root-ts')) process.exit(0)
  }
}

if (samePath(root, process.cwd()) && !inCi &&
    process.env.OC_V5_WORKTREE_AUTO_ROOT !== '0' &&
    ['--build', '-b'].includes(args[0]) &&
    (args.length === 1 || (args.length === 2 && args[1] === '--verbose'))) {
  const seed = path.join(root, 'scripts/lib/build-v5-worktree-tsc-seed.mjs')
  if (fs.existsSync(seed)) {
    const r = spawnSync(process.execPath, [...childHeapArgs, seed, 'warm-root'], {stdio: 'inherit'})
    if (r.error) throw r.error
    if (r.status !== 0) process.exit(r.status ?? 1)
  }
}
if (defaultHeapArgs.length > 0) {
  const r = spawnSync(process.execPath, [...process.execArgv, ...defaultHeapArgs, tsc, ...args], {stdio: 'inherit'})
  if (r.error) throw r.error
  if (r.signal) process.kill(process.pid, r.signal)
  process.exit(r.status ?? 1)
}
process.argv[1] = tsc
require(tsc)
