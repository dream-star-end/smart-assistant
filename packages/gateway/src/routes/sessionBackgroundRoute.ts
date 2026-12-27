/**
 * Container-gateway internal HTTP endpoints for session background task state & control (OCV5-844):
 *   - GET  `/internal/sessions/:id/background-state`
 *   - POST `/internal/sessions/:id/inflight-delegates/:jobId/cancel`
 *   - POST `/internal/sessions/:id/bg-commands/:jobId/cancel`
 *
 * Security invariants:
 *   - Protected by fail-closed `verifyInternalBridgeAuthDetailed(req, { body })`
 *     (same master → container HMAC + anti-replay gate as `/internal/swarm/command`).
 *   - Never exposed under `/api/*`; only commercial master dials these via
 *     `requestUserContainerInternal(...)` after authenticating the user and verifying PG
 *     `client_sessions` ownership.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { sendJson as kernelSendJson } from '@openclaude/kernel'
import { isCanonicalSessionId, parseUltraConsentRequest } from '@openclaude/protocol'
import { decideUltraConsent } from './codexUltraConsent.js'
import {
  cancelVerifiedCommand,
  cancelVerifiedDelegate,
  listSessionOriginCrons,
  readVerifiedSessionWork,
  type CronJobsWithMetaReader,
  type VerifiedSessionWorkDeps,
} from '../delegateSessionWork.js'
export { listSessionOriginCrons, type CronJobsWithMetaReader }
export type { SessionOriginCronItem } from '../delegateSessionWork.js'
import {
  verifyInternalBridgeAuthDetailed,
  verifyInternalBridgeHeaderPrecheck,
  type InternalBridgeAuthResult,
  type InternalBridgeReplayCache,
} from './internalBridgeAuth.js'
import type { PreAuthRoutesIo } from './preAuth.js'
import { type HttpRoute, predicateRoute } from './routeTable.js'

export const INTERNAL_SESSION_BG_STATE_RE =
  /^\/internal\/sessions\/([^/]+)\/background-state$/
export const INTERNAL_SESSION_DELEGATE_CANCEL_RE =
  /^\/internal\/sessions\/([^/]+)\/inflight-delegates\/([^/]+)\/cancel$/
export const INTERNAL_SESSION_BG_CMD_CANCEL_RE =
  /^\/internal\/sessions\/([^/]+)\/bg-commands\/([^/]+)\/cancel$/

const MAX_INTERNAL_CONTROL_BODY_BYTES = 8 * 1024

export interface InternalSessionBackgroundDeps extends VerifiedSessionWorkDeps {
  verifyAuth?: (
    req: IncomingMessage,
    body?: Buffer,
  ) => boolean | InternalBridgeAuthResult
  env?: NodeJS.ProcessEnv
  replayCache?: InternalBridgeReplayCache
  now?: () => number
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  kernelSendJson(res, status, payload, { 'Cache-Control': 'no-store' })
}

function normalizeAuthOutcome(res: boolean | InternalBridgeAuthResult): InternalBridgeAuthResult {
  if (typeof res === 'boolean') {
    return res
      ? { ok: true }
      : { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'unauthorized' }
  }
  return res
}

async function readRawBodyBounded(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req as AsyncIterable<Buffer | string>) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new Error('BODY_TOO_LARGE')
    }
    chunks.push(buf)
  }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total)
}

function decodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim()
    return decoded || null
  } catch {
    return null
  }
}

async function verifyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: InternalSessionBackgroundDeps,
  readBody: boolean,
  onVerified?: (raw: Buffer) => void,
): Promise<boolean> {
  if (!deps.verifyAuth) {
    const pre = verifyInternalBridgeHeaderPrecheck(req, { env: deps.env, now: deps.now })
    if (!pre.ok) {
      sendJson(res, pre.status, { ok: false, code: pre.code, error: pre.error })
      return false
    }
  }
  let rawBody: Buffer = Buffer.alloc(0)
  if (readBody) {
    try {
      rawBody = await readRawBodyBounded(req, MAX_INTERNAL_CONTROL_BODY_BYTES)
    } catch (err) {
      if ((err as Error).message === 'BODY_TOO_LARGE') {
        sendJson(res, 413, { ok: false, code: 'BODY_TOO_LARGE', error: 'payload exceeds limit' })
        return false
      }
      sendJson(res, 400, { ok: false, code: 'INVALID_BODY', error: 'failed to read body' })
      return false
    }
  }
  const authOutcome = deps.verifyAuth
    ? normalizeAuthOutcome(deps.verifyAuth(req, rawBody))
    : verifyInternalBridgeAuthDetailed(req, {
        env: deps.env,
        body: rawBody,
        now: deps.now,
        replayCache: deps.replayCache,
      })
  if (!authOutcome.ok) {
    sendJson(res, authOutcome.status, {
      ok: false,
      code: authOutcome.code,
      error: authOutcome.error,
    })
    return false
  }
  onVerified?.(rawBody)
  return true
}

const ULTRA_RE = /^\/internal\/sessions\/([^/]+)\/codex-ultra$/

export async function handleInternalUltraConsent(
  req: IncomingMessage, res: ServerResponse, url: URL,
  deps: Pick<InternalSessionBackgroundDeps, 'env' | 'now' | 'replayCache'> & Pick<PreAuthRoutesIo, 'ultraSession' | 'ultraOwner'>,
) {
  let body = ''
  if (!await verifyRequest(req, res, { env: deps.env, now: deps.now, replayCache: deps.replayCache },
    true, raw => { body = raw.toString('utf8') })) return
  const sid = ULTRA_RE.exec(url.pathname)?.[1]
  let input: Record<string, unknown>
  try { input = JSON.parse(body) } catch { return sendJson(res, 400, { error: 'invalid JSON' }) }
  const request = parseUltraConsentRequest(input?.request)
  if (req.method !== 'POST' || url.search || !sid || !isCanonicalSessionId(sid) ||
      !request || Object.keys(input).length !== 2) return sendJson(res, 400, { error: 'invalid consent' })
  const actor = input.actor
  if (!deps.ultraSession || typeof actor !== 'string' ||
      !/^[1-9]\d*$/.test(actor) || actor !== deps.ultraOwner?.()) return sendJson(res, 403, { error: 'forbidden' })
  sendJson(res, 200, decideUltraConsent(actor, sid, request, deps.ultraSession))
}

export async function handleInternalSessionBackgroundState(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: InternalSessionBackgroundDeps = {},
): Promise<void> {
  if ((req.method ?? '').toUpperCase() !== 'GET') {
    sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'GET required' })
    return
  }
  if (!(await verifyRequest(req, res, deps, false))) return

  const match = INTERNAL_SESSION_BG_STATE_RE.exec(url.pathname)
  const sessionId = match?.[1] ? decodeSegment(match[1]) : null
  if (!isCanonicalSessionId(sessionId)) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SESSION_ID', error: 'valid sessionId required' })
    return
  }

  const { delegates, nextCursor, truncated, bgCommands } =
    readVerifiedSessionWork(deps, sessionId, url.searchParams)
  const sessionCrons = await listSessionOriginCrons(sessionId, deps.listCronJobsWithMeta)

  sendJson(res, 200, {
    delegates,
    nextCursor,
    truncated,
    bgCommands,
    sessionCrons,
  })
}

export async function handleInternalSessionDelegateCancel(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: InternalSessionBackgroundDeps = {},
): Promise<void> {
  if ((req.method ?? '').toUpperCase() !== 'POST') {
    sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'POST required' })
    return
  }
  if (!(await verifyRequest(req, res, deps, true))) return

  const match = INTERNAL_SESSION_DELEGATE_CANCEL_RE.exec(url.pathname)
  const sessionId = match?.[1] ? decodeSegment(match[1]) : null
  const jobId = match?.[2] ? decodeSegment(match[2]) : null
  if (!isCanonicalSessionId(sessionId)) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SESSION_ID', error: 'valid sessionId required' })
    return
  }
  if (!jobId) {
    sendJson(res, 400, { ok: false, code: 'INVALID_JOB_ID', error: 'valid jobId required' })
    return
  }
  const result = cancelVerifiedDelegate(deps, sessionId, jobId)
  if (!result.ok) {
    sendJson(res, result.status, { ok: false, code: result.code, error: result.error })
    return
  }
  sendJson(res, 200, result)
}

export async function handleInternalSessionBgCmdCancel(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: InternalSessionBackgroundDeps = {},
): Promise<void> {
  if ((req.method ?? '').toUpperCase() !== 'POST') {
    sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'POST required' })
    return
  }
  if (!(await verifyRequest(req, res, deps, true))) return

  const match = INTERNAL_SESSION_BG_CMD_CANCEL_RE.exec(url.pathname)
  const sessionId = match?.[1] ? decodeSegment(match[1]) : null
  const jobId = match?.[2] ? decodeSegment(match[2]) : null
  if (!isCanonicalSessionId(sessionId)) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SESSION_ID', error: 'valid sessionId required' })
    return
  }
  if (!jobId) {
    sendJson(res, 400, { ok: false, code: 'INVALID_JOB_ID', error: 'valid jobId required' })
    return
  }
  const result = await cancelVerifiedCommand(deps, sessionId, jobId)
  if (!result.ok) {
    sendJson(res, result.status, { ok: false, code: result.code, error: result.error })
    return
  }
  sendJson(res, 200, result)
}

export const SESSION_BACKGROUND_INTERNAL_ROUTES: readonly HttpRoute<PreAuthRoutesIo>[] = [
  predicateRoute(
    'POST /internal/sessions/:id/codex-ultra',
    (req, url) => req.method === 'POST' && ULTRA_RE.test(url.pathname),
    (io, req, res, url) => {
      handleInternalUltraConsent(req, res, url, { ultraSession: io.ultraSession, ultraOwner: io.ultraOwner }).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: 'consent unavailable' })
      })
      return true
    },
  ),
  predicateRoute(
    'GET /internal/sessions/:id/background-state',
    (req, url) => INTERNAL_SESSION_BG_STATE_RE.test(url.pathname) && req.method === 'GET',
    (io, req, res, url) => {
      handleInternalSessionBackgroundState(req, res, url, {
        delegateJobs: io.delegateJobs,
        ensureDelegateInflightSurface: io.ensureDelegateInflightSurface,
        listCronJobsWithMeta: io.listCronJobsWithMeta,
      }).catch((err) => {
        io.log.error('internal session background-state handler crashed', undefined, err as Error)
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, code: 'INTERNAL', error: 'internal background state error' })
        }
      })
      return true
    },
  ),
  predicateRoute(
    'POST /internal/sessions/:id/inflight-delegates/:jobId/cancel',
    (req, url) => INTERNAL_SESSION_DELEGATE_CANCEL_RE.test(url.pathname) && req.method === 'POST',
    (io, req, res, url) => {
      handleInternalSessionDelegateCancel(req, res, url, {
        delegateCancelHost: io.delegateCancelHost,
      }).catch((err) => {
        io.log.error('internal delegate cancel handler crashed', undefined, err as Error)
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, code: 'INTERNAL', error: 'internal delegate cancel error' })
        }
      })
      return true
    },
  ),
  predicateRoute(
    'POST /internal/sessions/:id/bg-commands/:jobId/cancel',
    (req, url) => INTERNAL_SESSION_BG_CMD_CANCEL_RE.test(url.pathname) && req.method === 'POST',
    (io, req, res, url) => {
      handleInternalSessionBgCmdCancel(req, res, url).catch((err) => {
        io.log.error('internal bg-command cancel handler crashed', undefined, err as Error)
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, code: 'INTERNAL', error: 'internal bg command cancel error' })
        }
      })
      return true
    },
  ),
]
