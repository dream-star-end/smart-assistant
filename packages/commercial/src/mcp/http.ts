/**
 * HTTP routes for Remote MCP management (browser Bearer JWT) and container-side
 * credential-isolated internal proxy (`/v3/mcp/*`, dual-factor container identity).
 *
 * Browser routes (`/api/mcp/servers*`):
 *   GET    /api/mcp/servers
 *   POST   /api/mcp/servers
 *   POST   /api/mcp/servers/probe-preview
 *   PATCH  /api/mcp/servers/:id
 *   DELETE /api/mcp/servers/:id
 *   POST   /api/mcp/servers/:id/probe
 *
 * Container internal proxy routes (`/v3/mcp/*`):
 *   GET    /v3/mcp/servers
 *   POST   /v3/mcp/servers
 *   POST   /v3/mcp/servers/probe
 *   POST   /v3/mcp/servers/:slug/call
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ContainerIdentityError,
  type ContainerIdentityRepo,
  verifyContainerIdentity,
} from '../auth/containerIdentity.js'
import { requireAuth } from '../http/auth.js'
import type { CommercialHttpDeps, RequestContext } from '../http/handlers.js'
import {
  HttpError,
  REQUEST_ID_HEADER,
  ensureRequestId,
  sendError,
  sendJson,
  setSecurityHeaders,
} from '../http/util.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import {
  type RemoteMcpAuthType,
  RemoteMcpError,
  type RemoteMcpTransport,
} from './remoteMcpClient.js'
import {
  type RemoteMcpServerView,
  type RemoteMcpService,
  defaultRemoteMcpService,
} from './remoteMcpService.js'

export const REMOTE_MCP_INTERNAL_PREFIX = '/v3/mcp/'

const MAX_BROWSER_BODY_BYTES = 64 * 1024
const MAX_INTERNAL_CALL_BODY_BYTES = 1 * 1024 * 1024

async function readJsonObject(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new HttpError(413, 'BODY_TOO_LARGE', 'request body too large')
    }
    chunks.push(buf)
  }
  if (total === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'BAD_REQUEST', 'request body must be valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'BAD_REQUEST', 'request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err
  if (err instanceof RemoteMcpError) {
    return new HttpError(err.httpStatus, err.code, err.message)
  }
  return new HttpError(500, 'INTERNAL', 'remote MCP operation failed')
}

function extractHeadersMap(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'BAD_REQUEST', 'headers must be a key-value object')
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') {
      throw new HttpError(400, 'BAD_REQUEST', `header '${k}' must be a string`)
    }
    out[k] = v
  }
  return out
}

function extractQueryParamsMap(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'BAD_REQUEST', 'queryParams must be a key-value object')
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') {
      throw new HttpError(400, 'BAD_REQUEST', `query parameter '${k}' must be a string`)
    }
    out[k] = v
  }
  return out
}

function parseCreateBody(body: Record<string, unknown>) {
  return {
    name: typeof body.name === 'string' ? body.name : '',
    slug: typeof body.slug === 'string' ? body.slug : undefined,
    url: typeof body.url === 'string' ? body.url : '',
    transport: body.transport as RemoteMcpTransport | undefined,
    authType: body.authType as RemoteMcpAuthType | undefined,
    bearerToken: typeof body.bearerToken === 'string' ? body.bearerToken : undefined,
    headers: extractHeadersMap(body.headers),
    queryParams: extractQueryParamsMap(body.queryParams),
    enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
    autoProbe: typeof body.autoProbe === 'boolean' ? body.autoProbe : true,
  }
}

function parseUpdateBody(body: Record<string, unknown>) {
  return {
    ...(body.name !== undefined ? { name: String(body.name) } : {}),
    ...(body.url !== undefined ? { url: String(body.url) } : {}),
    ...(body.transport !== undefined ? { transport: body.transport as RemoteMcpTransport } : {}),
    ...(body.authType !== undefined ? { authType: body.authType as RemoteMcpAuthType } : {}),
    ...(body.bearerToken !== undefined ? { bearerToken: String(body.bearerToken) } : {}),
    ...(body.headers !== undefined ? { headers: extractHeadersMap(body.headers) } : {}),
    ...(body.queryParams !== undefined
      ? { queryParams: extractQueryParamsMap(body.queryParams) }
      : {}),
    ...(typeof body.clearCredentials === 'boolean'
      ? { clearCredentials: body.clearCredentials }
      : {}),
    ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
  }
}

export function createRemoteMcpRouteDispatcher(
  service: RemoteMcpService = defaultRemoteMcpService,
) {
  return async function dispatchRemoteMcpRoute(
    req: IncomingMessage,
    res: ServerResponse,
    _ctx: RequestContext,
    deps: CommercialHttpDeps,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`)
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    const method = (req.method ?? 'GET').toUpperCase()

    if (pathname !== '/api/mcp/servers' && !pathname.startsWith('/api/mcp/servers/')) {
      throw new HttpError(404, 'NOT_FOUND', 'unknown mcp route')
    }

    const user = await requireAuth(req, deps.jwtSecret)
    const userId = Number(user.id)

    const rest = pathname === '/api/mcp/servers' ? '' : pathname.slice('/api/mcp/servers/'.length)
    const segs = rest === '' ? [] : rest.split('/').map((s) => decodeURIComponent(s))

    try {
      // GET /api/mcp/servers | POST /api/mcp/servers
      if (segs.length === 0) {
        if (method === 'GET') {
          const servers = await service.listServers(userId)
          sendJson(res, 200, { servers })
          return
        }
        if (method === 'POST') {
          const body = await readJsonObject(req, MAX_BROWSER_BODY_BYTES)
          const created = await service.createServer(userId, parseCreateBody(body))
          sendJson(res, 201, created)
          return
        }
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'GET or POST only')
      }

      // POST /api/mcp/servers/probe-preview
      if (segs.length === 1 && segs[0] === 'probe-preview') {
        if (method !== 'POST') {
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'POST only')
        }
        const body = await readJsonObject(req, MAX_BROWSER_BODY_BYTES)
        if (
          body.serverId !== undefined &&
          body.serverId !== null &&
          typeof body.serverId !== 'string'
        ) {
          throw new HttpError(400, 'BAD_REQUEST', 'serverId must be a string')
        }
        const serverId =
          typeof body.serverId === 'string' && body.serverId.trim()
            ? body.serverId.trim()
            : undefined
        const probe = await service.probePreview(
          {
            ...(serverId ? { serverId } : {}),
            url: typeof body.url === 'string' ? body.url : '',
            transport: body.transport as RemoteMcpTransport | undefined,
            authType: body.authType as RemoteMcpAuthType | undefined,
            bearerToken: typeof body.bearerToken === 'string' ? body.bearerToken : undefined,
            headers: extractHeadersMap(body.headers),
            queryParams: extractQueryParamsMap(body.queryParams),
          },
          userId,
        )
        sendJson(res, 200, probe)
        return
      }

      // PATCH /api/mcp/servers/:id | DELETE /api/mcp/servers/:id
      if (segs.length === 1) {
        const id = segs[0]!
        if (method === 'PATCH') {
          const body = await readJsonObject(req, MAX_BROWSER_BODY_BYTES)
          const server = await service.updateServer(userId, id, parseUpdateBody(body))
          sendJson(res, 200, { server })
          return
        }
        if (method === 'DELETE') {
          await service.deleteServer(userId, id)
          sendJson(res, 200, { ok: true })
          return
        }
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'PATCH or DELETE only')
      }

      // POST /api/mcp/servers/:id/probe
      if (segs.length === 2 && segs[1] === 'probe') {
        if (method !== 'POST') {
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'POST only')
        }
        const id = segs[0]!
        const result = await service.probeServer(userId, id)
        sendJson(res, 200, result)
        return
      }

      throw new HttpError(404, 'NOT_FOUND', 'unknown mcp server route')
    } catch (err) {
      throw toHttpError(err)
    }
  }
}

export const dispatchRemoteMcpRoute = createRemoteMcpRouteDispatcher(defaultRemoteMcpService)

// ─── Container-side internal proxy (/v3/mcp/*) ───────────────────────────────

export interface RemoteMcpInternalDeps {
  identityRepo: ContainerIdentityRepo
  service?: RemoteMcpService
  logger?: Logger
}

export type RemoteMcpInternalHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { hostUuid: string; boundIp: string },
) => Promise<void>

function hasNonEmptyCredentialField(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false
  if (typeof raw === 'string') return raw.trim().length > 0
  if (Array.isArray(raw)) return raw.length > 0
  if (typeof raw === 'object') return Object.keys(raw as Record<string, unknown>).length > 0
  return Boolean(raw)
}

function assertNoContainerCredentials(body: Record<string, unknown>, mode: 'probe' | 'add'): void {
  const hasNonNoneAuthType =
    body.authType !== undefined &&
    body.authType !== null &&
    body.authType !== '' &&
    body.authType !== 'none'
  if (
    hasNonEmptyCredentialField(body.bearerToken) ||
    hasNonEmptyCredentialField(body.headers) ||
    hasNonEmptyCredentialField(body.queryParams) ||
    hasNonNoneAuthType
  ) {
    const verb = mode === 'probe' ? '探测' : '挂载'
    throw new HttpError(
      400,
      'BAD_REQUEST',
      `容器内仅支持${verb}免鉴权公开 MCP，含密钥的服务请让用户在插件页安全输入，严禁在对话中传输密钥`,
    )
  }
}

function toContainerSafeSummary(server: RemoteMcpServerView) {
  return {
    slug: server.slug,
    name: server.name,
    transport: server.transport,
    toolCount: server.toolCount,
    tools: server.tools,
    lastProbedAt: server.lastProbedAt,
  }
}

export function makeRemoteMcpInternalHandler(
  deps: RemoteMcpInternalDeps,
): RemoteMcpInternalHandler {
  const service = deps.service ?? defaultRemoteMcpService
  const log = (deps.logger ?? rootLogger).child({ subsys: 'remoteMcpInternal' })

  return async function handle(req, res, ctx) {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)

    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    const method = (req.method ?? 'GET').toUpperCase()

    try {
      let userId: number
      try {
        const identity = await verifyContainerIdentity(
          deps.identityRepo,
          ctx,
          req.headers.authorization,
        )
        userId = identity.userId
      } catch (err) {
        if (err instanceof ContainerIdentityError) {
          log.warn('identity_failed', { errcode: err.code })
          throw new HttpError(401, 'UNAUTHORIZED', 'container identity verification failed')
        }
        throw err
      }

      // GET /v3/mcp/servers — enabled servers + tool definitions only (never credentials)
      // POST /v3/mcp/servers — mount an unauthenticated public Remote MCP server (auto-probed, rollback on failure)
      if (pathname === '/v3/mcp/servers') {
        if (method === 'GET') {
          const servers = await service.listEnabledForContainer(userId)
          sendJson(res, 200, { servers })
          return
        }
        if (method === 'POST') {
          const body = await readJsonObject(req, MAX_BROWSER_BODY_BYTES)
          assertNoContainerCredentials(body, 'add')
          const created = await service.createServer(userId, {
            name: typeof body.name === 'string' ? body.name : '',
            slug: typeof body.slug === 'string' ? body.slug : undefined,
            url: typeof body.url === 'string' ? body.url : '',
            transport: body.transport as RemoteMcpTransport | undefined,
            authType: 'none',
            enabled: true,
            autoProbe: true,
          })
          if (created.server.lastProbeError || !created.probe) {
            const probeErrMsg =
              created.server.lastProbeError || 'Remote MCP server probe failed during registration'
            try {
              await service.deleteServer(userId, created.server.id)
            } catch (rollbackErr) {
              log.warn('container_mcp_add_rollback_failed', {
                serverId: created.server.id,
                err: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
              })
            }
            throw new HttpError(
              502,
              'PROBE_FAILED',
              `MCP 服务探测失败，已自动回滚取消挂载：${probeErrMsg}`,
            )
          }
          sendJson(res, 201, {
            ok: true,
            server: toContainerSafeSummary(created.server),
            probe: created.probe,
          })
          return
        }
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'GET or POST only')
      }

      // POST /v3/mcp/servers/probe — probe an unauthenticated public Remote MCP URL via Master SSRF guards
      if (pathname === '/v3/mcp/servers/probe') {
        if (method !== 'POST') {
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'POST only')
        }
        const body = await readJsonObject(req, MAX_BROWSER_BODY_BYTES)
        assertNoContainerCredentials(body, 'probe')
        const probe = await service.probePreview(
          {
            url: typeof body.url === 'string' ? body.url : '',
            transport: body.transport as RemoteMcpTransport | undefined,
            authType: 'none',
          },
          userId,
        )
        sendJson(res, 200, { ok: true, probe })
        return
      }

      // POST /v3/mcp/servers/:slug/call — Master injects decrypted credentials and proxies tools/call
      const callMatch = /^\/v3\/mcp\/servers\/([^/]+)\/call$/.exec(pathname)
      if (callMatch) {
        if (method !== 'POST') {
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'POST only')
        }
        let slug: string
        try {
          slug = decodeURIComponent(callMatch[1]!)
        } catch {
          throw new HttpError(400, 'BAD_REQUEST', 'invalid server slug encoding')
        }
        const body = await readJsonObject(req, MAX_INTERNAL_CALL_BODY_BYTES)
        const toolName =
          typeof body.tool === 'string' ? body.tool : typeof body.name === 'string' ? body.name : ''
        if (!toolName.trim()) {
          throw new HttpError(400, 'BAD_REQUEST', 'tool name is required')
        }
        const rawArgs = body.arguments ?? body.args ?? {}
        if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
          throw new HttpError(400, 'BAD_REQUEST', 'arguments must be a JSON object')
        }
        const result = await service.callTool(
          userId,
          slug,
          toolName,
          rawArgs as Record<string, unknown>,
        )
        sendJson(res, 200, { ok: true, result })
        return
      }

      throw new HttpError(404, 'NOT_FOUND', 'remote mcp internal route not found')
    } catch (err) {
      const httpErr = toHttpError(err)
      sendError(res, httpErr.status, httpErr.code, httpErr.message, requestId)
    }
  }
}
