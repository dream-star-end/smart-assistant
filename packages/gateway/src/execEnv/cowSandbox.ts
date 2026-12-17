/** OCP-05: private staged copy, no host execution fallback. */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants as fs } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, opendir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { createLimitRegistry } from '@openclaude/kernel'
import type { ArtifactStore } from '@openclaude/storage'

export interface CowSandboxLimits {
  timeoutMs?: number
  maxOutputBytes?: number
  maxWorkspaceBytes?: number
  maxEntries?: number
  probeTimeoutMs?: number
  maxProbeBytes?: number
}

function budgets(overrides: CowSandboxLimits = {}) {
  const registry = createLimitRegistry()
  function budget(key: keyof CowSandboxLimits, unit: string, fallback: number, rationale: string) {
    const value = overrides[key] ?? fallback
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(key)
    const id = 'gateway.cow.' + key.toLowerCase()
    registry.register({ id, unit, value, rationale, domain: 'gateway.cow', tier: 'L2_budget',
      tunable: true, owner: 'gateway', onHit: 'fail_loud' })
    return registry.resolve(id)
  }
  return {
    runtime: budget('timeoutMs', 'ms', 60_000, 'Reap runaway sandbox process groups'),
    output: budget('maxOutputBytes', 'bytes', 4 * 1024 ** 2, 'Bound combined stdout and stderr'),
    bytes: budget('maxWorkspaceBytes', 'bytes', 64 * 1024 ** 2, 'Bound whole-file staging and diff capture'),
    entries: budget('maxEntries', 'entries', 50_000, 'Bound traversal and manifest metadata'),
    probe: budget('probeTimeoutMs', 'ms', 3_000, 'Bound binary discovery latency'),
    banner: budget('maxProbeBytes', 'bytes', 4096, 'Bound binary version banner'),
  }
}

export interface CowFile {
  path: string
  digest: string
  bytes: number
  executable: boolean
}
export interface CowDiffManifest {
  created: CowFile[]
  modified: CowFile[]
  /** Deleted files carry the pre-image digest. Directories have no independent content. */
  deleted: CowFile[]
}

interface Invocation {
  command: string
  args?: readonly string[]
  networkMode?: 'none' | 'proxy-only'
  /** Trusted host path to a private credential proxy Unix socket, never a host netns. */
  proxySocketPath?: string
  /** Trusted host path to the node binary used by the proxy-only loopback relay. */
  nodeBinary?: string
}
export interface CowSandboxOptions extends Invocation {
  workspaceDir: string
  /** Host policy only. Never populate from tool input or the staged tree. */
  bwrapPath?: string
  stagingParent?: string
  limits?: CowSandboxLimits
  artifactStore?: Pick<ArtifactStore, 'put'>
}

function absolute(path: string) {
  if (!isAbsolute(path) || path === '/' || path.includes('\0') || normalize(path) !== path ||
      path.includes('\\') || path.endsWith('/')) throw new Error('Invalid absolute sandbox path')
  return path
}

export function buildCleanSandboxEnv(): NodeJS.ProcessEnv {
  // No inherited keys or values, including loader and language runtime options.
  return { PATH: '/usr/bin:/bin', HOME: '/tmp', TMPDIR: '/tmp', LANG: 'C.UTF-8', TZ: 'UTC' }
}

// Inside the private netns, only the selected socket crosses the boundary.
// argv is data, not interpolated code. The relay has no secret or host network access.
const loopbackRelay = String.raw`
const net = require('node:net')
const { spawn } = require('node:child_process')
const server = net.createServer(client => {
  const peer = net.connect('/run/ocp.sock')
  client.on('error', () => client.destroy()).on('close', () => peer.destroy())
  peer.on('error', () => peer.destroy()).on('close', () => client.destroy())
  client.pipe(peer).pipe(client)
})
server.listen(0, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + server.address().port
  const env = { ...process.env, HTTP_PROXY: url, http_proxy: url, OCP_PROXY_URL: url }
  const child = spawn(process.argv[1], process.argv.slice(2), { env, stdio: 'inherit' })
  child.on('error', () => process.exit(1))
  child.on('exit', code => process.exit(code ?? 1))
})
`

export function buildCowSandboxBwrapArgs(opts: Invocation & { stagingDir: string; hasLib64?: boolean }) {
  const command = [opts.command, ...(opts.args ?? [])]
  if (!opts.command || command.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error('Invalid sandbox argv')
  }
  if (opts.networkMode !== undefined && !['none', 'proxy-only'].includes(opts.networkMode)) {
    throw new Error('Invalid sandbox network mode')
  }
  const args = [
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
    '--die-with-parent', '--cap-drop', 'ALL',
  ]
  for (const dir of ['/usr', '/bin', '/lib', ...(opts.hasLib64 ? ['/lib64'] : [])]) {
    args.push('--ro-bind', dir, dir)
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--bind', absolute(opts.stagingDir), '/workspace', '--chdir', '/workspace')
  if (opts.networkMode === 'proxy-only') {
    if (!opts.proxySocketPath) throw new Error('Missing private proxy socket')
    const hostNode = absolute(opts.nodeBinary ?? '/usr/bin/node')
    const inSystemMount =
      hostNode.startsWith('/usr/') || hostNode.startsWith('/bin/') ||
      hostNode.startsWith('/lib/') || (opts.hasLib64 && hostNode.startsWith('/lib64/'))
    const sandboxNode = inSystemMount ? hostNode : '/run/ocp-node'
    args.push('--dir', '/run', '--ro-bind', absolute(opts.proxySocketPath), '/run/ocp.sock')
    if (!inSystemMount) args.push('--ro-bind', hostNode, sandboxNode)
    args.push('--', sandboxNode, '-e', loopbackRelay, '--')
    if (!inSystemMount && command[0] === hostNode) command[0] = sandboxNode
  } else {
    if (opts.proxySocketPath !== undefined) throw new Error('Unexpected proxy socket')
    args.push('--')
  }
  return [...args, ...command]
}

function execute(binary: string, args: string[], timeoutMs: number, outputBytes: number) {
  return new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve, reject) => {
    const child = spawn(binary, args, {
      detached: true, cwd: '/', env: buildCleanSandboxEnv(), stdio: ['ignore', 'pipe', 'pipe'],
    })
    let failure: Error | undefined
    function stop(error: Error) {
      if (failure) return
      failure = error
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        }
      }
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const timer = setTimeout(() => stop(new Error('Sandbox timeout')), timeoutMs)
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    let size = 0
    function collect(stream: NodeJS.ReadableStream, target: Buffer[]) {
      stream.on('error', stop).on('data', (data: Buffer) => {
        size += data.length
        if (size > outputBytes) stop(new Error('Sandbox output limit exceeded'))
        else target.push(data)
      })
    }
    collect(child.stdout, stdout)
    collect(child.stderr, stderr)
    child.once('error', stop)
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer)
      if (failure) reject(failure)
      else if (exitCode === null) reject(new Error('Sandbox terminated: ' + signal))
      else resolve({ stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), exitCode })
    })
  })
}

export async function detectBwrapInfo(bwrapPath?: string, limits?: CowSandboxLimits) {
  const { probe, banner } = budgets(limits)
  for (const path of bwrapPath === undefined ? ['/usr/bin/bwrap', '/bin/bwrap'] : [absolute(bwrapPath)]) {
    const binary = await realpath(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!binary) continue
    const { stdout, stderr, exitCode } = await execute(binary, ['--version'], probe, banner)
    const match = /^(?:bubblewrap|bwrap) (\d+)\.(\d+)\.(\d+)(?:[-+~]\S+)?$/.exec((stdout || stderr).trim())
    if (exitCode || !match) throw new Error('Invalid bwrap version')
    const [major, minor, patch] = match.slice(1).map(Number)
    if (!major && (minor < 4 || (minor === 4 && patch < 1))) throw new Error('Unsupported bwrap version')
    return { path: binary, version: match.slice(1).join('.') }
  }
  throw new Error('Missing bwrap binary')
}

type Tree = Map<string, CowFile>
type Visitor = (file: CowFile, data: Buffer) => Promise<void>

async function checkedDir(dir: string) {
  if (await realpath(absolute(dir)) !== dir || !(await lstat(dir)).isDirectory()) {
    throw new Error('Expected real workspace directory without symlinks')
  }
  return dir
}

// Traverse relative to pinned directory FDs, not previously checked string paths.
// Reject all links, including hardlinks, special files and ambiguous names.
async function openRoot(root: string) {
  const flags = fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_DIRECTORY
  let handle = await open('/', flags)
  try {
    for (const component of absolute(root).slice(1).split('/')) {
      const next = await open('/proc/self/fd/' + handle.fd + '/' + component, flags)
      await handle.close()
      handle = next
    }
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

async function snapshot(root: string, limit: ReturnType<typeof budgets>, visit?: Visitor, copyTo?: string) {
  const tree: Tree = new Map()
  let entries = 0, bytes = 0
  const flags = fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK
  async function walk(dir: string, prefix: string) {
    const handle = prefix ? await open(dir, flags | fs.O_DIRECTORY) : await openRoot(dir)
    try {
      const pinned = '/proc/self/fd/' + handle.fd
      for await (const entry of await opendir(pinned)) {
        if (++entries > limit.entries) throw new Error('Workspace entry limit exceeded')
        const name = entry.name
        if (!name || name === '.' || name === '..' || /[\\/\0\uFFFD]/.test(name)) {
          throw new Error('Invalid workspace entry')
        }
        const relative = prefix + name
        const source = join(pinned, name)
        const info = await lstat(source)
        if (info.isDirectory()) {
          if (copyTo) await mkdir(join(copyTo, relative), { mode: 0o700 })
          await walk(source, relative + '/')
          continue
        }
        if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe workspace link or special file')
        const fd = await open(source, flags)
        try {
          const stat = await fd.stat()
          if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== info.ino || stat.dev !== info.dev) {
            throw new Error('Unsafe workspace file change')
          }
          bytes += stat.size
          if (bytes > limit.bytes) throw new Error('Workspace byte limit exceeded')
          const data = Buffer.alloc(stat.size)
          let offset = 0
          while (offset < data.length) {
            const { bytesRead } = await fd.read(data, offset, data.length - offset, offset)
            if (!bytesRead) throw new Error('Workspace file shrank')
            offset += bytesRead
          }
          if ((await fd.stat()).size !== data.length) throw new Error('Workspace file changed')
          const digest = 'sha256:' + createHash('sha256').update(data).digest('hex')
          const file = { path: relative, digest, bytes: data.length, executable: !!(stat.mode & 0o111) }
          tree.set(relative, file)
          if (copyTo) await writeFile(join(copyTo, relative), data, { flag: 'wx', mode: file.executable ? 0o700 : 0o600 })
          if (visit) await visit(file, data)
        } finally { await fd.close() }
      }
    } finally { await handle.close() }
  }
  await walk(await checkedDir(root), '')
  return tree
}

function diff(before: Tree, after: Tree): CowDiffManifest {
  const manifest: CowDiffManifest = { created: [], modified: [], deleted: [] }
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(path), current = after.get(path)
    if (!current) manifest.deleted.push(old!)
    else if (!old) manifest.created.push(current)
    else if (current.digest !== old.digest || current.executable !== old.executable) manifest.modified.push(current)
  }
  return manifest
}

export async function captureDiffToArtifactStore(
  store: Pick<ArtifactStore, 'put'>, stagingDir: string, manifest: CowDiffManifest, limits?: CowSandboxLimits,
) {
  const pending = new Map<string, CowFile>()
  const seen = new Set<string>()
  for (const file of [...manifest.created, ...manifest.modified, ...manifest.deleted]) {
    if (seen.has(file.path) || file.path.split(/[\\/]/).some(part => !part || part === '.' || part === '..') ||
        file.path.includes('\\') || file.path.includes('\0')) throw new Error('Invalid manifest path')
    seen.add(file.path)
  }
  for (const file of [...manifest.created, ...manifest.modified]) pending.set(file.path, file)
  await snapshot(stagingDir, budgets(limits), async (file, data) => {
    const expected = pending.get(file.path)
    if (!expected) return
    if (expected.digest !== file.digest || expected.bytes !== file.bytes ||
        expected.executable !== file.executable) throw new Error('Stale manifest')
    const result = await store.put(data, { path: file.path })
    if (result.digest !== file.digest || result.bytes !== file.bytes) throw new Error('Artifact integrity failure')
    pending.delete(file.path)
  })
  if (pending.size) throw new Error('Missing staged artifact')
}

// The payload may have removed directory traversal permissions. Only touch
// directories in the private tree, after the entire PID namespace has exited.
async function cleanup(root: string) {
  async function restore(dir: string) {
    await chmod(dir, 0o700)
    for await (const entry of await opendir(dir)) {
      if (!entry.isDirectory()) continue
      const child = join(dir, entry.name)
      if ((await lstat(child)).isDirectory()) await restore(child)
    }
  }
  try { await rm(root, { recursive: true, force: true }) }
  catch (error) {
    if (!['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    await restore(root)
    await rm(root, { recursive: true, force: true })
  }
}

export async function runInCowSandbox(options: CowSandboxOptions) {
  const opts = { ...options, args: [...(options.args ?? [])], limits: { ...options.limits } }
  const limit = budgets(opts.limits)
  const root = await checkedDir(opts.workspaceDir)
  const parent = await checkedDir(opts.stagingParent ?? tmpdir())
  if (parent === root || parent.startsWith(root + '/')) throw new Error('Staging inside workspace')
  if (opts.proxySocketPath !== undefined) {
    const path = absolute(opts.proxySocketPath)
    if (await realpath(path) !== path || !(await lstat(path)).isSocket()) throw new Error('Invalid proxy socket')
  }
  const info = await detectBwrapInfo(opts.bwrapPath, opts.limits)
  const stagingDir = await mkdtemp(join(parent, 'ocp-cow-'))
  try {
    const before = await snapshot(root, limit, undefined, stagingDir)
    const hasLib64 = await lstat('/lib64').then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return false
    })
    const nodeBinary = opts.networkMode === 'proxy-only'
      ? await realpath(absolute(opts.nodeBinary ?? process.execPath))
      : undefined
    const args = buildCowSandboxBwrapArgs({ ...opts, stagingDir, hasLib64, ...(nodeBinary ? { nodeBinary } : {}) })
    const result = await execute(info.path, args, limit.runtime, limit.output)
    if (result.exitCode !== 0) throw new Error('Sandbox exited with code ' + result.exitCode)
    const manifest = diff(before, await snapshot(stagingDir, limit))
    if (opts.artifactStore) await captureDiffToArtifactStore(opts.artifactStore, stagingDir, manifest, opts.limits)
    return { ...result, manifest }
  } finally {
    await cleanup(stagingDir)
  }
}
