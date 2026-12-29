#!/usr/bin/env node
// Only installed into a newly created, private worktree .bin directory.
// Delegate every argument to the local TypeScript CLI. Never wrap CI,
// clean, watch, explicit projects, web builds or nonstandard CLI options.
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
const fs = require('node:fs')
const webReactDir = path.join(root, 'packages/web-react')
if (process.cwd() === webReactDir && !process.env.CI && !process.env.GITHUB_ACTIONS &&
    process.env.OC_V5_WORKTREE_AUTO_POOL !== '0' &&
    process.env.OC_V5_WORKTREE_AUTO_POOL_ACTIVE !== '1' &&
    args.length === 1 && (args[0] === '-b' || args[0] === '--build')) {
  const poolScript = path.join(root, 'scripts/v5-build-pool.py')
  if (fs.existsSync(poolScript) && fs.existsSync('/home/agent/.local/bin/host')) {
    const r = spawnSync('python3', ['-I', '-B', poolScript, '--remote-only', 'web-ts'], {
      cwd: root,
      stdio: 'inherit',
      env: {...process.env, OC_V5_WORKTREE_AUTO_POOL_ACTIVE: '1'},
    })
    if (!r.error && r.status === 0) process.exit(0)
  }
}
if (root === process.cwd() && !process.env.CI && !process.env.GITHUB_ACTIONS &&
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
