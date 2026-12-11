import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { SITE_DB_SIGNATURE_WINDOW_SEC, SiteDbAgentError } from './types.js'

export const HDR_TIMESTAMP = 'x-oc-sitedb-ts'
export const HDR_NONCE = 'x-oc-sitedb-nonce'
export const HDR_SIGNATURE = 'x-oc-sitedb-sig'
export const HDR_BODY_SHA256 = 'x-oc-sitedb-sha256'

const MAX_NONCE_ENTRIES = 10_000

export function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

export function buildCanonicalSignPayload(args: {
  method: string
  pathWithQuery: string
  ts: string
  nonce: string
  bodySha256: string
}): string {
  return [args.method.toUpperCase(), args.pathWithQuery, args.ts, args.nonce, args.bodySha256].join(
    '\n',
  )
}

export function signSiteDbRequest(args: {
  secret: string
  method: string
  pathWithQuery: string
  body?: Buffer | string
  bodySha256?: string
  nowSec?: number
  nonce?: string
}): Record<string, string> {
  const ts = String(args.nowSec ?? Math.floor(Date.now() / 1000))
  const nonce = args.nonce ?? randomBytes(16).toString('hex')
  const bodyHash = args.bodySha256 ?? sha256Hex(args.body ?? Buffer.alloc(0))
  const payload = buildCanonicalSignPayload({
    method: args.method,
    pathWithQuery: args.pathWithQuery,
    ts,
    nonce,
    bodySha256: bodyHash,
  })
  const sig = createHmac('sha256', args.secret).update(payload, 'utf8').digest('hex')
  return {
    [HDR_TIMESTAMP]: ts,
    [HDR_NONCE]: nonce,
    [HDR_BODY_SHA256]: bodyHash,
    [HDR_SIGNATURE]: sig,
  }
}

export class NonceReplayCache {
  private readonly seen = new Map<string, number>()

  checkAndRemember(nonce: string, nowMs: number, ttlMs: number): boolean {
    if (this.seen.size >= MAX_NONCE_ENTRIES) {
      for (const [k, exp] of this.seen) {
        if (exp <= nowMs) this.seen.delete(k)
      }
      if (this.seen.size >= MAX_NONCE_ENTRIES) {
        const oldest = this.seen.keys().next().value
        if (oldest !== undefined) this.seen.delete(oldest)
      }
    }
    const existing = this.seen.get(nonce)
    if (existing !== undefined && existing > nowMs) {
      return false
    }
    this.seen.set(nonce, nowMs + ttlMs)
    return true
  }
}

function readSingleHeader(headers: IncomingHttpHeaders, name: string): string {
  const raw = headers[name]
  if (typeof raw === 'string') return raw.trim()
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === 'string') return raw[0].trim()
  return ''
}

export function verifySiteDbRequest(args: {
  secret: string
  method: string
  pathWithQuery: string
  headers: IncomingHttpHeaders
  bodySha256: string
  replayCache: NonceReplayCache
  nowMs?: number
}): void {
  const tsRaw = readSingleHeader(args.headers, HDR_TIMESTAMP)
  const nonce = readSingleHeader(args.headers, HDR_NONCE)
  const sigHex = readSingleHeader(args.headers, HDR_SIGNATURE)
  const hdrBodySha = readSingleHeader(args.headers, HDR_BODY_SHA256)

  if (!tsRaw || !nonce || !sigHex || !hdrBodySha) {
    throw new SiteDbAgentError('UNAUTHORIZED', '缺少签名鉴权头', 401)
  }
  if (
    !/^\d{9,12}$/.test(tsRaw) ||
    !/^[A-Za-z0-9_-]{12,128}$/.test(nonce) ||
    !/^[0-9a-f]{64}$/i.test(sigHex)
  ) {
    throw new SiteDbAgentError('UNAUTHORIZED', '签名鉴权头格式非法', 401)
  }
  if (hdrBodySha.toLowerCase() !== args.bodySha256.toLowerCase()) {
    throw new SiteDbAgentError('UNAUTHORIZED', '请求体哈希不匹配', 401)
  }

  const nowMs = args.nowMs ?? Date.now()
  const tsSec = Number(tsRaw)
  const driftSec = Math.abs(Math.floor(nowMs / 1000) - tsSec)
  if (driftSec > SITE_DB_SIGNATURE_WINDOW_SEC) {
    throw new SiteDbAgentError('UNAUTHORIZED', '签名时间戳已过期或偏差过大', 401)
  }

  const expectedHex = createHmac('sha256', args.secret)
    .update(
      buildCanonicalSignPayload({
        method: args.method,
        pathWithQuery: args.pathWithQuery,
        ts: tsRaw,
        nonce,
        bodySha256: hdrBodySha.toLowerCase(),
      }),
      'utf8',
    )
    .digest('hex')

  const actualBuf = Buffer.from(sigHex.toLowerCase(), 'hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new SiteDbAgentError('UNAUTHORIZED', '请求签名校验失败', 401)
  }

  const fresh = args.replayCache.checkAndRemember(
    nonce,
    nowMs,
    SITE_DB_SIGNATURE_WINDOW_SEC * 2 * 1000,
  )
  if (!fresh) {
    throw new SiteDbAgentError('UNAUTHORIZED', '检测到重放请求 (duplicate nonce)', 401)
  }
}
