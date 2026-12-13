import type { IncomingMessage, ServerResponse } from 'node:http'
import { type SiteVisibility, SitesError } from './types.js'

function parseRealtimePositiveIntEnv(name: string, fallback: number, min = 1, max = 4096): number {
  const raw = process.env[name]?.trim()
  if (!raw || !/^\d+$/.test(raw)) return fallback
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min) return fallback
  return Math.min(max, n)
}

export const REALTIME_MAX_CLIENTS_PER_SITE = parseRealtimePositiveIntEnv(
  'OC_SITES_REALTIME_MAX_CLIENTS',
  256,
  1,
  4096,
)
export const REALTIME_HEARTBEAT_MS = 20_000
export const REALTIME_MAX_BODY_BYTES = 16 * 1024
export const REALTIME_MAX_WRITE_BUFFER_BYTES = 256 * 1024
const REALTIME_RATE_WINDOW_MS = 10_000
export const REALTIME_MAX_POSTS_PER_WINDOW = 240
const MAX_RATE_KEYS = 10_000

const ROOM_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/
const EVENT_NAME_RE = /^[A-Za-z0-9_.:-]{1,64}$/

export interface RealtimeAccessSnapshot {
  visibility: SiteVisibility
  passwordHash: string | null
  previewAclVersion: number
}

interface RealtimeClient {
  res: ServerResponse
  access: RealtimeAccessSnapshot
  heartbeat: ReturnType<typeof setInterval>
  cleanup: () => void
}

interface RateBucket {
  count: number
  resetAt: number
}

export interface EdgeRealtimeHubOptions {
  maxClientsPerSite?: number
  heartbeatMs?: number
  maxPostsPerWindow?: number
  rateWindowMs?: number
  maxWriteBufferBytes?: number
}

function visibilityRank(v: SiteVisibility): number {
  return v === 'public' ? 0 : v === 'password' ? 1 : 2
}

function shouldDisconnectOnAccessChange(
  prev: RealtimeAccessSnapshot,
  next: RealtimeAccessSnapshot,
): boolean {
  if (next.visibility === 'disabled') return true
  if (visibilityRank(next.visibility) > visibilityRank(prev.visibility)) return true
  if (next.visibility === 'password' && prev.passwordHash !== next.passwordHash) return true
  if (next.previewAclVersion !== prev.previewAclVersion) return true
  return false
}

function sendHubJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  isProtected: boolean,
  noIndex: boolean,
): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', isProtected ? 'private, no-store' : 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (isProtected) res.setHeader('Vary', 'Cookie')
  if (noIndex) res.setHeader('X-Robots-Tag', 'noindex, nofollow')
  res.end(JSON.stringify(payload))
}

async function readLimitedJsonBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new SitesError('INVALID_INPUT', `realtime payload exceeds ${maxBytes} bytes`, 413)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function writeRealtimeSseHeaders(
  res: ServerResponse,
  isProtected: boolean,
  noIndex: boolean,
): void {
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', isProtected ? 'private, no-cache, no-transform' : 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (isProtected) res.setHeader('Vary', 'Cookie')
  if (noIndex) res.setHeader('X-Robots-Tag', 'noindex, nofollow')
  res.flushHeaders?.()
}

export class EdgeRealtimeHub {
  private readonly roomsBySite = new Map<string, Map<string, Set<RealtimeClient>>>()
  private readonly clientCountBySite = new Map<string, number>()
  private readonly postRates = new Map<string, RateBucket>()
  private readonly maxClientsPerSite: number
  private readonly heartbeatMs: number
  private readonly maxPostsPerWindow: number
  private readonly rateWindowMs: number
  private readonly maxWriteBufferBytes: number

  constructor(opts?: EdgeRealtimeHubOptions) {
    this.maxClientsPerSite =
      opts?.maxClientsPerSite ??
      parseRealtimePositiveIntEnv('OC_SITES_REALTIME_MAX_CLIENTS', REALTIME_MAX_CLIENTS_PER_SITE, 1, 4096)
    this.heartbeatMs = opts?.heartbeatMs ?? REALTIME_HEARTBEAT_MS
    this.maxPostsPerWindow = opts?.maxPostsPerWindow ?? REALTIME_MAX_POSTS_PER_WINDOW
    this.rateWindowMs = opts?.rateWindowMs ?? REALTIME_RATE_WINDOW_MS
    this.maxWriteBufferBytes = opts?.maxWriteBufferBytes ?? REALTIME_MAX_WRITE_BUFFER_BYTES
  }

  private isSlowClient(res: ServerResponse, incomingBytes = 0): boolean {
    const respQueued =
      typeof res.writableLength === 'number' && Number.isFinite(res.writableLength)
        ? res.writableLength
        : 0
    const sockQueued =
      typeof res.socket?.writableLength === 'number' && Number.isFinite(res.socket.writableLength)
        ? res.socket.writableLength
        : 0
    const buffered = Math.max(respQueued, sockQueued)
    return (
      buffered > this.maxWriteBufferBytes ||
      (buffered > 0 && buffered + incomingBytes > this.maxWriteBufferBytes)
    )
  }

  private dropClient(client: RealtimeClient, destroy = false): void {
    client.cleanup()
    try {
      if (destroy && typeof client.res.destroy === 'function') {
        client.res.destroy()
      } else if (!client.res.writableEnded) {
        client.res.end()
      }
    } catch (err) {
      void err
    }
  }

  getClientCount(slug: string, room?: string): number {
    if (!room) return this.clientCountBySite.get(slug) ?? 0
    return this.roomsBySite.get(slug)?.get(room)?.size ?? 0
  }

  private checkRateLimit(slug: string, clientIp: string): boolean {
    const now = Date.now()
    const key = `${slug}:${clientIp}`
    let bucket = this.postRates.get(key)
    if (!bucket || bucket.resetAt <= now) {
      if (this.postRates.size >= MAX_RATE_KEYS) {
        for (const [k, v] of this.postRates) {
          if (v.resetAt <= now || this.postRates.size >= MAX_RATE_KEYS) {
            this.postRates.delete(k)
          }
          if (this.postRates.size < MAX_RATE_KEYS * 0.8) break
        }
      }
      bucket = { count: 0, resetAt: now + this.rateWindowMs }
      this.postRates.set(key, bucket)
    }
    if (bucket.count >= this.maxPostsPerWindow) return false
    bucket.count += 1
    return true
  }

  private getOrCreateRoomSet(
    slug: string,
    room: string,
  ): { siteRooms: Map<string, Set<RealtimeClient>>; roomSet: Set<RealtimeClient> } {
    let siteRooms = this.roomsBySite.get(slug)
    if (!siteRooms) {
      siteRooms = new Map()
      this.roomsBySite.set(slug, siteRooms)
    }
    let roomSet = siteRooms.get(room)
    if (!roomSet) {
      roomSet = new Set()
      siteRooms.set(room, roomSet)
    }
    return { siteRooms, roomSet }
  }

  private registerRealtimeClient(args: {
    slug: string
    room: string
    req: IncomingMessage
    res: ServerResponse
    access: RealtimeAccessSnapshot
    siteRooms: Map<string, Set<RealtimeClient>>
    roomSet: Set<RealtimeClient>
    curTotal: number
  }): void {
    let closed = false
    const client: RealtimeClient = {
      res: args.res,
      access: args.access,
      heartbeat: setInterval(() => {
        if (closed || args.res.writableEnded || args.res.destroyed) {
          client.cleanup()
          return
        }
        const pingFrame = `: ping ${Date.now()}\n\n`
        if (this.isSlowClient(args.res, Buffer.byteLength(pingFrame, 'utf8'))) {
          this.dropClient(client, true)
          return
        }
        try {
          const ok = args.res.write(pingFrame)
          if (!ok && this.isSlowClient(args.res)) this.dropClient(client, true)
        } catch {
          this.dropClient(client, true)
        }
      }, this.heartbeatMs),
      cleanup: () => {
        if (closed) return
        closed = true
        clearInterval(client.heartbeat)
        args.req.removeListener('close', client.cleanup)
        args.res.removeListener('close', client.cleanup)
        args.res.removeListener('error', client.cleanup)
        if (args.roomSet.delete(client)) {
          const next = Math.max(0, (this.clientCountBySite.get(args.slug) ?? 1) - 1)
          if (next === 0) this.clientCountBySite.delete(args.slug)
          else this.clientCountBySite.set(args.slug, next)
        }
        if (args.roomSet.size === 0) args.siteRooms.delete(args.room)
        if (args.siteRooms.size === 0) this.roomsBySite.delete(args.slug)
      },
    }
    client.heartbeat.unref()
    args.roomSet.add(client)
    this.clientCountBySite.set(args.slug, args.curTotal + 1)

    args.req.once('close', client.cleanup)
    args.res.once('close', client.cleanup)
    args.res.once('error', client.cleanup)

    try {
      args.res.write(`: connected ${args.room}\n\n`)
    } catch {
      client.cleanup()
    }
  }

  subscribe(args: {
    slug: string
    room: string
    req: IncomingMessage
    res: ServerResponse
    isProtected?: boolean
    noIndex?: boolean
    access?: RealtimeAccessSnapshot
  }): void {
    const isProtected = Boolean(args.isProtected)
    const noIndex = Boolean(args.noIndex)
    const access: RealtimeAccessSnapshot = args.access ?? {
      visibility: isProtected ? 'password' : 'public',
      passwordHash: null,
      previewAclVersion: 1,
    }
    if (!ROOM_NAME_RE.test(args.room)) {
      sendHubJson(
        args.res,
        400,
        { error: { code: 'INVALID_ROOM', message: '无效的 Realtime 房间名' } },
        isProtected,
        noIndex,
      )
      return
    }
    const curTotal = this.clientCountBySite.get(args.slug) ?? 0
    if (curTotal >= this.maxClientsPerSite) {
      sendHubJson(
        args.res,
        429,
        {
          error: {
            code: 'TOO_MANY_CONNECTIONS',
            message: `站点实时连接数已达上限 (${this.maxClientsPerSite})`,
          },
        },
        isProtected,
        noIndex,
      )
      return
    }
    const { siteRooms, roomSet } = this.getOrCreateRoomSet(args.slug, args.room)
    writeRealtimeSseHeaders(args.res, isProtected, noIndex)
    this.registerRealtimeClient({
      slug: args.slug,
      room: args.room,
      req: args.req,
      res: args.res,
      access,
      siteRooms,
      roomSet,
      curTotal,
    })
  }

  broadcast(args: {
    slug: string
    room: string
    event?: string
    data: unknown
    sender?: string
  }): { ok: true; delivered: number; ts: string } {
    const event =
      typeof args.event === 'string' && EVENT_NAME_RE.test(args.event.trim())
        ? args.event.trim()
        : 'message'
    const sender =
      typeof args.sender === 'string' && args.sender.trim()
        ? args.sender.trim().slice(0, 64)
        : undefined
    const ts = new Date().toISOString()
    const payload = {
      event,
      data: args.data ?? null,
      ...(sender ? { sender } : {}),
      ts,
    }
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    const roomSet = this.roomsBySite.get(args.slug)?.get(args.room)
    if (!roomSet || roomSet.size === 0) {
      return { ok: true, delivered: 0, ts }
    }
    const frameBytes = Buffer.byteLength(frame, 'utf8')
    let delivered = 0
    for (const client of [...roomSet]) {
      if (client.res.writableEnded || client.res.destroyed) {
        client.cleanup()
        continue
      }
      if (this.isSlowClient(client.res, frameBytes)) {
        this.dropClient(client, true)
        continue
      }
      try {
        const ok = client.res.write(frame)
        if (!ok && this.isSlowClient(client.res)) {
          this.dropClient(client, true)
          continue
        }
        delivered += 1
      } catch {
        this.dropClient(client, true)
      }
    }
    return { ok: true, delivered, ts }
  }

  async handleHttpRequest(args: {
    slug: string
    rawRoom: string
    req: IncomingMessage
    res: ServerResponse
    clientIp: string
    isProtected?: boolean
    noIndex?: boolean
    access?: RealtimeAccessSnapshot
  }): Promise<void> {
    const isProtected = Boolean(args.isProtected)
    const noIndex = Boolean(args.noIndex)
    let room = ''
    try {
      room = decodeURIComponent(args.rawRoom).trim()
    } catch {
      sendHubJson(
        args.res,
        400,
        { error: { code: 'INVALID_ROOM', message: '无效的 Realtime 房间名编码' } },
        isProtected,
        noIndex,
      )
      return
    }
    if (!ROOM_NAME_RE.test(room)) {
      sendHubJson(
        args.res,
        400,
        { error: { code: 'INVALID_ROOM', message: 'Realtime 房间名仅支持 1-64 位字母数字及 ._-' } },
        isProtected,
        noIndex,
      )
      return
    }
    const method = args.req.method ?? 'GET'
    if (method === 'GET') {
      this.subscribe({
        slug: args.slug,
        room,
        req: args.req,
        res: args.res,
        isProtected,
        noIndex,
        access: args.access,
      })
      return
    }
    if (method === 'POST') {
      if (!this.checkRateLimit(args.slug, args.clientIp)) {
        sendHubJson(
          args.res,
          429,
          { error: { code: 'RATE_LIMITED', message: 'Realtime 广播频率过高，请稍后再试' } },
          isProtected,
          noIndex,
        )
        return
      }
      const rawBuf = await readLimitedJsonBody(args.req, REALTIME_MAX_BODY_BYTES)
      let parsed: Record<string, unknown>
      try {
        const obj = JSON.parse(rawBuf.toString('utf8')) as unknown
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          throw new Error('body must be object')
        }
        parsed = obj as Record<string, unknown>
      } catch {
        sendHubJson(
          args.res,
          400,
          { error: { code: 'INVALID_INPUT', message: 'Realtime 消息必须是 JSON 对象' } },
          isProtected,
          noIndex,
        )
        return
      }
      const result = this.broadcast({
        slug: args.slug,
        room,
        event: typeof parsed.event === 'string' ? parsed.event : undefined,
        data: parsed.data !== undefined ? parsed.data : parsed,
        sender: typeof parsed.sender === 'string' ? parsed.sender : undefined,
      })
      sendHubJson(args.res, 200, { ok: true, delivered: result.delivered, ts: result.ts }, isProtected, noIndex)
      return
    }
    args.res.setHeader('Allow', 'GET, POST')
    sendHubJson(
      args.res,
      405,
      { error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET / POST' } },
      isProtected,
      noIndex,
    )
  }

  disconnectOnAccessChange(slug: string, nextMeta: RealtimeAccessSnapshot): number {
    const siteRooms = this.roomsBySite.get(slug)
    if (!siteRooms) return 0
    let disconnected = 0
    for (const clients of [...siteRooms.values()]) {
      for (const client of [...clients]) {
        if (shouldDisconnectOnAccessChange(client.access, nextMeta)) {
          this.dropClient(client, false)
          disconnected += 1
        }
      }
    }
    return disconnected
  }

  disconnectSlug(slug: string, destroy = false): void {
    const siteRooms = this.roomsBySite.get(slug)
    if (!siteRooms) return
    for (const clients of [...siteRooms.values()]) {
      for (const client of [...clients]) {
        this.dropClient(client, destroy)
      }
    }
    this.roomsBySite.delete(slug)
    this.clientCountBySite.delete(slug)
  }

  close(): void {
    for (const slug of [...this.roomsBySite.keys()]) {
      this.disconnectSlug(slug, true)
    }
    this.postRates.clear()
  }
}
