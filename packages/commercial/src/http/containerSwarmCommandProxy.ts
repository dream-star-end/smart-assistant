/**
 * Commercial master → user-container proxy handler for Swarm control commands:
 *   - POST `/api/sessions/:id/swarm/command`
 *
 * Security invariants:
 *   1. Authenticates caller via Bearer JWT or `oc_session` cookie (401 on failure).
 *   2. Verifies active account in DB when `v3Supervisor` is wired (403 if inactive).
 *   3. Rejects client-supplied `brainDir` immediately at master edge (`400 FORBIDDEN_FIELD`).
 *   4. Verifies `sessionId` ownership via `ClientSessionsBackend` (`403 FORBIDDEN` if another
 *      user's session, `404 SWARM_NOT_FOUND` if missing/deleted).
 *   5. Forwards strictly to the caller's own running container `/internal/swarm/command`
 *      with signed `X-OpenClaude-Container-Id` + `X-OpenClaude-Bridge-Nonce` +
 *      `X-OpenClaude-User-Id` headers.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  INTERNAL_SWARM_COMMAND_PATH,
  INTERNAL_SWARM_USER_ID_HEADER,
  SWARM_COMMAND_ROUTE_RE,
} from '@openclaude/gateway'
import { extractSwarmSteerIdempotencyKey } from '@openclaude/protocol'
import { verifyClientSessionOwnership } from '@openclaude/storage'
import { MASTER_USER_PREFIX } from '../wechat/userIds.js'
import { ContainerUnreadyError } from '../ws/userChatBridge.js'
import {
  ContainerInternalRequestError,
  requestUserContainerInternal,
  type ContainerInternalClientDeps,
} from './containerInternalClient.js'
import { authenticateActiveCommercialUser } from './activeUserAuth.js'
import type { CommercialHttpDeps, RequestContext } from './handlers.js'
import { HttpError, readJsonBody, sendJson } from './util.js'

const MAX_SWARM_COMMAND_BODY_BYTES = 32 * 1024
/** Safe printable ASCII subset for HTTP header values (RFC 7230; avoids Node ERR_INVALID_CHAR on Unicode). */
const SAFE_ASCII_HTTP_HEADER_VALUE_RE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/

export interface CommercialSwarmCommandDeps {
  /** Test seam: override session ownership lookup ('owner' | 'forbidden' | 'not_found'). */
  verifySessionOwnership?: (
    userId: string,
    sessionId: string,
  ) => Promise<'owner' | 'forbidden' | 'not_found'>
  /** Test seam: override container internal client (e.g., loopback test container). */
  containerClientOverrides?: Partial<ContainerInternalClientDeps>
  /** Test seam: skip DB active account check in unit tests without PG. */
  skipDbActiveCheck?: boolean
}

function resolveSwarmCommandIdempotencyKey(
  req: IncomingMessage,
  bodyObj: Record<string, unknown>,
): string | undefined {
  return extractSwarmSteerIdempotencyKey(bodyObj, req.headers)
}

async function defaultVerifySessionOwnership(
  userId: string,
  sessionId: string,
): Promise<'owner' | 'forbidden' | 'not_found'> {
  return verifyClientSessionOwnership(sessionId, `${MASTER_USER_PREFIX}${userId}`)
}

function parseSwarmCommandSessionId(req: IncomingMessage): string {
  const pathname = new URL(req.url ?? '/', 'http://x').pathname
  const match = SWARM_COMMAND_ROUTE_RE.exec(pathname)
  if (!match) {
    throw new HttpError(404, 'NOT_FOUND', 'swarm command route not found')
  }
  let sessionId: string
  try {
    sessionId = decodeURIComponent(match[1]!).trim()
  } catch {
    throw new HttpError(400, 'INVALID_SESSION_ID', 'invalid session id encoding')
  }
  if (!sessionId) {
    throw new HttpError(400, 'INVALID_SESSION_ID', 'sessionId required')
  }
  return sessionId
}

async function parseSwarmCommandBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const rawBody = await readJsonBody(req, MAX_SWARM_COMMAND_BODY_BYTES)
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new HttpError(400, 'INVALID_BODY', 'JSON object body required')
  }
  const bodyObj = rawBody as Record<string, unknown>
  if ('brainDir' in bodyObj) {
    throw new HttpError(400, 'FORBIDDEN_FIELD', 'client-supplied brainDir is not allowed')
  }
  return bodyObj
}

async function ensureContainerReadyOrThrow(
  ensureReady: CommercialHttpDeps['ensureContainerReady'],
  uid: bigint,
): Promise<void> {
  if (!ensureReady) return
  try {
    await ensureReady(uid)
  } catch (err) {
    if (err instanceof ContainerUnreadyError) {
      throw new HttpError(503, 'CONTAINER_UNREADY', `container not ready: ${err.reason}`, {
        extraHeaders: { 'Retry-After': err.retryAfterSec },
      })
    }
    throw err
  }
}

async function forwardSwarmCommandToContainer(opts: {
  clientDeps: ContainerInternalClientDeps
  uid: bigint
  userId: string
  sessionId: string
  bodyObj: Record<string, unknown>
  resolvedIdemKey: string | undefined
  res: ServerResponse
}): Promise<void> {
  const { clientDeps, uid, userId, sessionId, bodyObj, resolvedIdemKey, res } = opts
  const forwardedBody =
    resolvedIdemKey !== undefined ? { ...bodyObj, idempotencyKey: resolvedIdemKey } : bodyObj
  const safeHeaderIdemKey =
    resolvedIdemKey !== undefined && SAFE_ASCII_HTTP_HEADER_VALUE_RE.test(resolvedIdemKey)
      ? resolvedIdemKey
      : undefined
  try {
    const resp = await requestUserContainerInternal(clientDeps, {
      uid,
      method: 'POST',
      pathAndQuery: `${INTERNAL_SWARM_COMMAND_PATH}?sessionId=${encodeURIComponent(sessionId)}`,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        [INTERNAL_SWARM_USER_ID_HEADER]: userId,
        ...(safeHeaderIdemKey !== undefined ? { 'Idempotency-Key': safeHeaderIdemKey } : {}),
      },
      body: JSON.stringify(forwardedBody),
    })

    let parsed: unknown = null
    try {
      parsed = resp.body.length > 0 ? JSON.parse(resp.body.toString('utf8')) : null
    } catch {
      parsed = null
    }
    if (parsed && typeof parsed === 'object') {
      sendJson(res, resp.status, parsed)
      return
    }
    throw new HttpError(
      resp.status >= 400 ? resp.status : 502,
      'BAD_GATEWAY',
      'invalid swarm command response from container',
    )
  } catch (err) {
    if (err instanceof ContainerInternalRequestError) {
      throw new HttpError(err.httpStatus, err.code, err.message)
    }
    throw err
  }
}

export async function handleCommercialSwarmCommand(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  if ((req.method ?? '').toUpperCase() !== 'POST') {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'POST required', {
      extraHeaders: { Allow: 'POST' },
    })
  }

  const overrides = deps.swarmCommandRouteDeps
  const user = await authenticateActiveCommercialUser(req, deps.jwtSecret, {
    pool: deps.v3Supervisor?.pool,
    verifyActiveAccount: deps.verifyActiveAccount,
    skipDbActiveCheck: overrides?.skipDbActiveCheck,
  })

  const sessionId = parseSwarmCommandSessionId(req)
  const bodyObj = await parseSwarmCommandBody(req)

  const ownership = overrides?.verifySessionOwnership
    ? await overrides.verifySessionOwnership(user.id, sessionId)
    : await defaultVerifySessionOwnership(user.id, sessionId)
  if (ownership === 'forbidden') {
    throw new HttpError(403, 'FORBIDDEN', 'session does not belong to user')
  }
  if (ownership === 'not_found') {
    throw new HttpError(404, 'SWARM_NOT_FOUND', 'no active swarm for session')
  }
  if (!deps.v3Supervisor || !deps.bridgeSecret) {
    throw new HttpError(503, 'SWARM_COMMAND_UNAVAILABLE', 'container runtime unavailable')
  }

  const uid = BigInt(user.id)
  await ensureContainerReadyOrThrow(deps.ensureContainerReady, uid)

  const clientDeps: ContainerInternalClientDeps = {
    v3: deps.v3Supervisor,
    bridgeSecret: deps.bridgeSecret,
    selfHostId: deps.v3Supervisor.selfHostId,
    ...overrides?.containerClientOverrides,
  }
  await forwardSwarmCommandToContainer({
    clientDeps,
    uid,
    userId: user.id,
    sessionId,
    bodyObj,
    resolvedIdemKey: resolveSwarmCommandIdempotencyKey(req, bodyObj),
    res,
  })
}
