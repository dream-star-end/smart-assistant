/**
 * Wire protocol + addressing shared by `oc-memory-daemon` (daemon.ts) and the thin
 * stdio proxy (stdioProxy.ts) — OCV5-1153 / P1-5b.
 *
 * HARD CONSTRAINT: node builtins only. The proxy bundle must stay free of the MCP
 * SDK and `@openclaude/storage` (that is the whole memory win), so nothing imported
 * here may pull them in.
 *
 * Framing: the client opens the Unix socket and sends ONE JSON line (`hello`);
 * the daemon answers ONE JSON line (`ack`). After a successful ack the socket is a
 * plain MCP stdio stream (newline-delimited JSON-RPC) in both directions — exactly
 * the bytes the engine CLI would have exchanged with a dedicated child process.
 */
import { createHash } from 'node:crypto'
import { type Socket, connect } from 'node:net'
import { join } from 'node:path'
import { DAEMON_GLOBAL_ENV_KEYS, type StdioLaunchSession } from './sessionContext.js'

export const DAEMON_PROTOCOL_VERSION = 1
/** Hello line cap: a full env block is a few KiB; anything beyond this is hostile/garbage. */
export const DAEMON_HELLO_MAX_BYTES = 1024 * 1024
export const DAEMON_HELLO_TIMEOUT_MS = 5_000

export interface DaemonHello {
  readonly type: 'oc-mcp-hello'
  readonly v: number
  /** The connecting client's FULL environment — becomes that connection's McpSessionContext.env. */
  readonly env: Record<string, string>
  readonly cwd: string
}

export type DaemonAck =
  | { readonly type: 'oc-mcp-ack'; readonly v: number; readonly ok: true }
  | {
      readonly type: 'oc-mcp-ack'
      readonly v: number
      readonly ok: false
      readonly code: string
      readonly message: string
    }

/**
 * Stable digest of the env that process-global code reads (`DAEMON_GLOBAL_ENV_KEYS`).
 * Clients with different digests must never share a daemon: those values cannot be
 * isolated per connection. Secrets are hashed, never put in a path or log.
 */
export function daemonEnvFingerprint(env: Readonly<Record<string, string | undefined>>): string {
  const hasExplicitOpenClaudeHome = Boolean(env.OPENCLAUDE_HOME?.trim())
  const h = createHash('sha256')
  for (const key of [...DAEMON_GLOBAL_ENV_KEYS].sort()) {
    // When OPENCLAUDE_HOME is explicitly set, @openclaude/storage resolves paths from
    // OPENCLAUDE_HOME rather than HOME. Excluding per-session launch HOMEs (e.g.
    // Antigravity sticky launch dirs) keeps one shared daemon per container instead
    // of spawning a detached daemon per session.
    if (key === 'HOME' && hasExplicitOpenClaudeHome) continue
    h.update(`${key}=${env[key] ?? ''}\n`)
  }
  return h.digest('hex').slice(0, 16)
}

/** Resolve the private directory holding the daemon socket (created 0700 by the caller). */
export function resolveDaemonSocketDir(
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
): string {
  const base = env.OC_MCP_MEMORY_DAEMON_DIR?.trim() || '/tmp'
  return join(base, `oc-memory-${uid}`)
}

/**
 * Socket path for a client environment. `OC_MCP_MEMORY_DAEMON_SOCKET` pins an explicit
 * path (tests, ops); otherwise `<dir>/oc-memory-<uid>/mcp-<fingerprint>.sock`.
 */
export function resolveDaemonSocketPath(
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
): string {
  const explicit = env.OC_MCP_MEMORY_DAEMON_SOCKET?.trim()
  if (explicit) return explicit
  return join(resolveDaemonSocketDir(env, uid), `mcp-${daemonEnvFingerprint(env)}.sock`)
}

export function encodeLine(obj: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8')
}

/** Process-wide kill switch: `OC_MCP_MEMORY_DAEMON=0|false|off` → legacy per-session stdio. */
export function isDaemonModeEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = (env.OC_MCP_MEMORY_DAEMON ?? '').trim().toLowerCase()
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no')
}

export type DaemonHandshakeResult =
  | { readonly kind: 'ok'; readonly socket: Socket; readonly leftover: Buffer }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'refused'; readonly reason: string }

/**
 * The caller verifies the private socket directory and ownership before connecting.
 * Transfer only the per-session v1 hello. On success leave the socket paused and
 * preserve any MCP bytes that arrived in the same chunk as the acknowledgement.
 */
export function tryDaemonHandshake(
  socketPath: string,
  readHello: StdioLaunchSession['helloFields'],
): Promise<DaemonHandshakeResult> {
  const { env, cwd } = readHello()
  const hello: DaemonHello = {
    type: 'oc-mcp-hello',
    v: DAEMON_PROTOCOL_VERSION,
    env,
    cwd,
  }
  return new Promise((resolve) => {
    const socket = connect(socketPath)
    let settled = false
    let buf = Buffer.alloc(0)
    const finish = (r: DaemonHandshakeResult) => {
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
      DAEMON_HELLO_TIMEOUT_MS,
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
