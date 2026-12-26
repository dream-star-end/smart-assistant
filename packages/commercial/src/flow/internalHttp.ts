// Google Flow media bridge — container-facing endpoints used by built-in `oc-flow` (OCV5-1206).
//
//   GET    /internal/v3/flow-media/status
//   POST   /internal/v3/flow-media/jobs                 → 202 {job_id, price_credits}
//   GET    /internal/v3/flow-media/jobs/:id?wait=25     → status (long-poll ≤ 25 s)
//   GET    /internal/v3/flow-media/jobs/:id/files/:idx  → raw bytes
//   DELETE /internal/v3/flow-media/jobs/:id
//
// Tenant = verified container identity only. All billing happens atomically on the server
// (1 Flow credit = 10 platform credits; Flow image = 10 credits/image; zero charge on failure).

import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'

import {
  type ContainerIdentity,
  ContainerIdentityError,
  type ContainerIdentityRepo,
  makeContainerRequestVerifier,
} from '../auth/containerIdentity.js'
import { REQUEST_ID_HEADER, ensureRequestId, sendJson, setSecurityHeaders } from '../http/util.js'
import {
  type CutoverInFlightTracker,
  defaultCutoverInFlightTracker,
  rejectIfCutoverFencing,
} from '../logging/cutoverInFlight.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import { readBodyBuffer } from '../muse/bridgeHttp.js'
import type { FlowBridgeHub } from './hub.js'
import {
  FLOW_INTERNAL_PREFIX,
  FLOW_JOB_ID_RE,
  FLOW_LIMITS,
  FLOW_MODEL_CATALOG,
  FlowError,
  parseFlowSubmission,
} from './protocol.js'

const SUBMIT_MAX_BYTES =
  Math.ceil((FLOW_LIMITS.max_source_images * FLOW_LIMITS.source_max_bytes * 4) / 3) + 64 * 1024
const MAX_WAIT_SEC = 25

export interface FlowInternalDeps {
  identityRepo: ContainerIdentityRepo
  hub?: FlowBridgeHub
  logger?: Logger
  tracker?: CutoverInFlightTracker
}

export type FlowInternalHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { hostUuid: string; boundIp: string },
) => Promise<void>

function isHttpDisconnected(req: IncomingMessage, res: ServerResponse): boolean {
  return (
    res.destroyed ||
    res.writableEnded ||
    res.closed ||
    Boolean(res.socket?.destroyed) ||
    Boolean(req.destroyed && !req.complete)
  )
}

function sendErr(res: ServerResponse, err: FlowError, requestId: string): void {
  if (res.headersSent || res.destroyed || res.writableEnded) return
  sendJson(res, err.status, {
    error: {
      code: err.code,
      message: err.message,
      retryable: err.retryable,
      request_id: requestId,
    },
  })
}

export function makeFlowInternalHandler(deps: FlowInternalDeps): FlowInternalHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'flowInternal' })
  const verifyRequest = makeContainerRequestVerifier(deps.identityRepo)
  const tracker = deps.tracker ?? defaultCutoverInFlightTracker

  return async function handle(req, res, ctx) {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const sub = url.pathname.slice(FLOW_INTERNAL_PREFIX.length)
    const method = req.method ?? 'GET'

    try {
      let identity: ContainerIdentity
      try {
        identity = await verifyRequest(req, ctx)
      } catch (err) {
        if (err instanceof ContainerIdentityError) {
          log.warn('flow_identity_failed', { errcode: err.code })
          throw new FlowError(401, 'UNAUTHORIZED', 'container identity verification failed')
        }
        throw err
      }
      const userId = String(identity.userId)
      const containerId = identity.containerId != null ? String(identity.containerId) : null
      const hub = deps.hub

      if (!hub || !hub.isAllowed(userId)) {
        if (method === 'GET' && sub === '/status') {
          sendJson(res, 200, {
            enabled: false,
            bridge_online: false,
            models: [],
          })
          return
        }
        throw new FlowError(403, 'FLOW_NOT_ENABLED', 'Google Flow is not enabled for this account')
      }

      if (method === 'GET' && sub === '/status') {
        sendJson(res, 200, {
          enabled: true,
          bridge_online: hub.bridgeOnline(),
          pricing: hub.pricingSummary(),
          models: FLOW_MODEL_CATALOG,
        })
        return
      }

      if (method === 'POST' && sub === '/jobs') {
        if (rejectIfCutoverFencing(res, tracker)) return
        if (isHttpDisconnected(req, res)) return
        const release = tracker.begin('flow', res)
        try {
          const raw = await readBodyBuffer(req, SUBMIT_MAX_BYTES)
          const parsed = parseFlowSubmission(JSON.parse(raw.toString('utf8')))
          const jobId = await hub.submit(userId, containerId, parsed)
          const view = await hub.view(userId, jobId, 0)
          sendJson(res, 202, {
            job_id: jobId,
            price_credits: view?.price_credits ?? null,
            status: view?.status ?? 'queued',
          })
          return
        } finally {
          release()
        }
      }

      const fileMatch = /^\/jobs\/([^/]+)\/files\/(\d+)$/.exec(sub)
      if (method === 'GET' && fileMatch) {
        const [, jobId, idxStr] = fileMatch
        if (!FLOW_JOB_ID_RE.test(jobId)) throw new FlowError(400, 'INVALID_JOB_ID', 'invalid job id')
        if (isHttpDisconnected(req, res)) return
        const release = tracker.begin('flow', res)
        try {
          const found = await hub.fileFor(userId, jobId, Number(idxStr))
          if (!found) throw new FlowError(404, 'FILE_NOT_FOUND', 'job file not found')
          if (isHttpDisconnected(req, res)) return
          res.statusCode = 200
          res.setHeader('Content-Type', found.file.mime)
          res.setHeader('Content-Length', String(found.file.bytes))
          res.setHeader('X-Content-SHA256', found.file.sha256)
          res.setHeader('Content-Disposition', 'attachment')
          if (found.file.mime === 'image/svg+xml') {
            res.setHeader(
              'Content-Security-Policy',
              "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
            )
          }
          await pipeline(createReadStream(found.path), res)
          return
        } finally {
          release()
        }
      }

      const jobMatch = /^\/jobs\/([^/]+)$/.exec(sub)
      if (jobMatch) {
        const [, jobId] = jobMatch
        if (!FLOW_JOB_ID_RE.test(jobId)) throw new FlowError(400, 'INVALID_JOB_ID', 'invalid job id')
        if (method === 'GET') {
          const waitRaw = Number(url.searchParams.get('wait') ?? '0')
          const waitSec = Number.isFinite(waitRaw)
            ? Math.max(0, Math.min(MAX_WAIT_SEC, Math.floor(waitRaw)))
            : 0
          if (isHttpDisconnected(req, res)) return
          const release = tracker.begin('flow', res)
          try {
            const view = await hub.view(userId, jobId, waitSec * 1000)
            if (!view) throw new FlowError(404, 'JOB_NOT_FOUND', 'job not found')
            sendJson(res, 200, view)
            return
          } finally {
            release()
          }
        }
        if (method === 'DELETE') {
          const view = await hub.cancel(userId, jobId)
          if (!view) throw new FlowError(404, 'JOB_NOT_FOUND', 'job not found')
          sendJson(res, 200, view)
          return
        }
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
      log.error('flow_internal_http_error', {
        path: url.pathname,
        error: err instanceof Error ? err.message : String(err),
      })
      sendErr(res, new FlowError(500, 'INTERNAL_ERROR', 'internal server error'), requestId)
    }
  }
}
