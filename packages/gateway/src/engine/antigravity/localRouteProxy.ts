/**
 * Private per-process loopback HTTP route-switcher proxy for persistent Antigravity CLI processes (OCV5-1133).
 *
 * Binds exclusively to `127.0.0.1:0` with a random 32-hex path secret `/r/<secret>` and forwards
 * `/v1internal:*` calls to the active turn's validated loopback relay URL. Between turns (idle),
 * the target is cleared and stray calls fail closed with HTTP 503.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'

const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
])

function isLoopbackAddr(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::ffff:127.0.0.1' || addr === '::1'
}

export class AntigravityLocalRouteProxy {
  private readonly secretPrefix: string
  private readonly secretPrefixBuf: Buffer
  private readonly server: http.Server
  private readonly sockets = new Set<Socket>()
  private targetBaseUrl: string | null = null
  private closed = false
  readonly baseUrl: string

  private constructor(server: http.Server, port: number, secret: string) {
    this.server = server
    this.secretPrefix = `/r/${secret}`
    this.secretPrefixBuf = Buffer.from(this.secretPrefix, 'utf8')
    this.baseUrl = `http://127.0.0.1:${port}${this.secretPrefix}`
    this.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.once('close', () => { this.sockets.delete(socket) })
    })
  }

  static async start(initialTargetBaseUrl: string | null): Promise<AntigravityLocalRouteProxy> {
    const secret = randomBytes(16).toString('hex')
    let proxy!: AntigravityLocalRouteProxy
    const server = http.createServer((req, res) => {
      proxy.handleRequest(req, res)
    })
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          reject(new Error('ANTIGRAVITY_ROUTE_PROXY_BIND_FAILED'))
          return
        }
        resolve(addr.port)
      })
    })
    proxy = new AntigravityLocalRouteProxy(server, port, secret)
    proxy.setTarget(initialTargetBaseUrl)
    return proxy
  }

  setTarget(targetBaseUrl: string | null): void {
    this.targetBaseUrl = targetBaseUrl ? targetBaseUrl.replace(/\/+$/, '') : null
  }

  getTarget(): string | null {
    return this.targetBaseUrl
  }

  setIdle(idle: boolean): void {
    if (this.closed) return
    if (idle) this.server.unref()
    else this.server.ref()
  }

  private matchesSecretPrefix(pathname: string): boolean {
    if (pathname.length < this.secretPrefix.length) return false
    const head = Buffer.from(pathname.slice(0, this.secretPrefix.length), 'utf8')
    if (head.length !== this.secretPrefixBuf.length) return false
    if (!timingSafeEqual(head, this.secretPrefixBuf)) return false
    const nextChar = pathname[this.secretPrefix.length]
    return nextChar === undefined || nextChar === '/'
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    if (!isLoopbackAddr(req.socket.remoteAddress)) {
      res.writeHead(403, { 'content-type': 'application/json', connection: 'close' })
      res.end('{"error":{"code":"FORBIDDEN"}}')
      return
    }
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (!this.matchesSecretPrefix(parsed.pathname)) {
      res.writeHead(404, { 'content-type': 'application/json', connection: 'close' })
      res.end('{"error":{"code":"NOT_FOUND"}}')
      return
    }
    const targetBase = this.targetBaseUrl
    if (!targetBase) {
      res.writeHead(503, { 'content-type': 'application/json', connection: 'close' })
      res.end('{"error":{"code":"ANTIGRAVITY_ROUTE_IDLE"}}')
      return
    }
    const suffix = parsed.pathname.slice(this.secretPrefix.length) || '/'
    let targetUrl: URL
    try {
      targetUrl = new URL(`${targetBase}${suffix}${parsed.search}`)
    } catch {
      res.writeHead(502, { 'content-type': 'application/json', connection: 'close' })
      res.end('{"error":{"code":"ANTIGRAVITY_ROUTE_INVALID"}}')
      return
    }
    const forwardHeaders: Record<string, string | string[]> = {}
    for (const [rawKey, rawVal] of Object.entries(req.headers)) {
      const key = rawKey.toLowerCase()
      if (HOP_HEADERS.has(key) || rawVal === undefined) continue
      forwardHeaders[rawKey] = rawVal
    }
    forwardHeaders.connection = 'close'

    const upstream = http.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: req.method ?? 'POST',
        headers: forwardHeaders,
      },
      (upRes) => {
        const resHeaders: Record<string, string | string[]> = { connection: 'close' }
        for (const [k, v] of Object.entries(upRes.headers)) {
          const lower = k.toLowerCase()
          if (HOP_HEADERS.has(lower) || v === undefined) continue
          resHeaders[k] = v
        }
        res.writeHead(upRes.statusCode ?? 502, resHeaders)
        upRes.pipe(res)
      },
    )
    upstream.once('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json', connection: 'close' })
        res.end('{"error":{"code":"ANTIGRAVITY_ROUTE_PROXY_UPSTREAM_FAILED"}}')
      } else {
        res.destroy()
      }
    })
    const abortUpstream = (): void => {
      if (!upstream.destroyed) upstream.destroy()
    }
    req.once('aborted', abortUpstream)
    res.once('close', () => {
      if (!res.writableFinished) abortUpstream()
    })
    req.pipe(upstream)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.targetBaseUrl = null
    for (const socket of this.sockets) {
      try { socket.destroy() } catch { /* ignore */ }
    }
    this.sockets.clear()
    try { this.server.close() } catch { /* ignore */ }
  }
}
