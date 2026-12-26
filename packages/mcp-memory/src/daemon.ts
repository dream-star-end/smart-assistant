/**
 * `oc-memory-daemon` — container-wide single-instance `openclaude-memory` MCP server
 * on a Unix socket (OCV5-1153 / P1-5b).
 *
 * One Node + MCP SDK + @openclaude/storage instance serves every engine session in
 * the container; each engine CLI still launches a stdio command, but that command is
 * the zero-dependency proxy (stdioProxy.ts) that just pipes bytes to this socket.
 *
 * Cross-session isolation (hard gate):
 *   • every connection gets its OWN `McpSessionContext` (frozen env snapshot sent in
 *     the hello line) and OWN `McpMemorySession` (skill store, draft store, call
 *     budgets, oc_bash job manager) — no handler reads `process.env`;
 *   • the daemon's own `process.env` is scrubbed of all per-session identity keys at
 *     boot (`scrubSessionEnv`) so any residual global read fails closed instead of
 *     leaking whichever session happened to spawn the daemon;
 *   • clients whose process-global env (OPENCLAUDE_HOME …) differs from the
 *     daemon's are refused (`fingerprint_mismatch`) and fall back to legacy stdio;
 *   • socket lives in a 0700 directory and is chmod 0600.
 */
import { existsSync, lstatSync, mkdirSync, chmodSync, unlinkSync } from 'node:fs'
import { createServer, connect, type Server as NetServer, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { PassThrough } from 'node:stream'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import {
  DAEMON_HELLO_MAX_BYTES,
  DAEMON_HELLO_TIMEOUT_MS,
  DAEMON_PROTOCOL_VERSION,
  type DaemonAck,
  type DaemonHello,
  daemonEnvFingerprint,
  encodeLine,
  resolveDaemonSocketPath,
} from './daemonProtocol.js'
import { type McpMemoryServerHandle, createMcpMemoryServer, startMarketplaceHubSync } from './memoryServer.js'
import { DAEMON_GLOBAL_ENV_KEYS, createMcpSessionContext } from './sessionContext.js'
import { daemonFingerprintSettings } from './memoryRuntimeSettings.js'

const log = (line: string): void => {
  try {
    process.stderr.write(`[oc-memory-daemon] ${line}\n`)
  } catch {
    /* stderr gone: best-effort */
  }
}

export interface MemoryDaemonOptions {
  readonly socketPath: string
  /** Exit after this long with zero connections. 0 = never. Default 10 min. */
  readonly idleExitMs?: number
  /** Refuse new connections beyond this many concurrent sessions. Default 64. */
  readonly maxConnections?: number
  /** Environment whose global-key fingerprint clients must match. Default `process.env`. */
  readonly globalEnv?: Readonly<Record<string, string | undefined>>
  /** Called after the listener is closed on idle exit / stop(). */
  readonly onStopped?: () => void
}

export interface MemoryDaemonHandle {
  readonly socketPath: string
  readonly connectionCount: () => number
  stop(): Promise<void>
}

/** Remove every per-session identity key (any `OPENCLAUDE_` / `OC_` prefixed var that is not process-global). */
export function scrubSessionEnv(env: NodeJS.ProcessEnv): string[] {
  const keep = new Set(DAEMON_GLOBAL_ENV_KEYS)
  const removed: string[] = []
  for (const key of Object.keys(env)) {
    if ((key.startsWith('OPENCLAUDE_') || key.startsWith('OC_')) && !keep.has(key)) {
      // Daemon tunables are not session identity.
      if (key.startsWith('OC_MCP_MEMORY_DAEMON')) continue
      delete env[key]
      removed.push(key)
    }
  }
  return removed
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir)
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`socket dir is not a directory: ${dir}`)
  if (uid !== undefined && st.uid !== uid) throw new Error(`socket dir not owned by uid ${uid}: ${dir}`)
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700)
}

function probeAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(socketPath)
    const done = (alive: boolean) => {
      probe.destroy()
      resolve(alive)
    }
    probe.once('connect', () => done(true))
    probe.once('error', () => done(false))
  })
}

async function listenExclusive(srv: NetServer, socketPath: string): Promise<'listening' | 'already-running'> {
  const tryListen = () =>
    new Promise<'ok' | 'inuse'>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        srv.off('listening', onListening)
        if (err.code === 'EADDRINUSE') resolve('inuse')
        else reject(err)
      }
      const onListening = () => {
        srv.off('error', onError)
        resolve('ok')
      }
      srv.once('error', onError)
      srv.once('listening', onListening)
      srv.listen(socketPath)
    })
  if ((await tryListen()) === 'ok') return 'listening'
  if (await probeAlive(socketPath)) return 'already-running'
  // Stale socket file from a crashed daemon.
  try {
    unlinkSync(socketPath)
  } catch {
    /* raced with another cleaner */
  }
  if ((await tryListen()) === 'ok') return 'listening'
  return 'already-running'
}

export async function startMemoryDaemon(opts: MemoryDaemonOptions): Promise<MemoryDaemonHandle | null> {
  const idleExitMs = opts.idleExitMs ?? 10 * 60_000
  const maxConnections = opts.maxConnections ?? 64
  const globalEnv = opts.globalEnv ?? daemonFingerprintSettings(DAEMON_GLOBAL_ENV_KEYS)
  const expectedFingerprint = daemonEnvFingerprint(globalEnv)
  const live = new Set<Live>()
  let idleTimer: NodeJS.Timeout | null = null
  let stopped = false

  interface Live {
    readonly socket: Socket
    handle: McpMemoryServerHandle | null
  }

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = null
    if (idleExitMs <= 0 || live.size > 0 || stopped) return
    idleTimer = setTimeout(() => {
      log(`idle ${idleExitMs}ms with 0 connections — exiting`)
      void stop()
    }, idleExitMs)
    idleTimer.unref()
  }

  const reject = (socket: Socket, code: string, message: string) => {
    const ack: DaemonAck = { type: 'oc-mcp-ack', v: DAEMON_PROTOCOL_VERSION, ok: false, code, message }
    socket.end(encodeLine(ack))
  }

  const onConnection = (socket: Socket) => {
    const entry: Live = { socket, handle: null }
    live.add(entry)
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    let chunks: Buffer[] = []
    let size = 0
    let helloDone = false
    const helloTimer = setTimeout(() => {
      if (!helloDone) socket.destroy()
    }, DAEMON_HELLO_TIMEOUT_MS)
    helloTimer.unref()

    const cleanup = () => {
      clearTimeout(helloTimer)
      if (!live.delete(entry)) return
      const h = entry.handle
      entry.handle = null
      if (h) {
        void h.server.close().catch(() => undefined)
        h.dispose()
      }
      armIdle()
    }
    socket.on('error', () => socket.destroy())
    socket.on('close', cleanup)

    const onHelloData = (chunk: Buffer) => {
      chunks.push(chunk)
      size += chunk.length
      const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
      chunks = [buf]
      const nl = buf.indexOf(0x0a)
      if (nl < 0) {
        if (size > DAEMON_HELLO_MAX_BYTES) socket.destroy()
        return
      }
      helloDone = true
      clearTimeout(helloTimer)
      socket.off('data', onHelloData)
      socket.pause()
      const rest = buf.subarray(nl + 1)
      let hello: DaemonHello
      try {
        hello = JSON.parse(buf.subarray(0, nl).toString('utf8')) as DaemonHello
      } catch {
        return reject(socket, 'bad_hello', 'hello is not valid JSON')
      }
      if (hello?.type !== 'oc-mcp-hello' || hello.v !== DAEMON_PROTOCOL_VERSION || typeof hello.env !== 'object' || hello.env === null) {
        return reject(socket, 'bad_hello', 'unsupported hello')
      }
      if (live.size > maxConnections) return reject(socket, 'busy', `more than ${maxConnections} sessions`)
      if (daemonEnvFingerprint(hello.env) !== expectedFingerprint) {
        return reject(
          socket,
          'fingerprint_mismatch',
          'client process-global env differs from this daemon (OPENCLAUDE_HOME etc.)',
        )
      }
      let handle: McpMemoryServerHandle
      try {
        handle = createMcpMemoryServer(
          createMcpSessionContext(hello.env as NodeJS.ProcessEnv, typeof hello.cwd === 'string' ? hello.cwd : '/'),
        )
      } catch (err) {
        return reject(socket, 'session_init_failed', err instanceof Error ? err.message : String(err))
      }
      entry.handle = handle
      const inbound = new PassThrough()
      const transport = new StdioServerTransport(inbound, socket)
      const ack: DaemonAck = { type: 'oc-mcp-ack', v: DAEMON_PROTOCOL_VERSION, ok: true }
      socket.write(encodeLine(ack))
      handle.server
        .connect(transport)
        .then(() => {
          if (rest.length > 0) inbound.write(rest)
          socket.pipe(inbound)
          socket.resume()
        })
        .catch((err: unknown) => {
          log(`connect failed: ${String(err)}`)
          socket.destroy()
        })
      socket.once('end', () => inbound.end())
    }
    socket.on('data', onHelloData)
  }

  const srv = createServer(onConnection)
  ensurePrivateDir(dirname(opts.socketPath))
  const status = await listenExclusive(srv, opts.socketPath)
  if (status === 'already-running') {
    log(`another daemon already serves ${opts.socketPath} — exiting`)
    return null
  }
  chmodSync(opts.socketPath, 0o600)
  startMarketplaceHubSync()
  armIdle()
  log(`listening on ${opts.socketPath} pid=${process.pid}`)

  async function stop(): Promise<void> {
    if (stopped) return
    stopped = true
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    // Stop accepting new connections first, then tear down active connections
    // BEFORE awaiting srv.close(): Node's net.Server.close() waits until all
    // open sockets close, so awaiting close() first deadlocks shutdown whenever
    // any client connection is still alive.
    const serverClosed = new Promise<void>((resolve) => srv.close(() => resolve()))
    for (const entry of [...live]) {
      const h = entry.handle
      entry.handle = null
      if (h) {
        void h.server.close().catch(() => undefined)
        h.dispose()
      }
      entry.socket.destroy()
    }
    live.clear()
    await new Promise<void>((resolve) => {
      const guard = setTimeout(resolve, 2_000)
      guard.unref()
      void serverClosed.finally(() => {
        clearTimeout(guard)
        resolve()
      })
    })
    try {
      if (existsSync(opts.socketPath)) unlinkSync(opts.socketPath)
    } catch {
      /* already gone */
    }
    opts.onStopped?.()
  }

  return { socketPath: opts.socketPath, connectionCount: () => live.size, stop }
}

function argValue(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : undefined
}

/** Process entry for `oc-memory-mcp.cjs --daemon [--socket <path>]`. */
export function runMemoryDaemonFromArgv(argv: readonly string[], env: NodeJS.ProcessEnv): void {
  // Resolve the socket path BEFORE scrubbing: it may depend on env that stays anyway,
  // but the explicit override key is a daemon tunable and survives the scrub.
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const socketPath = argValue(argv, '--socket') ?? resolveDaemonSocketPath(env, uid)
  const removed = scrubSessionEnv(env)
  if (removed.length > 0) log(`scrubbed ${removed.length} per-session env keys from daemon process.env`)
  const idleRaw = Number.parseInt(env.OC_MCP_MEMORY_DAEMON_IDLE_MS ?? '', 10)
  startMemoryDaemon({
    socketPath,
    globalEnv: daemonFingerprintSettings(DAEMON_GLOBAL_ENV_KEYS, env),
    ...(Number.isFinite(idleRaw) && idleRaw >= 0 ? { idleExitMs: idleRaw } : {}),
    onStopped: () => process.exit(0),
  })
    .then((handle) => {
      if (!handle) {
        process.exit(0)
        return
      }
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
        process.once(sig, () => void handle.stop())
      }
    })
    .catch((err: unknown) => {
      log(`failed to start: ${String(err)}`)
      process.exit(1)
    })
}
