/**
 * T-33 — Claude OAuth Token 刷新。
 *
 * 规约(见 01-SPEC F-6.7,02-ARCH §2.7):
 *   - `shouldRefresh(expiresAt, now, skewMs)` — 纯函数:token 是否即将过期
 *   - `refreshAccountToken(accountId, deps)`:
 *       1. 读 refresh_token(解密明文 Buffer,用完清零)
 *       2. 调 OAuth refresh endpoint(form-urlencoded grant_type=refresh_token)
 *       3. 2xx + 返回含 access_token → 重新加密写回 DB,返回新 token Buffer
 *       4. 失败 → throw RefreshError(code 不同),账号是否禁用看错误类型
 *
 * 失败都通过 `RefreshError` 抛,调用方据 `code` 分类。
 * **禁用策略**(Codex review 1bacae8 收紧 → 2026-05-09 round 2 BLOCKER#1 再细化):
 *   - `account_not_found` — 读账号返 null(也许被并发删了),不禁(无可禁)
 *   - `no_refresh_token` — DB 里没 refresh_token,**禁用**(永久无法自救)
 *   - `network_transient` — 底层网络异常(fetch throw / DNS / TLS / 代理不通)
 *     **或** 上游响应 5xx / 408 / 425 / 429 → **不禁用**;
 *     按账号 egress_proxy 后,代理一抖等于全池烧光,代价过大;
 *     5xx 同理 — Cloudflare / 上游 OAuth gateway 抖一次不该把整池烧掉。
 *     上层 scheduler.release 按 `kind:"transient_network"` 处理(H9):
 *     dec inflight slot 但**不扣健康分**。
 *     transient 列表见 `isTransientHttpStatus()`。
 *   - `http_error` — 上游返非 transient 4xx(400/401/403/404 等明确拒绝)→
 *     **禁用**(token 已 invalid_grant / refresh_token revoked / client 被吊销)
 *   - `bad_response` — 2xx 但 JSON 解析失败 / 缺 access_token,**禁用**
 *   - `persist_error` — 远端 refresh 成功了,但本地 updateAccount 抛了;
 *     为避免"本地仍是旧 token 但账号还 active"的失控场面,**一律禁用**并抛
 *
 * 安全规约:
 *   - 明文 refresh_token 仅短暂生存在 JS 字符串内(为 form-urlencode),encode 后立即失去引用
 *   - 调用方收到的 token Buffer **必须 `.fill(0)`**(同 getTokenForUse 规约)
 *   - 错误消息不回显 refresh_token / 密文
 */

import { cliVersionForOAuth } from '../configRegistry/claudeRuntime.js'
import type { Pool, PoolClient } from 'pg'

import { EVENTS } from '../admin/alertEvents.js'
import { safeEnqueueAlert } from '../admin/alertOutbox.js'
import { loadKmsKey } from '../crypto/keys.js'
import { getPool } from '../db/index.js'
import { AccountHealthTracker, InMemoryHealthRedis } from './health.js'
import { recordRefreshEvent } from './refreshEvents.js'
import {
  type AccountPlan,
  getCodexTokenSnapshotInTx,
  getTokenForUse,
  updateAccount,
  updateCodexTokenSnapshotInTx,
} from './store.js'
import { CodexEgressError, resolveCodexAccountEgressDispatcher } from './codexEgress.js'

/**
 * Fire-and-forget refresh-event 落库。失败仅 console.warn,不打断主流程。
 *
 * 安全规约(M6/P1-9):errMsg 必须是受控固定字符串字面量,
 * 严禁传入 raw err.message / response body — 可能含 proxy 凭据 / token 片段。
 * 调用点全部用 RefreshErrorCode 枚举手写字面量 errMsg。
 */
function safeRecordRefreshEvent(
  accountId: bigint | string,
  ok: boolean,
  errCode?: RefreshErrorCode,
  errMsg?: string,
): void {
  const p = ok
    ? recordRefreshEvent({ accountId, ok: true })
    : recordRefreshEvent({
        accountId,
        ok: false,
        errCode: errCode!,
        errMsg: errMsg!,
      })
  p.catch((err) => {
    // 历史落库失败不该影响主路径。仅 warn,不抛。
    // eslint-disable-next-line no-console
    console.warn(`[refresh] failed to record refresh event for account ${String(accountId)}:`, err)
  })
}

/** token 过期时间与当前时间差小于此值 → 应 refresh。5 分钟。 */
export const DEFAULT_REFRESH_SKEW_MS = 5 * 60 * 1000

/** 默认 OAuth refresh endpoint。生产部署可通过 deps.endpoint 覆盖。
 *  与 Claude Code prod TOKEN_URL 对齐(constants/oauth.ts)。 */
export const DEFAULT_OAUTH_ENDPOINT = 'https://platform.claude.com/v1/oauth/token'

/** Claude Code 公共 OAuth client_id(constants/oauth.ts PROD_OAUTH_CONFIG.CLIENT_ID)。
 *  这个 client_id 是 Anthropic 给 Claude Code CLI 的固定 ID,所有 OAuth refresh 都得带。 */
export const DEFAULT_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'

/** Codex (auth.openai.com) refresh endpoint。 */
export const DEFAULT_CODEX_OAUTH_ENDPOINT = 'https://auth.openai.com/oauth/token'

/** Codex CLI 的 OAuth client_id(personal-version OAUTH_PROVIDERS 同步)。 */
export const DEFAULT_CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'

/** Codex CLI 风格 User-Agent（与 http/codexUpstreamHeaders.ts 的 CODEX_EXTERNAL_DEFAULT_USER_AGENT 对齐，
 *  避免 account-pool -> http 跨层导入，并与 pinned OC_CODEX_VERSION=0.180.0 保持一致）。 */
export const CODEX_REFRESH_USER_AGENT = 'codex_cli_rs/0.180.0 (Linux; x86_64)'

/** Claude Code CLI 风格 User-Agent。Node fetch 默认 `undici/...` 是非 CC 指纹。
 *  与 gateway/server.ts 的 CLAUDE_OAUTH_USER_AGENT 同源同语义,共用 env 覆盖名。 */
export const CLAUDE_OAUTH_USER_AGENT = `claude-cli/${cliVersionForOAuth()} (external, cli)`

/** refresh 成功但服务器没给 expires_in/expires_at 时的保底:1 小时。 */
export const DEFAULT_FALLBACK_EXPIRES_MS = 60 * 60 * 1000

export type RefreshErrorCode =
  | 'account_not_found'
  | 'no_refresh_token'
  | 'http_error'
  | 'network_transient'
  | 'bad_response'
  | 'persist_error'

export class RefreshError extends Error {
  readonly code: RefreshErrorCode
  readonly status?: number
  constructor(
    code: RefreshErrorCode,
    message: string,
    opts?: { status?: number; cause?: unknown },
  ) {
    super(message, opts)
    this.name = 'RefreshError'
    this.code = code
    this.status = opts?.status
  }
}

/**
 * HTTP client 抽象。生产注入 `defaultHttp`(基于 fetch),测试用可控 mock。
 * 把"网络层"抽出来便于在集成测试里不真的去打 Anthropic。
 */
export interface RefreshHttpClient {
  post(
    url: string,
    headers: Record<string, string>,
    body: string,
    /**
     * 可选 undici Dispatcher(常为 ProxyAgent),按账号粒度指定出口。
     * 默认实现透传给 fetch 的 dispatcher 字段(undici 实现 / Node 18+)。
     */
    dispatcher?: unknown,
  ): Promise<{ status: number; body: string }>
}

export interface RefreshedTokens {
  token: Buffer
  refresh: Buffer | null
  expires_at: Date
  plan: AccountPlan
}

export interface RefreshDeps {
  /** HTTP 客户端(默认 fetch 实现)。 */
  http?: RefreshHttpClient
  keyFn?: () => Buffer
  now?: () => Date
  endpoint?: string
  /** OAuth 公共客户端 id。给了就写进 form。 */
  clientId?: string
  /** 判"即将过期"的 skew;仅供 `shouldRefresh` 方便 threading。 */
  skewMs?: number
  /**
   * 若给,失败时用 `health.manualDisable(id, reason)` 禁用账号;
   * 否则降级为直接 UPDATE status='disabled'(避开 health 依赖)。
   */
  health?: AccountHealthTracker
  /**
   * 出口 dispatcher(undici ProxyAgent 等)。给则刷 token 也走该代理,
   * 否则走默认出口。chat orchestrator 应该按账号 egress_proxy 构造后透传进来。
   *
   * ⚠️ A2 不变式(fail-closed):**claude refresh 当前唯一调用方是 chat 路径**
   * (upstream.ts pickUpstream,已用 resolveAccountEgressDispatcher 把"已绑但解析失败"
   * 在调 refresh **之前** fail-closed,因此传进来的 dispatcher 要么是绑定出口、要么账号
   * 真正未绑)。若将来新增**无 dispatcher**的 claude refresh 调用方(如后台主动刷新),
   * 它**必须**像 codex(refreshCodexAccountTokenInner)那样自行 fail-closed 解析出口,
   * 否则已绑账号的 token 刷新会泄漏到默认/全局出口(去匿名化)。
   */
  dispatcher?: unknown
  /** Optional PG pool override (tests inject a fake pool to avoid mutating the global pool). */
  pool?: Pick<Pool, 'connect'>
  /** Optional wait settings for the cross-process advisory lock loop. */
  lockWaitMs?: number
  lockPollMs?: number
  /**
   * v1.0.120 feat/codex-disable-rebind:`disableOnFailure` 把账号标 disabled
   * 之后,异步触发 fanout actor —— 把仍绑该账号的容器主动 rebind 到新 active
   * 账号(否则容器要等下条 user inbound 才会触发 acquire 的 lazy migrate)。
   *
   * fire-and-forget;trigger 函数内部自己 swallow 错误。
   * 未注入(单测 / 早期 boot)= 静默忽略,acquire / M1 兜底。
   *
   * 注:trigger 不区分 provider — 只在 codex 路径(`refreshCodexAccountToken`
   * 失败)被调,refresh.ts 内部已经隔离了 codex/anthropic 调用路径。
   */
  triggerCodexDisableFanout?: (accountId: bigint) => void
}

/**
 * 纯判断:token 是否应刷新。
 *
 * - `expiresAt === null` → 视为永不过期(refresh_token 流或未知期限),返 false
 * - 否则:`expiresAt - now ≤ skewMs` → true
 *
 * 调用方通常:先 pick → 再 shouldRefresh → 若 true 则先 refresh 再用。
 */
export function shouldRefresh(expiresAt: Date | null, now: Date, skewMs: number): boolean {
  if (expiresAt === null) return false
  return expiresAt.getTime() - now.getTime() <= skewMs
}

/** OAuth token 端点出站超时。刷新在推理请求分发前被同步 await(upstream.ts),
 *  上游挂起会让用户 turn 无限卡 + 占 per-uid 并发槽,必须有硬上限。30s 足够容纳
 *  正常 token 交换(实测 <2s)+ 网络抖动,又不至于把用户 turn 卡死太久。 */
export const REFRESH_FETCH_TIMEOUT_MS = 30_000

/** 基于全局 fetch 的默认实现。生产走 globalThis.fetch。 */
export const defaultHttp: RefreshHttpClient = {
  async post(url, headers, body, dispatcher) {
    const init: RequestInit & { dispatcher?: unknown } = {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
    }
    if (dispatcher) init.dispatcher = dispatcher
    const res = await fetch(url, init)
    const text = await res.text()
    return { status: res.status, body: text }
  },
}

interface OAuthRefreshJson {
  access_token?: unknown
  refresh_token?: unknown
  expires_in?: unknown
  expires_at?: unknown
  token_type?: unknown
}

/**
 * HTTP 状态码是否应视作 transient(短暂故障)而非永久拒绝。
 *
 * **设计意图**:OAuth refresh 端点上游(Anthropic / OpenAI gateway / Cloudflare)
 * 可能瞬时返 5xx 或 429 — 这是基础设施抖动,不是 token 真坏。如果一律按
 * `http_error` + `disableOnFailure` 处理,代理 / upstream 抖一次就把整池
 * 账号烧光,代价过大。
 *
 * **判定**:
 *   - 408 Request Timeout
 *   - 425 Too Early
 *   - 429 Too Many Requests
 *   - 500/502/503/504 等所有 5xx
 *   → 视作 transient,抛 `network_transient`,**不 disable**;调度器层按
 *     `kind:"transient_network"` 释放。
 *
 *   - 其它 4xx(400/401/403/404 等):服务端明确拒绝(invalid_grant /
 *     refresh_token revoked / 客户端被吊销),按 `http_error` + disable。
 *
 * 与 codex review 2026-05-09 的反馈一致(round 2 BLOCKER#1)。
 */
export function isTransientHttpStatus(status: number): boolean {
  if (status >= 500) return true
  return status === 408 || status === 425 || status === 429
}

function computeExpiresAt(parsed: OAuthRefreshJson, now: Date): Date {
  if (typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in)) {
    return new Date(now.getTime() + parsed.expires_in * 1000)
  }
  if (typeof parsed.expires_at === 'number' && Number.isFinite(parsed.expires_at)) {
    // 兼容 epoch seconds 与 ms(> 1e12 视为 ms)
    const raw = parsed.expires_at
    return new Date(raw > 1e12 ? raw : raw * 1000)
  }
  return new Date(now.getTime() + DEFAULT_FALLBACK_EXPIRES_MS)
}

async function disableOnFailure(
  deps: RefreshDeps,
  accountId: bigint | string,
  reason: string,
): Promise<void> {
  // OCV5-424:refresh 失败不再写 disabled(那需要人工救)。交共享策略进 auth 冷却
  // (5min·2^level,上限 6h),到期由 recovery actor 探测(再试 refresh),成功即回 active。
  // 函数名保留以免牵动调用点;语义是"移出可用池并自动探测"。
  safeEnqueueAlert({
    event_type: EVENTS.ACCOUNT_POOL_TOKEN_REFRESH_FAILED,
    severity: 'warning',
    title: '账号 refresh 失败,进入自动探测冷却',
    body: `账号 #${accountId} OAuth refresh 失败,已移出可用池并进入 auth 冷却,到期自动探测恢复。reason=\`${reason}\``,
    payload: { account_id: String(accountId), reason },
    // 同一 reason + 同一分钟 → 合并
    dedupe_key: `account_pool.token_refresh_failed:${reason}:${new Date().toISOString().slice(0, 16)}`,
  })
  let cooled = false
  // 未注入 tracker(早期 boot / 单测)时用一次性内存计数器:auth_invalid 不读写
  // 连续失败计数,DB 写入与注入版完全相同。
  const tracker = deps.health ?? new AccountHealthTracker({ redis: new InMemoryHealthRedis() })
  try {
    const h = await tracker.applyOutcome(accountId, { kind: 'auth_invalid', detail: reason }, { errorMsg: reason })
    cooled = h !== null && h.status === 'cooldown'
  } catch {
    /* 尽力而为,不要把 refresh 的原错误覆盖掉 */
  }

  // v1.0.120 feat/codex-disable-rebind:账号移出可用池后 fire-and-forget 触发
  // fanout actor,把仍绑该账号的 codex 容器 rebind 到其他 active 账号(fanout 以
  // status<>'active' 判定,cooldown 同样生效)。claude 账号传进来只查一下 DB 即返回。
  if (cooled && deps.triggerCodexDisableFanout !== undefined) {
    try {
      deps.triggerCodexDisableFanout(BigInt(accountId))
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[refresh] triggerCodexDisableFanout threw:', err)
    }
  }
}

/**
 * 单进程 per-account singleflight。
 *
 * **问题**:Anthropic refresh_token 轮换机制下,并发 N 个请求同时对同一账号触发
 * refresh → 先到的用旧 refresh_token 换到新 access+refresh,后到的再拿"旧 refresh_token"
 * 去换会被 Anthropic 判为 reuse → 返 4xx → `disableOnFailure` → **账号被自己烧了**。
 *
 * 本 Map 保证同一时刻同一 accountId 只有一个 in-flight refresh 协程,其他 waiter
 * 都 await 同一个 Promise。失败时每个 waiter 都会拿到同一个 rejection。
 *
 * **注意:仅保护本进程内并发**。横向扩到多 gateway 节点时必须加跨进程锁
 * (Redis SET NX / PG advisory lock),否则相同竞态会在跨进程层再次出现。
 * 当前 v3 商用版是单 gateway 部署,此层足够。扩容前必须升级此处(见 AUDIT_2026-04-25.md)。
 */
const refreshInflight = new Map<string, Promise<RefreshedTokens>>()

/**
 * Buffer 克隆 —— 每个 waiter 都要拿到独立副本。
 * 不 clone 的后果:waiter A 用完 `.fill(0)` 会把 waiter B 正在用的 token 也清零。
 */
function cloneTokens(r: RefreshedTokens): RefreshedTokens {
  return {
    token: Buffer.from(r.token),
    refresh: r.refresh !== null ? Buffer.from(r.refresh) : null,
    expires_at: r.expires_at,
    plan: r.plan,
  }
}

/**
 * 刷新账号 token。成功 → 写回 DB + 返新 token;失败 → throw RefreshError。
 * 是否禁用账号取决于错误类型,见文件头部"禁用策略"章节。
 *
 * 并发保护:同 accountId 的 in-flight refresh 会被合并(见 refreshInflight 注释)。
 *
 * @throws {@link RefreshError}
 */
export async function refreshAccountToken(
  accountId: bigint | string,
  deps: RefreshDeps = {},
): Promise<RefreshedTokens> {
  const key = String(accountId)
  const existing = refreshInflight.get(key)
  if (existing) {
    // 复用 in-flight Promise,但返回克隆后的 Buffer 避免多个 waiter 互相污染
    const r = await existing
    return cloneTokens(r)
  }
  const p = refreshAccountTokenInner(accountId, deps)
  refreshInflight.set(key, p)
  try {
    return await p
  } finally {
    refreshInflight.delete(key)
  }
}

const CLAUDE_REFRESH_LOCK_NAMESPACE = 0x0c1a0de0n
const CLAUDE_REFRESH_LOCK_WAIT_MS = 35_000
const CLAUDE_REFRESH_LOCK_POLL_MS = 150

function claudeRefreshLockKey(accountId: bigint | string): string {
  const id = BigInt(accountId)
  const key = (CLAUDE_REFRESH_LOCK_NAMESPACE << 32n) + id
  const max = 9_223_372_036_854_775_807n
  if (key > max || key < -max) {
    throw new RangeError(`claude refresh advisory lock key out of int8 range for account ${String(accountId)}`)
  }
  return key.toString()
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function tryAcquireClaudeRefreshLockOnce(
  pool: Pick<Pool, 'connect'>,
  lockKey: string,
): Promise<PoolClient | null> {
  const client = await pool.connect()
  let acquired = false
  try {
    const res = await client.query<{ ok: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS ok',
      [lockKey],
    )
    acquired = res.rows[0]?.ok === true
    return acquired ? client : null
  } finally {
    if (!acquired) client.release()
  }
}

async function acquireClaudeRefreshLock(
  pool: Pick<Pool, 'connect'>,
  lockKey: string,
  deps: RefreshDeps,
): Promise<PoolClient> {
  const waitMs = deps.lockWaitMs ?? CLAUDE_REFRESH_LOCK_WAIT_MS
  const pollMs = Math.max(1, deps.lockPollMs ?? CLAUDE_REFRESH_LOCK_POLL_MS)
  // Always use wall-clock time so tests injecting a frozen deps.now cannot loop forever.
  const deadline = Date.now() + waitMs
  const maxAttempts = Math.max(1, Math.ceil(waitMs / pollMs) + 1)
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const acquiredClient = await tryAcquireClaudeRefreshLockOnce(pool, lockKey)
    if (acquiredClient) return acquiredClient
    if (attempt + 1 >= maxAttempts || Date.now() >= deadline) {
      throw new RefreshError('network_transient', 'claude refresh lock timeout')
    }
    await sleepMs(pollMs)
  }
  throw new RefreshError('network_transient', 'claude refresh lock timeout')
}

async function refreshAccountTokenInner(
  accountId: bigint | string,
  deps: RefreshDeps,
): Promise<RefreshedTokens> {
  const pool = deps.pool ?? getPool()
  const lockKey = claudeRefreshLockKey(accountId)
  // Session-level non-blocking advisory lock (no open transaction held across HTTP I/O).
  // Waiters release their PG client immediately on miss so concurrent slots cannot exhaust the pool.
  const lockClient = await acquireClaudeRefreshLock(pool, lockKey, deps)
  let unlockFailed = false
  try {
    return await refreshAccountTokenInnerLocked(accountId, deps)
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey]).catch(() => {
      unlockFailed = true
    })
    lockClient.release(unlockFailed ? true : undefined)
  }
}

async function refreshAccountTokenInnerLocked(
  accountId: bigint | string,
  deps: RefreshDeps,
): Promise<RefreshedTokens> {
  const http = deps.http ?? defaultHttp
  const keyFn = deps.keyFn ?? loadKmsKey
  const endpoint = deps.endpoint ?? DEFAULT_OAUTH_ENDPOINT
  const now = (deps.now ?? ((): Date => new Date()))()
  const skewMs = deps.skewMs ?? DEFAULT_REFRESH_SKEW_MS

  // 1. 读最新 token 快照 —— 若其他进程刚完成刷新且尚未临期，直接复用避免烧毁轮换 refresh_token
  const current = await getTokenForUse(accountId, keyFn)
  if (!current) {
    throw new RefreshError('account_not_found', `account ${String(accountId)} not found`)
  }
  if (current.expires_at !== null && !shouldRefresh(current.expires_at, now, skewMs)) {
    return {
      token: current.token,
      refresh: current.refresh,
      expires_at: current.expires_at,
      plan: current.plan,
    }
  }
  // 我们只需 refresh_token;access_token Buffer 立即清零
  current.token.fill(0)
  if (!current.refresh) {
    await disableOnFailure(deps, accountId, 'refresh_no_token_on_record')
    safeRecordRefreshEvent(accountId, false, 'no_refresh_token', 'no refresh_token on record')
    throw new RefreshError(
      'no_refresh_token',
      `account ${String(accountId)} has no refresh_token on record`,
    )
  }
  const refreshStr = current.refresh.toString('utf8')
  current.refresh.fill(0)

  // 2. 调 OAuth refresh endpoint
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshStr,
  })
  // client_id 必须有,默认用 Claude Code 公共 client_id
  form.set('client_id', deps.clientId ?? DEFAULT_OAUTH_CLIENT_ID)

  let result: { status: number; body: string }
  try {
    result = await http.post(
      endpoint,
      {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': CLAUDE_OAUTH_USER_AGENT,
      },
      form.toString(),
      deps.dispatcher,
    )
  } catch (err) {
    // 网络层异常(DNS / TCP / TLS / proxy 不通)—— 区分于 http_error。
    // 账号**不 disable**(代理抖动时一次性烧整池代价过大)。
    // 更上层的 scheduler.release 应按 `kind:"transient_network"` 处理:
    // dec inflight 但**不扣健康分**(#H9)。连续多次可由 orchestrator 层再自行限流。
    // 不把底层 err.message 拼进 message:未来如果 endpoint 可带凭据,
    // 上游 fetch 错误的 url 片段可能泄露;完整异常走 cause 链。
    safeRecordRefreshEvent(accountId, false, 'network_transient', 'refresh network call failed')
    throw new RefreshError('network_transient', 'refresh network call failed', { cause: err })
  }

  if (result.status < 200 || result.status >= 300) {
    if (isTransientHttpStatus(result.status)) {
      // 5xx / 408 / 425 / 429:upstream / gateway / 限流抖动 — 不 disable,
      // 上游 scheduler.release 按 kind:"transient_network" 处理(同网络异常)。
      safeRecordRefreshEvent(accountId, false, 'network_transient', `HTTP ${result.status}`)
      throw new RefreshError('network_transient', `refresh endpoint transient ${result.status}`, {
        status: result.status,
      })
    }
    await disableOnFailure(deps, accountId, `refresh_http_${result.status}`)
    // err_msg 仅含 status 整数 — 安全(非敏感)。不写 result.body 避免泄露 token 残片。
    safeRecordRefreshEvent(accountId, false, 'http_error', `HTTP ${result.status}`)
    throw new RefreshError('http_error', `refresh endpoint returned ${result.status}`, {
      status: result.status,
    })
  }

  let parsed: OAuthRefreshJson
  try {
    parsed = JSON.parse(result.body)
  } catch (err) {
    await disableOnFailure(deps, accountId, 'refresh_bad_json')
    safeRecordRefreshEvent(accountId, false, 'bad_response', 'invalid JSON')
    throw new RefreshError('bad_response', 'refresh response body is not valid JSON', {
      cause: err,
    })
  }
  if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) {
    await disableOnFailure(deps, accountId, 'refresh_no_access_token')
    safeRecordRefreshEvent(accountId, false, 'bad_response', 'missing access_token')
    throw new RefreshError('bad_response', 'refresh response missing access_token')
  }

  const expiresAt = computeExpiresAt(parsed, now)
  const newAccessToken = parsed.access_token
  const newRefreshToken =
    typeof parsed.refresh_token === 'string' && parsed.refresh_token.length > 0
      ? parsed.refresh_token
      : null

  // 3. 加密写回 DB
  // refresh_token 轮换:服务器返了新的就写入;没返则保留原值(patch.refresh = undefined)
  const patch: Parameters<typeof updateAccount>[1] = {
    token: newAccessToken,
    oauth_expires_at: expiresAt,
    last_error: null,
  }
  if (newRefreshToken !== null) {
    patch.refresh = newRefreshToken
  }
  // 持久化失败属于"必禁"档(见文件头规约):远端 token 已轮换,本地没存下,
  // 账号若仍 active 会继续发旧 token,场面失控,所以无条件 disableOnFailure。
  // 唯一例外:updateAccount 返 null 说明账号并发删了(不抛也无法禁用,
  // 就按 account_not_found 抛,不算 persist 错)。
  let updated: Awaited<ReturnType<typeof updateAccount>>
  try {
    updated = await updateAccount(accountId, patch, keyFn)
  } catch (err) {
    await disableOnFailure(deps, accountId, 'refresh_persist_error')
    safeRecordRefreshEvent(
      accountId,
      false,
      'persist_error',
      'failed to persist refreshed token to DB',
    )
    throw new RefreshError('persist_error', 'failed to persist refreshed token to DB', {
      cause: err,
    })
  }
  if (!updated) {
    // 账号在 refresh 成功 → updateAccount 之间被并发删了。FK CASCADE 已自动清理
    // 历史。不写新 event(写也会被 FK 拒)。
    throw new RefreshError(
      'account_not_found',
      `account ${String(accountId)} vanished after successful refresh`,
    )
  }

  // 成功路径 — 落历史。
  safeRecordRefreshEvent(accountId, true)

  return {
    token: Buffer.from(newAccessToken, 'utf8'),
    refresh: newRefreshToken !== null ? Buffer.from(newRefreshToken, 'utf8') : null,
    expires_at: expiresAt,
    plan: current.plan,
  }
}

// ────────────────────────────────────────────────────────────────────────
// Codex (auth.openai.com) refresh — 与 claude 路径并行的实现。
// 共用 RefreshError / disableOnFailure / safeRecordRefreshEvent / inflight
// 等基础设施;差异点:
//   - endpoint = auth.openai.com/oauth/token,client_id 固定 codex CLI 的
//   - body 是 JSON,**不是** form-urlencoded
//   - 不带 scope,不带 claude-cli User-Agent
//   - 读 token 走 `getCodexTokenSnapshot`(provider=codex 强约束)而非
//     `getTokenForUse`(claude 路径用),避免误读 claude 账号或交叉污染
// ────────────────────────────────────────────────────────────────────────

export interface RefreshCodexDeps {
  http?: RefreshHttpClient
  keyFn?: () => Buffer
  now?: () => Date
  endpoint?: string
  clientId?: string
  health?: AccountHealthTracker
  skewMs?: number
  /** 出口 dispatcher;codex 账号也可走 ProxyAgent 走代理(本 PR codex 暂不接,见 plan 决策 U)。 */
  dispatcher?: unknown
  /** v1.0.120 feat/codex-disable-rebind:同 RefreshDeps.triggerCodexDisableFanout
   *  —— refresh 失败 disableOnFailure 后触发 fanout actor rebind 仍绑该账号的活跃
   *  容器(见 refresh.ts disableOnFailure 实现)。 */
  triggerCodexDisableFanout?: (accountId: bigint) => void
}

const CODEX_REFRESH_LOCK_NAMESPACE = 0x0c0dec0dn

function codexRefreshLockKey(accountId: bigint | string): string {
  const id = BigInt(accountId)
  // Single bigint advisory lock key; namespace in high bits, account id in low bits.
  // Account ids are PG sequences and practically tiny; fail loudly if a future id
  // would overflow signed int8 instead of silently colliding.
  const key = (CODEX_REFRESH_LOCK_NAMESPACE << 32n) + id
  const max = 9_223_372_036_854_775_807n
  if (key > max || key < -max) {
    throw new RangeError(`codex refresh advisory lock key out of int8 range for account ${String(accountId)}`)
  }
  return key.toString()
}

const refreshCodexInflight = new Map<string, Promise<RefreshedTokens>>()

/**
 * Codex 账号 refresh:同 `refreshAccountToken` 语义,但走 codex tokenUrl + JSON body。
 *
 * **注意**:Phase 2(本 PR)codex 账号一律有 refresh_token(plan 决策 Q),
 * 因此 `no_refresh_token` 路径理论上只在 active 状态下被 admin 误编辑置空时触发,
 * 仍按"必禁"处理。
 */
export async function refreshCodexAccountToken(
  accountId: bigint | string,
  deps: RefreshCodexDeps = {},
): Promise<RefreshedTokens> {
  const key = String(accountId)
  const existing = refreshCodexInflight.get(key)
  if (existing) {
    const r = await existing
    return cloneTokens(r)
  }
  const p = refreshCodexAccountTokenInner(accountId, deps)
  refreshCodexInflight.set(key, p)
  try {
    return await p
  } finally {
    refreshCodexInflight.delete(key)
  }
}

async function refreshCodexAccountTokenInner(
  accountId: bigint | string,
  deps: RefreshCodexDeps,
): Promise<RefreshedTokens> {
  const lockClient = await getPool().connect()
  const lockKey = codexRefreshLockKey(accountId)
  let locked = false
  try {
    await lockClient.query('SELECT pg_advisory_lock($1::bigint)', [lockKey])
    locked = true
    return await refreshCodexAccountTokenInnerLocked(accountId, deps, lockClient)
  } finally {
    if (locked) {
      await lockClient.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey]).catch(() => {})
    }
    lockClient.release()
  }
}

async function refreshCodexAccountTokenInnerLocked(
  accountId: bigint | string,
  deps: RefreshCodexDeps,
  lockClient: PoolClient,
): Promise<RefreshedTokens> {
  const http = deps.http ?? defaultHttp
  const keyFn = deps.keyFn ?? loadKmsKey
  const endpoint = deps.endpoint ?? DEFAULT_CODEX_OAUTH_ENDPOINT
  const clientId = deps.clientId ?? DEFAULT_CODEX_OAUTH_CLIENT_ID
  const now = (deps.now ?? ((): Date => new Date()))()

  const snap = await getCodexTokenSnapshotInTx(lockClient, accountId, keyFn)
  if (!snap) {
    throw new RefreshError('account_not_found', `codex account ${String(accountId)} not found`)
  }
  const skewMs = deps.skewMs ?? DEFAULT_REFRESH_SKEW_MS
  if (!shouldRefresh(snap.expires_at, now, skewMs)) {
    return {
      token: snap.token,
      refresh: snap.refresh,
      expires_at: snap.expires_at ?? now,
      plan: 'pro',
    }
  }
  // 仅需 refresh_token;access_token 立即清零
  snap.token.fill(0)
  if (!snap.refresh) {
    // disableOnFailure 复用 RefreshDeps 形状(只读 health/keyFn),safe to cast
    await disableOnFailure(deps as RefreshDeps, accountId, 'refresh_no_token_on_record')
    safeRecordRefreshEvent(accountId, false, 'no_refresh_token', 'no refresh_token on record')
    throw new RefreshError(
      'no_refresh_token',
      `codex account ${String(accountId)} has no refresh_token on record`,
    )
  }
  const refreshStr = snap.refresh.toString('utf8')
  snap.refresh.fill(0)

  let dispatcher = deps.dispatcher
  let acceptLanguage: string | undefined
  if (dispatcher === undefined) {
    try {
      const egress = await resolveCodexAccountEgressDispatcher(accountId)
      dispatcher = egress.dispatcher
      acceptLanguage = egress.acceptLanguage
    } catch (err) {
      // Egress configuration/proxy failures are operational/transient from the
      // account-token perspective. Do not disable the account and, critically,
      // do not fall back to process-global HTTP_PROXY or direct host egress.
      safeRecordRefreshEvent(accountId, false, 'network_transient', 'egress dispatcher unavailable')
      throw new RefreshError('network_transient', 'codex refresh egress unavailable', {
        cause: err instanceof CodexEgressError ? err : err,
      })
    }
  }

  let result: { status: number; body: string }
  try {
    result = await http.post(
      endpoint,
      {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': CODEX_REFRESH_USER_AGENT,
        'Accept-Language': acceptLanguage ?? 'en-US,en;q=0.9',
      },
      JSON.stringify({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshStr,
      }),
      dispatcher,
    )
  } catch (err) {
    safeRecordRefreshEvent(accountId, false, 'network_transient', 'refresh network call failed')
    throw new RefreshError('network_transient', 'codex refresh network call failed', { cause: err })
  }

  if (result.status < 200 || result.status >= 300) {
    if (isTransientHttpStatus(result.status)) {
      // codex (auth.openai.com) 同样可能瞬时 5xx/429 — 走 transient 不 disable
      safeRecordRefreshEvent(accountId, false, 'network_transient', `HTTP ${result.status}`)
      throw new RefreshError(
        'network_transient',
        `codex refresh endpoint transient ${result.status}`,
        { status: result.status },
      )
    }
    await disableOnFailure(deps as RefreshDeps, accountId, `refresh_http_${result.status}`)
    safeRecordRefreshEvent(accountId, false, 'http_error', `HTTP ${result.status}`)
    throw new RefreshError('http_error', `codex refresh endpoint returned ${result.status}`, {
      status: result.status,
    })
  }

  let parsed: OAuthRefreshJson
  try {
    parsed = JSON.parse(result.body)
  } catch (err) {
    await disableOnFailure(deps as RefreshDeps, accountId, 'refresh_bad_json')
    safeRecordRefreshEvent(accountId, false, 'bad_response', 'invalid JSON')
    throw new RefreshError('bad_response', 'codex refresh response body is not valid JSON', {
      cause: err,
    })
  }
  if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) {
    await disableOnFailure(deps as RefreshDeps, accountId, 'refresh_no_access_token')
    safeRecordRefreshEvent(accountId, false, 'bad_response', 'missing access_token')
    throw new RefreshError('bad_response', 'codex refresh response missing access_token')
  }

  const expiresAt = computeExpiresAt(parsed, now)
  const newAccessToken = parsed.access_token
  const newRefreshToken =
    typeof parsed.refresh_token === 'string' && parsed.refresh_token.length > 0
      ? parsed.refresh_token
      : null

  let updated: boolean
  try {
    updated = await updateCodexTokenSnapshotInTx(lockClient, accountId, {
      token: newAccessToken,
      ...(newRefreshToken !== null ? { refresh: newRefreshToken } : {}),
      expires_at: expiresAt,
      last_error: null,
    }, keyFn)
  } catch (err) {
    await disableOnFailure(deps as RefreshDeps, accountId, 'refresh_persist_error')
    safeRecordRefreshEvent(
      accountId,
      false,
      'persist_error',
      'failed to persist refreshed token to DB',
    )
    throw new RefreshError('persist_error', 'failed to persist refreshed codex token to DB', {
      cause: err,
    })
  }
  if (!updated) {
    throw new RefreshError(
      'account_not_found',
      `codex account ${String(accountId)} vanished after successful refresh`,
    )
  }

  safeRecordRefreshEvent(accountId, true)

  return {
    token: Buffer.from(newAccessToken, 'utf8'),
    refresh: newRefreshToken !== null ? Buffer.from(newRefreshToken, 'utf8') : null,
    expires_at: expiresAt,
    // codex 账号 plan 概念暂沿用 'pro' 占位(未来若引入分级再调整)。
    // refreshCodexAccountToken 的调用方(actor / lazy migrate)不消费 plan。
    plan: 'pro',
  }
}
