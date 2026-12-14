// OCV5-1326. This is a seed, not type-check evidence. Never import dist-types
// from the donor. Only an explicit, successful, cold SolutionBuilder can publish.
// The last good snapshot is private to this UID, sibling directory and compiler.
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'

const root = process.cwd()
const hash = data => createHash('sha256').update(data).digest('hex')
const check = (ok, message) => { if (!ok) throw new Error(message) }
const rel = p => path.relative(root, path.resolve(p))
const dist = /^(packages\/(?:channels\/)?[a-zA-Z0-9_-]+\/dist-types)(?:\/|$)/
const artifact = /^(?:[\w.-]+\/)*(?:[\w.-]+\.d\.[cm]?ts(?:\.map)?|\.tsbuildinfo)$/
const digest = x => hash(JSON.stringify([x]))
const local = createRequire(path.join(root, 'package.json'))
const cache = path.join(os.homedir(), '.cache', 'oc-v5-worktree-tsc-v1')

// Query the same System interface on restore. Include negative resolution
// lookups (e.g. a newly installed .d.ts), directory globs, package.json,
// inherited config, ambient types and realpaths, not just git-tracked sources.
// Rebase only names under this tree; absolute third-party paths stay pinned.
function relativeNames(value) {
  if (Array.isArray(value)) return value.map(relativeNames)
  if (value === root) return '.'
  if (typeof value === 'string' && value.startsWith(root + '/')) return './' + value.slice(root.length + 1)
  return value
}
function absoluteNames(value) {
  if (Array.isArray(value)) return value.map(absoluteNames)
  return typeof value === 'string' && (value === '.' || value.startsWith('./')) ? path.resolve(value) : value
}
const methods = ['fileExists', 'directoryExists', 'readFile', 'readDirectory', 'getDirectories', 'realpath']
function stamp(method, result) {
  if (method === 'readFile') return result === undefined ? null : hash(result)
  if (typeof result === 'boolean') return result
  return digest(relativeNames(result))
}
function replay(ts, probes) {
  for (const [method, args, expected] of probes) {
    check(methods.includes(method), 'unknown probe')
    const actual = ts.sys[method](...absoluteNames(args))
    check(stamp(method, actual) === expected, 'input changed: ' + method + ' ' + args[0])
  }
}

// Compile into a virtual output tree. This also masks old or half-written
// declarations in the publisher's checkout. No write is delegated to ts.sys.
function build(ts) {
  const files = new Map(), dirs = new Set(), probes = new Map()
  const sys = { ...ts.sys }
  const deny = () => { throw new Error('unexpected compiler mutation') }
  sys.deleteFile = sys.setModifiedTime = deny
  sys.createDirectory = p => {
    check(dist.test(rel(p)), 'unexpected output directory: ' + p)
    dirs.add(rel(p))
  }
  sys.writeFile = (p, text, bom) => {
    const key = rel(p)
    check(dist.test(key) && !files.has(key), 'unexpected output: ' + key)
    files.set(key, (bom ? '\uFEFF' : '') + text)
    for (let d = path.dirname(key); dist.test(d); d = path.dirname(d)) dirs.add(d)
  }
  sys.getModifiedTime = p => dist.test(rel(p)) ? undefined : ts.sys.getModifiedTime(p)
  for (const method of methods) {
    sys[method] = (p, ...rest) => {
      const key = rel(p)
      if (dist.test(key)) {
        if (method === 'readFile') return files.get(key)
        if (method === 'fileExists') return files.has(key)
        if (method === 'directoryExists') return dirs.has(key)
        if (method === 'realpath') return path.resolve(p)
        throw new Error('unsupported output probe: ' + key)
      }
      const result = ts.sys[method](p, ...rest)
      const args = relativeNames([path.resolve(p), ...rest])
      const id = JSON.stringify([method, args])
      const signature = stamp(method, result)
      const old = probes.get(id)
      check(!old || old[2] === signature, 'input changed during compile: ' + key)
      if (!old) probes.set(id, [method, args, signature])
      return result
    }
  }
  for (const f of ['package.json', 'package-lock.json', 'node_modules/.package-lock.json']) sys.readFile(f)
  const host = ts.createSolutionBuilderHost(sys)
  const builder = ts.createSolutionBuilder(host, ['tsconfig.json'], { force: true })
  check(builder.build() === ts.ExitStatus.Success, 'cold solution build failed')
  return { probes: [...probes.values()], files: [...files] }
}

// Validate the entire reference closure before making any project visible.
// This is deliberately all-or-cold: ops/ocv5-308 shares commercial's outDir.
function validate(ts, data) {
  const groups = new Map()
  let projects = 0
  for (const [key, text] of data.files) {
    const dir = dist.exec(key)?.[1]
    const name = key.slice(dir?.length + 1)
    check(dir && path.normalize(key) === key && artifact.test(name) && !name.split('/').includes('node_modules'),
      'invalid output: ' + key)
    if (!groups.has(dir)) groups.set(dir, new Map())
    const group = groups.get(dir)
    check(!group.has(name) && typeof text === 'string', 'invalid artifact')
    group.set(name, text)
    if (path.basename(name) === '.tsbuildinfo') {
      const info = JSON.parse(text)
      check(info.version === ts.version && info.fileNames?.length && !info.errors &&
        !info.affectedFilesPendingEmit && !info.emitDiagnosticsPerFile, 'incomplete project: ' + key)
      projects++
    }
  }
  check(projects && data.probes.length, 'empty solution')
  for (const [dir, group] of groups) {
    check(group.has('.tsbuildinfo') && [...group.keys()].some(k => k.endsWith('.d.ts')), 'incomplete ' + dir)
    const parent = path.resolve(path.dirname(dir))
    check(fs.realpathSync(parent) === parent, 'linked project: ' + dir)
  }
  return groups
}

function install(ts, data, groups) {
  // No hard links, no touch/utimes. Stage complete private directories first.
  // A concurrent developer's directory (even empty), file or link vetoes
  // installation. Errors during the commit phase must fail worktree creation.
  const staging = fs.mkdtempSync(path.join(root, '.v5-tsc-'))
  try {
    for (const [dir, group] of groups) {
      check(!fs.lstatSync(dir, { throwIfNoEntry: false }), 'existing output: ' + dir)
      for (const [name, text] of group) {
        const dest = path.join(staging, dir, name)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, text, { flag: 'wx' })
      }
    }
    replay(ts, data.probes)
    for (const dir of groups.keys()) {
      check(fs.realpathSync(path.dirname(dir)) === path.resolve(path.dirname(dir)), 'linked parent')
      fs.mkdirSync(dir)
      fs.renameSync(path.join(staging, dir), dir)
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

function main(mode) {
  check(mode === 'publish' || mode === 'restore', 'expected publish or restore')
  if (mode === 'publish') fs.mkdirSync(cache, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(cache, { throwIfNoEntry: false })
  if (!stat) return 'cold: no snapshot'
  check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077) &&
    fs.realpathSync(cache) === cache, 'cache must be private')
  let compiler
  try { compiler = local.resolve('typescript') } catch (e) {
    if (mode === 'restore') return 'cold: no compiler'
    throw e
  }
  const slot = path.join(cache, digest([path.dirname(root), compiler, process.version]) + '.gz')
  if (mode === 'restore' && !fs.existsSync(slot)) return 'cold: no snapshot'
  const identity = digest([hash(fs.readFileSync(new URL(import.meta.url))), hash(fs.readFileSync(compiler))])
  const ts = local('typescript')
  if (mode === 'publish') {
    const data = build(ts)
    const groups = validate(ts, data)
    replay(ts, data.probes)
    const payload = gzipSync(JSON.stringify({ identity, ...data }), { level: 1 })
    const tmp = slot + '.' + randomUUID()
    try {
      fs.writeFileSync(tmp, Buffer.concat([Buffer.from(hash(payload)), payload]), { mode: 0o600, flag: 'wx' })
      fs.renameSync(tmp, slot)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
    return 'published: ' + groups.size + ' packages, ' + data.files.length + ' files, ' + data.probes.length + ' probes'
  }
  let groups, data
  try {
    const bytes = fs.readFileSync(slot)
    const payload = bytes.subarray(64)
    check(hash(payload) === bytes.subarray(0, 64).toString(), 'damaged snapshot')
    data = JSON.parse(gunzipSync(payload, { maxOutputLength: 256 * 1024 * 1024 }))
    check(data.identity === identity, 'compiler or helper changed')
    groups = validate(ts, data)
    replay(ts, data.probes)
  } catch (e) {
    return 'cold: ' + e.message
  }
  install(ts, data, groups)
  return 'verified private seed: ' + groups.size + ' packages, ' + data.files.length + ' files'
}

try {
  console.log('  · tsc ' + main(process.argv[2]))
} catch (e) {
  console.error('tsc seed: ' + e.message)
  process.exitCode = 1
}
