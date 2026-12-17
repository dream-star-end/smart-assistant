import { assertPluginAvailable, isPluginAvailable } from '../plugins/catalogPolicy.js'
/**
 * rpc — 容器 → master 连接器 RPC(照 literatureProxy 范式,设计终稿 §7)。
 *
 * 拓扑:oc-connect → ${OPENCLAUDE_V3_MASTER_BASE_URL}/v3/connectors/{list|call}
 *   + 容器 bearer → index.ts dispatchInternal 分流 → 本 handler →
 *   verifyContainerIdentity 双因子 → userId → 凭据查询强制
 *   WHERE id AND user_id AND revoked_at IS NULL AND status='active' → exec。
 *
 * 响应契约(跨 agent 钉死;CLI 侧只在**传输/HTTP 层**失败才抛,业务结果一律
 * HTTP 200 + 统一信封):
 *   {kind:'result', result} | {kind:'confirmation_required', id, provider, action,
 *    summary, expiresAt} | {kind:'in_progress', id} | {kind:'replay', status,
 *    errorCode?, resultDigest?, message?, retrySafe?, requiresReauth?,
 *    sideEffect?, nextAction?} | {kind:'error', code, message, retrySafe,
 *    requiresReauth, sideEffect, nextAction}
 * 唯一例外:容器身份双因子失败 → HTTP 401(CLI 显示 CONNECTOR_RPC_HTTP 401)。
 *
 * 限流(§3/§6):
 *   - 读:per-container 内存 60/5min + per-user Redis 600/h(Redis 抖动 fail-open+warn)
 *   - propose:per-user Redis 10/min(fail-closed)
 *   - send 类:per-user Redis 50/日(fail-closed)
 *   - per-connection 并发 2(进程内计数)
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import { createLimitRegistry, readBoundedJson, sendJson, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
const _lim = createLimitRegistry(), reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L2_budget', onHit: LimitOnHit = 'fail_loud') => (_lim.register({ id, domain: 'commercial.connectors_rpc', tier, unit, rationale, onHit, owner: 'commercial-connectors', value }), _lim.resolve(id))
import { ContainerIdentityError, type ContainerIdentityRepo, verifyContainerIdentity } from '../auth/containerIdentity.js'
import { getPool } from '../db/index.js'
import { getGithubLinkPublic } from '../github/tokenStore.js'
import type { PluginEnablement } from '../plugins/enablement.js'
import { connectorRpcErrorEnvelope, connectorRpcReplayEnvelope, isPluginPassthroughErrorCode, resolvePluginErrorGuidance } from '../plugins/pluginErrorGuidance.js'
import type {
  PluginRuntimeFacade,
  RuntimePluginCatalogEntry,
  RuntimePluginTargetEntry,
} from '../plugins/runtime.js'
import { canonicalDigestHex } from './canonicalJson.js'
import {
  type DeclarativeConnectionRow,
  getDeclarativeConnection,
  listDeclarativeConnections,
} from './engine/binding.js'
import { listDeclarativeCatalog } from './engine/catalog.js'
import type { EngineHttpDeps } from './engine/driver.js'
import { executeDeclarativeAction, loadContractForConnection } from './engine/execute.js'
import { executeDeclarativeWrite, proposeDeclarativeWrite } from './engine/write.js'
import { ConnectorError, toConnectorError } from './errors.js'
import {
  evaluateConnectorWritePolicy,
  type ConnectorActionPolicyEvaluator,
} from '../pendingDecisions/connectorActionPolicy.js'
import {
  beginExecute,
  finalizeExecute,
  getLedgerRow,
  proposeWrite,
  writeFinalizeStatus,
} from './ledger.js'
import type { DnsResolver } from './outboundPolicy.js'
import type { ConnectorRedis } from './providers/feishu.js'
import { GITHUB_VIRTUAL_CONNECTION_ID } from './providers/github.js'
import { CONNECTOR_PROVIDERS, getProviderDecl, validateActionParams } from './registry.js'
import {
  buildWriteSummary,
  executeConnectionAction,
  executeGithubAction,
  requireAction,
} from './service.js'
import { loadVerifiedContractWithMeta } from './spec/review.js'
import {
  getActiveConnection,
  getConnectionAnyStatus,
  listConnections,
  touchConnectionVerified,
} from './store.js'

export const CONNECTORS_RPC_PREFIX = '/v3/connectors/'
export const PLUGINS_RPC_PREFIX = '/v3/plugins/'
const LIST_PATH = '/v3/connectors/list'
const CALL_PATH = '/v3/connectors/call'
const CATALOG_PATH = '/v3/connectors/catalog'
/** 按需取一个动作的完整说明 + 已签名参数结构(oc-connect describe;list 只给一行摘要)。 */
const DESCRIBE_PATH = '/v3/connectors/describe'
/** 容器 CLI 插件（plugin-exec）问「这个插件启用了吗」（OCV5-383）。 */
const PLUGIN_STATE_PATH = '/v3/plugins/state'
const PLUGIN_LIST_PATH = '/v3/plugins/list'
const PLUGIN_CALL_PATH = '/v3/plugins/call'
const PLUGIN_CATALOG_PATH = '/v3/plugins/catalog'
const PLUGIN_DESCRIBE_PATH = '/v3/plugins/describe'

/** call body 上限:put_file contentBase64 ≤6MB + JSON 包装余量。 */
const MAX_CALL_BODY_BYTES = reg('commercial.connectors_rpc.max_call_body_bytes', 8 * 1024 * 1024, 'bytes', 'Cap connector RPC call body (6MB base64 put_file + JSON overhead)', 'L0_physical')
const MAX_LIST_BODY_BYTES = reg('commercial.connectors_rpc.max_list_body_bytes', 4 * 1024, 'bytes', 'Cap connector RPC list/describe request JSON body', 'L0_physical')

// ─── per-container 内存限流(60/5min;照 literatureProxy 纪律,进程内辅助闸) ──

const PC_WINDOW_MS = 5 * 60 * 1000
const PC_MAX = reg('commercial.connectors_rpc.pc_max', 60, 'requests', 'Per-container in-memory read rate cap per 5-minute window', 'L2_budget', 'backpressure')
const PC_LRU = 10_000

interface Bucket {
  ts: number[]
  lastSeen: number
}

export interface PerContainerLimiter {
  check(containerId: number, now: number): boolean
}

export function makeConnectorContainerLimiter(
  windowMs = PC_WINDOW_MS,
  max = PC_MAX,
): PerContainerLimiter {
  const buckets = new Map<number, Bucket>()
  return {
    check(containerId, now) {
      let b = buckets.get(containerId)
      if (!b) {
        b = { ts: [], lastSeen: now }
        buckets.set(containerId, b)
        if (buckets.size > PC_LRU) {
          let oldestK = -1
          let oldestT = Number.POSITIVE_INFINITY
          for (const [k, v] of buckets) {
            if (v.lastSeen < oldestT) {
              oldestT = v.lastSeen
              oldestK = k
            }
          }
          if (oldestK >= 0) buckets.delete(oldestK)
        }
      }
      b.lastSeen = now
      const cutoff = now - windowMs
      b.ts = b.ts.filter((t) => t > cutoff)
      if (b.ts.length >= max) return false
      b.ts.push(now)
      return true
    },
  }
}

// ─── per-connection 并发闸(2;进程内) ───────────────────────────────────

const connInflight = new Map<string, number>()
export const PER_CONNECTION_CONCURRENCY = 2

async function withConnectionSlot<T>(connKey: string, fn: () => Promise<T>): Promise<T> {
  const cur = connInflight.get(connKey) ?? 0
  if (cur >= PER_CONNECTION_CONCURRENCY) {
    throw new ConnectorError('RATE_LIMITED', 'per-connection concurrency exceeded')
  }
  connInflight.set(connKey, cur + 1)
  try {
    return await fn()
  } finally {
    const n = (connInflight.get(connKey) ?? 1) - 1
    if (n <= 0) connInflight.delete(connKey)
    else connInflight.set(connKey, n)
  }
}

// ─── Redis 固定窗限流(GET-then-INCR Lua,原子;照 literatureProxy) ─────────

const WINDOW_SCRIPT = `
local v = tonumber(redis.call('GET', KEYS[1]) or '0')
local cap = tonumber(ARGV[1])
if v >= cap then return -1 end
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])) end
return n
`

export const READ_HOURLY_CAP = reg('commercial.connectors_rpc.read_hourly_cap', 600, 'requests', 'Per-user hourly read rate limit in Redis', 'L2_budget', 'backpressure')
export const PROPOSE_PER_MIN_CAP = reg('commercial.connectors_rpc.propose_per_min_cap', 10, 'requests', 'Per-user per-minute connector write proposal limit', 'L2_budget', 'backpressure')
export const SEND_DAILY_CAP = reg('commercial.connectors_rpc.send_daily_cap', 50, 'requests', 'Per-user daily outbound send action cap', 'L2_budget', 'backpressure')

function utcDay(now: number): string {
  const d = new Date(now)
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`
}

/** 解绑 saga §8 ①:unbind 期间 Redis 互斥阻新调用(best-effort;真 fail-closed 在 DB 行态)。 */
async function assertNotRevoking(
  redis: ConnectorRedis | null | undefined,
  connectionId: string,
): Promise<void> {
  if (!redis) return
  const held = await redis
    .eval(`return redis.call('EXISTS', KEYS[1])`, 1, `connectors:revoke:${connectionId}`)
    .catch(() => 0)
  if (held === 1) {
    throw new ConnectorError('CONNECTION_REVOKED', 'connection is being unbound')
  }
}

type LimiterKind = 'read' | 'propose' | 'send'

async function checkRedisWindow(
  redis: ConnectorRedis | null | undefined,
  kind: LimiterKind,
  userId: number,
  now: number,
  log: RpcLog,
): Promise<void> {
  if (!redis) {
    // 未接 Redis(测试装配):propose/send 是 abuse 面,fail-closed;读放行
    if (kind !== 'read') throw new ConnectorError('INTERNAL', 'rate limiter unavailable')
    return
  }
  let key: string
  let cap: number
  let ttlSec: number
  if (kind === 'read') {
    key = `connectors:read:${userId}:${Math.floor(now / 3_600_000)}`
    cap = READ_HOURLY_CAP
    ttlSec = 7_200
  } else if (kind === 'propose') {
    key = `connectors:propose:${userId}:${Math.floor(now / 60_000)}`
    cap = PROPOSE_PER_MIN_CAP
    ttlSec = 120
  } else {
    key = `connectors:send:${userId}:${utcDay(now)}`
    cap = SEND_DAILY_CAP
    ttlSec = 48 * 3600
  }
  let n: number
  try {
    n = (await redis.eval(WINDOW_SCRIPT, 1, key, cap, ttlSec)) as number
  } catch (err) {
    if (kind === 'read') {
      // 读闸 Redis 抖动 fail-open(researchProxy 先例;UX 铁律),warn 留痕
      log('warn', 'read_limiter_redis_error', { err: String(err) })
      return
    }
    // propose/send fail-closed(literatureProxy 纪律:限额闸挂 → 拒绝)
    throw new ConnectorError('INTERNAL', 'rate limiter unavailable')
  }
  if (n === -1) {
    throw new ConnectorError(
      kind === 'send' ? 'SEND_DAILY_CAP' : 'RATE_LIMITED',
      `${kind} window cap reached`,
    )
  }
}

// ─── handler ─────────────────────────────────────────────────────────────

const EMPTY_SET: ReadonlySet<string> = new Set()

async function assertPluginEnabled(deps: ConnectorsRpcDeps, userId: number, slug: string): Promise<void> {
  assertPluginAvailable(slug)
  if ((await deps.pluginEnablement?.disabledSet(userId))?.has(slug))
    throw new ConnectorError('PLUGIN_DISABLED', 'Plugin is disabled by the user')
}

type RpcLog = (
  level: 'info' | 'warn' | 'error',
  msg: string,
  fields?: Record<string, unknown>,
) => void

export interface ConnectorsRpcDeps {
  identityRepo: ContainerIdentityRepo
  /**
   * 插件启用开关（OCV5-383，管理中心 → 插件）。生产装配传 PREFS_PLUGIN_ENABLEMENT；省略 = 不检查（旧测试）。
   * list / catalog 隐藏已停用插件；call（含确认执行）对已停用插件返回 PLUGIN_DISABLED。
   */
  pluginEnablement?: PluginEnablement
  redis?: ConnectorRedis | null
  pool?: Pool
  resolver?: DnsResolver
  fetchImpl?: (input: string, init: Record<string, unknown>) => Promise<Response>
  limiter?: PerContainerLimiter
  now?: () => number
  log?: RpcLog
  /** Optional 4-tier Action Policy evaluator or YAML path (defaults to ~/.openclaude/action-policy.yaml). */
  actionPolicyEvaluator?: ConnectorActionPolicyEvaluator
  actionPolicyPath?: string
  /** Non-declarative Plugin facade. Omitted in old tests/dev assembly = declarative aliases only. */
  pluginFacade?: Pick<
    PluginRuntimeFacade,
    | 'catalog'
    | 'list'
    | 'classifyTarget'
    | 'actionEffect'
    | 'call'
    | 'proposeWrite'
    | 'executeConfirmedWrite'
  > &
    Partial<Pick<PluginRuntimeFacade, 'targetProvider' | 'describe'>>
}

/**
 * Plugin 面的错误带上 provider slug,让信封里的通用码文案按插件生成(微博保持原文,其它插件不再
 * 被说成微博;OCV5-553)。code/message 语义与 ConnectorError 完全相同。
 */
class PluginRpcError extends ConnectorError {
  constructor(
    code: ConnectorError['code'],
    message: string,
    readonly provider: string | null,
  ) {
    super(code, message)
  }
}

export interface ConnectorsRpcCtx {
  hostUuid: string
  boundIp: string
}

export type ConnectorsRpcHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ConnectorsRpcCtx,
) => Promise<void>

async function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  try {
    return await readBoundedJson(req, maxBytes, { emptyValue: {} })
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'PAYLOAD_TOO_LARGE') {
      throw new ConnectorError('BAD_REQUEST', 'body too large')
    }
    throw new ConnectorError('BAD_REQUEST', 'body must be JSON')
  }
}

function sendEnvelope(res: ServerResponse, body: unknown, status = 200): void {
  sendJson(res, status, body, { 'Cache-Control': 'no-store' })
}

function sendReplay(
  res: ServerResponse,
  replay: {
    status: string
    errorCode?: string | null
    resultDigest?: string | null
    provider?: string | null
  },
): void {
  sendEnvelope(res, connectorRpcReplayEnvelope(replay))
}

/** meta.account_hint 提取(绑定时写入;无则空)。 */
function accountHintOf(meta: Record<string, unknown>): string {
  const h = meta.account_hint
  return typeof h === 'string' ? h : ''
}

export function makeConnectorsRpcHandler(deps: ConnectorsRpcDeps): ConnectorsRpcHandler {
  const limiter = deps.limiter ?? makeConnectorContainerLimiter()
  const now = deps.now ?? Date.now
  const log: RpcLog =
    deps.log ??
    ((level, msg, fields) => {
      // eslint-disable-next-line no-console
      console[level === 'info' ? 'log' : level](`[connectorsRpc] ${msg}`, fields ?? '')
    })

  return async function handle(req, res, ctx) {
    if (req.method !== 'POST') {
      sendEnvelope(res, connectorRpcErrorEnvelope('BAD_REQUEST'), 405)
      return
    }
    const path = (req.url ?? '/').split('?')[0]

    // 1) 容器身份双因子(唯一的非 200 业务外错误面)
    let identity: Awaited<ReturnType<typeof verifyContainerIdentity>>
    try {
      identity = await verifyContainerIdentity(deps.identityRepo, ctx, req.headers.authorization)
    } catch (err) {
      if (err instanceof ContainerIdentityError) {
        log('warn', 'identity_failed', { errcode: err.code, boundIp: ctx.boundIp })
        res.statusCode = 401
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(
          JSON.stringify({
            error: { code: 'UNAUTHORIZED', message: 'container identity verification failed' },
          }),
        )
        return
      }
      log('error', 'identity_threw', { err: String(err) })
      sendEnvelope(res, connectorRpcErrorEnvelope('INTERNAL'), 500)
      return
    }
    const pool = deps.pool ?? getPool()
    const userId = identity.userId

    try {
      if (path === PLUGIN_STATE_PATH) {
        const body = await readBoundedJsonBody(req, MAX_LIST_BODY_BYTES)
        const slug = (body as { slug?: unknown } | null)?.slug
        if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug))
          throw new ConnectorError('BAD_REQUEST', 'slug required')
        const disabled = await deps.pluginEnablement?.disabledSet(userId)
        sendEnvelope(res, { kind: 'state', slug, enabled: isPluginAvailable(slug) && !disabled?.has(slug) })
        return
      }
      if (path === LIST_PATH || path === PLUGIN_LIST_PATH) {
        await readBoundedJsonBody(req, MAX_LIST_BODY_BYTES) // drain(CLI 发空 {})
        const disabled = (await deps.pluginEnablement?.disabledSet(userId)) ?? EMPTY_SET
        await handleList(res, userId, pool, path === PLUGIN_LIST_PATH, deps.pluginFacade, disabled)
        return
      }
      if (path === CALL_PATH || path === PLUGIN_CALL_PATH) {
        await handleCall(req, res, { userId, containerId: identity.containerId }, pool, {
          deps,
          limiter,
          now,
          log,
          pluginSurface: path === PLUGIN_CALL_PATH,
        })
        return
      }
      if (path === DESCRIBE_PATH || path === PLUGIN_DESCRIBE_PATH) {
        const body = parseDescribeBody(await readBoundedJsonBody(req, MAX_LIST_BODY_BYTES))
        await handleDescribe(res, userId, pool, deps, body, path === PLUGIN_DESCRIBE_PATH)
        return
      }
      if (path === CATALOG_PATH || path === PLUGIN_CATALOG_PATH) {
        const body = await readBoundedJsonBody(req, MAX_LIST_BODY_BYTES)
        const query =
          body !== null &&
          typeof body === 'object' &&
          typeof (body as { query?: unknown }).query === 'string'
            ? (body as { query: string }).query
            : undefined
        await handleCatalog(
          res,
          userId,
          pool,
          query,
          path === PLUGIN_CATALOG_PATH,
          deps.pluginFacade,
          (await deps.pluginEnablement?.disabledSet(userId)) ?? EMPTY_SET,
        )
        return
      }
      sendEnvelope(res, connectorRpcErrorEnvelope('BAD_REQUEST'))
    } catch (err) {
      const ce = toConnectorError(err)
      if (ce.code === 'INTERNAL') {
        log('error', 'rpc_internal', {
          path,
          err: err instanceof Error ? err.message : String(err),
        })
      } else {
        log('warn', 'rpc_error', { path, code: ce.code })
      }
      // 业务错误统一 HTTP 200 信封(CLI 只解析 kind;非 2xx 会被当传输层失败)
      sendEnvelope(
        res,
        connectorRpcErrorEnvelope(ce.code, ce instanceof PluginRpcError ? ce.provider : null),
      )
    }
  }
}

// ─── list ────────────────────────────────────────────────────────────────

async function handleList(
  res: ServerResponse,
  userId: number,
  pool: Pool,
  pluginSurface = false,
  pluginFacade?: Pick<PluginRuntimeFacade, 'list'>,
  disabled: ReadonlySet<string> = EMPTY_SET,
): Promise<void> {
  // 声明式连接:动作由 pin 的 contract 派生(readOnly = effect==='read')。
  const declConns = await listDeclarativeConnections(userId, pool)
  const declIds = new Set(declConns.map((c) => c.id))
  const declEntries: Array<Record<string, unknown>> = []
  for (const c of declConns) {
    if (!isPluginAvailable(c.slug)) continue
    let actions: Array<{ id: string; description: string; readOnly: boolean }> = []
    try {
      if (c.connectorVersionId) {
        const meta = await loadVerifiedContractWithMeta(Number(c.connectorVersionId), pool)
        actions = meta.contract.actions.map((a) => ({
          id: a.id,
          description: actionSummary(meta.actionDescriptions?.[a.id]),
          readOnly: a.effect === 'read',
        }))
      }
    } catch {
      // 版本被 revoke / 不可载 → 空动作(连接仍列出,提示需重绑)。
    }
    declEntries.push({
      id: c.id,
      provider: c.slug,
      displayName: c.displayName || c.slug,
      accountHint: typeof c.meta.account_hint === 'string' ? c.meta.account_hint : '',
      status: c.status,
      descriptionsByAuthor: true,
      actions,
    })
  }

  // v1 连接(排除已单列的声明式行——同一张表)。
  const rows = await listConnections(userId, pool)
  const connections: Array<Record<string, unknown>> = []
  for (const row of rows) {
    if (declIds.has(row.id) || !isPluginAvailable(row.provider)) continue
    const decl = getProviderDecl(row.provider)
    connections.push({
      id: row.id, // 字符串化 bigint(契约)
      provider: row.provider,
      displayName: row.display_name || (decl?.label ?? row.provider),
      accountHint: accountHintOf(row.meta),
      status: row.status,
      actions: (decl?.actions ?? []).map((a) => ({
        id: a.id,
        description: a.description,
        readOnly: a.readOnly,
      })),
    })
  }
  connections.push(...declEntries)
  // github 虚拟连接(§4:无 connections 行;id 用保留字符串 'github')
  const gh = await getGithubLinkPublic(pool, userId)
  if (gh.linked) {
    const decl = CONNECTOR_PROVIDERS.github
    connections.push({
      id: GITHUB_VIRTUAL_CONNECTION_ID,
      provider: 'github',
      displayName: decl.label,
      accountHint: gh.login ?? '',
      status: 'active',
      actions: decl.actions.map((a) => ({
        id: a.id,
        description: a.description,
        readOnly: a.readOnly,
      })),
    })
  }
  // 已停用的插件不出现在 Agent 可调用的列表里（OCV5-383）。
  const enabledConnections = connections.filter((c) => isPluginAvailable(String(c.provider)) && !disabled.has(String(c.provider)))
  if (!pluginSurface) {
    sendEnvelope(res, { connections: enabledConnections })
    return
  }
  const runtimePlugins: RuntimePluginTargetEntry[] = (pluginFacade ? await pluginFacade.list(userId) : []).filter(
    (p) => isPluginAvailable(p.provider) && !disabled.has(p.provider),
  )
  sendEnvelope(res, {
    plugins: [
      ...enabledConnections.map((connection) => ({
        ...connection,
        pluginType: 'declarative-http' as const,
      })),
      ...runtimePlugins,
    ],
  })
}

// ─── catalog(agent 发现/搜索可装连接器;只读,不含凭据) ─────────────────────

/**
 * agent 目录发现:列出**可绑**连接器(≠已绑 list)。供 AI 感知"有哪些应用可用"、按关键词
 * 搜索、并引导用户去管理界面绑定(凭据永不进容器 → agent 不能代绑)。与前端 REST catalog
 * 共用 listDeclarativeCatalog 单一权威。
 */
async function handleCatalog(
  res: ServerResponse,
  userId: number,
  pool: Pool,
  query?: string,
  pluginSurface = false,
  pluginFacade?: Pick<PluginRuntimeFacade, 'catalog'>,
  disabled: ReadonlySet<string> = EMPTY_SET,
): Promise<void> {
  const connectors = (await listDeclarativeCatalog(pool, userId, query ? { query } : {})).filter(
    (c) => !disabled.has(c.slug),
  )
  const declarative = connectors.map((c) => ({
    slug: c.slug,
    label: c.label,
    description: c.description,
    authMode: c.authMode,
    requiredBindSources: c.requiredBindSources,
    actions: c.actions.map((a) => ({ id: a.id, readOnly: a.effect === 'read' })),
  }))
  if (!pluginSurface) {
    sendEnvelope(res, { connectors: declarative })
    return
  }
  const runtimePlugins: RuntimePluginCatalogEntry[] = pluginFacade
    ? await pluginFacade.catalog(userId, query)
    : []
  sendEnvelope(res, {
    plugins: [
      ...declarative.map((plugin) => ({
        ...plugin,
        pluginType: 'declarative-http' as const,
        accountMode: 'required' as const,
      })),
      ...runtimePlugins.filter((p) => isPluginAvailable(p.slug) && !disabled.has(p.slug)),
    ],
  })
}

// ─── describe ────────────────────────────────────────────────────────────

const ACTION_SUMMARY_MAX = reg('commercial.connectors_rpc.action_summary_max', 80, 'chars', 'Truncate single-line declarative action description in list output', 'L1_protocol', 'truncate_with_ref')

/**
 * list 里每个声明式动作只给说明的第一行(动作多时不把整份说明塞进上下文)。说明是插件作者写的:
 * 控制/格式字符一律换成空格,保证它只占一行、不能伪造别的输出行;连接上另带 descriptionsByAuthor
 * 让 CLI 标明来源。
 */
function actionSummary(description: string | undefined): string {
  const line =
    description
      ?.split('\n')
      .map((part) =>
        part
          .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim(),
      )
      .find(Boolean) ?? ''
  return line.length > ACTION_SUMMARY_MAX ? `${line.slice(0, ACTION_SUMMARY_MAX - 1)}…` : line
}

interface DescribeBody {
  connectionId: string
  action: string
}

function parseDescribeBody(raw: unknown): DescribeBody {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    throw new ConnectorError('BAD_REQUEST', 'describe body must be an object')
  const b = raw as Record<string, unknown>
  if (
    typeof b.connectionId !== 'string' ||
    b.connectionId.length === 0 ||
    b.connectionId.length > 32
  )
    throw new ConnectorError('BAD_REQUEST', 'connectionId required')
  if (typeof b.action !== 'string' || !/^[a-z0-9_]{1,64}$/.test(b.action))
    throw new ConnectorError('BAD_REQUEST', 'action invalid')
  return { connectionId: b.connectionId, action: b.action }
}

/**
 * 只读:返回动作说明与参数结构,不发上游请求。声明式连接取 pin 的已签名 contract(与 call 同一
 * 套 entitlement / pin 校验,失效即 RELINK_REQUIRED);v1 / github 取平台内置注册表。
 */
async function handleDescribe(
  res: ServerResponse,
  userId: number,
  pool: Pool,
  deps: ConnectorsRpcDeps,
  body: DescribeBody,
  pluginSurface = false,
): Promise<void> {
  if (pluginSurface && deps.pluginFacade?.describe &&
      await deps.pluginFacade.classifyTarget(userId, body.connectionId) !== null) {
    try {
      sendEnvelope(res, await deps.pluginFacade.describe({ userId, targetId: body.connectionId, actionId: body.action }))
    } catch (error) {
      mapPluginRpcError(error, deps.log ?? (() => {}))
    }
    return
  }
  if (body.connectionId === GITHUB_VIRTUAL_CONNECTION_ID) {
    await assertPluginEnabled(deps, userId, 'github')
    const decl = requireAction('github', body.action)
    sendEnvelope(res, {
      kind: 'describe',
      provider: 'github',
      action: decl.id,
      readOnly: decl.readOnly,
      description: decl.description,
      params: decl.params,
    })
    return
  }
  if (!/^\d{1,19}$/.test(body.connectionId))
    throw new ConnectorError('CONNECTION_NOT_FOUND', 'malformed connection id')
  const declRow = await getDeclarativeConnection(body.connectionId, userId, pool)
  if (declRow) {
    await assertPluginEnabled(deps, userId, declRow.provider)
    const { contract, actionDescriptions } = await loadContractForConnection(declRow, pool)
    const action = contract.actions.find((a) => a.id === body.action)
    if (action === undefined)
      throw new ConnectorError('ACTION_UNKNOWN', `unknown action ${body.action}`)
    sendEnvelope(res, {
      kind: 'describe',
      provider: declRow.provider,
      action: action.id,
      readOnly: action.effect === 'read',
      description: actionDescriptions[action.id] ?? '',
      params: action.params,
    })
    return
  }
  const row = await getActiveConnection(body.connectionId, userId, pool)
  if (!row) throw new ConnectorError('CONNECTION_NOT_FOUND', 'connection not found')
  await assertPluginEnabled(deps, userId, row.provider)
  const decl = requireAction(row.provider, body.action)
  sendEnvelope(res, {
    kind: 'describe',
    provider: row.provider,
    action: decl.id,
    readOnly: decl.readOnly,
    description: decl.description,
    params: decl.params,
  })
}

// ─── call ────────────────────────────────────────────────────────────────

interface CallBody {
  connectionId: string
  /** confirm 执行路径不需要(权威=账本行,P0#2 Codex R3);read/propose 必需。 */
  action?: string
  params?: Record<string, unknown>
  confirmId?: string
}

/** confirm 执行路径的兜底:确实需要 action 名的路径(read/propose/github)才调此收窄。 */
function requireBodyAction(action: string | undefined): string {
  if (action === undefined) throw new ConnectorError('BAD_REQUEST', 'action required')
  return action
}

function parseCallBody(raw: unknown): CallBody {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConnectorError('BAD_REQUEST', 'call body must be an object')
  }
  const b = raw as Record<string, unknown>
  if (
    typeof b.connectionId !== 'string' ||
    b.connectionId.length === 0 ||
    b.connectionId.length > 32
  ) {
    throw new ConnectorError('BAD_REQUEST', 'connectionId required')
  }
  // P0#2(Codex R3):带 confirmId 的执行路径**彻底不依赖 body.action**(权威=账本行),
  // 故 action 此时可选、漏传/改名不阻断 replay;仅 read/propose(无 confirmId)必须带合法 action。
  // 若提供了 action 则始终校验格式(防脏输入),但不作为授权依据。
  if (b.action !== undefined) {
    if (typeof b.action !== 'string' || !/^[a-z0-9_]{1,64}$/.test(b.action)) {
      throw new ConnectorError('BAD_REQUEST', 'action invalid')
    }
  } else if (b.confirmId === undefined) {
    throw new ConnectorError('BAD_REQUEST', 'action required')
  }
  if (
    b.params !== undefined &&
    (b.params === null || typeof b.params !== 'object' || Array.isArray(b.params))
  ) {
    throw new ConnectorError('BAD_REQUEST', 'params must be an object')
  }
  if (
    b.confirmId !== undefined &&
    (typeof b.confirmId !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(b.confirmId))
  ) {
    throw new ConnectorError('BAD_REQUEST', 'confirmId must be a UUID')
  }
  return {
    connectionId: b.connectionId,
    action: b.action as string | undefined,
    params: b.params as Record<string, unknown> | undefined,
    confirmId: b.confirmId as string | undefined,
  }
}

/**
 * 声明式连接的 RPC 执行分支(agent 经 oc-connect 调)。与 v1 同一 CALL 信封:
 *   - confirmId → executeDeclarativeWrite(ok→result / in_progress / replay);
 *   - 无 confirmId + read action → executeDeclarativeAction → result(过限流);
 *   - 无 confirmId + write/send action → proposeDeclarativeWrite → confirmation_required。
 * 执行/pin/凭据全部由引擎收口(权威=pin 的 contract);此处只做限流 + 信封映射。
 */
async function handleDeclarativeCall(
  res: ServerResponse,
  who: { userId: number; containerId: number },
  body: CallBody,
  rt: { deps: ConnectorsRpcDeps; limiter: PerContainerLimiter; now: () => number; log: RpcLog },
  pool: Pool,
  declRow: DeclarativeConnectionRow,
): Promise<void> {
  const engineDeps: EngineHttpDeps = {
    resolver: rt.deps.resolver,
    fetchImpl: rt.deps.fetchImpl,
  }

  if (body.confirmId) {
    const confirmId = body.confirmId
    const ledgerRow = await getLedgerRow(confirmId, who.userId, pool)
    if (ledgerRow && ledgerRow.connection_id === declRow.id) {
      const policyCheck = await evaluateConnectorWritePolicy({
        provider: ledgerRow.provider,
        action: ledgerRow.action,
        connectionId: declRow.id,
        userId: who.userId,
        evaluator: rt.deps.actionPolicyEvaluator,
        policyPath: rt.deps.actionPolicyPath,
      })
      if (policyCheck.denied) {
        throw new ConnectorError('OUTBOUND_BLOCKED', policyCheck.evaluation.reason)
      }
      if (policyCheck.blockPreapproval && ledgerRow.approval_source === 'account_preapproval') {
        throw new ConnectorError(
          'CONFIRMATION_NOT_APPROVED',
          'Action policy requires explicit human approval instead of account preapproval',
        )
      }
    }
    const r = await withConnectionSlot(`c:${declRow.id}`, () =>
      executeDeclarativeWrite(
        {
          connectionId: declRow.id,
          userId: who.userId,
          confirmId,
          deps: engineDeps,
          beforeDispatch: async (effect) => {
            if (effect === 'send')
              await checkRedisWindow(rt.deps.redis, 'send', who.userId, rt.now(), rt.log)
          },
        },
        pool,
      ),
    )
    if (r.kind === 'in_progress') {
      sendEnvelope(res, { kind: 'in_progress', id: body.confirmId })
      return
    }
    if (r.kind === 'replay') {
      sendReplay(res, {
        status: r.status,
        errorCode: r.errorCode,
        resultDigest: r.resultDigest,
      })
      return
    }
    sendEnvelope(res, { kind: 'result', result: r.result })
    return
  }

  const actionId = requireBodyAction(body.action)
  const { contract } = await loadContractForConnection(declRow, pool)
  const action = contract.actions.find((a) => a.id === actionId)
  if (action === undefined) throw new ConnectorError('ACTION_UNKNOWN', `unknown action ${actionId}`)

  if (action.effect === 'read') {
    if (!rt.limiter.check(who.containerId, rt.now()))
      throw new ConnectorError('RATE_LIMITED', 'per-container window exceeded')
    await checkRedisWindow(rt.deps.redis, 'read', who.userId, rt.now(), rt.log)
    const result = await withConnectionSlot(`c:${declRow.id}`, () =>
      executeDeclarativeAction(
        {
          connectionId: declRow.id,
          userId: who.userId,
          actionId,
          params: body.params ?? {},
          deps: engineDeps,
        },
        pool,
      ),
    )
    sendEnvelope(res, { kind: 'result', result })
    return
  }

  // write/send → 走动作权限策略 + 确认门(propose)。
  const writePolicy = await evaluateConnectorWritePolicy({
    provider: declRow.provider,
    action: actionId,
    connectionId: declRow.id,
    userId: who.userId,
    params: body.params,
    evaluator: rt.deps.actionPolicyEvaluator,
    policyPath: rt.deps.actionPolicyPath,
  })
  if (writePolicy.denied) {
    throw new ConnectorError('OUTBOUND_BLOCKED', writePolicy.evaluation.reason)
  }
  await checkRedisWindow(rt.deps.redis, 'propose', who.userId, rt.now(), rt.log)
  const prop = await proposeDeclarativeWrite(
    { connectionId: declRow.id, userId: who.userId, actionId, params: body.params ?? {} },
    pool,
  )
  sendEnvelope(res, {
    kind: 'confirmation_required',
    id: prop.confirmId,
    provider: declRow.provider,
    action: actionId,
    summary: prop.summary,
    expiresAt: prop.expiresAt.toISOString(),
  })
}

function mapPluginRpcError(error: unknown, log: RpcLog): never {
  if (error instanceof ConnectorError) throw error
  const code = (error as { code?: unknown })?.code
  const original = error instanceof Error ? error.message : String(error)
  if (code === 'LEASE_BUSY' || code === 'RUNTIME_BUSY')
    throw new ConnectorError('RATE_LIMITED', 'Plugin account is busy')
  if (code === 'TARGET_NOT_FOUND' || code === 'ACCOUNT_NOT_FOUND')
    throw new ConnectorError('CONNECTION_NOT_FOUND', 'Plugin target not found')
  if (
    code === 'TARGET_STALE' ||
    code === 'RELINK_REQUIRED' ||
    code === 'ACCOUNT_STALE' ||
    code === 'NOT_INSTALLED' ||
    code === 'EXEC_REVOKED' ||
    code === 'POLICY_STALE'
  )
    throw new ConnectorError('RELINK_REQUIRED', 'Plugin target is no longer executable')
  if (code === 'BAD_REQUEST' || code === 'INVALID_PARAMS' || code === 'INVALID_INPUT' || code === 'ACTION_NOT_FOUND')
    throw new ConnectorError('BAD_REQUEST', 'Plugin call is invalid')
  if (code === 'WRITE_DISABLED')
    throw new ConnectorError('WRITE_DISABLED', 'Plugin writes are disabled')
  if (code === 'PLUGIN_DISABLED')
    throw new ConnectorError('PLUGIN_DISABLED', 'Plugin is disabled by the user')
  if (code === 'WRITE_REQUIRES_CONFIRMATION')
    throw new ConnectorError('BAD_REQUEST', 'Plugin write confirmation is required')
  if (typeof code === 'string' && isPluginPassthroughErrorCode(code)) {
    log('warn', 'plugin_runtime_error', { code, err: original })
    throw new ConnectorError(code, resolvePluginErrorGuidance({ code }).message)
  }
  log('warn', 'plugin_runtime_unmapped', {
    code: typeof code === 'string' ? code : 'INTERNAL',
    err: original,
  })
  throw new ConnectorError(
    'CONNECTION_ERROR',
    resolvePluginErrorGuidance({ code: 'CONNECTION_ERROR' }).message,
  )
}

async function handleCall(
  req: IncomingMessage,
  res: ServerResponse,
  who: { userId: number; containerId: number },
  pool: Pool,
  rt: {
    deps: ConnectorsRpcDeps
    limiter: PerContainerLimiter
    now: () => number
    log: RpcLog
    pluginSurface: boolean
  },
): Promise<void> {
  const body = parseCallBody(await readBoundedJsonBody(req, MAX_CALL_BODY_BYTES))
  const execDeps = {
    pool,
    redis: rt.deps.redis ?? null,
    resolver: rt.deps.resolver,
    fetchImpl: rt.deps.fetchImpl,
  }

  // Canonical Plugin surface: non-declarative targets are dispatched by the runtime facade.
  // Declarative/v1 targets fall through byte-for-byte to the historical connector path below.
  if (rt.pluginSurface && rt.deps.pluginFacade) {
    const pluginType = await rt.deps.pluginFacade.classifyTarget(who.userId, body.connectionId)
    if (pluginType !== null) {
      const facade = rt.deps.pluginFacade
      // 只在出错/回放时查(正常结果不需要);查不到 = 中性文案。
      const targetProvider = async (): Promise<string | null> =>
        (await facade.targetProvider?.(who.userId, body.connectionId).catch(() => null)) ?? null
      try {
        if (body.confirmId) {
          const ledgerRow =
            typeof (pool as { query?: unknown })?.query === 'function'
              ? await getLedgerRow(body.confirmId, who.userId, pool)
              : null
          if (ledgerRow && ledgerRow.connection_id === body.connectionId) {
            const confirmPolicy = await evaluateConnectorWritePolicy({
              provider: ledgerRow.provider,
              action: ledgerRow.action,
              connectionId: body.connectionId,
              userId: who.userId,
              evaluator: rt.deps.actionPolicyEvaluator,
              policyPath: rt.deps.actionPolicyPath,
            })
            if (confirmPolicy.denied) {
              throw new ConnectorError('OUTBOUND_BLOCKED', confirmPolicy.evaluation.reason)
            }
            if (
              confirmPolicy.blockPreapproval &&
              ledgerRow.approval_source === 'account_preapproval'
            ) {
              throw new ConnectorError(
                'CONFIRMATION_NOT_APPROVED',
                'Action policy requires explicit human approval instead of account preapproval',
              )
            }
          }
          const executed = await rt.deps.pluginFacade.executeConfirmedWrite({
            userId: who.userId,
            targetId: body.connectionId,
            confirmId: body.confirmId,
          })
          if (executed.kind === 'in_progress') {
            sendEnvelope(res, { kind: 'in_progress', id: body.confirmId })
            return
          }
          if (executed.kind === 'replay') {
            sendReplay(res, {
              status: executed.status,
              errorCode: executed.errorCode,
              resultDigest: executed.resultDigest,
              provider: executed.errorCode ? await targetProvider() : null,
            })
            return
          }
          sendEnvelope(res, { kind: 'result', result: executed.result, pluginType })
          return
        }

        const actionId = requireBodyAction(body.action)
        const effect = await rt.deps.pluginFacade.actionEffect({
          userId: who.userId,
          targetId: body.connectionId,
          actionId,
        })
        if (effect === 'read') {
          if (!rt.limiter.check(who.containerId, rt.now()))
            throw new ConnectorError('RATE_LIMITED', 'per-container window exceeded')
          await checkRedisWindow(rt.deps.redis, 'read', who.userId, rt.now(), rt.log)
          const result = await rt.deps.pluginFacade.call({
            userId: who.userId,
            targetId: body.connectionId,
            actionId,
            params: body.params ?? {},
          })
          sendEnvelope(res, { kind: 'result', result, pluginType })
          return
        }

        const pluginProvider = (await targetProvider()) ?? pluginType
        const pluginPolicy = await evaluateConnectorWritePolicy({
          provider: pluginProvider,
          action: actionId,
          connectionId: body.connectionId,
          userId: who.userId,
          params: body.params,
          evaluator: rt.deps.actionPolicyEvaluator,
          policyPath: rt.deps.actionPolicyPath,
        })
        if (pluginPolicy.denied) {
          throw new ConnectorError('OUTBOUND_BLOCKED', pluginPolicy.evaluation.reason)
        }
        await checkRedisWindow(rt.deps.redis, 'propose', who.userId, rt.now(), rt.log)
        const proposed = await rt.deps.pluginFacade.proposeWrite({
          userId: who.userId,
          targetId: body.connectionId,
          actionId,
          params: body.params ?? {},
          // B3: determine effective approval source BEFORE writing connector_write_ledger
          // so policy-gated writes persist as status='pending' (never 'approved').
          ...(pluginPolicy.blockPreapproval ? { forceInteractiveConfirmation: true } : {}),
        })
        if (proposed.approvalMode === 'account_preapproval' && !pluginPolicy.blockPreapproval) {
          const executed = await rt.deps.pluginFacade.executeConfirmedWrite({
            userId: who.userId,
            targetId: body.connectionId,
            confirmId: proposed.confirmId,
          })
          if (executed.kind === 'in_progress') {
            sendEnvelope(res, { kind: 'in_progress', id: proposed.confirmId })
            return
          }
          if (executed.kind === 'replay') {
            sendReplay(res, {
              status: executed.status,
              errorCode: executed.errorCode,
              resultDigest: executed.resultDigest,
              provider: executed.errorCode ? await targetProvider() : null,
            })
            return
          }
          sendEnvelope(res, { kind: 'result', result: executed.result, pluginType })
          return
        }
        sendEnvelope(res, {
          kind: 'confirmation_required',
          id: proposed.confirmId,
          provider: proposed.provider,
          action: actionId,
          summary: proposed.summary,
          expiresAt: proposed.expiresAt.toISOString(),
        })
        return
      } catch (error) {
        if (error instanceof ConnectorError) throw error
        const code = (error as { code?: unknown })?.code
        const original = error instanceof Error ? error.message : String(error)
        const provider = await targetProvider()
        if (code === 'LEASE_BUSY' || code === 'RUNTIME_BUSY')
          throw new ConnectorError('RATE_LIMITED', 'Plugin account is busy')
        if (code === 'TARGET_NOT_FOUND' || code === 'ACCOUNT_NOT_FOUND')
          throw new ConnectorError('CONNECTION_NOT_FOUND', 'Plugin target not found')
        if (
          code === 'TARGET_STALE' ||
          code === 'RELINK_REQUIRED' ||
          code === 'ACCOUNT_STALE' ||
          code === 'NOT_INSTALLED' ||
          code === 'EXEC_REVOKED' ||
          code === 'POLICY_STALE'
        )
          throw new PluginRpcError(
            'RELINK_REQUIRED',
            'Plugin target is no longer executable',
            provider,
          )
        if (
          code === 'BAD_REQUEST' ||
          code === 'INVALID_PARAMS' ||
          code === 'INVALID_INPUT' ||
          code === 'ACTION_NOT_FOUND'
        )
          throw new ConnectorError('BAD_REQUEST', 'Plugin call is invalid')
        if (code === 'WRITE_DISABLED')
          throw new PluginRpcError('WRITE_DISABLED', 'Plugin writes are disabled', provider)
        if (code === 'PLUGIN_DISABLED')
          throw new ConnectorError('PLUGIN_DISABLED', 'Plugin is disabled by the user')
        if (code === 'WRITE_REQUIRES_CONFIRMATION')
          throw new ConnectorError('BAD_REQUEST', 'Plugin write confirmation is required')
        if (typeof code === 'string' && isPluginPassthroughErrorCode(code)) {
          rt.log('warn', 'plugin_runtime_error', { code, err: original })
          throw new PluginRpcError(
            code,
            resolvePluginErrorGuidance({ code, provider }).message,
            provider,
          )
        }
        rt.log('warn', 'plugin_runtime_unmapped', {
          code: typeof code === 'string' ? code : 'INTERNAL',
          err: original,
        })
        // CONNECTION_ERROR 保持历史的通用文案(不按 provider 细分),以免改变现有插件的回包。
        throw new ConnectorError(
          'CONNECTION_ERROR',
          resolvePluginErrorGuidance({ code: 'CONNECTION_ERROR' }).message,
        )
      }
    }
  }

  // ── github 虚拟连接(只读) ──
  if (body.connectionId === GITHUB_VIRTUAL_CONNECTION_ID) {
    await assertPluginEnabled(rt.deps, who.userId, 'github')
    const decl = requireAction('github', requireBodyAction(body.action))
    if (!decl.readOnly) throw new ConnectorError('ACTION_UNKNOWN', 'github adapter is read-only')
    if (!rt.limiter.check(who.containerId, rt.now())) {
      throw new ConnectorError('RATE_LIMITED', 'per-container window exceeded')
    }
    await checkRedisWindow(rt.deps.redis, 'read', who.userId, rt.now(), rt.log)
    const params = validateActionParams(decl.params, body.params)
    const result = await withConnectionSlot(`gh:${who.userId}`, () =>
      executeGithubAction({ userId: who.userId, action: decl, params, deps: execDeps }),
    )
    sendEnvelope(res, { kind: 'result', result })
    return
  }

  // ── DB 连接 ──
  if (!/^\d{1,19}$/.test(body.connectionId)) {
    throw new ConnectorError('CONNECTION_NOT_FOUND', 'malformed connection id')
  }
  // 声明式连接(connector_version_id 非空)优先路由到声明式引擎(与 v1 provider 同一张表,
  // 靠 pin 列区分;声明式 slug 可能与 v1 provider 名撞,但本查询只命中 connector_version_id 非空行)。
  const declRow = await getDeclarativeConnection(body.connectionId, who.userId, pool)
  if (declRow) {
    await assertPluginEnabled(rt.deps, who.userId, declRow.provider)
    await assertNotRevoking(rt.deps.redis, declRow.id)
    await handleDeclarativeCall(res, who, body, rt, pool, declRow)
    return
  }
  const row = await getActiveConnection(body.connectionId, who.userId, pool)
  if (!row) {
    // 区分 error 态(引导重绑)与不存在
    const any = await getConnectionAnyStatus(body.connectionId, who.userId, pool)
    if (any && any.status === 'error') {
      throw new ConnectorError(
        any.last_error_code === 'RELINK_REQUIRED' ? 'RELINK_REQUIRED' : 'CONNECTION_ERROR',
        'connection in error state',
      )
    }
    throw new ConnectorError('CONNECTION_NOT_FOUND', 'no such connection')
  }
  // 停用检查在 beginExecute 之前：已停用插件的待确认写入不会被执行（账本行留到过期）。
  await assertPluginEnabled(rt.deps, who.userId, row.provider)
  await assertNotRevoking(rt.deps.redis, row.id)

  // ── 写操作,带 confirmId:执行 ──
  // P0#2(Codex R2):执行权威源**只有账本行**。彻底不读 body.action —— confirmId 已在
  // beginExecute 里按 (id,userId,connectionId) 锁定权威行,handler/参数 schema 全部由账本行
  // provider/action 派生。这样模型无法用 confirmId 换执行另一 action,replay 也不因 registry
  // 改名/漏传 action 被阻断。
  if (body.confirmId) {
    const begun = await beginExecute(
      {
        id: body.confirmId,
        userId: who.userId,
        connectionId: row.id,
        expectedProvider: row.provider,
      },
      pool,
    )
    if (begun.kind === 'in_progress') {
      sendEnvelope(res, { kind: 'in_progress', id: body.confirmId })
      return
    }
    if (begun.kind === 'replay') {
      sendReplay(res, {
        status: begun.status,
        errorCode: begun.errorCode,
        resultDigest: begun.resultDigest,
      })
      return
    }

    // executing:按**账本行** provider/action 解析 handler + 按账本 action schema 重校验
    // 解密参数。**确定性失败(registry 改名/schema 不兼容/账本参数损坏)必须就地 finalize
    // 为 failed** —— 此刻尚未 dispatch,若让错误逸出会把账本卡在 executing、被 sweeper 误判
    // unknown(Codex R2 回归修复:解析/校验放在 try 内,不再逸出)。
    let ledgerDecl: ReturnType<typeof requireAction>
    let ledgerParams: ReturnType<typeof validateActionParams>
    try {
      ledgerDecl = requireAction(begun.row.provider, begun.row.action)
      ledgerParams = validateActionParams(ledgerDecl.params, begun.params)
      const execPolicy = await evaluateConnectorWritePolicy({
        provider: begun.row.provider,
        action: begun.row.action,
        connectionId: row.id,
        userId: who.userId,
        params: ledgerParams,
        evaluator: rt.deps.actionPolicyEvaluator,
        policyPath: rt.deps.actionPolicyPath,
      })
      if (execPolicy.denied) {
        throw new ConnectorError('OUTBOUND_BLOCKED', execPolicy.evaluation.reason)
      }
      if (execPolicy.blockPreapproval && begun.row.approval_source === 'account_preapproval') {
        throw new ConnectorError(
          'CONFIRMATION_NOT_APPROVED',
          'Action policy requires explicit human approval instead of account preapproval',
        )
      }
    } catch (err) {
      const ce = toConnectorError(err)
      await finalizeExecute(
        { id: body.confirmId, status: 'failed', errorCode: ce.code },
        pool,
      ).catch(() => {})
      throw ce
    }

    try {
      // P1#5:send 类日上限在实发 dispatch 前原子扣减(按**账本 action** 的 sendClass)。
      if (ledgerDecl.sendClass) {
        await checkRedisWindow(rt.deps.redis, 'send', who.userId, rt.now(), rt.log)
      }
      const result = await withConnectionSlot(`c:${row.id}`, () =>
        executeConnectionAction({
          connectionId: row.id,
          userId: who.userId,
          action: ledgerDecl,
          params: ledgerParams, // 账本参数(hash 已复核 + 按账本 action schema 重校验)
          expectedRevision: begun.row.connection_revision,
          idempotencyKey: begun.row.idempotency_key,
          deps: execDeps,
        }),
      )
      const digest = canonicalDigestHex(result)
      await finalizeExecute({ id: body.confirmId, status: 'succeeded', resultDigest: digest }, pool)
      await touchConnectionVerified(row.id, pool).catch(() => {})
      sendEnvelope(res, { kind: 'result', result })
    } catch (err) {
      const ce = toConnectorError(err)
      // P1#4:已送达不确定(post-dispatch 断连/超时/5xx)→ unknown 不盲重试;
      // 确定未送达(校验错/4xx/门限拒绝/pre-dispatch 连接失败)→ failed。
      await finalizeExecute(
        { id: body.confirmId, status: writeFinalizeStatus(err), errorCode: ce.code },
        pool,
      ).catch(() => {})
      throw ce
    }
    return
  }

  // ── 读 / 写-propose:需按 registry 校验请求体 action(此路径无 confirmId,action 必在) ──
  const decl = requireAction(row.provider, requireBodyAction(body.action))

  // ── 读操作:直接执行(不过确认门,§3) ──
  if (decl.readOnly) {
    if (!rt.limiter.check(who.containerId, rt.now())) {
      throw new ConnectorError('RATE_LIMITED', 'per-container window exceeded')
    }
    await checkRedisWindow(rt.deps.redis, 'read', who.userId, rt.now(), rt.log)
    const params = validateActionParams(decl.params, body.params)
    const result = await withConnectionSlot(`c:${row.id}`, () =>
      executeConnectionAction({
        connectionId: row.id,
        userId: who.userId,
        action: decl,
        params,
        expectedRevision: null,
        deps: execDeps,
      }),
    )
    await touchConnectionVerified(row.id, pool).catch(() => {})
    sendEnvelope(res, { kind: 'result', result })
    return
  }

  // ── 写操作,无 confirmId:动作权限策略 + propose → 确认卡 ──
  // P1#5:propose 只计 10/min 频率闸;send 类日上限**移到 execute 前**原子扣减,
  // 避免被拒/过期的 proposal 耗额度、以及跨 UTC 日预造 proposal 绕过日上限。
  const v1WritePolicy = await evaluateConnectorWritePolicy({
    provider: row.provider,
    action: decl.id,
    connectionId: row.id,
    userId: who.userId,
    params: body.params,
    evaluator: rt.deps.actionPolicyEvaluator,
    policyPath: rt.deps.actionPolicyPath,
  })
  if (v1WritePolicy.denied) {
    throw new ConnectorError('OUTBOUND_BLOCKED', v1WritePolicy.evaluation.reason)
  }
  await checkRedisWindow(rt.deps.redis, 'propose', who.userId, rt.now(), rt.log)
  const params = validateActionParams(decl.params, body.params)
  const proposed = await proposeWrite(
    {
      userId: who.userId,
      connectionId: row.id,
      connectionRevision: row.revision,
      provider: row.provider,
      action: decl.id,
      params,
      summary: buildWriteSummary(row.provider, decl.id, params, accountHintOf(row.meta)),
    },
    pool,
  )
  sendEnvelope(res, {
    kind: 'confirmation_required',
    id: proposed.id,
    provider: row.provider,
    action: decl.id,
    summary: proposed.summary,
    expiresAt: proposed.expiresAt.toISOString(),
  })
}
