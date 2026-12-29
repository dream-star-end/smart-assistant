/** Shared lifecycle of the two public, per-user screen streams. The two
 * entry points own ticket formats, assertions, wire messages and budgets. */
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { type RawData, WebSocket, WebSocketServer } from 'ws'
import type { NodeAgentTarget } from '../compute-pool/nodeAgentClient.js'
import type { Logger } from '../logging/logger.js'
import type { AuthoritySigner } from './authoritySigner.js'
import { ContainerUnreadyError, type ResolveContainerEndpoint } from './userChatBridge.js'

export interface BrowserStreamDeps {
  signer: AuthoritySigner
  resolveContainerEndpoint: ResolveContainerEndpoint
  pinLocalGeneration?: (id: number) => () => void
  allowedOrigin: string
  logger?: Logger
  maxGlobalSessions?: number
  createContainerSocket?: (
    host: string,
    port: number,
    assertion: string,
    connectionTraceId: string,
    signal: AbortSignal,
  ) => WebSocket
  createTunnelContainerSocket?: (
    tunnel: { hostId: string; containerInternalId: string; nodeAgent: NodeAgentTarget },
    containerPort: number,
    assertion: string,
    connectionTraceId: string,
    signal: AbortSignal,
  ) => Promise<WebSocket>
}

export interface BrowserStreamHandler {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean
  shutdown(): Promise<void>
  activeCount(): number
}

interface StreamTicket {
  readonly uid: bigint
  readonly resumeOnly?: true
}

interface StreamIdentity {
  uid: number
  containerId: number
  sessionId: string
}

interface StreamProtocol<T extends StreamTicket> {
  label: 'preview' | 'live browser'
  logPrefix: 'container_preview' | 'live_browser'
  publicPath: string
  upstreamPath: string
  ticketProtocol: string
  assertionHeader: string
  parseTicket(raw: string | string[] | undefined): string | null
  sign(signer: AuthoritySigner, ticket: T, identity: StreamIdentity): string
  controlBytes: number
  maxFrameBytes: number
  earlyBytes: number
  earlyMessages: number
  bufferedBytes: number
  connectTimeoutMs: number
  upgradeTimeoutMs?: number
  capacity: number
  errorType: 'preview.error' | 'error'
  messages: { unavailable: string; timeout: string; disconnected: string; binary: string; overflow: string }
  connecting?: string
  openMessage?(ticket: T): string
  allowClient?(data: string): boolean
  allowServer?(data: string): boolean
  normalClose(code: number): boolean
  restartPinned?(ticket: T): boolean
}

type BridgeDeps<T> = BrowserStreamDeps & { tickets: { consume(ticket: string): T | null } }

export function normalizeStreamOrigin(raw: string): string {
  const parsed = new URL(raw)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw new Error('commercial base URL must be HTTP(S)')
  if (parsed.username || parsed.password)
    throw new Error('commercial base URL cannot contain credentials')
  return parsed.origin
}

export function streamCapacity(value: number | undefined, fallback: number, ceiling: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(1, Math.min(ceiling, Math.trunc(value)))
}

export function createBrowserStreamBridge<T extends StreamTicket>(
  deps: BridgeDeps<T>, protocol: StreamProtocol<T>,
): BrowserStreamHandler {
  const origin = normalizeStreamOrigin(deps.allowedOrigin)
  const active = new Map<string, StreamSession<T>>()
  const pending = new Set<string>()
  let stopping = false
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: protocol.controlBytes,
    perMessageDeflate: false,
    handleProtocols: protocols => protocols.has(protocol.ticketProtocol) ? protocol.ticketProtocol : false,
  })

  function accept(socket: Duplex, req: IncomingMessage, head: Buffer, key: string, ticket: T) {
    const clear = watchUpgrade(socket, pending, key, protocol.upgradeTimeoutMs)
    try {
      wss.handleUpgrade(req, socket, head, ws => {
        clear()
        if (stopping) {
          closeSocket(ws, 1001, 'server restart')
          return
        }
        // Do not displace an active stream for a handshake that ws rejects.
        active.get(key)?.close(1000, `${protocol.label} replaced`)
        const session = new StreamSession(ws, ticket, deps, protocol, () => {
          if (active.get(key) === session) active.delete(key)
        })
        active.set(key, session)
        session.start()
      })
    } catch (err) {
      clear()
      deps.logger?.error(`${protocol.logPrefix}.public_upgrade_failed`, { error: errorKind(err) })
      socket.destroy()
    }
  }

  return {
    handleUpgrade(req, socket, head) {
      if (safePathname(req.url) !== protocol.publicPath) return false
      if (stopping) return rejectUpgrade(socket, 503, protocol.messages.unavailable)
      if (req.headers.origin !== origin) return rejectUpgrade(socket, 403, 'origin rejected')
      const token = protocol.parseTicket(req.headers['sec-websocket-protocol'])
      if (!token) return rejectUpgrade(socket, 401, `${protocol.label} ticket required`)
      // One-time consumption remains synchronous, before any endpoint resolution.
      const ticket = deps.tickets.consume(token)
      if (!ticket) return rejectUpgrade(socket, 401, `${protocol.label} ticket invalid`)
      const key = ticket.uid.toString()
      if (pending.has(key)) return rejectUpgrade(socket, 409, `${protocol.label} connection already pending`)
      const replacing = active.has(key)
      if (ticket.resumeOnly && replacing) return rejectUpgrade(socket, 409, 'preview already active')
      if (!replacing && active.size >= protocol.capacity) {
        return rejectUpgrade(socket, 503, `${protocol.label} capacity reached`)
      }
      accept(socket, req, head, key, ticket)
      return true
    },
    activeCount: () => active.size,
    async shutdown() {
      if (stopping) return
      stopping = true
      for (const session of active.values()) session.shutdown()
      pending.clear()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

// A failed HTTP upgrade may close the raw socket without ever calling handleUpgrade's callback.
function watchUpgrade(socket: Duplex, pending: Set<string>, key: string, timeoutMs?: number) {
  pending.add(key)
  let timer: ReturnType<typeof setTimeout> | undefined
  function clear() {
    pending.delete(key)
    clearTimeout(timer)
    socket.off('close', clear)
    socket.off('error', clear)
  }
  socket.once('close', clear)
  socket.once('error', clear)
  if (timeoutMs !== undefined) {
    timer = setTimeout(clear, timeoutMs)
    timer.unref?.()
  }
  return clear
}

class StreamSession<T extends StreamTicket> {
  private upstream: WebSocket | null = null
  private readonly abort = new AbortController()
  private readonly early: string[] = []
  private earlyBytes = 0
  private connectTimer?: ReturnType<typeof setTimeout>
  private drainTimer?: ReturnType<typeof setTimeout>
  private pendingBinary: Buffer | null = null
  private releaseGeneration?: () => void
  private ready = false

  constructor(
    private readonly client: WebSocket,
    private readonly ticket: T,
    private readonly deps: BrowserStreamDeps,
    private readonly protocol: StreamProtocol<T>,
    private readonly onFinalize: () => void,
  ) {}

  start(): void {
    this.connectTimer = setTimeout(() => {
      this.sendError('CONTAINER_TIMEOUT', this.protocol.messages.timeout, true)
      this.close(1011, 'container timeout')
    }, this.protocol.connectTimeoutMs)
    this.client.on('message', (raw, binary) => this.onBrowserMessage(raw, binary))
    this.client.once('close', () => this.finalize())
    this.client.once('error', () => this.finalize())
    if (this.protocol.connecting) this.sendPublic(this.protocol.connecting)
    void this.connect()
  }

  shutdown(): void {
    if (this.releaseGeneration && this.protocol.restartPinned?.(this.ticket)) {
      this.close(1012, 'selfhost_preview_restart')
    } else {
      this.close(1001, 'server restart')
    }
  }

  close(code: number, reason: string): void {
    closeSocket(this.client, code, reason)
    this.finalize()
  }

  private async connect(): Promise<void> {
    const { deps, ticket, protocol } = this
    const { signal } = this.abort
    if (signal.aborted) return
    try {
      const { containerId, tunnel, host, port } = await deps.resolveContainerEndpoint(ticket.uid)
      if (signal.aborted) return
      if (!containerId || !Number.isSafeInteger(containerId) || containerId < 1) {
        throw new Error('resolved container has no signed identity')
      }
      const uid = Number(ticket.uid)
      if (!Number.isSafeInteger(uid) || uid < 1) throw new Error(`${protocol.label} uid is out of range`)
      if (!tunnel) this.releaseGeneration = deps.pinLocalGeneration?.(containerId)
      const assertion = protocol.sign(deps.signer, ticket, { uid, containerId, sessionId: randomBytes(16).toString('hex') })
      const traceId = randomUUID()
      let ws: WebSocket
      if (tunnel) {
        if (!deps.createTunnelContainerSocket) throw new Error(`${protocol.label} tunnel unavailable`)
        ws = await deps.createTunnelContainerSocket(tunnel, port, assertion, traceId, signal)
      } else {
        ws = this.connectDirect(host, port, assertion, traceId)
      }
      // A tunnel may resolve after a replacement. terminate() on a connecting
      // socket emits error, so attach the listener before tearing it down.
      ws.on('error', err => this.upstreamError(err))
      if (signal.aborted) {
        terminateSocket(ws)
        return
      }
      this.upstream = ws
      ws.binaryType = 'nodebuffer'
      ws.once('open', () => this.onOpen(ws))
      ws.on('message', (raw, binary) => this.onContainerMessage(raw, binary))
      ws.once('close', code => {
        if (signal.aborted) return
        const normal = protocol.normalClose(code)
        if (!normal) this.sendError('CONTAINER_CLOSED', protocol.messages.disconnected, true)
        this.close(normal ? code : 1011, 'container closed')
      })
    } catch (err) {
      if (signal.aborted) return
      this.report('connect_failed', err)
      const unready = err instanceof ContainerUnreadyError
      this.sendError(
        unready ? 'CONTAINER_UNREADY' : 'CONTAINER_UNAVAILABLE',
        unready ? '运行环境正在启动，请稍后重试' : '运行环境暂不可用，请稍后重试', true,
      )
      this.close(1011, 'container unavailable')
    }
  }

  private connectDirect(host: string, port: number, assertion: string, traceId: string): WebSocket {
    const { signal } = this.abort
    if (this.deps.createContainerSocket) {
      return this.deps.createContainerSocket(host, port, assertion, traceId, signal)
    }
    const ws = new WebSocket(`ws://${host}:${port}${this.protocol.upstreamPath}`, {
      headers: { 'X-Connection-Trace-Id': traceId, [this.protocol.assertionHeader]: assertion },
      perMessageDeflate: false,
      maxPayload: this.protocol.maxFrameBytes,
      handshakeTimeout: 5_000,
    })
    signal.addEventListener('abort', () => terminateSocket(ws), { once: true })
    return ws
  }

  private onOpen(ws: WebSocket): void {
    if (this.abort.signal.aborted || ws !== this.upstream) return
    clearTimeout(this.connectTimer)
    try {
      if (this.protocol.openMessage) ws.send(this.protocol.openMessage(this.ticket))
      this.ready = true
      for (const message of this.early) ws.send(message)
      this.early.length = 0
      this.earlyBytes = 0
    } catch (err) {
      this.upstreamError(err)
    }
  }

  private onBrowserMessage(raw: RawData, binary: boolean): void {
    if (this.abort.signal.aborted) return
    const { protocol } = this
    if (binary) {
      this.sendError('BAD_MESSAGE', protocol.messages.binary, false)
      this.close(1008, 'binary input rejected')
      return
    }
    const text = raw.toString()
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > protocol.controlBytes) {
      this.close(1009, 'control message too large')
      return
    }
    if (protocol.allowClient && !protocol.allowClient(text)) {
      this.sendError('BAD_MESSAGE', '不支持或格式无效的控制消息', false)
      return
    }
    if (!this.ready || this.upstream?.readyState !== WebSocket.OPEN) {
      if (this.early.length >= protocol.earlyMessages || this.earlyBytes + bytes > protocol.earlyBytes) {
        this.sendError('EARLY_INPUT_OVERFLOW', protocol.messages.overflow, true)
        this.close(1009, 'early input overflow')
        return
      }
      this.early.push(text)
      this.earlyBytes += bytes
      return
    }
    try {
      this.upstream.send(text)
    } catch (err) {
      this.upstreamError(err)
    }
  }

  private onContainerMessage(raw: RawData, binary: boolean): void {
    if (this.abort.signal.aborted || this.client.readyState !== WebSocket.OPEN) return
    if (!binary) {
      const text = raw.toString()
      if (Buffer.byteLength(text, 'utf8') > this.protocol.controlBytes) return
      if (!this.protocol.allowServer || this.protocol.allowServer(text)) this.sendPublic(text)
      return
    }
    const frame = toBuffer(raw)
    if (this.client.bufferedAmount > this.protocol.bufferedBytes) {
      this.pendingBinary = frame
      this.scheduleDrain()
      return
    }
    // The transport recovered before the timer fired. The new frame replaces
    // any queued frame; sending the old one afterwards would rewind the display.
    if (this.pendingBinary) this.clearPendingFrame()
    this.sendPublic(frame)
  }

  private scheduleDrain(): void {
    if (this.drainTimer) return
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined
      if (this.client.readyState !== WebSocket.OPEN || !this.pendingBinary) return
      if (this.client.bufferedAmount > this.protocol.bufferedBytes) {
        this.scheduleDrain()
        return
      }
      const frame = this.pendingBinary
      this.pendingBinary = null
      this.sendPublic(frame)
    }, 25)
  }

  private clearPendingFrame(): void {
    clearTimeout(this.drainTimer)
    this.drainTimer = undefined
    this.pendingBinary = null
  }

  private sendPublic(data: string | Buffer): void {
    if (this.client.readyState !== WebSocket.OPEN) return
    try {
      if (typeof data === 'string') this.client.send(data)
      else this.client.send(data, { binary: true })
    } catch (err) {
      if (this.abort.signal.aborted) return
      this.report('public_send_failed', err)
      this.close(1011, 'stream unavailable')
    }
  }

  private sendError(code: string, message: string, retryable: boolean): void {
    this.sendPublic(JSON.stringify({ type: this.protocol.errorType, code, message, retryable }))
  }

  private upstreamError(err: unknown): void {
    if (this.abort.signal.aborted) return
    this.report('container_socket_error', err)
    this.sendError('CONTAINER_UNAVAILABLE', '运行环境正在更新或暂不可用，请稍后重试', true)
    this.close(1011, 'container unavailable')
  }

  private report(event: string, err: unknown): void {
    this.deps.logger?.warn(`${this.protocol.logPrefix}.${event}`, {
      uid: this.ticket.uid.toString(),
      ...('agentId' in this.ticket ? { agentId: this.ticket.agentId } : {}),
      error: errorKind(err),
    })
  }

  private finalize(): void {
    if (this.abort.signal.aborted) return
    this.abort.abort()
    clearTimeout(this.connectTimer)
    this.clearPendingFrame()
    this.early.length = 0
    const upstream = this.upstream
    this.upstream = null
    if (upstream && upstream.readyState !== WebSocket.CLOSED) {
      closeSocket(upstream, 1000, `public ${this.protocol.label} closed`)
      setTimeout(() => terminateSocket(upstream), 250).unref?.()
    }
    try {
      this.releaseGeneration?.()
    } catch (err) {
      this.report('generation_release_failed', err)
    } finally {
      this.onFinalize()
    }
  }
}

function errorKind(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown'
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.CLOSED) return
  try {
    socket.close(code, reason)
  } catch {
    terminateSocket(socket)
  }
}

function terminateSocket(socket: WebSocket): void {
  if (socket.readyState === WebSocket.CLOSED) return
  try {
    socket.terminate()
  } catch {
    // best-effort: the transport can finish closing as we release the last reference.
    return
  }
}

function toBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (Array.isArray(raw)) return Buffer.concat(raw)
  return Buffer.from(raw as ArrayBuffer)
}

export function safePathname(raw: string | undefined): string {
  try {
    return new URL(raw ?? '/', 'http://public.invalid').pathname
  } catch {
    return raw ?? '/'
  }
}

export function rejectUpgrade(socket: Duplex, status: number, message: string): true {
  const reason =
    status === 401
      ? 'Unauthorized'
      : status === 403
        ? 'Forbidden'
        : status === 409
          ? 'Conflict'
          : 'Service Unavailable'
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
    )
  } catch {
    // best-effort: a peer can disconnect before receiving the rejection.
    if (socket.destroyed) return true
  }
  socket.destroy()
  return true
}
