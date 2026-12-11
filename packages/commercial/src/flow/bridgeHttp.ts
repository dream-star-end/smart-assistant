// Google Flow media bridge — worker-facing HTTP endpoints (/api/flow-bridge/v1/*) (OCV5-1206).
//
//   POST /api/flow-bridge/v1/hello
//   POST /api/flow-bridge/v1/poll
//   GET  /api/flow-bridge/v1/jobs/:id/sources/:idx
//   POST /api/flow-bridge/v1/jobs/:id/heartbeat
//   PUT  /api/flow-bridge/v1/jobs/:id/files/:idx/chunks/:n
//   POST /api/flow-bridge/v1/jobs/:id/result

import type { IncomingMessage, ServerResponse } from 'node:http'

import { REQUEST_ID_HEADER, ensureRequestId, sendJson, setSecurityHeaders } from '../http/util.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import { parseByteRange, readBodyBuffer } from '../muse/bridgeHttp.js'
import type { FlowBridgeHub, FlowResultBody } from './hub.js'
import {
  FLOW_BRIDGE_API,
  FLOW_JOB_ID_RE,
  FLOW_LIMITS,
  FLOW_TOKEN_RE,
  FlowError,
  sha256Bytes,
} from './protocol.js'
import type { FlowStore } from './store.js'

const AUTH_WINDOW_MS = 60_000
const AUTH_FAIL_MAX = 10
const AUTH_BLOCK_MS = 10 * 60_000
const CRED_CACHE_TTL_MS = 30_000
const JSON_MAX_BYTES = 256 * 1024

export interface FlowBridgeHttpDeps {
  store: FlowStore
  hub: FlowBridgeHub
  logger?: Logger
}

export type FlowBridgeHttpHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { clientIp: string; requestId: string },
) => Promise<void>

function sendErr(res: ServerResponse, err: FlowError, requestId: string): void {
  sendJson(res, err.status, {
    error: {
      code: err.code,
      message: err.message,
      retryable: err.retryable,
      request_id: requestId,
    },
  })
}

export function makeFlowBridgeHttpHandler(deps: FlowBridgeHttpDeps): FlowBridgeHttpHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'flowBridgeHttp' })
  const authFails = new Map<string, { count: number; firstAt: number; blockedUntil: number }>()
  const credCache = new Map<string, { id: string; expiresAt: number }>()

  async function authenticate(req: IncomingMessage, clientIp: string): Promise<string> {
    const now = Date.now()
    const fail = authFails.get(clientIp)
    if (fail && fail.blockedUntil > now) {
      throw new FlowError(429, 'AUTH_RATE_LIMITED', 'too many failed auth attempts', true)
    }
    const header = req.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!FLOW_TOKEN_RE.test(token)) {
      recordFail(clientIp, now)
      throw new FlowError(401, 'UNAUTHORIZED', 'missing or malformed bridge token')
    }
    const hashBuf = sha256Bytes(token)
    const hashHex = hashBuf.toString('hex')
    const cached = credCache.get(hashHex)
    if (cached && cached.expiresAt > now) return cached.id

    const cred = await deps.store.findCredential(hashBuf)
    if (!cred) {
      recordFail(clientIp, now)
      throw new FlowError(401, 'UNAUTHORIZED', 'invalid or revoked bridge token')
    }
    if (credCache.size > 256) credCache.clear()
    credCache.set(hashHex, { id: cred.id, expiresAt: now + CRED_CACHE_TTL_MS })
    return cred.id
  }

  function recordFail(ip: string, now: number): void {
    if (authFails.size > 4096) authFails.clear()
    const cur = authFails.get(ip)
    if (!cur || now - cur.firstAt > AUTH_WINDOW_MS) {
      authFails.set(ip, { count: 1, firstAt: now, blockedUntil: 0 })
      return
    }
    cur.count++
    if (cur.count >= AUTH_FAIL_MAX) {
      cur.blockedUntil = now + AUTH_BLOCK_MS
    }
  }

  function requireSession(req: IncomingMessage, credentialId: string): string {
    const sessionId = String(req.headers['x-flow-bridge-session'] ?? '').trim()
    if (!sessionId) throw new FlowError(400, 'SESSION_UNKNOWN', 'missing X-Flow-Bridge-Session')
    const check = deps.hub.checkSession(sessionId, credentialId)
    if (check === 'superseded') {
      throw new FlowError(409, 'SUPERSEDED', 'bridge session superseded by newer hello')
    }
    if (check === 'unknown') {
      throw new FlowError(400, 'SESSION_UNKNOWN', 'unknown or expired bridge session')
    }
    return sessionId
  }

  return async function handle(req, res, ctx) {
    setSecurityHeaders(res)
    const requestId = ctx.requestId || ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    if (!pathname.startsWith(FLOW_BRIDGE_API + '/')) {
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'not found', request_id: requestId } })
      return
    }

    const sub = pathname.slice(FLOW_BRIDGE_API.length)
    try {
      const credentialId = await authenticate(req, ctx.clientIp)

      if (method === 'POST' && sub === '/hello') {
        const raw = await readBodyBuffer(req, JSON_MAX_BYTES)
        const body = raw.length > 0 ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {}
        const result = await deps.hub.hello({
          credentialId,
          bridgeVersion: typeof body.bridge_version === 'string' ? body.bridge_version.slice(0, 64) : 'unknown',
          hostnameHash: typeof body.hostname_hash === 'string' ? body.hostname_hash.slice(0, 64) : null,
          maxConcurrency: typeof body.max_concurrency === 'number' ? body.max_concurrency : undefined,
          profiles: Array.isArray(body.profiles)
            ? body.profiles.filter((x): x is string => typeof x === 'string').slice(0, 32)
            : undefined,
        })
        sendJson(res, 200, result)
        return
      }

      const sessionId = requireSession(req, credentialId)

      if (method === 'POST' && sub === '/poll') {
        const ac = new AbortController()
        req.on('close', () => ac.abort())
        const job = await deps.hub.poll(sessionId, FLOW_LIMITS.poll_hold_sec * 1000, ac.signal)
        if (!job) {
          if (!res.writableEnded) {
            res.statusCode = 204
            res.end()
          }
          return
        }
        if (ac.signal.aborted || res.destroyed) {
          deps.hub.undeliverable(job.job_id, job.job_nonce)
          return
        }
        sendJson(res, 200, { job })
        return
      }

      const sourceMatch = /^\/jobs\/([^/]+)\/sources\/(\d+)$/.exec(sub)
      if (method === 'GET' && sourceMatch) {
        const [, jobId, idxStr] = sourceMatch
        if (!FLOW_JOB_ID_RE.test(jobId)) throw new FlowError(400, 'INVALID_JOB_ID', 'invalid job id')
        const nonce = String(req.headers['x-job-nonce'] ?? '').trim()
        const src = deps.hub.sourceFor(jobId, nonce, sessionId, Number(idxStr))
        res.setHeader('Content-Type', src.mime)
        res.setHeader('X-Source-Sha256', src.sha256)
        res.setHeader('X-Source-Bytes', String(src.bytes.length))
        res.setHeader('Accept-Ranges', 'bytes')
        const rangeHeader = req.headers.range
        if (rangeHeader) {
          const parsedRange = parseByteRange(rangeHeader, src.bytes.length)
          if (!parsedRange) {
            res.statusCode = 416
            res.setHeader('Content-Range', `bytes */${src.bytes.length}`)
            res.end()
            return
          }
          const slice = src.bytes.subarray(parsedRange.start, parsedRange.end + 1)
          res.statusCode = 206
          res.setHeader('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${src.bytes.length}`)
          res.setHeader('Content-Length', String(slice.length))
          res.end(slice)
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Length', String(src.bytes.length))
        res.end(src.bytes)
        return
      }

      const hbMatch = /^\/jobs\/([^/]+)\/heartbeat$/.exec(sub)
      if (method === 'POST' && hbMatch) {
        const [, jobId] = hbMatch
        if (!FLOW_JOB_ID_RE.test(jobId)) throw new FlowError(400, 'INVALID_JOB_ID', 'invalid job id')
        const raw = await readBodyBuffer(req, JSON_MAX_BYTES)
        const body = raw.length > 0 ? (JSON.parse(raw.toString('utf8')) as { job_nonce?: string }) : {}
        const nonce = String(body.job_nonce ?? req.headers['x-job-nonce'] ?? '').trim()
        const hb = await deps.hub.heartbeat(jobId, nonce, sessionId)
        sendJson(res, 200, hb)
        return
      }

      const chunkMatch = /^\/jobs\/([^/]+)\/files\/(\d+)\/chunks\/(\d+)$/.exec(sub)
      if (method === 'PUT' && chunkMatch) {
        const [, jobId, fileIdxStr, chunkIdxStr] = chunkMatch
        if (!FLOW_JOB_ID_RE.test(jobId)) throw new FlowError(400, 'INVALID_JOB_ID', 'invalid job id')
        const nonce = String(req.headers['x-job-nonce'] ?? '').trim()
        const sha = String(req.headers['x-chunk-sha256'] ?? '').trim()
        if (!/^[0-9a-f]{64}$/i.test(sha)) {
          throw new FlowError(400, 'FLOW_INVALID_CHUNK', 'missing or invalid X-Chunk-Sha256')
        }
        const data = await readBodyBuffer(req, FLOW_LIMITS.chunk_max_bytes)
        await deps.hub.putChunk(jobId, nonce, sessionId, Number(fileIdxStr), Number(chunkIdxStr), data, sha)
        sendJson(res, 200, { ok: true })
        return
      }

      const resMatch = /^\/jobs\/([^/]+)\/result$/.exec(sub)
      if (method === 'POST' && resMatch) {
        const [, jobId] = resMatch
        if (!FLOW_JOB_ID_RE.test(jobId)) throw new FlowError(400, 'INVALID_JOB_ID', 'invalid job id')
        const raw = await readBodyBuffer(req, JSON_MAX_BYTES)
        const body = JSON.parse(raw.toString('utf8')) as FlowResultBody
        await deps.hub.result(jobId, sessionId, body)
        sendJson(res, 200, { ok: true })
        return
      }

      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'not found', request_id: requestId } })
    } catch (err) {
      if (err instanceof FlowError) {
        sendErr(res, err, requestId)
        return
      }
      if (err instanceof SyntaxError) {
        sendErr(res, new FlowError(400, 'INVALID_JSON', 'malformed JSON body'), requestId)
        return
      }
      log.error('flow_bridge_http_error', {
        path: pathname,
        error: err instanceof Error ? err.message : String(err),
      })
      sendErr(res, new FlowError(500, 'INTERNAL_ERROR', 'internal server error'), requestId)
    }
  }
}

export async function dispatchFlowBridgeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { clientIp: string; requestId: string },
  deps: { flowBridgeHttp?: FlowBridgeHttpHandler },
): Promise<void> {
  if (!deps.flowBridgeHttp) {
    setSecurityHeaders(res)
    sendJson(res, 404, {
      error: { code: 'NOT_FOUND', message: 'Google Flow bridge is not enabled', request_id: ctx.requestId },
    })
    return
  }
  await deps.flowBridgeHttp(req, res, ctx)
}
