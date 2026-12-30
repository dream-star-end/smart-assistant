/**
 * T-16 — 商业化模块的 HTTP 路由器主壳(无框架,基于 node:http)。
 *
 * 暴露 `createCommercialHandler(deps)` → `(req, res) => Promise<boolean>`。
 * 领域路由表按前缀域下沉至 `./routes/tables/*RouteTable.ts`，预路由/容器代理直发位于
 * `./routes/preRouteDispatch.ts`；本文件承载：
 *   - 集中式多租户安全黑名单 (`BLOCKED_FOR_USER_RULES`) / host RCE 防线
 *   - 路由所有权前缀清单 (`COMMERCIAL_ROUTE_PREFIXES`, `COMMERCIAL_PRE_ROUTE_PATHS`)
 *   - Bearer/Cookie Token 提取 (`extractTokenFromReq`) 与日志脱敏 (`sanitizeCommercialLogPath`)
 *   - 维护期闸门、全局 `/api/admin/*` DB 复核闸门与主路由分发壳
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { SWARM_COMMAND_ROUTE_RE } from '@openclaude/gateway/container-routes'
import { incrGatewayRequest } from '../admin/metrics.js'
import { admitActiveFileUser, admitRequest } from '../middleware/requestAdmission.js'
import { writeSecurityEvent } from '../admin/securityEvents.js'
import { verifyCommercialJwtSync } from '../auth/jwtSync.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import { isActiveAdmin, isInMaintenance } from '../middleware/maintenanceMode.js'
import { MUSE_BRIDGE_PREFIX } from '../muse/protocol.js'
import { FLOW_BRIDGE_PREFIX } from '../flow/protocol.js'
import {
  SELFHEAL_CANCEL_WEBHOOK_PATH,
  SELFHEAL_FUSE_CLEAR_WEBHOOK_PATH,
  SELFHEAL_RELEASE_WEBHOOK_PATH,
  SELFHEAL_WEBHOOK_PATH,
  isSelfhealWebhookPath,
} from '../selfheal/webhookReceiver.js'
import { ContainerUnreadyError } from '../types/containerErrors.js'
import { setVerifiedAdminForRequest } from './admin/modelPoolBindings.js'
import { getBearerToken, getSessionCookieToken } from './authHelpers.js'
import { handleUnauthenticatedClarvyRoute } from './clarvyRouteGuard.js'
import {
  type CommercialHttpDeps,
  type RequestContext,
  handleCountMyInboxUnread,
  handleDeleteMyQqBinding,
  handleDeleteResearchLibraryDoc,
  handleGetMyPreferences,
  handleGetMyQqBinding,
  handleGetMyUsage,
  handleGetMyUsageReport,
  handleGetPublicConfig,
  handleListMyInbox,
  handleListPublicModels,
  handleListResearchLibrary,
  handleMarkInboxRead,
  handleMe,
  handleMediaSigned,
  handlePatchMyPreferences,
  handleReadAllInbox,
  handleStartMyQqBinding,
  handleUploadResearchLibraryDoc,
} from './handlers.js'
import { selfhostOwnerControl } from './containerApiProxy.js'
import { SELFHEAL_REPAIRS_PREFIX } from './internal/selfhealRepairs.js'
import { isLiveBrowserStreamTicketPath } from './liveBrowserTicket.js'
import { redactApiKeyFromUrl } from './proxy/externalGateway/headerSanitizer.js'
import { resolveRequestTrace } from './requestTrace.js'
import {
  type ContainerUnreadyExtractor,
  type ProxyForUserRule,
  handleCommercialHttpError,
  tryHandleContainerApiProxy,
  tryHandleContainerFileProxy,
  tryHandleDirectPreRoute,
  tryHandleExternalAnthropicRoute,
} from './routes/preRouteDispatch.js'
import { ANY_METHOD, type Route } from './routes/shared.js'
import { buildAdminRoutes } from './routes/tables/adminRouteTable.js'
import { buildAuthRoutes } from './routes/tables/authRouteTable.js'
import { buildBillingRoutes } from './routes/tables/billingRouteTable.js'
import { buildChatRoutes } from './routes/tables/chatRouteTable.js'
import { buildConnectorsRoutes } from './routes/tables/connectorsRouteTable.js'
import { buildMarketplaceRoutes } from './routes/tables/marketplaceRouteTable.js'
import { buildMediaRoutes } from './routes/tables/mediaRouteTable.js'
import { buildMiscRoutes } from './routes/tables/miscRouteTable.js'
import { buildSitesRoutes } from './routes/tables/sitesRouteTable.js'
import { isSessionBackgroundTasksPath } from './sessionBackgroundTasksProxy.js'
import {
  HttpError,
  REQUEST_ID_HEADER,
  clientIpOf,
  ensureRequestId,
  sendError,
  setSecurityHeaders,
  userAgentOf,
} from './util.js'

export type { Route }

/**
 * P0 — v3 multi-tenant leak / host-singleton RCE firewall.
 *
 * Host-scope personal-version endpoints have no per-user partitioning on the
 * commercial master host. Any ordinary commercial user hitting a matching path
 * receives 403 FORBIDDEN; commercial admins pass `requireAdminVerifyDb` and
 * fall through with a `route_bypass` security_event; anonymous/invalid tokens
 * fall through to gateway auth (401).
 */
interface BlockedForUserRule {
  re: RegExp
  /** 若 undefined = 所有方法都拦。否则只对枚举方法拦,其他方法放行(fall through)。 */
  methods?: ReadonlySet<string>
  /** 审计 / 日志里的可读 endpoint label,不带动态段 */
  label: string
}

const M = (...methods: string[]) => new Set(methods)

const BLOCKED_FOR_USER_RULES: readonly BlockedForUserRule[] = [
  // ─── host agent RCE 面 ───
  { re: /^\/api\/agents$/, label: '/api/agents' },
  { re: /^\/api\/collaboration-config$/, label: '/api/collaboration-config' },
  { re: /^\/api\/codex-native$/, label: '/api/codex-native' },
  { re: /^\/api\/agents\/advisor\/consult$/, label: '/api/agents/advisor/consult' },
  { re: /^\/api\/agents\/[^/]+$/, label: '/api/agents/:id' },
  { re: /^\/api\/agents\/[^/]+\/persona$/, label: '/api/agents/:id/persona' },
  {
    re: /^\/api\/agents\/[^/]+\/(message|delegate)$/,
    label: '/api/agents/:id/(message|delegate)',
  },
  // 内存/技能与 Clarvy 上下文健康/清理/记忆归档箱(OCV5-859):host singleton 兜底拦截
  {
    re: /^\/api\/agents\/[^/]+\/memory\/(memory|user|usage|context|media|files\/[^/]+|archive(\/restore)?)$/,
    label: '/api/agents/:id/memory/*',
  },
  {
    re: /^\/api\/agents\/[^/]+\/(context-health|context-hygiene\/.+)$/,
    label: '/api/agents/:id/context-(health|hygiene)',
  },
  {
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/auto-dream-optimizer$/,
    label: '/api/agents/:id/auto-dream-optimizer',
  },
  {
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/auto-dream-optimizer\/cancel$/,
    label: '/api/agents/:id/auto-dream-optimizer/cancel',
  },
  {
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/auto-dream-optimizer\/proposals\/[0-9a-f]{32}\/(apply|dismiss)$/,
    label: '/api/agents/:id/auto-dream-optimizer/proposals/:proposalId/:action',
  },
  { re: /^\/api\/agents\/[^/]+\/skills(\/[A-Za-z0-9_\-]+)?$/, label: '/api/agents/:id/skills' },
  // 容器内实时云浏览器接管(OCV5-813):必须经 containerApiProxy 落入调用者自己的隔离容器
  {
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/browser\/(live|action)$/,
    label: '/api/agents/:id/browser/*',
  },
  // 用户级共享技能库与 Clarvy 技能归档箱(OCV5-859):host singleton 兜底
  { re: /^\/api\/skills(\/[A-Za-z0-9_\-]+)?$/, label: '/api/skills' },
  { re: /^\/api\/skills\/lifecycle\/settings$/, label: '/api/skills/lifecycle/settings' },
  { re: /^\/api\/skills\/(archive\/restore|[^/]+\/archive)$/, label: '/api/skills/:name/archive' },
  // SkillOpt 训练与评测/用例生成家族:落 host singleton = RCE/越权面
  { re: /^\/api\/skills\/[A-Za-z0-9_\-]+\/train$/, label: '/api/skills/:name/train' },
  { re: /^\/api\/skill-training\/.+$/, label: '/api/skill-training/*' },
  { re: /^\/api\/skills\/[A-Za-z0-9_\-]+\/evals(\/generate)?$/, label: '/api/skills/:name/evals' },
  { re: /^\/api\/skills\/[A-Za-z0-9_\-]+\/eval-run$/, label: '/api/skills/:name/eval-run' },
  { re: /^\/api\/skill-eval\/.+$/, label: '/api/skill-eval/*' },
  { re: /^\/api\/skill-eval-gen\/.+$/, label: '/api/skill-eval-gen/*' },
  // Agent teams & team runs host singleton deny
  { re: /^\/api\/agent-teams$/, label: '/api/agent-teams' },
  { re: /^\/api\/agent-teams\/[A-Za-z0-9_-]+$/, label: '/api/agent-teams/:id' },
  { re: /^\/api\/agent-teams\/[A-Za-z0-9_-]+\/runs$/, label: '/api/agent-teams/:id/runs' },
  { re: /^\/api\/team-runs$/, label: '/api/team-runs' },
  { re: /^\/api\/team-runs\/[A-Za-z0-9_-]+$/, label: '/api/team-runs/:id' },
  { re: /^\/api\/team-runs\/[A-Za-z0-9_-]+\/stop$/, label: '/api/team-runs/:id/stop' },
  { re: /^\/api\/team-runs\/[A-Za-z0-9_-]+\/finalize$/, label: '/api/team-runs/:id/finalize' },

  // ─── host cron / tasks / webhooks(所有方法,prompt 注入 = RCE)───
  { re: /^\/api\/cron(\/[^/]+)?$/, label: '/api/cron' },
  { re: /^\/api\/board(\/.*)?$/, label: '/api/board' },
  { re: /^\/api\/tasks(\/[A-Za-z0-9_\-]+)?$/, label: '/api/tasks' },
  { re: /^\/api\/tasks-executions$/, label: '/api/tasks-executions' },
  { re: /^\/api\/webhooks$/, label: '/api/webhooks' },
  { re: /^\/api\/webhooks\/[A-Za-z0-9_\-]+\/test$/, label: '/api/webhooks/:id/test' },
  { re: /^\/api\/webhooks\/[A-Za-z0-9_\-]+$/, label: '/api/webhooks/:id' },

  // ─── 全局 host 信息泄漏面 ───
  { re: /^\/api\/doctor$/, label: '/api/doctor' },
  { re: /^\/api\/runs$/, methods: M('GET'), label: '/api/runs' },
  { re: /^\/api\/usage$/, methods: M('GET'), label: '/api/usage' },
  { re: /^\/api\/usage\/events$/, methods: M('GET'), label: '/api/usage/events' },
  { re: /^\/api\/config$/, label: '/api/config' },
  { re: /^\/metrics$/, label: '/metrics' },

  // ─── 跨 user session FTS & session 认领迁移 ───
  { re: /^\/api\/search$/, label: '/api/search' },
  { re: /^\/api\/sessions\/(unclaimed|claim)$/, label: '/api/sessions/(unclaimed|claim)' },

  // ─── HOST 文件访问 ───
  { re: /^\/api\/file$/, label: '/api/file' },
  { re: /^\/api\/media\/.+$/, label: '/api/media/:file' },

  // ─── HOST OpenAI 兼容 RCE 面 ───
  { re: /^\/v1\/.+$/, label: '/v1/*' },
]

function matchBlockedRule(path: string, method: string): BlockedForUserRule | null {
  for (const rule of BLOCKED_FOR_USER_RULES) {
    if (!rule.re.test(path)) continue
    if (rule.methods && !rule.methods.has(method)) continue
    return rule
  }
  return null
}

const PROXY_FOR_USER_RULES: readonly ProxyForUserRule[] = [
  { re: /^\/api\/file$/, methods: M('GET'), label: '/api/file' },
  { re: /^\/api\/media\/.+$/, methods: M('GET'), label: '/api/media/:file' },
]

function matchProxyRule(path: string, method: string, enabled: boolean): ProxyForUserRule | null {
  if (!enabled) return null
  for (const rule of PROXY_FOR_USER_RULES) {
    if (!rule.re.test(path)) continue
    if (!rule.methods.has(method)) continue
    return rule
  }
  return null
}

export type CommercialHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>

/**
 * 从 req 抽 bearer token(Bearer header 优先,缺则回落 `oc_session` cookie)。
 * 导出给 middleware/maintenanceMode 及路由安全层复用,避免策略漂移。
 */
export function extractTokenFromReq(req: IncomingMessage): string {
  const bearer = getBearerToken(req)
  if (bearer) return bearer
  return getSessionCookieToken(req)
}

/** B2 — `/api/admin/*` 路由层 admin gate 的例外白名单(method-aware,`"METHOD path"`)。 */
const ADMIN_SELF_AUTH_ROUTES = new Set<string>(['GET /api/admin/metrics'])

const extractContainerUnready: ContainerUnreadyExtractor = (err) =>
  err instanceof ContainerUnreadyError
    ? { retryAfterSec: err.retryAfterSec, reason: err.reason }
    : null

/**
 * commercialHandler 的路由注册表(路由所有权单一权威之一)。
 *
 * 领域路由表按前缀域拆分于 `./routes/tables/*RouteTable.ts`，本函数负责按既定优先级
 * 组装完整 `Route[]`。deps 仅被 handler 闭包捕获,构造时不读取其字段,测试可传桩 deps。
 */
export function buildCommercialRoutes(deps: CommercialHttpDeps): Route[] {
  return [
    ...buildAuthRoutes(),
    ...buildMediaRoutes({ handleMediaSigned }),
    ...buildSitesRoutes(),
    ...buildChatRoutes(deps, {
      handleMe,
      handleGetMyPreferences,
      handlePatchMyPreferences,
      handleGetMyQqBinding,
      handleStartMyQqBinding,
      handleDeleteMyQqBinding,
      handleGetMyUsage,
      handleGetMyUsageReport,
      handleListResearchLibrary,
      handleUploadResearchLibraryDoc,
      handleDeleteResearchLibraryDoc,
      handleListMyInbox,
      handleCountMyInboxUnread,
      handleReadAllInbox,
      handleMarkInboxRead,
    }),
    ...buildConnectorsRoutes(),
    ...buildBillingRoutes({
      handleGetPublicConfig,
      handleListPublicModels,
    }),
    ...buildMiscRoutes(deps),
    ...buildMarketplaceRoutes(deps),
    ...buildAdminRoutes(),
  ]
}

/**
 * commercialHandler 认领的路径前缀清单 —— 路由所有权单一权威。
 * `buildCommercialRoutes()` 每条 path/pathPrefix 必须被本清单覆盖,由 `routeOwnership.test.ts` 锁死。
 */
export const COMMERCIAL_ROUTE_PREFIXES: readonly string[] = [
  '/api/sessions/preheat',
  '/api/auth/',
  '/api/me',
  '/api/public/',
  '/api/changelog',
  '/api/models',
  '/api/payment/',
  '/api/subscription/',
  '/api/agent/',
  '/api/container-preview/',
  '/api/app-lab/',
  '/api/admin/',
  '/api/org',
  '/api/connectors',
  '/api/mcp/',
  '/api/plugins',
  '/api/media-generation',
  '/api/science-compute/',
  '/api/sites',
  '/api/site-invites/',
  '/api/site-pay/',
  '/api/creator/earnings',
  MUSE_BRIDGE_PREFIX,
  FLOW_BRIDGE_PREFIX,
  '/api/studio/',
  '/api/session-goals/',
  '/api/remote-hosts',
  '/api/agents',
  '/api/cron',
  '/api/board',
  '/api/tasks',
  '/api/tasks-executions',
  '/api/webhooks',
  '/api/feedback',
  '/api/client-errors',
  '/api/response-rating',
  '/api/media-sign',
  '/api/media-signed',
  '/wx/live',
  '/api/wechat/live',
  '/api/marketplace',
  '/api/tutorials',
  '/api/tutorial-blobs',
  '/api/tutorial-embeds',
  '/api/anthropic/',
  '/api/v1/',
  '/api/v1beta/',
  '/api/gemini/',
  '/api/client/',
  '/api/desktop',
  '/api/file/office-preview',
  SELFHEAL_REPAIRS_PREFIX,
]

/**
 * pre-route adapters —— 由 commercialHandler 直接处理、不经 `buildCommercialRoutes()` 的路径。
 * 显式登记供 `routeOwnership.test.ts` 枚举核对。
 */
export const COMMERCIAL_PRE_ROUTE_PATHS: readonly {
  path: string
  kind: 'exact' | 'prefix'
  requiresPrefix: boolean
}[] = [
  { path: '/api/anthropic/v1/messages', kind: 'exact', requiresPrefix: true },
  { path: '/api/anthropic/v1/messages/count_tokens', kind: 'exact', requiresPrefix: true },
  { path: '/api/anthropic/v1/models', kind: 'exact', requiresPrefix: true },
  { path: '/api/anthropic/v1/usage', kind: 'exact', requiresPrefix: true },
  { path: '/api/v1/', kind: 'prefix', requiresPrefix: true },
  { path: '/api/v1beta/', kind: 'prefix', requiresPrefix: true },
  { path: '/api/gemini/', kind: 'prefix', requiresPrefix: true },
  { path: '/api/file', kind: 'prefix', requiresPrefix: false },
  { path: '/api/media/', kind: 'prefix', requiresPrefix: false },
  { path: '/api/sessions/:id/swarm/command', kind: 'exact', requiresPrefix: false },
  { path: '/api/webhooks/in/', kind: 'prefix', requiresPrefix: true },
  { path: SELFHEAL_WEBHOOK_PATH, kind: 'exact', requiresPrefix: true },
  { path: SELFHEAL_CANCEL_WEBHOOK_PATH, kind: 'exact', requiresPrefix: true },
  { path: SELFHEAL_RELEASE_WEBHOOK_PATH, kind: 'exact', requiresPrefix: true },
  { path: SELFHEAL_FUSE_CLEAR_WEBHOOK_PATH, kind: 'exact', requiresPrefix: true },
]

export function sanitizeCommercialLogPath(pathname: string): string {
  if (pathname.startsWith('/api/webhooks/in/')) {
    return '/api/webhooks/in/:uid/:id/:token'
  }
  if (/^\/api\/site-invites\/[^/]+\/accept\/?$/.test(pathname)) {
    return '/api/site-invites/:token/accept'
  }
  if (pathname === '/api/site-invites' || pathname.startsWith('/api/site-invites/')) {
    return '/api/site-invites/:token'
  }
  if (pathname === '/api/public/shares' || pathname.startsWith('/api/public/shares/')) {
    return '/api/public/shares/:token'
  }
  return redactApiKeyFromUrl(pathname)
}

export function createCommercialHandler(
  deps: CommercialHttpDeps,
  options: {
    /** 测试可注入特定 logger;默认走 rootLogger.child({ subsys: "commercial" }) */
    logger?: Logger
  } = {},
): CommercialHandler {
  const httpLogger = options.logger ?? rootLogger.child({ subsys: 'commercial' })
  const routes = buildCommercialRoutes(deps)
  const prefixes = COMMERCIAL_ROUTE_PREFIXES

  return async function commercialHandler(req, res): Promise<boolean> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`)
    const path = url.pathname
    const safeLogPath = sanitizeCommercialLogPath(path)
    const method = req.method ?? 'GET'

    // ── V3 Phase 4H+ maintenance 闸门(必须早于 file proxy / BLOCKED)──
    const isSwarmCommandPath = SWARM_COMMAND_ROUTE_RE.test(path)
    const isSessionBgTasksPath = isSessionBackgroundTasksPath(path)
    const isLiveBrowserTicketPath = isLiveBrowserStreamTicketPath(path)
    const isOursForMaintenance =
      prefixes.some((p) => path === p || path.startsWith(p)) ||
      selfhostOwnerControl(path) !== undefined ||
      isSwarmCommandPath ||
      isSessionBgTasksPath ||
      isLiveBrowserTicketPath
    const isAllowlistForMaintenance =
      path.startsWith('/api/admin/') ||
      path === '/api/public/config' ||
      path === '/api/public/changelog' ||
      path === '/api/changelog' ||
      path === '/api/client/bootstrap' ||
      path === '/api/auth/logout' ||
      path === '/api/auth/refresh' ||
      path.startsWith(SELFHEAL_REPAIRS_PREFIX) || isSelfhealWebhookPath(path)
    if (isOursForMaintenance && !isAllowlistForMaintenance && (await isInMaintenance())) {
      const token = extractTokenFromReq(req)
      const adminOk = await isActiveAdmin(req, token, deps.jwtSecret)
      if (!adminOk) {
        setSecurityHeaders(res)
        const requestId = ensureRequestId(req)
        res.setHeader(REQUEST_ID_HEADER, requestId)
        httpLogger
          .child({ requestId, route: '__maintenance__', method, path: safeLogPath })
          .warn('maintenance_block')
        sendError(res, 503, 'MAINTENANCE', '服务正在维护中,请稍后再试', requestId, undefined, {
          'Retry-After': 60,
        })
        incrGatewayRequest('__maintenance__', method, res.statusCode)
        return true
      }
    }

    // ── Pre-route adapters: CC external Anthropic API, direct pre-routes & container proxies ──
    if (
      await tryHandleExternalAnthropicRoute({
        req,
        res,
        path,
        safeLogPath,
        method,
        deps,
        httpLogger,
      })
    ) {
      return true
    }

    if (
      await tryHandleDirectPreRoute({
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
      })
    ) {
      return true
    }

    if (
      await tryHandleContainerApiProxy({
        req,
        res,
        path,
        method,
        deps,
        httpLogger,
        extractToken: extractTokenFromReq,
        extractContainerUnready,
      })
    ) {
      return true
    }

    const proxyRule =
      deps.v3Supervisor && deps.bridgeSecret
        ? matchProxyRule(path, method, !!deps.fileProxyEnabled)
        : null
    if (
      proxyRule &&
      (await tryHandleContainerFileProxy({
        req,
        res,
        path,
        safeLogPath,
        method,
        deps,
        httpLogger,
        proxyRule,
        extractToken: extractTokenFromReq,
        verifyUserActive: admitActiveFileUser,
        extractContainerUnready,
      }))
    ) {
      return true
    }

    // ── P0 v3 多租户越权防火墙 ──
    const blockedRule = matchBlockedRule(path, method)
    if (blockedRule) {
      setSecurityHeaders(res)
      const requestId = ensureRequestId(req)
      res.setHeader(REQUEST_ID_HEADER, requestId)
      const blockLog = httpLogger.child({
        requestId,
        route: '__blocked_for_user__',
        rule: blockedRule.label,
        method,
        path: safeLogPath,
        clientIp: clientIpOf(req),
      })
      const token = extractTokenFromReq(req)
      const claims = verifyCommercialJwtSync(token, deps.jwtSecret)
      if (claims) {
        if (claims.role === 'admin') {
          try {
            const admin = await admitRequest('admin-live', req, deps)
            blockLog.info('blocked_for_user_admin_bypass', {
              sub: claims.sub,
              adminId: admin.id,
            })
            void writeSecurityEvent({
              type: 'route_bypass',
              actorUserId: admin.id,
              target: `${method} ${blockedRule.label}`,
              detail: { path: safeLogPath },
              ip: clientIpOf(req),
              userAgent: userAgentOf(req),
            })
            return false
          } catch (err) {
            handleCommercialHttpError(err, res, requestId, blockLog)
            incrGatewayRequest('__blocked_for_user__', method, res.statusCode)
            return true
          }
        }
        blockLog.warn('blocked_for_user', { sub: claims.sub })
        void writeSecurityEvent({
          type: 'route_blocked',
          actorUserId: claims.sub,
          target: `${method} ${blockedRule.label}`,
          detail: { path: safeLogPath },
          ip: clientIpOf(req),
          userAgent: userAgentOf(req),
        })
        sendError(
          res,
          403,
          'FORBIDDEN',
          'this endpoint is not available in commercial mode',
          requestId,
        )
        incrGatewayRequest('__blocked_for_user__', method, res.statusCode)
        return true
      }
      if (handleUnauthenticatedClarvyRoute(path, method, res, requestId, blockLog)) return true
      // 无 commercial JWT:fall through 给 gateway auth 层处理 401/403
      return false
    }

    const isOurs = prefixes.some((p) => path === p || path.startsWith(p))
    if (!isOurs) return false

    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)

    // 1) 精确匹配优先；2) 前缀匹配回退；3) 精确 method 优先于 ANY_METHOD 通配
    const exactCandidates = routes.filter((r) => r.path !== undefined && r.path === path)
    const prefixCandidates =
      exactCandidates.length === 0
        ? routes.filter((r) => r.pathPrefix !== undefined && path.startsWith(r.pathPrefix))
        : []
    const candidates = exactCandidates.length > 0 ? exactCandidates : prefixCandidates
    const route =
      candidates.find((r) => r.method === method) ?? candidates.find((r) => r.method === ANY_METHOD)
    const labelRoute =
      route?.path ??
      route?.pathPrefix ??
      candidates[0]?.path ??
      candidates[0]?.pathPrefix ??
      '__unmatched__'

    const { traceId, traceIdOrigin } = resolveRequestTrace(req.headers)
    const reqLog: Logger = httpLogger.child({
      requestId,
      route: labelRoute,
      method,
      clientIp: clientIpOf(req),
      traceId,
      traceIdOrigin,
    })

    const ctx: RequestContext = {
      requestId,
      clientIp: clientIpOf(req),
      authBoundIp: req.socket.remoteAddress ?? 'unknown',
      userAgent: userAgentOf(req),
      log: reqLog,
    }

    const startedAt = Date.now()
    try {
      if (candidates.length === 0) {
        throw new HttpError(404, 'NOT_FOUND', 'endpoint not found')
      }
      // B2 — 路由层 `/api/admin/*` 全局 admin DB 复核闸门(放在 405 之前)
      if (
        labelRoute.startsWith('/api/admin/') &&
        !ADMIN_SELF_AUTH_ROUTES.has(`${route?.method ?? method} ${labelRoute}`)
      ) {
        const verifiedAdmin = await admitRequest('admin-live', req, deps)
        setVerifiedAdminForRequest(req, verifiedAdmin)
      }
      if (!route) {
        const allowed = [...new Set(candidates.map((r) => r.method))].join(', ')
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: allowed },
        })
      }
      await route.handler(req, res, ctx, deps)
    } catch (err) {
      handleCommercialHttpError(err, res, requestId, reqLog)
    }
    incrGatewayRequest(labelRoute, method, res.statusCode)
    const durationMs = Date.now() - startedAt
    reqLog.info('http_request', { status: res.statusCode, durationMs })
    return true
  }
}
