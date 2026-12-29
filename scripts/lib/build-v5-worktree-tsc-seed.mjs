// OCV5-1326. This is a seed, not type-check evidence. Never import dist-types
// from the donor. A delta still must pass a fresh SolutionBuilder run.
// The last good snapshot is private to this UID, sibling directory and compiler.
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'

const root = process.cwd()
const webProject = 'packages/web-react/tsconfig.json'
const webInfo = 'packages/web-react/tsconfig.tsbuildinfo'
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
function replay(ts, probes, delta) {
  for (const [method, args, expected] of probes) {
    check(methods.includes(method), 'unknown probe')
    // JSON arrays encode omitted positional arguments as null. TS readDirectory
    // distinguishes an absent exclude list from null (which has no .length).
    const actual = ts.sys[method](...absoluteNames(args).map(v => v === null ? undefined : v))
    if (stamp(method, actual) === expected) continue
    if (method === 'readDirectory' && delta?.added) {
      // Removing verified new source modules must reproduce the ENTIRE prior
      // listing, in order. No exemptions for resolution probes.
      const old = actual.filter(p => delta.sources.has(relativeNames(p)))
      check(stamp(method, old) === expected, 'input changed: not an additive source listing')
      for (const p of actual) {
        const name = relativeNames(p)
        if (delta.sources.has(name)) continue
        check(delta.pattern.test(name) && !name.endsWith('.d.ts') && !name.includes('/node_modules/') &&
          fs.realpathSync(p) === p && fs.statSync(p).isFile(), 'input changed: not a regular source module')
        delta.added.add(p)
        delta.changed.add(name)
        check(delta.changed.size <= 32, 'input changed: too many changed sources')
      }
      continue
    }
    // Only an already present regular solution source may differ. Declarations,
    // directory listings, resolution (including negative lookups), lockfiles
    // and compiler config must still match. Never use this for direct restore.
    const file = args[0]
    if (delta && method === 'readFile' && typeof actual === 'string' &&
        typeof expected === 'string' && delta.pattern.test(file) &&
        !file.endsWith('.d.ts') && !file.includes('/node_modules/') &&
        delta.sources.has(file) && fs.realpathSync(file) === path.resolve(file) &&
        fs.statSync(file).isFile()) {
      delta.changed.add(file)
      if (delta.changed.size <= 32) continue
    }
    throw new Error('input changed: ' + method + ' ' + file)
  }
}

function deltaCandidate(ts, web, data) {
  if (typeof ts.readBuilderProgram !== 'function') return
  const sources = new Set()
  if (web) {
    for (const name of JSON.parse(data.files[0][1]).fileNames) {
      sources.add(relativeNames(path.resolve(path.dirname(webInfo), name)))
    }
    return { sources, changed: new Set(), pattern: /^\.\/packages\/web-react\/src\/.+\.tsx?$/ }
  }
  if (typeof ts.getAllProjectOutputs !== 'function') return
  for (const [key, text] of data.files) {
    if (!key.endsWith('/.tsbuildinfo')) continue
    const info = JSON.parse(text)
    const o = info.options
    if (!o?.composite || !o.emitDeclarationOnly || o.noCheck || o.assumeChangesOnlyAffectDirectDependencies ||
        o.outFile || info.checkPending || info.fileInfos?.length !== info.fileNames.length) return
    for (const name of info.fileNames) sources.add(relativeNames(path.resolve(path.dirname(key), name)))
  }
  return { sources, changed: new Set(), pattern: /^\.\/packages\/(?:channels\/)?[\w-]+\/src\/.+\.tsx?$/ }
}

// SolutionBuilder still visits every project in dependency order.
// Offer TypeScript only its own previous incremental state. A downstream
// project sees no prior declaration until the producer has completed its
// diagnostics and emit. Reuse only the outputs the compiler chose NOT to
// re-emit, by exact project output name (the operator shares an outDir).
function incrementalRoot(ts, host, baseline, files, record, added) {
  const oldFiles = new Map(baseline.files)
  const outputs = new Set()
  const pending = new Set(added)
  // An unchanged project normally touches its build info, and a map-only
  // change preserves a declaration's mtime. There are no real timestamps in
  // this virtual tree. Only allow these hints for known solution artifacts.
  host.setModifiedTime = name => {
    const key = rel(name)
    check(oldFiles.has(key) && (key.endsWith('/.tsbuildinfo') || files.has(key)),
      'unexpected timestamp target: ' + key)
  }
  const create = host.createProgram
  host.createProgram = (names, options, compilerHost, old, diagnostics, refs) => {
    const text = oldFiles.get(rel(options.tsBuildInfoFile))
    check(text && !old && options.composite && options.emitDeclarationOnly && !options.noCheck &&
      !options.assumeChangesOnlyAffectDirectDependencies, 'unexpected root incremental project')
    const prior = ts.readBuilderProgram(options, {
      ...compilerHost, getBuildInfo: () => JSON.parse(text),
    })
    check(prior, 'incompatible root incremental state')
    return create(names, options, compilerHost, prior, diagnostics, refs)
  }
  host.afterProgramEmitAndDiagnostics = program => {
    const options = program.getCompilerOptions()
    const config = { options, fileNames: program.getProgram().getRootFileNames() }
    const emitted = new Set()
    for (const input of pending) {
      if (!config.fileNames.includes(input)) continue
      const names = ts.getOutputFileNames(config, input, false).map(rel)
      check(names.some(name => name.endsWith('.d.ts')), 'missing new declaration')
      for (const name of names) {
        check(!oldFiles.has(name) && !emitted.has(name) && files.has(name), 'missing or overlapping new output')
        emitted.add(name)
      }
      pending.delete(input)
    }
    for (const name of ts.getAllProjectOutputs(config, false)) {
      const key = rel(name)
      check((oldFiles.has(key) || emitted.has(key)) && !outputs.has(key), 'project output changed: ' + key)
      outputs.add(key)
      if (!files.has(key)) record(name, oldFiles.get(key), false)
    }
  }
  return () => check(!pending.size && files.size === outputs.size &&
    [...oldFiles.keys()].every(k => outputs.has(k)), 'incomplete root delta')
}

// Compile into a virtual output tree. This also masks old or half-written
// declarations in the publisher's checkout. No write is delegated to ts.sys.
function build(ts, web, baseline, added) {
  const output = key => web ? key === webInfo : dist.test(key)
  const files = new Map(), dirs = new Set(), probes = new Map()
  const sys = { ...ts.sys }
  const deny = () => { throw new Error('unexpected compiler mutation') }
  sys.deleteFile = sys.setModifiedTime = deny
  sys.createDirectory = p => {
    check(!web && dist.test(rel(p)), 'unexpected output directory: ' + p)
    dirs.add(rel(p))
  }
  sys.writeFile = (p, text, bom) => {
    const key = rel(p)
    check(output(key) && !files.has(key), 'unexpected output: ' + key)
    files.set(key, (bom ? '\uFEFF' : '') + text)
    for (let d = path.dirname(key); dist.test(d); d = path.dirname(d)) dirs.add(d)
  }
  sys.getModifiedTime = p => output(rel(p)) ? undefined : ts.sys.getModifiedTime(p)
  for (const method of methods) {
    sys[method] = (p, ...rest) => {
      const key = rel(p)
      if (output(key)) {
        if (method === 'readFile') return files.get(key)
        if (method === 'fileExists') return files.has(key)
        if (method === 'directoryExists') return dirs.has(key)
        if (method === 'realpath') return path.resolve(p)
        throw new Error('unsupported output probe: ' + key)
      }
      const result = ts.sys[method](p, ...rest)
      check(!rest.includes(null), 'unexpected null compiler argument: ' + method)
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
  // Feed previous state to TypeScript *in memory* only. An incremental root
  // starts with every output missing. Use TS's missing-output path so it
  // initializes its internal timestamp records even for unchanged projects;
  // force:true skips that bookkeeping. finish rejects any skipped project.
  const host = ts.createSolutionBuilderHost(sys)
  const finish = baseline && !web ? incrementalRoot(ts, host, baseline, files, sys.writeFile, added) : undefined
  if (baseline && web) {
    const create = host.createProgram
    host.createProgram = (names, options, compilerHost, old, diagnostics, refs) => {
      check(web && !old && options.noEmit && options.incremental && !options.noCheck &&
        !options.assumeChangesOnlyAffectDirectDependencies && !refs?.length &&
        rel(options.tsBuildInfoFile) === webInfo, 'unexpected incremental project')
      const prior = ts.readBuilderProgram(options, {
        ...compilerHost, getBuildInfo: () => JSON.parse(baseline.text),
      })
      check(prior, 'incompatible incremental state')
      return create(names, options, compilerHost, prior, diagnostics, refs)
    }
  }
  const builder = ts.createSolutionBuilder(host, [web ? webProject : 'tsconfig.json'], { force: !finish })
  check(builder.build() === ts.ExitStatus.Success, 'solution build failed')
  finish?.()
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

// The web project is NOT referenced by the root solution. It has no outputs
// consumed by another project and must never be restored as a declaration tree.
function independentWeb(config) {
  return config?.compilerOptions?.noEmit === true && config.compilerOptions.incremental === true &&
    !config.compilerOptions.noCheck && !config.extends && !config.references?.length
}
function validateWeb(ts, data) {
  check(data.probes.length && data.files.length === 1 && data.files[0][0] === webInfo, 'unexpected web output')
  const config = ts.readConfigFile(webProject, ts.sys.readFile).config
  check(independentWeb(config), 'not an independent noEmit project')
  const info = JSON.parse(data.files[0][1])
  check(info.version === ts.version && info.fileNames?.length && info.fileInfos?.length === info.fileNames.length &&
    !info.errors && !info.emitDiagnosticsPerFile && !info.checkPending, 'incomplete web build info')
}

function installWeb(ts, data) {
  const parent = path.resolve(path.dirname(webInfo))
  check(fs.realpathSync(parent) === parent, 'linked web project')
  const tmp = path.join(parent, '.v5-web-' + randomUUID())
  // Only this private, newly created inode is linked, never the snapshot or
  // a donor. link is atomic no-replace even if another writer wins the race.
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    try { fs.writeFileSync(fd, data.files[0][1]) } finally { fs.closeSync(fd) }
    replay(ts, data.probes)
    check(fs.realpathSync(parent) === parent, 'linked web project')
    fs.linkSync(tmp, webInfo)
  } finally {
    fs.unlinkSync(tmp)
  }
}

// Two private generations. The cache inode's mtime is an eviction hint
// only, never evidence; the checkout's timestamps are never adjusted.
function snapshot(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    check(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) &&
      stat.size <= 256 * 1024 * 1024, 'invalid snapshot file')
    const bytes = fs.readFileSync(fd)
    check(hash(bytes.subarray(64)) === bytes.subarray(0, 64).toString(), 'damaged snapshot')
    return { stat, bytes }
  } finally {
    fs.closeSync(fd)
  }
}

// Mark only a verified, installed hit. Do not rewrite a large snapshot or
// race a sibling's rename by swapping the two files on every restore.
function noteHit({ file, stat }) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const current = fs.fstatSync(fd)
      if (current.dev === stat.dev && current.ino === stat.ino && current.nlink === 1 &&
          current.isFile() && current.uid === process.getuid() && !(current.mode & 0o077)) {
        fs.futimesSync(fd, current.atime, new Date())
      }
    } finally { fs.closeSync(fd) }
  } catch { /* best effort: a read-only or replaced cache cannot fail an install */ }
}

function keepPrevious(slot, next) {
  const previous = slot + '.previous'
  try {
    if (fs.lstatSync(previous).mtimeMs > fs.lstatSync(slot).mtimeMs) {
      return !snapshot(previous).bytes.subarray(0, 64).equals(next.subarray(0, 64))
    }
  } catch { /* absent or corrupt history should not evict a valid primary */ }
  return false
}

function replaceSnapshot(file, bytes) {
  const tmp = file + '.' + randomUUID()
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

function isolatedModule(ts, name) {
  const file = ts.createSourceFile(name, fs.readFileSync(name, 'utf8'), ts.ScriptTarget.Latest)
  const ambient = node => ts.isModuleDeclaration(node) || ts.forEachChild(node, ambient)
  return ts.isExternalModule(file) && !file.isDeclarationFile && !file.hasNoDefaultLib &&
    !file.referencedFiles.length && !file.libReferenceDirectives.length &&
    !file.typeReferenceDirectives.length && !ambient(file)
}

function main(mode, web, installHere = false, plan) {
  check(mode === 'publish' || mode === 'restore', 'expected publish, publish-web, restore or restore-web')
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
  const scope = digest([path.dirname(root), compiler, process.version])
  const slot = path.join(cache, scope + (web ? '.web.gz' : '.gz'))
  if (mode === 'restore' && !fs.existsSync(slot)) return 'cold: no snapshot'
  const identity = digest([hash(fs.readFileSync(new URL(import.meta.url))), hash(fs.readFileSync(compiler))])
  const ts = local('typescript')
  if (mode === 'publish') {
    const baseline = plan?.baseline
    if (baseline) check(baseline.identity === identity && installHere, 'stale incremental plan')
    const data = build(ts, web, baseline, baseline?.added)
    const groups = web ? validateWeb(ts, data) : validate(ts, data)
    if (baseline?.added?.size) {
      const checked = deltaCandidate(ts, false, data)
      for (const name of baseline.added) {
        const p = relativeNames(name)
        check(checked?.sources.has(p) && data.probes.some(([method, [input], value]) =>
          method === 'readFile' && input === p && typeof value === 'string'), 'new module not checked')
      }
    }
    if (installHere) {
      if (web) installWeb(ts, data)
      else install(ts, data, groups)
    } else {
      replay(ts, data.probes)
    }
    const payload = gzipSync(JSON.stringify({ identity, ...data }), { level: 1 })
    const next = Buffer.concat([Buffer.from(hash(payload)), payload])
    try {
      // A/B/A/C/A: keep hot A instead of blindly replacing it with B.
      if (!keepPrevious(slot, next)) {
        const { bytes } = snapshot(slot)
        if (!bytes.subarray(0, 64).equals(next.subarray(0, 64))) replaceSnapshot(slot + '.previous', bytes)
      }
    } catch { /* missing/damaged old slot: no promotion */ }
    replaceSnapshot(slot, next)
    if (web) return 'published web: ' + data.probes.length + ' probes' +
      (baseline ? ', rechecked delta: ' + baseline.count + ' source(s)' : '')
    return 'published: ' + groups.size + ' packages, ' + data.files.length + ' files, ' + data.probes.length + ' probes' +
      (baseline ? ', rechecked root delta: ' + baseline.count + ' source(s)' : '')
  }
  let groups, data, miss, hit
  for (const file of [slot, slot + '.previous']) {
    try {
      const { bytes, stat } = snapshot(file)
      hit = { file, stat }
      const payload = bytes.subarray(64)
      data = JSON.parse(gunzipSync(payload, { maxOutputLength: 256 * 1024 * 1024 }))
      check(data.identity === identity, 'compiler or helper changed')
      groups = web ? validateWeb(ts, data) : validate(ts, data)
      const delta = plan && deltaCandidate(ts, web, data)
      if (delta && !web) delta.added = new Set()
      replay(ts, data.probes, delta)
      if (delta?.added) {
        for (const name of delta.added) {
          check(isolatedModule(ts, name), 'input changed: not an isolated module')
        }
      }
      if (delta?.changed.size) {
        const count = delta.changed.size
        if (!plan.baseline || plan.baseline.count > count) {
          plan.baseline = web
            ? { text: data.files[0][1], count, identity }
            : { files: data.files, added: delta.added, count, identity }
        }
        // Still prefer an exact previous generation over incremental work.
        throw new Error('input changed: solution source text')
      }
      break
    } catch (e) {
      // A corrupt or incompatible primary is a hard miss. Only different
      // source inputs justify replaying an independently verified generation.
      if (file !== slot || !e.message.startsWith('input changed:')) return 'cold: ' + (miss || e.message)
      miss = e.message
    }
  }
  if (web) {
    installWeb(ts, data)
    noteHit(hit)
    return 'verified private web seed: ' + data.probes.length + ' probes'
  }
  install(ts, data, groups)
  noteHit(hit)
  return 'verified private seed: ' + groups.size + ' packages, ' + data.files.length + ' files'
}

// A root build has several mutually dependent outputs. Never mix our
// cold solution with *any* existing project, including a partial CLI run.
function rootOutputsAbsent() {
  const dirs = ['packages', 'packages/channels']
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue
    for (const child of fs.readdirSync(dir, {withFileTypes: true})) {
      if ((child.isDirectory() || child.isSymbolicLink()) &&
          fs.lstatSync(path.join(dir, child.name, 'dist-types'), {throwIfNoEntry: false})) return false
    }
  }
  return true
}

function warmRoot() {
  if (process.platform !== 'linux' || process.env.CI || process.env.GITHUB_ACTIONS ||
      process.env.OC_V5_WORKTREE_AUTO_ROOT === '0' || !privateTree('OC_V5_WORKTREE_AUTO_ROOT') ||
      !fs.existsSync('tsconfig.json') || !rootOutputsAbsent()) return
  const plan = {}
  const restored = main('restore', false, false, plan)
  // A missing or stale snapshot is never evidence. The cold SolutionBuilder
  // both produces the declarations for this tree and publishes the snapshot.
  // The CLI still runs, so edits after installation are typechecked too.
  console.log('  · root tsc ' + (restored.startsWith('cold:') ? main('publish', false, true, plan) : restored))
}

function privateTree(flag) {
  const stampPath = '.v5-worktree-cache.json'
  const meta = fs.lstatSync(stampPath, { throwIfNoEntry: false })
  if (!meta?.isFile() || meta.size > 8192 || !fs.lstatSync('.git', { throwIfNoEntry: false })?.isFile()) return false
  try {
    const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'))
    return stamp.fresh === 0 && stamp.method === 'symlink' &&
      (process.env[flag] === '1' || stamp.donor === '/opt/openclaude/openclaude-v5-selfhost')
  } catch { return false }
}

function isUnixSocket(p) {
  if (!p) return false
  try {
    return fs.statSync(p).isSocket()
  } catch {
    return false
  }
}

function poolOffloadReady() {
  const hostBin = process.env.OC_V5_POOL_HOST_BIN || '/home/agent/.local/bin/host'
  const poolSock = process.env.OC_V5_POOL_SOCK || '/run/oc-v5-pool/guest.sock'
  return !process.env.CI && !process.env.GITHUB_ACTIONS &&
    process.env.OC_V5_WORKTREE_AUTO_POOL !== '0' &&
    process.env.OC_V5_WORKTREE_AUTO_POOL_ACTIVE !== '1' &&
    fs.existsSync(path.join(root, 'scripts/v5-build-pool.py')) &&
    (fs.existsSync(hostBin) || isUnixSocket(poolSock))
}

// A tree can be created before a sibling finishes its cold check, then
// wait for admission for minutes. Re-probe only when npm really needs tsc.
// No background build or lock wait inside an admitted host slot. The normal
// npm scripts still run tsc -b (and, on build, Vite) after this hook.
function warmWeb() {
  if (process.env.OC_V5_WORKTREE_SKIP_WEB_TSC === '1') return
  const opt = process.env.OC_V5_WORKTREE_AUTO_WEB
  let plan
  if (process.platform !== 'linux' || process.env.CI || process.env.GITHUB_ACTIONS || opt === '0' ||
      !['prebuild', 'pretypecheck'].includes(process.env.npm_lifecycle_event) ||
      fs.lstatSync(webInfo, { throwIfNoEntry: false })) return
  if (!privateTree('OC_V5_WORKTREE_AUTO_WEB')) return
  try {
    const web = createRequire(path.resolve(webProject))
    if (web.resolve('typescript') !== local.resolve('typescript') ||
        fs.realpathSync(path.dirname(webInfo)) !== path.resolve(path.dirname(webInfo))) return
    const cfg = local('typescript').readConfigFile(webProject, local('typescript').sys.readFile).config
    if (!independentWeb(cfg) || cfg.compilerOptions.tsBuildInfoFile !== 'tsconfig.tsbuildinfo') return
    if (!cfg.compilerOptions.assumeChangesOnlyAffectDirectDependencies) plan = {}
  } catch {
    return // no eligible private worktree: use the normal CLI
  }
  const result = main('restore', true, false, plan)
  if (!result.startsWith('cold:')) {
    console.log('  · web tsc ' + result)
    return
  }
  if (poolOffloadReady()) {
    console.log('  · web tsc cold: deferring to build-pool')
    return
  }
  // No cache lock or wait inside a host slot. Only this successful compile's
  // own outputs can be installed, after replaying the new probe set.
  console.log('  · web tsc ' + main('publish', true, true, plan))
}

try {
  const mode = process.argv[2]
  if (mode === 'pool-publish' || mode === 'pool-restore') {
    const { poolSeed } = await import('./v5_pool_seed.mjs')
    poolSeed(mode, process.argv[3], { build, check, deltaCandidate, digest, hash, install, local, replay, rootOutputsAbsent, validate })
  } else if (mode === 'warm-root') {
    warmRoot()
  } else if (mode === 'warm-web') {
    warmWeb()
  } else if (mode === 'restore-web' || mode === 'publish-web') {
    console.log('  · web tsc ' + main(mode.split('-')[0], true))
  } else {
    console.log('  · tsc ' + main(mode, false))
    if (mode === 'restore' && fs.existsSync(webProject)) console.log('  · web tsc ' + main('restore', true))
  }
} catch (e) {
  console.error('tsc seed: ' + e.message)
  process.exitCode = 1
}
