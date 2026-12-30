import { nodeMemoryError } from './execEnv/remoteNodeMemory.js'
/** v5-dev host-only transport. SSH exec stdio; Claude's PTY is created by the original host/tmux. */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { postControlFrame } from './transport/relayHttp.js'
import { dirname, isAbsolute } from 'node:path'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import type { RemoteNodeOs } from './remotePool/nodePlatform.js'

export interface Cc5InteractiveHostPort {
  /** Must launch the pinned original host once; only its original READY resolves ready. */
  start(): { stdin: Writable; stdout: Readable; ready: Promise<void> }
  /** Production hosts take the lane's session profile (tool catalog + prompt) before their one launch. */
  configure?(packet: Buffer): Promise<void>
  /** Reattach to an already-launched live remote session without re-running one-shot launch. */
  attach?(): { stdin: Writable; stdout: Readable; ready: Promise<void> }
  /** Opens the session-independent tool-socket channel; must not carry session data. */
  prepare?(): Promise<void>
  /** Independent identity-checked remote stop and absence proof, including failed startup. */
  stop(): Promise<{ remoteStopped: true }>
}

const MAX_BODY = 131072
const MAX_FRAME = 262144
const FAILED = 'CC5_INTERACTIVE_SSH_FAILED_OR_UNKNOWN'
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/
const USER = /^[a-z_][a-z0-9_-]{0,31}$/
const DARWIN_USER = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/
const DARWIN_PYTHON =
  /^\/(?:usr\/bin\/python3|opt\/homebrew\/bin\/python3(?:\.[0-9]{1,2})?|usr\/local\/bin\/python3(?:\.[0-9]{1,2})?|Library\/Frameworks\/Python\.framework\/Versions\/3\.[0-9]{1,2}\/bin\/python3(?:\.[0-9]{1,2})?|opt\/openclaude\/remote-driver\/bin\/python3)$/
const MODEL = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** Same account-directory name `host.py` accepts for `OC_BOX_CLAUDE_PROFILE`. */
const PROFILE_DIR = /^[a-z0-9][a-z0-9-]{0,31}$/
const DEFAULT_CC5_HOST = '136.86.172.84'
const DEFAULT_CC5_UPSTREAM_MODEL = 'claude-sonnet-5'
function requireHost(ok: unknown): asserts ok {
  if (!ok) throw new Error(FAILED)
}
type Cc5SshRole = 'launch' | 'tool-socket' | 'stop' | 'stop-socket' | 'prove-stopped' | 'reset' | 'provision' | 'session-profile'
/** A remote role exited non-zero; only the controller's fixed one-line label is kept. */
export class Cc5SshControlError extends Error {
  constructor(readonly remoteMessage: string) {
    super(FAILED)
  }
}

/**
 * Deployment-selected remote target for the interactive CC backend: one pool node,
 * profile and model offer, or the built-in single-host default.
 */
export interface RemoteCcTarget {
  host: string
  port: number
  user: string
  keyPath: string
  knownHostsPath: string
  /** Digest of the exact controller this target's guard was installed to accept. */
  controllerSha256: string
  taskRootPrefix: string
  /** CLI model handed to the remote session (`--model`). */
  upstreamModel: string
  /** Remote account directory `~/.claude-<profileDir>`; absent means the default login. */
  profileDir?: string
  /** Target node operating system (`'linux'` default, or `'darwin'` for macOS). */
  nodeOs?: RemoteNodeOs
  /** Optional validated remote home directory override (e.g. `/Users/<user>`). */
  homeDir?: string
  /** Validated remote Python 3 interpreter path (defaults to `/usr/bin/python3`). */
  pythonPath?: string
}

/**
 * Default target equivalent to the one fixed host this lane ran on before pool binding existed.
 * The digest defaults to the controller bytes this deployment ships; a pool node passes the
 * digest its guard was installed with, so drift between the two is then detected, not assumed.
 */
export function defaultRemoteCcTarget(input: {
  user: string
  keyPath: string
  knownHostsPath: string
  controllerPath: string
  controllerSha256?: string
  /** CLI model for the remote session; the default keeps the pre-pool Sonnet lane. */
  upstreamModel?: string
  nodeOs?: RemoteNodeOs
  homeDir?: string
  pythonPath?: string
}): RemoteCcTarget {
  const home =
    input.homeDir ??
    (input.nodeOs === 'darwin' ? `/Users/${input.user}` : `/home/${input.user}`)
  return Object.freeze({
    host: DEFAULT_CC5_HOST,
    port: 22,
    user: input.user,
    keyPath: input.keyPath,
    knownHostsPath: input.knownHostsPath,
    controllerSha256:
      input.controllerSha256 ??
      createHash('sha256').update(readFileSync(input.controllerPath)).digest('hex'),
    taskRootPrefix: `${home}/oc-agentremote-`,
    upstreamModel: input.upstreamModel ?? DEFAULT_CC5_UPSTREAM_MODEL,
    ...(input.nodeOs !== undefined ? { nodeOs: input.nodeOs } : {}),
    ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
    ...(input.pythonPath !== undefined ? { pythonPath: input.pythonPath } : {}),
  })
}
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
function object(bytes: Buffer): Record<string, unknown> {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  requireHost(value && typeof value === 'object' && !Array.isArray(value))
  return value
}
function decode(value: unknown): Buffer {
  requireHost(typeof value === 'string' && value.length <= MAX_FRAME)
  const bytes = Buffer.from(value, 'base64')
  requireHost(bytes.length > 0 && bytes.length <= MAX_BODY && bytes.toString('base64') === value)
  return bytes
}

export interface Cc5SshHostConfig {
  /** Trusted deployment metadata, never populated from a container or web request. */
  target: Readonly<RemoteCcTarget>
  taskRoot: string
  operationId: string
  runId: string
  controllerPath: string
  /** Private v5-dev Unix endpoint of this operation's Cc5Relay.toolServer. */
  toolSocketPath: string
}
export type Cc5SshSpawn = (argv: string[]) => ChildProcessWithoutNullStreams
interface Channel {
  child: ChildProcessWithoutNullStreams
  closed: Promise<void>
}
interface FixtureDependencies {
  /** Ordinary child processes in tests; production always uses the fixed SSH binary below. */
  spawn?: Cc5SshSpawn
  startupMs?: number
  controlMs?: number
  toolMs?: number
  stopMs?: number
}

export class Cc5SshHost implements Cc5InteractiveHostPort {
  private readonly input = new PassThrough()
  private readonly output = new PassThrough()
  private readonly abort = new AbortController()
  private readonly channels: Channel[] = []
  private readonly source: string
  private readonly spawnSsh: Cc5SshSpawn
  private readonly ready: Promise<void>
  private resolveReady!: () => void
  private rejectReady!: (reason: Error) => void
  private cancelSocketReady?: (error?: Error) => void
  private started = false
  private failed = false
  private closing = false
  private originalReady = false
  private stopPromise?: Promise<{ remoteStopped: true }>
  private toolChannel?: Channel
  private socketReady?: Promise<void>
  private hostChannel?: Channel
  private lastToolSequence = 0
  private toolBusy = false
  private startupTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly config: Readonly<Cc5SshHostConfig>,
    private readonly fixture: FixtureDependencies = {},
  ) {
    this.config = Object.freeze({ ...config })
    const target = config.target
    const nodeOs = target?.nodeOs ?? 'linux'
    const pythonPath = target?.pythonPath ?? '/usr/bin/python3'
    const validOs = nodeOs === 'linux' || nodeOs === 'darwin'
    const validUser =
      nodeOs === 'darwin'
        ? typeof target?.user === 'string' &&
          DARWIN_USER.test(target.user) &&
          !target.user.includes('..') &&
          target.user.toLowerCase() !== 'root'
        : typeof target?.user === 'string' && USER.test(target.user) && target.user !== 'root'
    const validPython =
      nodeOs === 'darwin' ? DARWIN_PYTHON.test(pythonPath) : pythonPath === '/usr/bin/python3'
    requireHost(
      target &&
        validOs &&
        HOST.test(target.host) &&
        Number.isInteger(target.port) &&
        target.port > 0 &&
        target.port <= 65535 &&
        validUser &&
        validPython &&
        MODEL.test(target.upstreamModel) &&
        (target.profileDir === undefined || PROFILE_DIR.test(target.profileDir)) &&
        /^[0-9a-f]{64}$/.test(target.controllerSha256) &&
        config.taskRoot.startsWith(target.taskRootPrefix) &&
        /^[a-z0-9-]{16,40}$/.test(config.taskRoot.slice(target.taskRootPrefix.length)) &&
        UUID.test(config.operationId) &&
        UUID.test(config.runId) &&
        isAbsolute(config.toolSocketPath) &&
        Buffer.byteLength(config.toolSocketPath) <= 100,
    )
    // No private key contents are opened/read. Only metadata of the new dedicated key is checked.
    for (const [path, privateKey] of [
      [target.keyPath, true],
      [target.knownHostsPath, false],
    ] as const) {
      requireHost(isAbsolute(path))
      const st = lstatSync(path)
      requireHost(
        st.isFile() &&
          st.uid === process.getuid?.() &&
          st.nlink === 1 &&
          st.size > 0 &&
          (privateKey ? (st.mode & 0o777) === 0o600 : (st.mode & 0o022) === 0),
      )
      if (privateKey) {
        const parent = lstatSync(dirname(path))
        requireHost(parent.isDirectory() && parent.uid === st.uid && (parent.mode & 0o077) === 0)
      }
    }
    requireHost(isAbsolute(config.controllerPath))
    const fd = openSync(
      config.controllerPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const st = fstatSync(fd)
      requireHost(
        st.isFile() &&
          st.uid === process.getuid?.() &&
          st.nlink === 1 &&
          (st.mode & 0o022) === 0 &&
          st.size > 0 &&
          st.size <= MAX_BODY,
      )
      const bytes = readFileSync(fd)
      // The digest is computed from the bytes about to be sent; the target declares the
      // exact controller its guard was installed to accept.
      requireHost(createHash('sha256').update(bytes).digest('hex') === config.target.controllerSha256)
      this.source = bytes.toString('base64')
    } finally {
      closeSync(fd)
    }
    this.spawnSsh =
      fixture.spawn ??
      ((argv) =>
        spawn('/usr/bin/ssh', argv, {
          stdio: 'pipe',
          env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        }))
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    // stop-before-start and failed construction never produce an unhandled rejection.
    void this.ready.catch(() => {})
  }
  private deadline(name: 'startupMs' | 'controlMs' | 'toolMs' | 'stopMs', normal: number): number {
    const value = this.fixture[name] ?? normal
    requireHost(Number.isInteger(value) && value > 0 && value <= normal)
    return value
  }
  private argv(role: Cc5SshRole): string[] {
    const target = this.config.target
    const command = `exec(compile(__import__('base64').b64decode('${this.source}'),'cc5-task-controller','exec'))`
    const pythonPath = target.pythonPath ?? '/usr/bin/python3'
    const remote = [pythonPath, '-I', '-B', '-c', command, role, this.config.taskRoot]
    if (role === 'launch') {
      remote.push('--model', target.upstreamModel)
      if (target.profileDir) remote.push('--profile', target.profileDir)
    }
    return [
      '-F',
      'none',
      '-T',
      '-p',
      String(target.port),
      '-o',
      'BatchMode=yes',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'ConnectionAttempts=1',
      '-o',
      'ConnectTimeout=15',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'ServerAliveInterval=10',
      '-o',
      'ServerAliveCountMax=2',
      '-i',
      target.keyPath,
      '-o',
      `UserKnownHostsFile=${target.knownHostsPath}`,
      '-l',
      target.user,
      target.host,
      remote.map(quote).join(' '),
    ]
  }
  private channel(role: 'launch' | 'tool-socket'): Channel {
    requireHost(!this.closing)
    const child = this.spawnSsh(this.argv(role))
    const channel = {
      child,
      closed: new Promise<void>((resolve) => child.once('close', () => resolve())),
    }
    let errorBuffer = ''
    child.stderr.on('data', (chunk: Buffer) => {
      // Do not expose raw stderr; only this exact pinned-controller admission record is public.
      errorBuffer = (errorBuffer + chunk.toString('utf8')).slice(-16384)
      for (const line of errorBuffer.split('\n').slice(0,-1)) {
        const match = /^(REMOTE_NODE_MEMORY_EXHAUSTED|REMOTE_NODE_TASKS_EXHAUSTED) activeSessions=([0-9]{1,4})$/.exec(line)
        if (match) this.fail(nodeMemoryError(Number(match[2]), match[1] as 'REMOTE_NODE_MEMORY_EXHAUSTED' | 'REMOTE_NODE_TASKS_EXHAUSTED'))
      }
      errorBuffer = errorBuffer.slice(errorBuffer.lastIndexOf('\n') + 1)
    })
    this.channels.push(channel)
    child.once('error', () => this.fail())
    child.once('close', () => {
      if (!this.closing) this.fail()
    })
    child.stdin.on('error', () => {
      if (!this.closing) this.fail()
    })
    child.stdout.on('error', () => {
      if (!this.closing) this.fail()
    })
    child.stderr.on('error', () => {
      if (!this.closing) this.fail()
    })
    return channel
  }
  /** Opens the tool-socket channel; the lane's profile must already be installed (see Cc5Relay). */
  prepare(): Promise<void> {
    requireHost(!this.started && !this.failed && !this.closing)
    this.startupTimer ??= setTimeout(() => this.fail(), this.deadline('startupMs', 65000))
    return this.openToolChannel()
  }
  start(): ReturnType<Cc5InteractiveHostPort['start']> {
    requireHost(!this.started && !this.failed && !this.closing)
    this.started = true
    this.startupTimer ??= setTimeout(() => this.fail(), this.deadline('startupMs', 65000))
    void Promise.resolve()
      .then(() => this.initialize())
      .catch(() => this.fail())
    return { stdin: this.input, stdout: this.output, ready: this.ready }
  }
  private fail(error = new Error(FAILED)): void {
    if (this.failed) return
    this.failed = true
    this.rejectReady(error)
    // Nothing has consumed the tool-socket yet when preparation fails; reject that promise too.
    this.cancelSocketReady?.(error)
    if (!this.closing) {
      // Before start() no listener is attached to the returned stdout: destroying it with an
      // error would escape as an uncaught exception. Preparation failures travel on prepare().
      if (this.started) this.output.destroy(error)
      void this.stop().catch(() => {})
    }
  }
  private openToolChannel(): Promise<void> {
    this.socketReady ??= this.startToolChannel()
    // Preparation may outlive a cancelled start; that never becomes an unhandled rejection.
    void this.socketReady.catch(() => {})
    return this.socketReady
  }
  private async startToolChannel(): Promise<void> {
    requireHost(!this.closing)
    this.toolChannel = this.channel('tool-socket')
    // Never expose the helper's raw stderr: it may contain remote exception text.
    this.toolChannel.child.stderr.resume()
    await new Promise<void>((resolve, reject) => {
      this.cancelSocketReady = (error) => reject(error ?? new Error(FAILED))
      let ready = false
      let pending = Buffer.alloc(0)
      this.toolChannel!.child.stdout.on('data', (chunk: Buffer) => {
        try {
          pending = Buffer.concat([pending, chunk])
          requireHost(pending.length <= MAX_FRAME)
          while (pending.includes(10)) {
            const index = pending.indexOf(10)
            const row = object(pending.subarray(0, index))
            pending = pending.subarray(index + 1)
            requireHost(!this.closing && row.version === 2)
            if (!ready) {
              requireHost(
                Object.keys(row).sort().join(',') ===
                  'kind,operationId,pid,runId,startTicks,version' &&
                  row.kind === 'socket-ready' &&
                  row.runId === this.config.runId &&
                  row.operationId === this.config.operationId &&
                  Number.isSafeInteger(row.pid) &&
                  (row.pid as number) > 1 &&
                  typeof row.startTicks === 'string' &&
                  /^\d+$/.test(row.startTicks),
              )
              ready = true
              resolve()
            } else {
              requireHost(
                Object.keys(row).sort().join(',') === 'body,kind,seq,version' &&
                  row.kind === 'tool-request' &&
                  row.seq === this.lastToolSequence + 1 &&
                  !this.toolBusy,
              )
              this.toolBusy = true // Burn before any HTTP delivery; no retry on unknown.
              const sequence = ++this.lastToolSequence
              const body = decode(row.body)
              void this.forwardTool(body, sequence).then(() => { this.toolBusy = false }).catch(() => this.fail())
            }
          }
        } catch {
          reject(new Error(FAILED))
          this.fail()
        }
      })
    })
    this.cancelSocketReady = undefined
  }
  private async initialize(): Promise<void> {
    await this.openToolChannel()
    requireHost(!this.closing) // A late helper READY cannot launch a TUI after cancellation.
    this.hostChannel = this.channel('launch')
    this.input.pipe(this.hostChannel.child.stdin)
    this.hostChannel.child.stdout.pipe(this.output, { end: false })
    let pending = Buffer.alloc(0)
    this.hostChannel.child.stderr.on('data', (chunk: Buffer) => {
      if (this.closing) return
      try {
        pending = Buffer.concat([pending, chunk])
        requireHost(pending.length <= 16384)
        while (pending.includes(10)) {
          const index = pending.indexOf(10)
          const line = new TextDecoder('utf-8', { fatal: true }).decode(pending.subarray(0, index))
          pending = pending.subarray(index + 1)
          // All other stderr, especially NOT_READY's following raw pane, is discarded.
          if (line.startsWith('BOX_INTERACTIVE_NOT_READY')) throw new Error(FAILED)
          const match = /^BOX_INTERACTIVE_READY plugins=([^\s]+) version=([^\s]+)$/.exec(line)
          if (match) {
            requireHost(!this.originalReady && match[1].split(',').includes('oc-bridge'))
            this.originalReady = true
            clearTimeout(this.startupTimer)
            this.resolveReady()
          }
        }
      } catch {
        this.fail()
      }
    })
  }
  private async forwardTool(body: Buffer, sequence: number): Promise<void> {
    requireHost(!this.closing && this.originalReady)
    const receipt = await new Promise<Buffer>((resolve, reject) => {
      const req = postControlFrame(
        {
          socketPath: this.config.toolSocketPath,
          path: '/roundtrip',
          payload: body,
          signal: this.abort.signal,
        },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_BODY) req.destroy(new Error(FAILED))
            else chunks.push(chunk)
          })
          res.once('error', () => reject(new Error(FAILED)))
          res.once('aborted', () => reject(new Error(FAILED)))
          res.once('end', () => {
            if (res.statusCode !== 200 || size === 0 || size > MAX_BODY) reject(new Error(FAILED))
            else resolve(Buffer.concat(chunks))
          })
        },
      )
      const timer = setTimeout(() => req.destroy(new Error(FAILED)), this.deadline('toolMs', 720000))
      req.once('error', () => reject(new Error(FAILED)))
      req.once('close', () => clearTimeout(timer))
      req.end(body)
    })
    requireHost(!this.closing)
    const response = Buffer.from(
      `${JSON.stringify({
        version: 2,
        kind: 'tool-response',
        seq: sequence,
        status: 200,
        body: receipt.toString('base64'),
      })}\n`,
    )
    requireHost(response.length <= MAX_FRAME)
    await new Promise<void>((resolve, reject) =>
      this.toolChannel!.child.stdin.write(response, (error) =>
        error ? reject(new Error(FAILED)) : resolve(),
      ),
    )
  }
  /**
   * Before this host's first start: end whatever an earlier owner left on the task root
   * (a master restart loses its SSH channels but not the remote tmux), then provision the
   * chat's root from `packet` (package-provision output). Idempotent for a known root.
   */
  async prepareTask(packet: Buffer): Promise<void> {
    requireHost(!this.started && !this.closing && packet.length > 0 && packet.length <= 2 * 1024 * 1024)
    const reset = await this.control('reset', 30000).catch(async (error: unknown) => {
      // A root that was never provisioned has nothing to reset.
      if (error instanceof Cc5SshControlError && error.remoteMessage === 'CC5_PREP_ERROR FileNotFoundError') return null
      throw error
    })
    requireHost(reset === null || reset.kind === 'task-reset')
    const provisioned = await this.control('provision', 30000, packet)
    requireHost(provisioned.kind === 'task-root-provisioned' && provisioned.root === this.config.taskRoot)
  }
  /** After prepareTask, before start: the lane's tool catalog and platform prompt (controller `session-profile`). */
  async configure(packet: Buffer): Promise<void> {
    requireHost(!this.started && !this.closing && packet.length > 0 && packet.length <= 4 * 1024 * 1024)
    // Tracked so a cancelled start cannot leave a late profile install behind on the remote.
    const installed = await this.control('session-profile', 30000, packet, true)
    requireHost(installed.kind === 'session-profile-installed' && installed.root === this.config.taskRoot)
  }
  private async control(
    role: Exclude<Cc5SshRole, 'launch' | 'tool-socket'>,
    remaining: number,
    input?: Buffer,
    track = false,
  ): Promise<Record<string, unknown>> {
    const child = this.spawnSsh(this.argv(role))
    if (track) {
      this.channels.push({ child, closed: new Promise<void>((resolve) => child.once('close', () => resolve())) })
    }
    const errors: Buffer[] = []
    child.stderr.on('data', (chunk: Buffer) => {
      // Only the controller's own one-line error label is kept, never pane/argv text.
      if (errors.reduce((n, b) => n + b.length, 0) < 4096) errors.push(chunk)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      // reset waits on the node for the old round's processes to exit; it has its own bound.
      const bound = role === 'reset' || role === 'provision' || role === 'session-profile' ? remaining : Math.min(remaining, this.deadline('controlMs', 15000))
      const timer = setTimeout(
        () => {
          child.kill('SIGKILL')
          reject(new Error(FAILED))
        },
        bound,
      )
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BODY) {
          child.kill('SIGKILL')
          reject(new Error(FAILED))
        } else chunks.push(chunk)
      })
      child.stdout.once('error', () => reject(new Error(FAILED)))
      child.once('error', () => {
        clearTimeout(timer)
        reject(new Error(FAILED))
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        try {
          if (code !== 0) {
            const line = Buffer.concat(errors).toString('utf8').split('\n')[0] ?? ''
            reject(new Cc5SshControlError(/^(CC5_PREP_ERROR [a-zA-Z0-9-]{1,80}|CC5_SSH_COMMAND_REJECTED)$/.test(line) ? line : ''))
            return
          }
          requireHost(size > 0 && size <= MAX_BODY)
          resolve(object(Buffer.concat(chunks)))
        } catch {
          reject(new Error(FAILED))
        }
      })
    })
  }
  stop(): Promise<{ remoteStopped: true }> {
    if (this.stopPromise) return this.stopPromise
    this.closing = true // No later READY/continuation can spawn another launch.
    clearTimeout(this.startupTimer)
    this.abort.abort()
    this.cancelSocketReady?.()
    this.rejectReady(new Error(FAILED))
    this.input.unpipe()
    this.input.destroy()
    this.stopPromise = this.stopOnce().catch((error) => {
      // Keep execution fenced, but a recovered transport may obtain a fresh independent proof.
      this.stopPromise = undefined
      throw error
    })
    return this.stopPromise
  }
  private async stopOnce(): Promise<{ remoteStopped: true }> {
    const end = Date.now() + this.deadline('stopMs', 65000)
    try {
      try {
        await this.control('stop', Math.max(1, end - Date.now()))
      } catch {
        /* Still clean both own channels. */
      }
      for (const channel of this.channels) channel.child.stdin.end()
      try {
        await this.control('stop-socket', Math.max(1, end - Date.now()))
      } catch {
        /* Proof remains mandatory. */
      }
      for (const channel of this.channels) {
        if (channel.child.exitCode === null) channel.child.kill('SIGTERM')
      }
      // Only an independent remote proof can return true; local SSH EOF/exit/signals cannot.
      while (Date.now() < end) {
        try {
          const proof = await this.control('prove-stopped', Math.max(1, end - Date.now()))
          requireHost(
            proof.remoteStopped === true &&
              proof.kind === 'verified-task-runtime-absent' &&
              proof.root === this.config.taskRoot,
          )
          return { remoteStopped: true }
        } catch {
          if (Date.now() + 250 >= end) break
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }
      throw new Error(FAILED)
    } finally {
      for (const channel of this.channels) {
        channel.child.stdin.destroy()
        channel.child.stdout.destroy()
        channel.child.stderr.destroy()
        if (channel.child.exitCode === null) channel.child.kill('SIGKILL')
      }
      this.output.end()
      await Promise.race([
        Promise.all(this.channels.map((channel) => channel.closed)),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ])
    }
  }
}
