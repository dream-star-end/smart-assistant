#!/usr/bin/env node
// Only installed into a newly created, private worktree .bin directory.
// Delegate every argument to the local TypeScript CLI. Never wrap CI,
// clean, watch, explicit projects, web builds or nonstandard CLI options.
const path = require('node:path')
const {spawnSync} = require('node:child_process')
const root = path.resolve(__dirname, '../..')
const tsc = path.join(root, 'node_modules/typescript/bin/tsc')
const args = process.argv.slice(2)
if (root === process.cwd() && !process.env.CI && !process.env.GITHUB_ACTIONS &&
    process.env.OC_V5_WORKTREE_AUTO_ROOT !== '0' &&
    ['--build', '-b'].includes(args[0]) &&
    (args.length === 1 || (args.length === 2 && args[1] === '--verbose'))) {
  const seed = path.join(root, 'scripts/lib/build-v5-worktree-tsc-seed.mjs')
  if (require('node:fs').existsSync(seed)) {
    const r = spawnSync(process.execPath, [seed, 'warm-root'], {stdio: 'inherit'})
    if (r.error) throw r.error
    if (r.status !== 0) process.exit(r.status ?? 1)
  }
}
process.argv[1] = tsc
require(tsc)
