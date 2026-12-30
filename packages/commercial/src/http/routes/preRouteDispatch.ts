/**
 * Pre-route dispatch & error formatting helpers extracted from `http/router.ts`:
 *   - CC external Anthropic API-key endpoints (`/api/anthropic/v1/{models,usage,messages,count_tokens}`)
 *   - Direct pre-routes (public webhook ingress, swarm command, session bg tasks, live browser ticket)
 *   - v3 user-container API proxy & file/media proxy
 *   - Unified HTTP error writer (`handleCommercialHttpError`)
 *
 * Keeps ZERO imports of `http/router.ts` or `http/handlers.ts` (and receives
 * `ContainerUnreadyError` / `requireUserVerifyDb` via callbacks to preserve
 * architecture boundaries with 0 new R2/R3 violations).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getClientSessionCollabParent, upsertClientSession } from '@openclaude/storage'
import { incrGatewayRequest } from '../../admin/metrics.js'
import type { V3SupervisorDeps } from '../../agent-sandbox/v3supervisor.js'
import { verifyCommercialJwtSync } from '../../auth/jwtSync.js'
import { dialTunnelSocket as defaultTunnelDial } from '../../compute-pool/nodeAgentClient.js'
import { getHostById as computePoolGetHostById } from '../../compute-pool/queries.js'
import type { Logger } from '../../logging/logger.js'
import {
  dispatchSelfhealWebhook,
  getSelfhealReceiverConfig,
  isLoopbackAddress,
  isSelfhealWebhookPath,
} from '../../selfheal/webhookReceiver.js'
import { isFlowPoolAgentId } from '../../flow/poolContainer.js'
import { getBearerToken } from '../authHelpers.js'
import {
  containerApiProxy,
  extractAgentBrowserAgentId,
  matchContainerApiProxyRoute,
  selfhostOwnerControl,
} from '../containerApiProxy.js'
import { containerFileProxy } from '../containerFileProxy.js'
import { handleCommercialSwarmCommand } from '../containerSwarmCommandProxy.js'
import { observeHttpRestPreRoute, resolveContractStrictMode } from '../contractValidator.js'
import { handleCreateLiveBrowserStreamTicket } from '../liveBrowserTicket.js'
import { resolveRequestTrace } from '../requestTrace.js'
import { requireActiveAccountVerifyDb } from '../requireUser.js'
import { handleCommercialSessionBackgroundTasks } from '../sessionBackgroundTasksProxy.js'
import { defaultTunnelFetchHealthz } from '../tunnelHealthzProbe.js'
import {
  HttpError,
  REQUEST_ID_HEADER,
  clientIpOf,
  ensureRequestId,
  readBinaryBody,
  sendError,
  sendJson,
  setSecurityHeaders,
  userAgentOf,
} from '../util.js'
import { handlePublicWebhookIngress, isPublicWebhookIngressPath } from '../webhooksProxy.js'
import type { RequestContext } from './routeContext.js'
import type { CommercialHttpDeps } from './shared.js'

export type ContainerUnreadyExtractor = (
  err: unknown,
) => { retryAfterSec: number; reason: string } | null

export interface ProxyForUserRule {
  re: RegExp
  methods: ReadonlySet<string>
  label: string
}

export function handleCommercialHttpError(
  err: unknown,
  res: ServerResponse,
  requestId: string,
  log: Logger,
): void {
  if (res.headersSent) {
    log.warn('http_response_after_headers_sent', { err: errorSummary(err) })
    res.destroy()
    return
  }
  if (err instanceof HttpError) {
    log.warn('http_error', {
      status: err.status,
      code: err.code,
      message: err.message,
      ...(err.logMessage ? { detail: err.logMessage } : {}),
    })
    sendError(res, err.status, err.code, err.message, requestId, err.issues, err.extraHeaders, {
      retrySafe: err.retrySafe,
      requiresReauth: err.requiresReauth,
      sideEffect: err.sideEffect,
      nextAction: err.nextAction,
    })
    return
  }
  log.error('http_unhandled_error', { err: errorSummary(err) })
  sendError(res, 500, 'INTERNAL', 'internal server error', requestId)
}

function errorSummary(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return { name: err.name, message: err.message, stack: err.stack }
  }
  return { value: String(err) }
}

export async function tryHandleExternalAnthropicRoute(input: {
  req: IncomingMessage
  res: ServerResponse
  path: string
  safeLogPath: string
  method: string
  deps: CommercialHttpDeps
  httpLogger: Logger
}): Promise<boolean> {
  const { req, res, path, safeLogPath, method, deps, httpLogger } = input

  // Automatic non-breaking REST contract observer/validator hook (OCV5-1185 P1-4B):
  // Default `observe` mode logs query/params/response drift without breaking legacy traffic;
  // opt-in `enforce` mode (`OC_CONTRACT_STRICT_REQ=1|enforce`) rejects malformed requests with 400.
  try {
    observeHttpRestPreRoute({
      req,
      res,
      method,
      url: req.url ?? path,
      log: httpLogger,
    })
  } catch (err) {
    if (resolveContractStrictMode() !== 'enforce' && !(err instanceof HttpError)) {
      httpLogger.warn('contract_observer_internal_error', {
        method,
        path: safeLogPath,
        err: errorSummary(err),
      })
    } else {
      setSecurityHeaders(res)
      const requestId = ensureRequestId(req)
      res.setHeader(REQUEST_ID_HEADER, requestId)
      handleCommercialHttpError(
        err,
        res,
        requestId,
        httpLogger.child({ requestId, route: '__contract_validator__', method, path: safeLogPath }),
      )
      incrGatewayRequest('__contract_validator__', method, res.statusCode)
      return true
    }
  }

  // Unified 3-protocol external Developer API gateway (OCV5-1117)
  const isUnifiedDevApiPath =
    path.startsWith('/api/v1/') ||
    path.startsWith('/api/v1beta/') ||
    path.startsWith('/api/gemini/')
  const isAnthropicExternalPath = path.startsWith('/api/anthropic/')
  if (deps.externalDeveloperApi && (isUnifiedDevApiPath || isAnthropicExternalPath)) {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    const devApiLog = httpLogger.child({
      requestId,
      route: '__external_devapi__',
      method,
      path: safeLogPath,
      clientIp: clientIpOf(req),
    })
    req.headers[REQUEST_ID_HEADER] = requestId
    try {
      await deps.externalDeveloperApi(req, res)
    } catch (err) {
      handleCommercialHttpError(err, res, requestId, devApiLog)
    }
    incrGatewayRequest('__external_devapi__', method, res.statusCode)
    return true
  }

  if (isUnifiedDevApiPath) {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    const devApiLog = httpLogger.child({
      requestId,
      route: '__external_devapi__',
      method,
      path: safeLogPath,
      clientIp: clientIpOf(req),
    })
    devApiLog.error('external_developer_api_not_assembled')
    sendError(
      res,
      503,
      'EXTERNAL_PROXY_UNAVAILABLE',
      'external api key endpoint not available',
      requestId,
    )
    incrGatewayRequest('__external_devapi__', method, res.statusCode)
    return true
  }

  const externalReadOnly =
    path === '/api/anthropic/v1/models'
      ? { route: '__cc_external_models__', handler: deps.externalApiKeyModels }
      : path === '/api/anthropic/v1/usage'
        ? { route: '__cc_external_usage__', handler: deps.externalApiKeyUsage }
        : null
  if (externalReadOnly) {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    const mdLog = httpLogger.child({
      requestId,
      route: externalReadOnly.route,
      method,
      path: safeLogPath,
      clientIp: clientIpOf(req),
    })
    if (!externalReadOnly.handler) {
      mdLog.error('cc_external_readonly_not_assembled')
      sendError(
        res,
        503,
        'EXTERNAL_PROXY_UNAVAILABLE',
        'external api key endpoint not available',
        requestId,
      )
      incrGatewayRequest(externalReadOnly.route, method, res.statusCode)
      return true
    }
    req.headers[REQUEST_ID_HEADER] = requestId
    try {
      await externalReadOnly.handler(req, res)
    } catch (err) {
      handleCommercialHttpError(err, res, requestId, mdLog)
    }
    incrGatewayRequest(externalReadOnly.route, method, res.statusCode)
    return true
  }

  if (
    method === 'POST' &&
    (path === '/api/anthropic/v1/messages' || path === '/api/anthropic/v1/messages/count_tokens')
  ) {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    const ccLog = httpLogger.child({
      requestId,
      route: '__cc_external__',
      method,
      path: safeLogPath,
      clientIp: clientIpOf(req),
    })
    if (!deps.externalApiKeyProxy) {
      ccLog.error('cc_external_proxy_not_assembled')
      sendError(
        res,
        503,
        'EXTERNAL_PROXY_UNAVAILABLE',
        'external api key endpoint not available',
        requestId,
      )
      incrGatewayRequest('__cc_external__', method, res.statusCode)
      return true
    }
    const original = req.url ?? '/api/anthropic/v1/messages'
    const qIdx = original.indexOf('?')
    const innerPath = path.slice('/api/anthropic'.length)
    req.url = qIdx >= 0 ? `${innerPath}${original.slice(qIdx)}` : innerPath
    req.headers[REQUEST_ID_HEADER] = requestId
    try {
      await deps.externalApiKeyProxy(req, res, {
        hostUuid: 'external-api-key',
        boundIp: 'external-api-key',
      })
    } catch (err) {
      handleCommercialHttpError(err, res, requestId, ccLog)
    }
    incrGatewayRequest('__cc_external__', method, res.statusCode)
    return true
  }

  return false
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

async function handleSelfhealWebhookPreRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' })
    return
  }
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    sendJson(res, 403, { error: 'forbidden' })
    return
  }
  const cfg = getSelfhealReceiverConfig()
  if (!cfg) {
    sendJson(res, 503, { error: 'selfheal receiver not configured' })
    return
  }
  let rawBody: Buffer
  try {
    rawBody = await readBinaryBody(req, cfg.maxBodyBytes)
  } catch (err) {
    if (err instanceof HttpError && err.status === 413) {
      sendJson(res, 413, { error: 'payload too large' })
      return
    }
    throw err
  }
  const result = await dispatchSelfhealWebhook(
    {
      remoteAddress: req.socket.remoteAddress,
      method: req.method,
      path,
      ts: firstHeaderValue(req.headers['x-selfheal-ts']),
      nonce: firstHeaderValue(req.headers['x-selfheal-nonce']),
      sig: firstHeaderValue(req.headers['x-selfheal-sig']),
      rawBody,
    },
    { getConfig: () => cfg },
  )
  sendJson(res, result.status, result.body)
}

export async function tryHandleDirectPreRoute(input: {
  req: IncomingMessage
  res: ServerResponse
  path: string
  safeLogPath: string
  method: string
  deps: CommercialHttpDeps
  httpLogger: Logger
  isSwarmCommandPath: boolean
  isSessionBgTasksPath: boolean
  isLiveBrowserTicketPath: boolean
}): Promise<boolean> {
  const {
    req,
    res,
    path,
    safeLogPath,
    method,
    deps,
    httpLogger,
    isSwarmCommandPath,
    isSessionBgTasksPath,
    isLiveBrowserTicketPath,
  } = input

  const isPublicWebhookIngress = isPublicWebhookIngressPath(path)
  const isSelfhealWebhook = isSelfhealWebhookPath(path)
  const preRoute = isPublicWebhookIngress
    ? { route: '/api/webhooks/in/:uid/:id/:token', handler: handlePublicWebhookIngress }
    : isSelfhealWebhook
      ? {
          route: path,
          handler: (r: IncomingMessage, w: ServerResponse) =>
            handleSelfhealWebhookPreRoute(r, w, path),
        }
      : isSwarmCommandPath
      ? { route: '/api/sessions/:id/swarm/command', handler: handleCommercialSwarmCommand }
      : isSessionBgTasksPath
        ? {
            route: path.endsWith('/codex-ultra') ? '/api/sessions/:id/codex-ultra' : '/api/sessions/:id/background-tasks',
            handler: handleCommercialSessionBackgroundTasks,
          }
        : isLiveBrowserTicketPath
          ? {
              route: '/api/agents/:id/browser/stream-ticket',
              handler: handleCreateLiveBrowserStreamTicket,
            }
          : null
  if (!preRoute) return false

  setSecurityHeaders(res)
  const requestId = ensureRequestId(req)
  res.setHeader(REQUEST_ID_HEADER, requestId)
  const { traceId, traceIdOrigin } = resolveRequestTrace(req.headers)
  const preLog = httpLogger.child({
    requestId,
    route: preRoute.route,
    method,
    path: safeLogPath,
    clientIp: clientIpOf(req),
    traceId,
    traceIdOrigin,
  })
  const preCtx: RequestContext = {
    requestId,
    clientIp: clientIpOf(req),
    authBoundIp: req.socket.remoteAddress ?? 'unknown',
    userAgent: userAgentOf(req),
    log: preLog,
  }
  const startedAt = Date.now()
  try {
    await preRoute.handler(req, res, preCtx, deps)
  } catch (err) {
    handleCommercialHttpError(err, res, requestId, preLog)
  }
  incrGatewayRequest(preRoute.route, method, res.statusCode)
  preLog.info('http_request', { status: res.statusCode, durationMs: Date.now() - startedAt })
  return true
}

function rejectInvalidOwnerRequest(
  req: IncomingMessage, res: ServerResponse, method: string, deps: CommercialHttpDeps,
  control: NonNullable<ReturnType<typeof selfhostOwnerControl>>, requestId: string,
): boolean {
  if (deps.isSelfhostV5 !== true) {
    sendError(res, 404, 'NOT_FOUND', 'route unavailable', requestId)
    return true
  }
  if (req.headers['x-oc-host-scope'] !== undefined ||
      (method === 'POST' && req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
    sendError(res, 403, 'FORBIDDEN', 'owner session required', requestId)
    return true
  }
  if (((method === 'POST' || control.key === 'skillLearningOwnerUid') && req.url?.includes('?')) ||
      (method === 'POST' && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''))) {
    sendError(res, 400, 'BAD_REQUEST', 'expected a JSON request without query parameters', requestId)
    return true
  }
  return false
}

export async function tryHandleContainerApiProxy(input: {
  req: IncomingMessage
  res: ServerResponse
  path: string
  method: string
  deps: CommercialHttpDeps
  httpLogger: Logger
  extractToken: (req: IncomingMessage) => string
  extractContainerUnready: ContainerUnreadyExtractor
}): Promise<boolean> {
  const { req, res, path, method, deps, httpLogger, extractToken, extractContainerUnready } = input

  // Owner management routes must never fall through to the host gateway, even
  // for admins. isSelfhostV5 is derived from the verified deployment identity.
  const control = selfhostOwnerControl(path)
  if (!deps.v3Supervisor || !deps.bridgeSecret || !matchContainerApiProxyRoute(path, method)) {
    if (!control) return false
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    sendError(res, 404, 'NOT_FOUND', 'route unavailable', requestId)
    return true
  }

  setSecurityHeaders(res)
  const requestId = ensureRequestId(req)
  res.setHeader(REQUEST_ID_HEADER, requestId)
  if (control && rejectInvalidOwnerRequest(req, res, method, deps, control, requestId)) return true

  const apiProxyLog = httpLogger.child({
    requestId,
    route: '__container_api_proxy__',
    method,
    path,
    clientIp: clientIpOf(req),
  })
  const token = control ? getBearerToken(req) : extractToken(req)
  const claims = token ? verifyCommercialJwtSync(token, deps.jwtSecret) : null
  if (!claims) {
    if (control) {
      sendError(res, 401, 'UNAUTHORIZED', 'login required', requestId)
      return true
    }
    // Let BLOCKED_FOR_USER_RULES / gateway auth produce the canonical 401.
    return false
  }
  const browserAgentId = extractAgentBrowserAgentId(path)
  const isFlowPoolBrowser = browserAgentId !== null && isFlowPoolAgentId(browserAgentId)
  if (claims.role === 'admin' && req.headers['x-oc-host-scope'] === '1' && !isFlowPoolBrowser) {
    // Explicit host-scope debugging for admin; fall through to admin bypass.
    return false
  }

  let targetUid: bigint
  if (isFlowPoolBrowser) {
    if (claims.role !== 'admin') {
      apiProxyLog.warn('flow_pool_browser_proxy_non_admin', {
        sub: claims.sub,
        agentId: browserAgentId,
      })
      sendError(res, 403, 'FORBIDDEN', 'admin role required for Flow pool browser', requestId)
      incrGatewayRequest('__container_api_proxy__', method, res.statusCode)
      return true
    }
    const verifiedAdmin = await requireActiveAccountVerifyDb(
      claims.sub,
      ['admin'],
      deps.v3Supervisor.pool,
    )
    if (!verifiedAdmin) {
      apiProxyLog.warn('flow_pool_browser_proxy_admin_inactive', {
        sub: claims.sub,
        agentId: browserAgentId,
      })
      sendError(res, 403, 'FORBIDDEN', 'active admin account required', requestId)
      incrGatewayRequest('__container_api_proxy__', method, res.statusCode)
      return true
    }
    const poolUid = deps.flowHub?.poolUid
    if (typeof poolUid !== 'number' || !Number.isSafeInteger(poolUid) || poolUid <= 0) {
      apiProxyLog.warn('flow_pool_browser_proxy_unconfigured', {
        sub: claims.sub,
        agentId: browserAgentId,
      })
      sendError(res, 403, 'FORBIDDEN', 'Flow pool container is not configured', requestId)
      incrGatewayRequest('__container_api_proxy__', method, res.statusCode)
      return true
    }
    targetUid = BigInt(poolUid)
  } else {
    const verified = await requireActiveAccountVerifyDb(
      claims.sub,
      ['user', 'admin'],
      deps.v3Supervisor.pool,
    )
    if (!verified) {
      apiProxyLog.warn('container_api_proxy_user_inactive', { sub: claims.sub })
      sendError(res, 403, 'FORBIDDEN', 'user account not active', requestId)
      incrGatewayRequest('__container_api_proxy__', method, res.statusCode)
      return true
    }
    targetUid = BigInt(claims.sub)
  }

  // Checking whether to show the entry must not start a sleeping container.
  if (control?.key === 'codexNativeOwnerUid' && method === 'GET' && req.url === '/api/codex-native?view=availability') {
    sendJson(res, 200, { enabled: true })
    return true
  }
  if (deps.ensureContainerReady) {
    try {
      await deps.ensureContainerReady(targetUid)
    } catch (err) {
      const unready = extractContainerUnready(err)
      if (unready) {
        sendError(
          res,
          503,
          'CONTAINER_UNREADY',
          `container not ready: ${unready.reason}`,
          requestId,
          undefined,
          { 'Retry-After': unready.retryAfterSec },
        )
        incrGatewayRequest('__container_api_proxy__', method, res.statusCode)
        return true
      }
      handleCommercialHttpError(err, res, requestId, apiProxyLog)
      incrGatewayRequest('__container_api_proxy__', method, res.statusCode)
      return true
    }
  }

  const ctx: RequestContext = {
    requestId,
    clientIp: clientIpOf(req),
    authBoundIp: req.socket.remoteAddress ?? 'unknown',
    userAgent: userAgentOf(req),
    log: apiProxyLog,
  }
  const startedAt = Date.now()
  try {
    const selfHostIdForProxy = deps.v3Supervisor.selfHostId
    await containerApiProxy(
      req,
      res,
      ctx,
      {
        v3: deps.v3Supervisor,
        bridgeSecret: deps.bridgeSecret,
        ...(control ? { [control.key]: targetUid } : {}),
        selfHostId: selfHostIdForProxy,
        getHostById: computePoolGetHostById,
        tunnelDial: defaultTunnelDial,
        lookupCollabSessionParent: async ({ uid, sessionId }) => {
          const row = await getClientSessionCollabParent(sessionId, `c:${uid.toString()}`)
          if (!row) return null
          return {
            agentId: row.agentId,
            ...(row.modelId ? { modelId: row.modelId } : {}),
          }
        },
        ensureAssistantPrimarySession: async ({ uid, sessionId, agentId, title }) => {
          const now = Date.now()
          await upsertClientSession(
            {
              id: sessionId,
              userId: `c:${uid.toString()}`,
              agentId,
              title: title || '个人助理',
              pinned: false,
              messages: [],
              createdAt: now,
              updatedAt: now,
              lastAt: now,
            },
            0,
          )
        },
      },
      targetUid,
    )
  } catch (err) {
    handleCommercialHttpError(err, res, requestId, apiProxyLog)
  }
  incrGatewayRequest('__container_api_proxy__', method, res.statusCode)
  apiProxyLog.info('http_request', {
    status: res.statusCode,
    durationMs: Date.now() - startedAt,
  })
  return true
}

export async function tryHandleContainerFileProxy(input: {
  req: IncomingMessage
  res: ServerResponse
  path: string
  safeLogPath: string
  method: string
  deps: CommercialHttpDeps
  httpLogger: Logger
  proxyRule: ProxyForUserRule
  extractToken: (req: IncomingMessage) => string
  verifyUserActive: (sub: string, pool: V3SupervisorDeps['pool']) => Promise<boolean>
  extractContainerUnready: ContainerUnreadyExtractor
}): Promise<boolean> {
  const {
    req,
    res,
    path,
    safeLogPath,
    method,
    deps,
    httpLogger,
    proxyRule,
    extractToken,
    verifyUserActive,
    extractContainerUnready,
  } = input

  setSecurityHeaders(res)
  const requestId = ensureRequestId(req)
  res.setHeader(REQUEST_ID_HEADER, requestId)
  const proxyLog = httpLogger.child({
    requestId,
    route: '__file_proxy__',
    rule: proxyRule.label,
    method,
    path: safeLogPath,
    clientIp: clientIpOf(req),
  })
  const token = extractToken(req)
  const claims = token ? verifyCommercialJwtSync(token, deps.jwtSecret) : null
  if (!claims || claims.role === 'admin') {
    // Anonymous/invalid JWT or admin falls through to BLOCKED_FOR_USER_RULES.
    return false
  }

  const verified = await verifyUserActive(claims.sub, deps.v3Supervisor!.pool)
  if (!verified) {
    proxyLog.warn('file_proxy_user_inactive', { sub: claims.sub })
    sendError(res, 403, 'FORBIDDEN', 'user account not active', requestId)
    incrGatewayRequest('__file_proxy__', method, res.statusCode)
    return true
  }
  proxyLog.info('file_proxy_dispatch', { sub: claims.sub })

  if (deps.ensureContainerReady) {
    try {
      await deps.ensureContainerReady(BigInt(claims.sub))
    } catch (err) {
      const unready = extractContainerUnready(err)
      if (unready) {
        sendError(
          res,
          503,
          'CONTAINER_UNREADY',
          `container not ready: ${unready.reason}`,
          requestId,
          undefined,
          { 'Retry-After': unready.retryAfterSec },
        )
        incrGatewayRequest('__file_proxy__', method, res.statusCode)
        return true
      }
      handleCommercialHttpError(err, res, requestId, proxyLog)
      incrGatewayRequest('__file_proxy__', method, res.statusCode)
      return true
    }
  }

  const ctx: RequestContext = {
    requestId,
    clientIp: clientIpOf(req),
    authBoundIp: req.socket.remoteAddress ?? 'unknown',
    userAgent: userAgentOf(req),
    log: proxyLog,
  }
  const startedAt = Date.now()
  try {
    const selfHostIdForProxy = deps.v3Supervisor!.selfHostId
    const isImmutableMedia = /^\/api\/media\/.+$/.test(path)
    const responseCacheControlOverride = isImmutableMedia
      ? (upstreamStatus: number): string | null =>
          upstreamStatus === 200 || upstreamStatus === 206
            ? 'private, max-age=300, immutable'
            : null
      : undefined
    await containerFileProxy(
      req,
      res,
      ctx,
      {
        v3: deps.v3Supervisor!,
        isSelfhostV5: deps.isSelfhostV5,
        bridgeSecret: deps.bridgeSecret!,
        selfHostId: selfHostIdForProxy,
        getHostById: computePoolGetHostById,
        tunnelDial: defaultTunnelDial,
        responseCacheControlOverride,
        capabilityProbe: {
          selfHostId: selfHostIdForProxy,
          tunnelFetchHealthz: (hostId, cid, timeoutMs) =>
            defaultTunnelFetchHealthz(hostId, cid, timeoutMs, {
              getHostById: computePoolGetHostById,
            }),
        },
      },
      BigInt(claims.sub),
    )
  } catch (err) {
    handleCommercialHttpError(err, res, requestId, proxyLog)
  }
  incrGatewayRequest('__file_proxy__', method, res.statusCode)
  const durationMs = Date.now() - startedAt
  proxyLog.info('http_request', { status: res.statusCode, durationMs })
  return true
}
