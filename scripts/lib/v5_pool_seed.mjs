// OCV5-1657. Built by the operator from a clean trusted tree and the same
// *physical* deps image as the VM. Neither the request nor any worktree cache
// supplies state to the guest; its immutable root image is the trust boundary.
import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

const limit = 256 * 1024 * 1024
const helper = new URL('./build-v5-worktree-tsc-seed.mjs', import.meta.url)

function parentsClean() {
  // The publisher and the guest have different directory depths. No package
  // or dependency lookup may find additional inputs above either checkout.
  for (let p = path.dirname(process.cwd()); ; p = path.dirname(p)) {
    for (const name of ['node_modules', 'package.json']) {
      if (fs.lstatSync(path.join(p, name), { throwIfNoEntry: false })) return false
    }
    if (path.dirname(p) === p) return true
  }
}

export function poolSeed(mode, file, api) {
  const { build, check, deltaCandidate, digest, hash, install, local, replay, rootOutputsAbsent, validate } = api
  const publishing = mode === 'pool-publish'
  check(rootOutputsAbsent(), 'unexpected root outputs')
  let data, groups, ts
  try {
    check(path.isAbsolute(file) && parentsClean(), 'not a clean isolated root')
    const compiler = local.resolve('typescript')
    check(compiler === path.resolve('node_modules/typescript/lib/typescript.js'), 'not physical dependencies')
    ts = local('typescript')
    const identity = digest(['pool-root-v1', process.version, hash(fs.readFileSync(helper)),
      hash(fs.readFileSync(compiler)), hash(fs.readFileSync('package-lock.json'))])
    if (publishing) {
      data = build(ts, false)
    } else {
      const st = fs.lstatSync(file)
      check(st.isFile() && st.size <= limit && st.nlink === 1 &&
        [0, process.getuid()].includes(st.uid) && !(st.mode & 0o022), 'untrusted seed')
      const bytes = fs.readFileSync(file)
      const payload = bytes.subarray(64)
      check(hash(payload) === bytes.subarray(0, 64).toString(), 'damaged seed')
      data = JSON.parse(gunzipSync(payload, { maxOutputLength: limit }))
      check(data.identity === identity, 'seed identity mismatch')
    }
    groups = validate(ts, data)
    const delta = deltaCandidate(ts, false, data)
    check(delta && [...delta.sources].every(name => name.startsWith('./')), 'nonportable inputs')
    for (const [method, [name], value] of data.probes) {
      if (path.isAbsolute(name)) {
        check((method === 'directoryExists' || method === 'fileExists') && value === false,
          'external compiler input')
      }
    }
    delta.added = new Set()
    replay(ts, data.probes, publishing ? undefined : delta)
    if (publishing) {
      const payload = gzipSync(JSON.stringify({ identity, ...data }), { level: 1 })
      check(payload.length + 64 <= limit, 'seed too large')
      fs.writeFileSync(file, Buffer.concat([Buffer.from(hash(payload)), payload]), { flag: 'wx', mode: 0o400 })
      console.log('pool root published:', groups.size, 'packages,', data.probes.length, 'probes')
      return
    }
    if (delta.changed.size) {
      // Use the worktree helper's exact same virtual solution: no output is
      // visible until diagnostics and propagation across all projects finish.
      for (const name of delta.added) {
        const file = ts.createSourceFile(name, fs.readFileSync(name, 'utf8'), ts.ScriptTarget.Latest)
        const ambient = node => ts.isModuleDeclaration(node) || ts.forEachChild(node, ambient)
        check(ts.isExternalModule(file) && !file.isDeclarationFile && !file.hasNoDefaultLib &&
          !file.referencedFiles.length && !file.libReferenceDirectives.length &&
          !file.typeReferenceDirectives.length && !ambient(file), 'not an isolated module')
      }
      data = build(ts, false, data, delta.added)
      groups = validate(ts, data)
      const checked = deltaCandidate(ts, false, data)
      for (const name of delta.added) {
        const p = './' + path.relative(process.cwd(), name)
        check(checked.sources.has(p) && data.probes.some(([method, [input], value]) =>
          method === 'readFile' && input === p && typeof value === 'string'), 'new module not checked')
      }
      replay(ts, data.probes)
    }
  } catch (error) {
    if (publishing) throw error
    // Still cold. Only this status permits the normal CLI to start unseeded.
    process.exitCode = 75
    return
  }
  // No cold fallback after a partial install. Always run the real CLI after
  // a successful install; a restore status is never returned as a guest result.
  install(ts, data, groups)
}
