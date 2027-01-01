import { SYSTEM_HELP_LOCAL_PATH } from '../contracts/systemHelpBinding.js'
/**
 * Pre-auth routes (local relays, project search, login): dispatched BEFORE the auth gate
 *
 * Ordered route table moved out of Gateway._handleHttpAfterCommercial (FINDINGS §7.5 step 2b,
 * OCV5-468). Each entry's match is the original branch condition and its handler the original
 * branch body (`return` → `return true`; a branch that falls through returns false; `path` /
 * `method` are the method's own `url.pathname` / `req.method ?? 'GET'` copies), so dispatchRoutes()
 * over this table behaves exactly like the if-chain it replaces. The Gateway dispatches it at the spot
 * the inline block used to be. Order matters: the first entry whose handler returns true wins.
 *
 * Dependencies are the narrow PreAuthRoutesIo below instead of the whole Gateway (read-only Gateway fields are
 * exposed as getters). Equivalence with the original chain: __tests__/httpRouteTables.test.ts.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { AssistantError } from '../contracts/assistantErrors.js'
import {
  CLUSTER_WEBHOOK_MAX_BODY_BYTES,
  extractClusterWebhookAuthHeaders,
  type ClusterWebhookIngressInput,
  type ClusterWebhookIngressResult,
} from '../contracts/clusterWebhookIngress.js'
import { checkToken, verifyPassword, signJwt } from '../auth.js'
import { LOCAL_RELAY_ROUTES } from '../contracts/localRelayRoutes.js'
import { decideSkillLocalRelay, SKILL_LOCAL_RELAY_PREFIX } from '../contracts/skillLocalRelay.js'
import {
  MEMORY_DECIDE_LOCAL_PATH,
  MEMORY_EMBED_LOCAL_PATH,
  PROJECT_SEARCH_LOCAL_PATH,
  QMD_EMBED_LOCAL_PATH,
} from '@openclaude/protocol'
import type { bindManagedMemory } from '../turnHost.js'
import type { bindGatewayTools } from '../gatewayToolHost.js'
import type { DelegateCancelHost } from '../delegateCancel.js'
import type { DelegateInflightSurfaceStore } from '../delegateInflightSurface.js'
import type { DelegateJobStore } from '../delegateJobs.js'
import { REMOTE_SWARM_LOCAL_PREFIX } from '@openclaude/protocol'
import type { GatewayDeps } from '../gatewayTypes.js'
import type { Logger } from '../logger.js'
import type { RateLimiter } from '../rateLimit.js'
import { type HttpRoute, predicateRoute, regexRoute } from './routeTable.js'
import type { VerifiedSessionRoutes } from '../contracts/containerRoutes.js'
import type { CronJobsWithMetaReader } from '../contracts/sessionBackground.js'
import { SESSION_BACKGROUND_INTERNAL_ROUTES } from './containerBridgeRoutes.js'
import { TOOL_BROKER_LOCAL_ROUTES } from './toolBrokerLocalRoute.js'
import { handleSkillWriteIntent } from './skillWriteIntent.js'

export interface PreAuthRoutesIo {
  readonly verifiedSessionRoutes: VerifiedSessionRoutes
  dispatchLocalRelay: ReturnType<typeof bindGatewayTools>['dispatchLocalRelay']
  searchProject: (input: import('../projectSearchLocal.js').ProjectSearchLocalRequest) =>
    Promise<import('../projectSearchLocal.js').ProjectSearchLocalResult>
  embedQuery: ReturnType<typeof bindGatewayTools>['embedQuery']
  memoryEmbedLocal?: ReturnType<typeof bindManagedMemory>['memoryEmbedLocal']
  memoryDecideLocal?: ReturnType<typeof bindManagedMemory>['memoryDecideLocal']
  handleSystemHelp?(req: IncomingMessage, res: ServerResponse): Promise<void>
  handleRemoteSwarmLocal?(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>
  handleToolBrokerLocal?(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>
  checkBridgeBypass?(req: IncomingMessage, url: URL): boolean
  handleClusterWebhookIngress?(input: ClusterWebhookIngressInput): Promise<ClusterWebhookIngressResult>
  delegateJobs?(): DelegateJobStore | undefined
  ensureDelegateInflightSurface?(): DelegateInflightSurfaceStore
  delegateCancelHost?(): DelegateCancelHost
  ultraSession?: import('../contracts/ultraConsentPort.js').UltraSessionLookup
  verifySkillWriteCaller?: ReturnType<typeof bindManagedMemory>['verifySkillWriteCaller']
  skillSession?: (sessionKey: string) => import('../sessionTypes.js').AgentSession | undefined
  ultraOwner?: () => string | undefined
  listCronJobsWithMeta?: CronJobsWithMetaReader
  _handleSkillEvalGenStart(
    req: IncomingMessage,
    res: ServerResponse,
    skillName: string,
  ): Promise<void>
  _handleSkillEvalGenStatus(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void>
  _handleSkillTrainRun(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void>
  _handleSkillTrainStart(
    req: IncomingMessage,
    res: ServerResponse,
    skillName: string,
  ): Promise<void>
  extractToken(req: IncomingMessage): string
  readBody(req: IncomingMessage, maxBytes?: number): Promise<string>
  sendInternalError(res: ServerResponse, err: unknown): void
  sendJson(res: ServerResponse, code: number, body: unknown): void
  readonly deps: GatewayDeps
  readonly log: Logger
  readonly rateLimiter: RateLimiter
  readonly JWT_TTL_SECONDS: number
}

async function runManagedMemory(
  io: PreAuthRoutesIo, req: IncomingMessage, res: ServerResponse,
  run: ReturnType<typeof bindManagedMemory>['memoryEmbedLocal'],
) {
  if (res.destroyed) return
  // The request body may finish long before the provider; watch the response.
  const controller = new AbortController()
  const onClose = () => controller.abort()
  res.once('close', onClose)
  try {
    const r = await run({
      method: req.method ?? 'GET',
      remoteAddress: req.socket.remoteAddress,
      authorized: checkToken(io.extractToken(req), io.deps.config.gateway.accessToken),
      signal: controller.signal,
    }, limit => io.readBody(req, limit))
    if (controller.signal.aborted || res.destroyed) return
    // Only relay the validated delay, never the provider's headers or error body.
    if (r.status === 429 && r.retryAfterMs !== undefined) res.setHeader('Retry-After-Ms', r.retryAfterMs)
    io.sendJson(res, r.status, r.body)
  } catch (err) {
    if (!controller.signal.aborted && !res.destroyed) io.sendInternalError(res, err)
  } finally {
    res.off('close', onClose)
  }
}

export const PRE_AUTH_ROUTES: readonly HttpRoute<PreAuthRoutesIo>[] = [
  predicateRoute('SYSTEM_HELP_LOCAL', (_req, url) => url.pathname === SYSTEM_HELP_LOCAL_PATH, (io, req, res) => {
    if (!io.handleSystemHelp) { io.sendJson(res, 503, { error: { code: 'UNAVAILABLE' } }); return true }
    void io.handleSystemHelp(req, res).catch(() => { if (!res.headersSent && !res.destroyed) io.sendJson(res, 503, { error: { code: 'UNAVAILABLE' } }) })
    return true
  }),
  // The master's five loopback clients authenticate in their own handlers.
  ...LOCAL_RELAY_ROUTES.map(({ id, match }) =>
    predicateRoute<PreAuthRoutesIo>(id, match, (io, req, res) => io.dispatchLocalRelay(id, io, req, res)),
  ),
  // oc-skill 对话内训练/评测生成:容器内 CLI(回环)打本 gateway 自己的 train/eval-gen
  // API。Codex 子进程 env 被擦拿不到 accessToken,故走这条 loopback-only 路径映射到既有
  // /api 处理器。身份仍走 getUserId(回环无 JWT → 'default',与 master 代理剥掉
  // auth/cookie 后的前端请求同一分区 → CLI 起的训练在管理中心可见)。relay 只做「回环 +
  // 路径匹配」,可写性门/生成-评测互斥/owner/method 一律由被派发的处理器权威执行。
  predicateRoute(
    'SKILL_LOCAL_RELAY_PREFIX',
    (_req, url) =>
      url.pathname === SKILL_LOCAL_RELAY_PREFIX ||
      url.pathname.startsWith(`${SKILL_LOCAL_RELAY_PREFIX}/`),
    (io, req, res, url) => {
      const decision = decideSkillLocalRelay(url.pathname, req.socket.remoteAddress)
      if (decision.action === 'forbidden') {
        io.sendJson(res, 403, {
          error: { code: 'FORBIDDEN', message: 'skill relay is loopback-only' },
        })
        return true
      }
      if (decision.action === 'not-found') {
        io.sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown skill relay path' } })
        return true
      }
      const p = decision.param
      const guarded = (pr: Promise<void>) => pr.catch((err) => io.sendInternalError(res, err))
      switch (decision.route) {
        case 'write-intent':
          guarded(handleSkillWriteIntent(io, req, res, p))
          return true
        case 'train-start':
          guarded(io._handleSkillTrainStart(req, res, p))
          return true
        case 'train-status':
          guarded(io._handleSkillTrainRun(req, res, p))
          return true
        case 'evalgen-start':
          guarded(io._handleSkillEvalGenStart(req, res, p))
          return true
        case 'evalgen-status':
          guarded(io._handleSkillEvalGenStatus(req, res, p))
          return true
      }
      return true
    },
  ),
  // project_search MCP tool (P5a): loopback-only + the raw gateway token (no JWT,
  // no bridge bypass). Not an /api/* path, so the browser proxy never reaches it.
  predicateRoute(
    'PROJECT_SEARCH_LOCAL_PATH',
    (_req, url) => url.pathname === PROJECT_SEARCH_LOCAL_PATH,
    (io, req, res, url) => {
      const authorized = checkToken(io.extractToken(req), io.deps.config.gateway.accessToken)
      io.searchProject({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        remoteAddress: req.socket.remoteAddress,
        authorized,
      })
        .then((r) => io.sendJson(res, r.status, r.body))
        .catch((err) => io.sendInternalError(res, err))
      return true
    },
  ),
  // Local qmd-lite warm ONNX embedder (OCV5-1527): loopback-only + raw gateway token.
  // Shares one warm multilingual-e5-small pipeline across one-shot oc-memory CLI calls.
  predicateRoute(
    'QMD_EMBED_LOCAL_PATH',
    (_req, url) => url.pathname === QMD_EMBED_LOCAL_PATH,
    (io, req, res) => {
      const authorized = checkToken(io.extractToken(req), io.deps.config.gateway.accessToken)
      io.embedQuery({
        method: req.method ?? 'GET',
        remoteAddress: req.socket.remoteAddress,
        authorized,
      }, (limit) => io.readBody(req, limit))
        .then((r) => io.sendJson(res, r.status, r.body))
        .catch((err) => io.sendInternalError(res, err))
      return true
    },
  ),
  // Managed Gemini Embedding 2 loopback proxy (OCV5-1729): loopback-only + raw gateway token.
  // Only the gateway uses the assigned memory channel; no platform key reaches tool/MCP shells.
  predicateRoute(
    'MEMORY_EMBED_LOCAL_PATH',
    (_req, url) => url.pathname === MEMORY_EMBED_LOCAL_PATH,
    (io, req, res) => {
      if (!io.memoryEmbedLocal) {
        io.sendJson(res, 503, { error: { code: 'PROVIDER_UNAVAILABLE', message: 'managed memory embedder unavailable' } })
        return true
      }
      void runManagedMemory(io, req, res, io.memoryEmbedLocal)
      return true
    },
  ),
  // Managed Gemini Decision 2 loopback proxy (OCV5-1729): loopback-only + raw gateway token.
  predicateRoute(
    'MEMORY_DECIDE_LOCAL_PATH',
    (_req, url) => url.pathname === MEMORY_DECIDE_LOCAL_PATH,
    (io, req, res) => {
      if (!io.memoryDecideLocal) {
        io.sendJson(res, 503, { error: { code: 'PROVIDER_UNAVAILABLE', message: 'managed memory decision unavailable' } })
        return true
      }
      void runManagedMemory(io, req, res, io.memoryDecideLocal)
      return true
    },
  ),
  // Remote Antigravity Swarm local RPC (OCV5-835): loopback-only + raw gateway token.
  // Never exposed on /api/* so the browser proxy never reaches it.
  predicateRoute(
    'REMOTE_SWARM_LOCAL_PREFIX',
    (_req, url) => url.pathname.startsWith(`${REMOTE_SWARM_LOCAL_PREFIX}/`),
    (io, req, res, url) => {
      if (!io.handleRemoteSwarmLocal) {
        io.sendJson(res, 503, { ok: false, error: 'remote swarm handler unavailable' })
        return true
      }
      void io.handleRemoteSwarmLocal(req, res, url).catch((err) => io.sendInternalError(res, err))
      return true
    },
  ),
  // Session background tasks container-internal routes (OCV5-844): fail-closed signed bridge auth.
  ...SESSION_BACKGROUND_INTERNAL_ROUTES,
  // ToolBroker loopback-only local routes (OCV5-915 P3-2): octk1/octh1/octm1 scoped auth.
  ...TOOL_BROKER_LOCAL_ROUTES,
  // ── Multi-user login (no auth required, rate-limited) ──
  predicateRoute(
    'POST /api/auth/login',
    (req, url) => url.pathname === '/api/auth/login' && req.method === 'POST',
    (io, req, res, _url) => {
      // Use socket address only — X-Forwarded-For is client-spoofable; cloudflared connects locally
      const clientIp = req.socket.remoteAddress || 'unknown'
      if (!io.rateLimiter.check(clientIp, 'login')) {
        io.sendJson(res, 429, { error: 'too many login attempts, try again later' })
        return true
      }
      io.readBody(req)
        .then((body) => {
          let parsed: any
          try {
            parsed = JSON.parse(body)
          } catch {
            io.sendJson(res, 400, { error: 'invalid JSON' })
            return
          }
          if (typeof parsed !== 'object' || parsed === null) {
            io.sendJson(res, 400, { error: 'body must be a JSON object' })
            return
          }
          const { username, password } = parsed
          const users = io.deps.config.gateway.users
          if (!users?.length) {
            // Legacy mode: accept raw accessToken as password — username not required
            if (typeof password !== 'string') {
              io.sendJson(res, 400, { error: 'password must be a string' })
              return
            }
            if (checkToken(password, io.deps.config.gateway.accessToken)) {
              const token = signJwt(
                { userId: 'default', exp: Math.floor(Date.now() / 1000) + io.JWT_TTL_SECONDS },
                io.deps.config.gateway.accessToken,
              )
              io.sendJson(res, 200, { token, userId: 'default', name: 'Default' })
            } else {
              io.sendJson(res, 401, { error: 'invalid credentials' })
            }
            return
          }
          if (typeof username !== 'string' || typeof password !== 'string') {
            io.sendJson(res, 400, { error: 'username and password must be strings' })
            return
          }
          const user = users.find((u) => u.id === username)
          if (!user || !verifyPassword(password, user.passwordHash)) {
            io.sendJson(res, 401, { error: 'invalid credentials' })
            return
          }
          const token = signJwt(
            { userId: user.id, exp: Math.floor(Date.now() / 1000) + io.JWT_TTL_SECONDS },
            io.deps.config.gateway.accessToken,
          )
          io.sendJson(res, 200, { token, userId: user.id, name: user.name })
        })
        .catch(() => io.sendJson(res, 400, { error: 'invalid body' }))
      return true
    },
  ),
  // ── Assistant cluster inbound webhook trigger (pre-auth; secret/HMAC or bridge verified) ──
  regexRoute(
    'POST /api/assistant/cluster/webhooks/:hookId',
    (req, url) =>
      req.method === 'POST'
        ? url.pathname.match(/^\/api\/assistant\/cluster\/webhooks\/([a-zA-Z0-9_-]+)$/)
        : null,
    (io, req, res, url, m) => {
      const clientIp = req.socket?.remoteAddress || 'unknown'
      if (!io.rateLimiter.check(clientIp, 'webhook')) {
        io.sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', error: 'RATE_LIMITED' })
        return true
      }
      if (!io.handleClusterWebhookIngress) {
        io.sendJson(res, 503, { ok: false, code: 'CLUSTER_UNAVAILABLE', error: 'CLUSTER_UNAVAILABLE' })
        return true
      }
      const hookId = m[1]!
      const bridgeVerified = io.checkBridgeBypass?.(req, url) === true
      const headers = extractClusterWebhookAuthHeaders(req.headers)
      void io
        .readBody(req, CLUSTER_WEBHOOK_MAX_BODY_BYTES)
        .then(
          (rawBody) => io.handleClusterWebhookIngress!({ hookId, rawBody, headers, bridgeVerified }),
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : ''
            if (msg.toLowerCase().includes('too large')) {
              throw new AssistantError(413, 'PAYLOAD_TOO_LARGE')
            }
            throw new AssistantError(400, 'INVALID_BODY')
          },
        )
        .then(
          (result) => io.sendJson(res, 200, result),
          (err: unknown) => {
            if (err instanceof AssistantError) {
              io.sendJson(res, err.status, { ok: false, code: err.code, error: err.code })
              return
            }
            io.sendInternalError(res, err)
          },
        )
      return true
    },
  ),
]
