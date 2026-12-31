import { isAssistantPrimarySessionId, withUserError } from '@openclaude/protocol'
/**
 * v3 container API proxy — safely expose selected personal-version APIs to
 * commercial users by forwarding them to the caller's own isolated container.
 *
 * This is intentionally separate from containerFileProxy:
 *   - file proxy streams large media and rewrites Content-Disposition;
 *   - API proxy forwards small JSON/control requests with a strict body cap.
 */

import { computeBridgeNonce } from '../bridgeSecret.js'
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http'
import { openContainerBridge, type BridgeRequest } from '../transport/containerHttp.js'
import type { TLSSocket } from 'node:tls'
import {
  CODEX_NATIVE_BRIDGE_HEADER,
  SKILL_LEARNING_BRIDGE_HEADER,
  COLLAB_BRIDGE_AGENT_HEADER,
  COLLAB_BRIDGE_MODEL_HEADER,
  COLLAB_BRIDGE_SESSION_HEADER,
  COLLAB_BRIDGE_SESSION_ID_RE,
  matchCommercialContainerApiProxy,
} from '@openclaude/gateway/bridge-policy'
import { isPlatformContainerIp } from '../containerNet.js'
import type { V3ContainerStatus, V3SupervisorDeps } from '../agent-sandbox/v3supervisor.js'
import { V3_CONTAINER_PORT, getV3ContainerStatus } from '../agent-sandbox/v3supervisor.js'
import { type dialTunnelSocket, hostRowToTarget } from '../compute-pool/nodeAgentClient.js'
import type { ComputeHostRow } from '../compute-pool/types.js'
import type { RequestContext } from './handlers.js'
import {
  readBodyByContentLength,
  readBodyCapped,
  readBodyChunked,
  readResponseHead,
} from './tunnelHttpReader.js'
import { decorateClusterWebhookProxyJson, decorateWebhookProxyJson } from './webhooksProxy.js'

const CONNECT_MS = 3_000
const IDLE_MS = 60_000
const MAX_REQUEST_BODY_BYTES = 512 * 1024
const MAX_RESPONSE_BODY_BYTES = 2 * 1024 * 1024
const MAX_HEADER_BYTES = 64 * 1024

class ContainerRequestBodyTooLargeError extends Error {}

const FORWARD_REQUEST_HEADERS = new Set(['accept', 'content-type', 'user-agent', 'x-request-id'])

const RESPONSE_HEADER_ALLOWLIST = new Set(['content-type', 'etag', 'last-modified'])

export interface CollabSessionParentLookup {
  agentId: string
  modelId?: string
}

export interface ContainerApiProxyDeps {
  v3: V3SupervisorDeps
  bridgeSecret: string
  /** Present only on a verified selfhost owner request from the master. */
  codexNativeOwnerUid?: bigint
  skillLearningOwnerUid?: bigint
  selfHostId?: string
  getHostById?: (id: string) => Promise<ComputeHostRow | null>
  tunnelDial?: typeof dialTunnelSocket
  rowToTarget?: typeof hostRowToTarget
  getStatus?: (uid: number) => Promise<V3ContainerStatus | null>
  httpRequestImpl?: BridgeRequest
  /** Master-owned collab parent. Missing/throw must fail closed; never hydrate tape. */
  lookupCollabSessionParent?: (input: {
    uid: bigint
    sessionId: string
  }) => Promise<CollabSessionParentLookup | null>
  /** Idempotently materialize the dedicated assistant primary session in Master PG so GET /api/sessions/:id never 404s. */
  ensureAssistantPrimarySession?: (input: {
    uid: bigint
    sessionId: string
    agentId: string
    title: string
  }) => Promise<void>
}

const AGENT_BROWSER_API_PATH_RE = /^\/api\/agents\/([A-Za-z0-9._-]{1,64})\/browser(?:\/|$)/

export function extractAgentBrowserAgentId(pathname: string): string | null {
  const m = AGENT_BROWSER_API_PATH_RE.exec(pathname)
  return m ? m[1]! : null
}

export function matchContainerApiProxyRoute(path: string, method: string): boolean {
  return Boolean(matchCommercialContainerApiProxy(path, method))
}

// Both controls require an authenticated selfhost owner. Bind the grant to
// exactly one route: a Codex request cannot authorize a skill setting change.
export function selfhostOwnerControl(path: string) {
  if (path === '/api/codex-native') return { key: 'codexNativeOwnerUid', marker: CODEX_NATIVE_BRIDGE_HEADER } as const
  if (path === '/api/skills/lifecycle/settings') {
    return { key: 'skillLearningOwnerUid', marker: SKILL_LEARNING_BRIDGE_HEADER } as const
  }
  return undefined
}

function isBoundIpAllowed(ip: string): boolean {
  // channel-aware 网段判定收口 containerNet(单一权威,禁复制)。
  return isPlatformContainerIp(ip)
}

async function readRequestBodyCapped(req: IncomingMessage, limit = MAX_REQUEST_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > limit) {
      throw new ContainerRequestBodyTooLargeError(`request body exceeds ${limit} bytes`)
    }
    chunks.push(buf)
  }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total)
}

function extractCollabSessionId(method: string, url: URL, body: Buffer): {
  sessionId?: string
  invalid: boolean
} {
  if (method === 'GET') {
    if (!url.searchParams.has('sessionId')) return { invalid: false }
    const raw = url.searchParams.get('sessionId') ?? ''
    if (!raw) return { invalid: true }
    if (!COLLAB_BRIDGE_SESSION_ID_RE.test(raw)) return { invalid: true }
    return { sessionId: raw, invalid: false }
  }
  if (method === 'PUT' && body.length > 0) {
    try {
      const parsed = JSON.parse(body.toString('utf8')) as { sessionId?: unknown }
      if (parsed.sessionId === undefined) return { invalid: false }
      if (typeof parsed.sessionId !== 'string' || !COLLAB_BRIDGE_SESSION_ID_RE.test(parsed.sessionId)) {
        return { invalid: true }
      }
      return { sessionId: parsed.sessionId, invalid: false }
    } catch {
      return { invalid: false }
    }
  }
  return { invalid: false }
}

function buildBridgeHeaders(
  pathname: string,
  req: IncomingMessage,
  status: Pick<V3ContainerStatus, 'containerId'>,
  bridgeSecret: string,
  body: Buffer,
  collabParent?: { sessionId: string; agentId: string; modelId?: string },
): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase()
    if (!FORWARD_REQUEST_HEADERS.has(lower)) continue
    if (v === undefined) continue
    const value = Array.isArray(v) ? v.join(', ') : String(v)
    if (/[\r\n]/.test(value)) continue
    headers[k] = value
  }
  // FORWARD_REQUEST_HEADERS deliberately excludes commercial auth material
  // and collab parent headers. Client-forged X-OpenClaude-Collab-* are dropped.
  headers['X-OpenClaude-Container-Id'] = String(status.containerId)
  headers['X-OpenClaude-Bridge-Nonce'] = computeBridgeNonce(bridgeSecret, status.containerId)
  if (collabParent) {
    headers[COLLAB_BRIDGE_SESSION_HEADER] = collabParent.sessionId
    headers[COLLAB_BRIDGE_AGENT_HEADER] = collabParent.agentId
    if (collabParent.modelId) headers[COLLAB_BRIDGE_MODEL_HEADER] = collabParent.modelId
  }
  const control = selfhostOwnerControl(pathname)
  if (control) headers[control.marker] = 'selfhost'
  headers['Accept-Encoding'] = 'identity'
  if (body.length > 0) headers['Content-Length'] = String(body.length)
  return headers
}

function responseHeadersFrom(
  upstream: Record<string, string | string[] | undefined>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {
    'Cache-Control': 'no-store',
    Vary: 'Authorization, Cookie',
  }
  for (const [k, v] of Object.entries(upstream)) {
    if (v === undefined) continue
    const lower = k.toLowerCase()
    if (!RESPONSE_HEADER_ALLOWLIST.has(lower)) continue
    out[k] = v
  }
  return out
}

function sendJsonError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  requestId: string,
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(withUserError({ error: { code, message, request_id: requestId } }, status)))
}

async function readTunnelBody(
  socket: TLSSocket,
  head: NonNullable<Awaited<ReturnType<typeof readResponseHead>>>,
): Promise<Buffer | null> {
  const te = (head.headers['transfer-encoding'] ?? '').toLowerCase()
  const cl = head.headers['content-length']
  if (te.includes('chunked')) {
    return await readBodyChunked(socket, head.leftover, IDLE_MS, MAX_RESPONSE_BODY_BYTES)
  }
  if (cl !== undefined) {
    const expected = Number.parseInt(cl, 10)
    if (!Number.isFinite(expected) || expected < 0 || expected > MAX_RESPONSE_BODY_BYTES)
      return null
    return await readBodyByContentLength(socket, head.leftover, expected, IDLE_MS)
  }
  // Local Node server usually sends Content-Length for JSON; keep a small fallback.
  return await readBodyCapped(socket, head.leftover, IDLE_MS, MAX_RESPONSE_BODY_BYTES)
}

function maybeDecorateWebhookResponse(
  pathname: string,
  statusCode: number,
  upstreamHeaders: Record<string, string | string[] | undefined>,
  rawBody: Buffer,
  bridgeSecret: string,
  uid: bigint,
): Buffer {
  if (statusCode < 200 || statusCode >= 300) return rawBody
  const isStandardWebhook = pathname === '/api/webhooks' || pathname.startsWith('/api/webhooks/')
  const isClusterApi =
    pathname === '/api/assistant/cluster' || pathname.startsWith('/api/assistant/cluster/')
  if (!isStandardWebhook && !isClusterApi) return rawBody
  let contentType = ''
  for (const [k, v] of Object.entries(upstreamHeaders)) {
    if (k.toLowerCase() === 'content-type') {
      contentType = Array.isArray(v) ? v.join(', ') : (v ?? '')
      break
    }
  }
  if (!contentType.toLowerCase().includes('application/json')) return rawBody
  return isClusterApi
    ? decorateClusterWebhookProxyJson(rawBody, bridgeSecret, uid)
    : decorateWebhookProxyJson(rawBody, bridgeSecret, uid)
}

async function maybeEnsureAssistantPrimarySession(
  pathname: string,
  statusCode: number,
  upstreamHeaders: Record<string, string | string[] | undefined>,
  rawBody: Buffer,
  deps: Pick<ContainerApiProxyDeps, 'ensureAssistantPrimarySession'>,
  uid: bigint,
  ctx: RequestContext,
): Promise<void> {
  if (!deps.ensureAssistantPrimarySession) return
  if (statusCode < 200 || statusCode >= 300) return
  if (pathname !== '/api/assistant/primary-session') return
  let contentType = ''
  for (const [k, v] of Object.entries(upstreamHeaders)) {
    if (k.toLowerCase() === 'content-type') {
      contentType = Array.isArray(v) ? v.join(', ') : (v ?? '')
      break
    }
  }
  if (!contentType.toLowerCase().includes('application/json')) return
  let parsed: { ok?: unknown; sessionId?: unknown; agentId?: unknown; title?: unknown }
  try {
    parsed = JSON.parse(rawBody.toString('utf8')) as {
      ok?: unknown
      sessionId?: unknown
      agentId?: unknown
      title?: unknown
    }
  } catch {
    return
  }
  if (
    parsed?.ok !== true ||
    typeof parsed.sessionId !== 'string' ||
    !isAssistantPrimarySessionId(parsed.sessionId)
  ) {
    return
  }
  const agentId =
    typeof parsed.agentId === 'string' && parsed.agentId.trim() ? parsed.agentId.trim() : 'main'
  const title =
    typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : '个人助理'
  try {
    await deps.ensureAssistantPrimarySession({
      uid,
      sessionId: parsed.sessionId,
      agentId,
      title,
    })
  } catch (err) {
    ctx.log.warn('assistant_primary_session_master_sync_failed', {
      uid: String(uid),
      sessionId: parsed.sessionId,
      error: (err as Error)?.message ?? String(err),
    })
  }
}

async function dispatchLocal(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: ContainerApiProxyDeps,
  status: V3ContainerStatus,
  body: Buffer,
  uid: bigint,
  collabParent?: { sessionId: string; agentId: string; modelId?: string },
): Promise<void> {
  const host = req.headers.host ?? 'x.invalid'
  const reqUrl = new URL(req.url ?? '/', `http://${host}`)
  const headers = buildBridgeHeaders(reqUrl.pathname, req, status, deps.bridgeSecret, body, collabParent)
  const requestImpl = deps.httpRequestImpl

  await new Promise<void>((resolve) => {
    const upstream = openContainerBridge(requestImpl, status, req.method ?? 'GET', reqUrl.pathname + reqUrl.search, headers, CONNECT_MS)
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve()
    }
    // Keep CONNECT_MS strictly for TCP connect; once connected, switch to IDLE_MS so slow
    // container operations (e.g. live browser cold-start / navigation / screenshot) are not
    // prematurely cut off at 3s before first response byte (OCV5-813).
    upstream.on('socket', (sock) => {
      const promoteTimeout = () => {
        if (typeof upstream.setTimeout === 'function') upstream.setTimeout(IDLE_MS)
      }
      if (sock?.connecting) sock.once('connect', promoteTimeout)
      else promoteTimeout()
    })
    upstream.on('timeout', () => upstream.destroy(new Error('connect_or_idle_timeout')))
    upstream.on('error', (err) => {
      ctx.log.warn('container_api_proxy_upstream_error', {
        error: (err as Error)?.message ?? String(err),
      })
      if (!res.headersSent) sendJsonError(res, 502, 'BAD_GATEWAY', 'upstream error', ctx.requestId)
      else if (!res.writableEnded) res.destroy()
      finish()
    })
    upstream.on('response', (r) => {
      r.socket.setTimeout(IDLE_MS)
      const chunks: Buffer[] = []
      let total = 0
      let tooLarge = false
      r.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > MAX_RESPONSE_BODY_BYTES) {
          tooLarge = true
          try {
            r.destroy()
          } catch {}
          return
        }
        chunks.push(chunk)
      })
      r.on('end', () => {
        void (async () => {
          try {
            if (tooLarge) {
              if (!res.headersSent)
                sendJsonError(
                  res,
                  502,
                  'UPSTREAM_TOO_LARGE',
                  'upstream response too large',
                  ctx.requestId,
                )
              return
            }
            const outHeaders = responseHeadersFrom(r.headers)
            const statusCode = r.statusCode ?? 502
            const rawBody = Buffer.concat(chunks, total)
            await maybeEnsureAssistantPrimarySession(
              reqUrl.pathname,
              statusCode,
              r.headers,
              rawBody,
              deps,
              uid,
              ctx,
            )
            const outBody = maybeDecorateWebhookResponse(
              reqUrl.pathname,
              statusCode,
              r.headers,
              rawBody,
              deps.bridgeSecret,
              uid,
            )
            outHeaders['Content-Length'] = String(outBody.length)
            res.writeHead(statusCode, outHeaders)
            res.end(outBody)
          } finally {
            finish()
          }
        })()
      })
      r.on('error', () => {
        if (!res.headersSent)
          sendJsonError(res, 502, 'BAD_GATEWAY', 'upstream response error', ctx.requestId)
        else if (!res.writableEnded) res.destroy()
        finish()
      })
    })
    if (body.length > 0) upstream.write(body)
    upstream.end()
  })
}

async function dispatchTunnel(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: ContainerApiProxyDeps,
  status: V3ContainerStatus,
  body: Buffer,
  uid: bigint,
  collabParent?: { sessionId: string; agentId: string; modelId?: string },
): Promise<void> {
  if (!deps.tunnelDial || !deps.getHostById || !status.hostId || !status.dockerContainerId) {
    sendJsonError(res, 502, 'BAD_GATEWAY', 'remote dispatch unavailable', ctx.requestId)
    return
  }
  const row = await deps.getHostById(status.hostId)
  if (!row) {
    sendJsonError(res, 502, 'BAD_GATEWAY', 'host not found', ctx.requestId)
    return
  }
  // A3 — 终态 revoked host 不再走 container API tunnel(deny)。
  if (row.status === 'revoked') {
    sendJsonError(res, 502, 'BAD_GATEWAY', 'host revoked', ctx.requestId)
    return
  }
  const target = (deps.rowToTarget ?? hostRowToTarget)(row)
  target.requireFingerprint = true
  try {
    const host = req.headers.host ?? 'x.invalid'
    const reqUrl = new URL(req.url ?? '/', `http://${host}`)
    const headers = buildBridgeHeaders(reqUrl.pathname, req, status, deps.bridgeSecret, body, collabParent)
    const params = new URLSearchParams(reqUrl.search)
    params.set('port', String(status.port))
    const pathAndQuery = `${reqUrl.pathname}?${params.toString()}`

    let socket: TLSSocket
    try {
      socket = await deps.tunnelDial({
        target,
        method: req.method ?? 'GET',
        containerInternalId: status.dockerContainerId,
        pathAndQuery,
        headers,
        connectTimeoutMs: CONNECT_MS,
      })
    } catch (err) {
      ctx.log.warn('container_api_proxy_tunnel_dial_failed', {
        hostId: status.hostId,
        error: (err as Error)?.message ?? String(err),
      })
      sendJsonError(res, 502, 'BAD_GATEWAY', 'tunnel dial failed', ctx.requestId)
      return
    }
    try {
      if (body.length > 0) socket.write(body)
      const head = await readResponseHead(socket, IDLE_MS, MAX_HEADER_BYTES)
      if (!head) {
        sendJsonError(res, 504, 'GATEWAY_TIMEOUT', 'upstream head timeout', ctx.requestId)
        return
      }
      const respBody = await readTunnelBody(socket, head)
      if (!respBody) {
        sendJsonError(res, 502, 'BAD_GATEWAY', 'upstream body unavailable', ctx.requestId)
        return
      }
      const outHeaders = responseHeadersFrom(head.headers)
      const statusCode = head.statusCode || 502
      await maybeEnsureAssistantPrimarySession(
        reqUrl.pathname,
        statusCode,
        head.headers,
        respBody,
        deps,
        uid,
        ctx,
      )
      const outBody = maybeDecorateWebhookResponse(
        reqUrl.pathname,
        statusCode,
        head.headers,
        respBody,
        deps.bridgeSecret,
        uid,
      )
      outHeaders['Content-Length'] = String(outBody.length)
      res.writeHead(statusCode, outHeaders)
      res.end(outBody)
    } finally {
      try {
        socket.destroy()
      } catch {}
    }
  } finally {
    try {
      target.psk?.fill(0)
    } catch {}
  }
}

export async function containerApiProxy(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: ContainerApiProxyDeps,
  uid: bigint,
): Promise<void> {
  const method = req.method ?? 'GET'
  const host = req.headers.host ?? 'x.invalid'
  const reqUrl = new URL(req.url ?? '/', `http://${host}`)
  const rule = matchCommercialContainerApiProxy(reqUrl.pathname, method)
  if (!rule) {
    sendJsonError(res, 404, 'NOT_FOUND', 'container api route not allowed', ctx.requestId)
    return
  }
  if (uid <= 0n || uid > BigInt(Number.MAX_SAFE_INTEGER)) {
    sendJsonError(res, 400, 'BAD_UID', 'invalid uid', ctx.requestId)
    return
  }

  const control = selfhostOwnerControl(rule.label)
  if (control && deps[control.key] !== uid) {
    sendJsonError(res, 403, 'FORBIDDEN', 'owner session required', ctx.requestId)
    return
  }

  let body: Buffer
  try {
    body = await readRequestBodyCapped(req, control ? (method === 'GET' ? 0 : 4096) : MAX_REQUEST_BODY_BYTES)
  } catch (err) {
    if (err instanceof ContainerRequestBodyTooLargeError) {
      sendJsonError(res, 413, 'PAYLOAD_TOO_LARGE', 'request body too large', ctx.requestId)
    } else {
      ctx.log.warn('container_api_request_body_read_failed', {
        uid: String(uid), method, route: rule.label,
        reason: req.aborted ? 'aborted' : 'read_failed',
      })
      sendJsonError(res, 400, 'REQUEST_BODY_READ_FAILED', 'request body could not be read', ctx.requestId)
    }
    return
  }

  const uidNum = Number(uid)
  const status = deps.getStatus
    ? await deps.getStatus(uidNum)
    : await getV3ContainerStatus(deps.v3, uidNum)
  if (!status || status.state !== 'running') {
    sendJsonError(res, 503, 'CONTAINER_NOT_RUNNING', 'container is not running', ctx.requestId)
    return
  }
  if (control && status.userId !== uidNum) {
    sendJsonError(res, 403, 'FORBIDDEN', 'container binding mismatch', ctx.requestId)
    return
  }
  if (!isBoundIpAllowed(status.boundIp) || status.port !== V3_CONTAINER_PORT) {
    ctx.log.warn('container_api_proxy_bad_endpoint', {
      uid: String(uid),
      boundIp: status.boundIp,
      port: status.port,
      route: rule.label,
    })
    sendJsonError(res, 502, 'BAD_GATEWAY', 'container endpoint rejected', ctx.requestId)
    return
  }

  let collabParent: { sessionId: string; agentId: string; modelId?: string } | undefined
  if (rule.label === '/api/collaboration-config') {
    const extracted = extractCollabSessionId(method, reqUrl, body)
    if (extracted.invalid) {
      sendJsonError(res, 400, 'BAD_SESSION_ID', 'invalid collaboration sessionId', ctx.requestId)
      return
    }
    if (extracted.sessionId) {
      if (!deps.lookupCollabSessionParent) {
        sendJsonError(
          res,
          503,
          'COLLAB_SESSION_LOOKUP_UNAVAILABLE',
          'collaboration session lookup unavailable',
          ctx.requestId,
        )
        return
      }
      let parent: CollabSessionParentLookup | null
      try {
        parent = await deps.lookupCollabSessionParent({ uid, sessionId: extracted.sessionId })
      } catch (err) {
        ctx.log.warn('container_api_proxy_collab_lookup_failed', {
          uid: String(uid),
          sessionId: extracted.sessionId,
          error: (err as Error)?.message ?? String(err),
        })
        sendJsonError(
          res,
          503,
          'COLLAB_SESSION_LOOKUP_FAILED',
          'collaboration session lookup failed',
          ctx.requestId,
        )
        return
      }
      if (!parent || typeof parent.agentId !== 'string' || !parent.agentId.trim()) {
        sendJsonError(res, 404, 'SESSION_NOT_FOUND', 'session not found', ctx.requestId)
        return
      }
      collabParent = {
        sessionId: extracted.sessionId,
        agentId: parent.agentId.trim(),
        ...(parent.modelId ? { modelId: parent.modelId } : {}),
      }
    }
  }

  ctx.log.info('container_api_proxy_dispatch', { uid: String(uid), route: rule.label })
  const remote = Boolean(status.hostId && deps.selfHostId && status.hostId !== deps.selfHostId)
  if (remote) {
    await dispatchTunnel(req, res, ctx, deps, status, body, uid, collabParent)
  } else {
    await dispatchLocal(req, res, ctx, deps, status, body, uid, collabParent)
  }
}
