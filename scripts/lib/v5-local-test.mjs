// Preload only for v5-local-test.sh. The host's absolute symlinks do not
// exist in the container. Resolve workspace exports against *this* tree and
// borrow only lock-matched third-party dependencies from the runtime.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire, isBuiltin, registerHooks } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = process.cwd()
const runtime = realpathSync(process.env.OC_V5_LOCAL_TEST_RUNTIME)
const manifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages
const workspaces = new Map()
for (const dir of manifest(root).workspaces) {
  const abs = join(root, dir)
  if (!abs.startsWith(`${root}/`) || realpathSync(abs) !== abs)
    throw new Error(`invalid workspace: ${dir}`)
  const name = manifest(abs).name
  if (workspaces.has(name)) {
    throw new Error(`invalid local workspace: ${dir}`)
  }
  workspaces.set(name, dir)
}

const owners = [...workspaces.values()].map((dir) => ({ dir, prefix: `${join(root, dir)}/` }))
const checked = new Set()
function dependency(dir, name) {
  const key = join(dir, 'node_modules', name)
  if (!checked.has(key)) {
    const expected = lock[key]?.version
    if (
      !expected ||
      !existsSync(join(runtime, key, 'package.json')) ||
      manifest(join(runtime, key)).version !== expected
    ) {
      throw new Error(`missing or mismatched runtime dependency: ${key}; use host checks`)
    }
    checked.add(key)
  }
  return join(runtime, dir)
}

const snapshot = dependency('', 'tsx')
await import(createRequire(join(snapshot, 'package.json')).resolve('tsx'))
registerHooks({
  resolve(spec, ctx, next) {
    if (isBuiltin(spec) || !/^[@a-zA-Z0-9_]/.test(spec) || spec.includes(':')) return next(spec)
    const name = spec
      .split('/')
      .slice(0, spec.startsWith('@') ? 2 : 1)
      .join('/')
    const workspace = workspaces.get(name)
    let base
    if (workspace) {
      // Node package self-reference preserves the package's exports map.
      base = join(root, workspace)
    } else {
      if (name.startsWith('@openclaude/')) throw new Error(`unknown worktree package: ${name}`)
      if (!ctx.parentURL?.startsWith('file:')) return next(spec)
      const parent = fileURLToPath(ctx.parentURL)
      if (!parent.startsWith(`${root}/`) || parent.includes('/node_modules/')) return next(spec)
      // Never substitute a different hoisted version for a nested dependency.
      const dir = owners.find((p) => parent.startsWith(p.prefix))?.dir
      const nested = dir && lock[`${dir}/node_modules/${name}`]
      if (!nested && !lock[`node_modules/${name}`]) return next(spec)
      base = dependency(nested ? dir : '', name)
    }
    const parentURL = pathToFileURL(join(base, 'package.json')).href
    // CJS resolves from the calling module, not an overridden parentURL.
    const result = ctx.conditions.includes('require')
      ? next(createRequire(parentURL).resolve(spec))
      : next(spec, { ...ctx, parentURL })
    if (workspace && !fileURLToPath(result.url).startsWith(`${base}/`)) {
      throw new Error(`not a local workspace export: ${spec}`)
    }
    return result
  },
})
