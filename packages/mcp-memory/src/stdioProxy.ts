/**
 * Thin stdio ⇄ Unix-socket proxy for `oc-memory-daemon` (OCV5-1153 / P1-5b).
 *
 * Engine CLIs (CCB / Codex / Antigravity / Grok / ZCode) keep launching a plain MCP
 * stdio command; that command is now this proxy instead of a full Node + MCP SDK +
 * @openclaude/storage process. It pipes bytes between stdin/stdout and the daemon's
 * socket and nothing else — NO MCP SDK, NO storage, NO JSON-RPC parsing — so a
 * proxy costs ~12–15 MiB RSS / one short-lived PID instead of 45–60 MiB.
 *
 * Imports are restricted to node builtins plus the two pure helper modules
 * (daemonProtocol.ts, sessionContext.ts). Keep it that way: the proxy bundle size
 * is the whole point.
 *
 * Failure policy: every problem BEFORE the daemon acks (socket dir not private,
 * daemon cannot start, fingerprint mismatch, daemon busy, handshake timeout) falls
 * back to running the legacy per-session server as a child with inherited stdio —
 * never to a half-open transport. After the ack the socket is the transport; if it
 * dies the proxy exits so the engine sees an ordinary MCP disconnect (and reaps /
 * restarts exactly as it would for a crashed per-session server).
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'

import {
  DAEMON_PROTOCOL_VERSION,
  type DaemonAck,
  type DaemonHello,
  encodeLine,
  isDaemonModeEnabled,
  resolveDaemonSocketPath,
} from './daemonProtocol.js'
import { DAEMON_INHERIT_ENV_KEYS } from './sessionContext.js'

export interface StdioProxyOptions {
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly stdin: Readable
  readonly stdout: Writable
  /** Command that starts the full server: `[bin, ...args]`; `--daemon --socket p` is appended for the daemon. */
  readonly serverCmd: readonly string[]
  readonly uid?: number
  /** Overall budget for finding or starting a daemon. Default 8 s. */
  readonly startTimeoutMs?: number
  readonly onExit: (code: number) => void
}

const HANDSHAKE_TIMEOUT_MS = 5_000
const RETRY_DELAY_MS = 50

type ConnectResult =
  | { readonly kind: 'ok'; readonly socket: Socket; readonly leftover: Buffer }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'refused'; readonly reason: string }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const warn = (line: string): void => {
  try {
    process.stderr.write(`[oc-memory-proxy] ${line}\n`)
  } catch {
    /* stderr gone */
  }
}

/** The socket dir must be ours and private, or we refuse to send our env into it. */
function ensurePrivateSocketDir(dir: string, uid: number | undefined): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return false
    if (uid !== undefined && st.uid !== uid) return false
    if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700)
    return true
  } catch {
    return false
  }
}

function socketLooksTrusted(path: string, uid: number | undefined): boolean {
  try {
    const st = lstatSync(path)
    return st.isSocket() && (uid === undefined || st.uid === uid)
  } catch {
    return false
  }
}

function tryHandshake(socketPath: string, hello: DaemonHello): Promise<ConnectResult> {
  return new Promise((resolve) => {
    const socket = connect(socketPath)
    let settled = false
    let buf = Buffer.alloc(0)
    const finish = (r: ConnectResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
      if (r.kind !== 'ok') socket.destroy()
      else socket.pause()
      resolve(r)
    }
    const timer = setTimeout(
      () => finish({ kind: 'refused', reason: 'handshake timeout' }),
      HANDSHAKE_TIMEOUT_MS,
    )
    const onError = () => finish({ kind: 'unavailable' })
    const onClose = () => finish({ kind: 'refused', reason: 'daemon closed during handshake' })
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const nl = buf.indexOf(0x0a)
      if (nl < 0) return
      let ack: DaemonAck
      try {
        ack = JSON.parse(buf.subarray(0, nl).toString('utf8')) as DaemonAck
      } catch {
        return finish({ kind: 'refused', reason: 'malformed ack' })
      }
      if (ack?.type === 'oc-mcp-ack' && ack.ok === true && ack.v === DAEMON_PROTOCOL_VERSION) {
        return finish({ kind: 'ok', socket, leftover: buf.subarray(nl + 1) })
      }
      const reason = ack && ack.ok === false ? `${ack.code}: ${ack.message}` : 'unexpected ack'
      finish({ kind: 'refused', reason })
    }
    socket.once('connect', () => socket.write(encodeLine(hello)))
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
  })
}

/**
 * Sanitised env for a freshly spawned daemon: process-global keys + runtime basics +
 * daemon tunables ONLY. Session identity (agent id, session key, token files,
 * train-run id …) must never become the daemon's ambient environment.
 */
export function buildDaemonEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const daemonEnv: NodeJS.ProcessEnv = {}
  for (const key of DAEMON_INHERIT_ENV_KEYS) {
    if (env[key] !== undefined) daemonEnv[key] = env[key]
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith('OC_MCP_MEMORY_DAEMON')) daemonEnv[key] = env[key]
  }
  return daemonEnv
}

function spawnDaemon(serverCmd: readonly string[], socketPath: string, env: NodeJS.ProcessEnv): void {
  const daemonEnv = buildDaemonEnv(env)
  const [bin, ...args] = serverCmd
  const child = spawn(bin!, [...args, '--daemon', '--socket', socketPath], {
    cwd: '/',
    detached: true,
    stdio: 'ignore',
    env: daemonEnv,
  })
  child.on('error', () => undefined)
  child.unref()
}

function runLegacy(opts: StdioProxyOptions, why: string): void {
  warn(`falling back to per-session server (${why})`)
  const [bin, ...args] = opts.serverCmd
  let child: ChildProcess
  try {
    child = spawn(bin!, args, {
      cwd: opts.cwd,
      stdio: ['inherit', 'inherit', 'inherit'],
      env: { ...opts.env, OC_MCP_MEMORY_DAEMON: '0' },
    })
  } catch (err) {
    warn(`legacy spawn failed: ${String(err)}`)
    opts.onExit(1)
    return
  }
  child.on('error', (err) => {
    warn(`legacy spawn failed: ${String(err)}`)
    opts.onExit(1)
  })
  child.on('exit', (code, signal) => opts.onExit(code ?? (signal ? 1 : 0)))
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(sig, () => child.kill(sig))
  }
}

export async function runStdioProxy(opts: StdioProxyOptions): Promise<void> {
  if (!isDaemonModeEnabled(opts.env)) {
    runLegacy(opts, 'OC_MCP_MEMORY_DAEMON=0')
    return
  }
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
  const socketPath = resolveDaemonSocketPath(opts.env, uid ?? 0)
  if (!ensurePrivateSocketDir(dirname(socketPath), uid)) {
    runLegacy(opts, `socket dir ${dirname(socketPath)} is not a private dir owned by us`)
    return
  }
  const hello: DaemonHello = {
    type: 'oc-mcp-hello',
    v: DAEMON_PROTOCOL_VERSION,
    env: Object.fromEntries(
      Object.entries(opts.env).filter((e): e is [string, string] => typeof e[1] === 'string'),
    ),
    cwd: opts.cwd,
  }
  const deadline = Date.now() + (opts.startTimeoutMs ?? 8_000)
  let spawned = false
  let result: ConnectResult = { kind: 'unavailable' }
  while (Date.now() < deadline) {
    if (socketLooksTrusted(socketPath, uid)) {
      result = await tryHandshake(socketPath, hello)
      if (result.kind !== 'unavailable') break
    }
    if (!spawned) {
      spawned = true
      try {
        spawnDaemon(opts.serverCmd, socketPath, opts.env)
      } catch (err) {
        runLegacy(opts, `cannot start daemon: ${String(err)}`)
        return
      }
    }
    await sleep(RETRY_DELAY_MS)
  }
  if (result.kind !== 'ok') {
    runLegacy(opts, result.kind === 'refused' ? result.reason : 'daemon did not come up in time')
    return
  }

  const { socket, leftover } = result
  let exited = false
  const exit = (code: number) => {
    if (exited) return
    exited = true
    socket.destroy()
    opts.onExit(code)
  }
  // OCV5-1160 parity: a broken stdout pipe means the engine's JSON-RPC reader is gone.
  opts.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED' || err?.code === 'EOF') exit(0)
  })
  opts.stdin.on('error', () => exit(0))
  socket.on('error', () => exit(1))
  socket.on('close', () => {
    // Flush whatever the daemon already wrote, then leave.
    if (exited) return
    exited = true
    opts.stdout.write('', () => opts.onExit(0))
  })
  if (leftover.length > 0) opts.stdout.write(leftover)
  socket.pipe(opts.stdout, { end: false })
  opts.stdin.pipe(socket)
  socket.resume()
}

/** Resolve `[bin, ...args]` of the full server (`oc-memory-mcp.cjs`) next to this bundle. */
export function resolveServerCmd(env: NodeJS.ProcessEnv): readonly string[] | null {
  const raw = env.OC_MCP_MEMORY_DAEMON_CMD?.trim()
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((p) => typeof p === 'string')) {
        return parsed as string[]
      }
    } catch {
      /* fall through to the default */
    }
    return null
  }
  if (typeof __dirname === 'string') return [process.execPath, join(__dirname, 'oc-memory-mcp.cjs')]
  return null
}

/** Process entry used by `stdioProxyEntry.ts` (the bundle `dist/oc-memory-proxy.cjs`). */
export function runStdioProxyMain(): void {
  process.stderr.on('error', () => undefined)
  process.on('uncaughtException', (err) => {
    warn(`uncaughtException: ${String(err)}`)
    process.exit(1)
  })
  const serverCmd = resolveServerCmd(process.env)
  if (!serverCmd) {
    warn('cannot locate oc-memory-mcp.cjs next to the proxy (set OC_MCP_MEMORY_DAEMON_CMD)')
    process.exit(1)
  }
  void runStdioProxy({
    env: process.env,
    cwd: process.cwd(),
    stdin: process.stdin,
    stdout: process.stdout,
    serverCmd,
    onExit: (code) => process.exit(code),
  })
}
