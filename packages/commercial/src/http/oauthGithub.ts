/**
 * GitHub OAuth handlers — `/api/auth/github/{start,callback}`。
 *
 * 与 LDC (linuxdo) 的关键区别:
 *   - start 是 **POST**(需要已登录用户 Bearer JWT),不是 GET 302
 *     → 返回 JSON { authorizeUrl, state },同时 Set-Cookie state cookie
 *   - callback 仍是 GET(GitHub 回跳),302 回 /?github_linked=1 或 /?github_error=<code>
 *   - 这是"账号关联",不是"一键登录":用户必须已有本地账号才能绑定 GitHub
 *
 * CSRF 防御:
 *   - start 时生成 state 写入 pending Map(绑定 userId + TTL 600s)
 *   - 同时 Set-Cookie: oc_oauth_gh_state(HttpOnly + SameSite=Lax + Path=callback)
 *   - callback 时双因素校验:query.state == cookie.state,且 state 在 pending Map
 *
 * 失败处理:
 *   - start:JSON 错误(已登录用户在 SPA 里用,不走浏览器导航)
 *   - callback:302 → /?github_error=<code>(前端 toast)
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import { sendJson as kernelSendJson } from '@openclaude/kernel'
import {
  GithubConfigMissingError,
  GithubOAuthError,
  clearGithubStateCookie,
  exchangeGithubOAuth,
  readGithubConfig,
  readGithubStateCookie,
  setGithubStateCookie,
  startGithubOAuth,
} from '../auth/github.js'
import { getPool } from '../db/index.js'
import type { QueryRunner } from '../db/queries.js'
import { consumeOAuthPendingState, putOAuthPendingState } from '../auth/oauthPendingStore.js'
import {
  NATIVE_REDIRECT_URI,
  NATIVE_STATE_PREFIX,
  buildNativeCallbackUrl,
  buildNativeErrorUrl,
  isNativeClientMode,
  isNativeState,
  isValidCodeChallenge,
  issueNativeAuthCode,
  nativeStartParamsFromQuery,
  profileHintFromConfig,
  validateNativeStartParams,
  type NativeStartParams,
} from '../auth/nativeAuth.js'
import { saveGithubLink } from '../github/tokenStore.js'
import { requireAuth } from './auth.js'
import { invalidateReposCacheForUser } from './githubApi.js'
import type { CommercialHttpDeps, RequestContext } from './handlers.js'
import { HttpError, readJsonBody } from './util.js'

// ─── test-injectable overrides ────────────────────────────────────────
// Production code passes nothing; tests inject mocks to avoid real DB / fetch.
export interface GithubStartOverrides {
  /** 注入 pending store 的 QueryRunner(测试用),默认走 pool。 */
  pendingRunner?: QueryRunner
  /** 注入 KMS key(测试用),默认 loadKmsKey()。 */
  pendingKey?: Buffer
}
export interface GithubCallbackOverrides {
  exchanger?: typeof exchangeGithubOAuth
  poolFactory?: () => Pool
  /** 注入 pending store 的 QueryRunner(测试用),默认走 pool。 */
  pendingRunner?: QueryRunner
  /** 注入 KMS key(测试用),默认 loadKmsKey()。 */
  pendingKey?: Buffer
}

// ─── helper ──────────────────────────────────────────────────────────

function sendRedirect(res: ServerResponse, location: string): void {
  res.statusCode = 302
  res.setHeader('Location', location)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end(`Redirecting to ${location}\n`)
}

function githubErrorRedirect(code: string): string {
  return `/?github_error=${encodeURIComponent(code)}`
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body) ?? 'null'
  kernelSendJson(res, status, body, { 'Content-Length': Buffer.byteLength(payload) })
}

// ─── POST /api/auth/github/start ─────────────────────────────────────

/**
 * 发起 GitHub OAuth 流程。
 *
 * 要求:已登录用户(Bearer JWT)。
 * 成功返回:200 JSON { authorizeUrl, state } + Set-Cookie oc_oauth_gh_state
 * 失败:
 *   - 未登录 → 401 UNAUTHORIZED (requireAuth 抛出)
 *   - GitHub OAuth env 未配 → 503 GITHUB_OAUTH_NOT_CONFIGURED
 */
export async function handleGithubStart(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: GithubStartOverrides = {},
): Promise<void> {
  const user = await requireAuth(req, deps.jwtSecret)

  let cfg: ReturnType<typeof readGithubConfig>
  try {
    cfg = readGithubConfig()
  } catch (err) {
    if (err instanceof GithubConfigMissingError) {
      ctx.log.warn('github_start_config_missing', { err: (err as Error).message })
      throw new HttpError(503, 'GITHUB_OAUTH_NOT_CONFIGURED', 'GitHub OAuth is not configured')
    }
    throw err
  }

  // OCV5-1168: native PKCE + Deep Link (`X-OpenClaude-Client-Mode: native` or `?client_mode=native`).
  // Parameters come from the query, or (header-native only) the JSON body. Web never reads a body here.
  let nativeStart: NativeStartParams | null = null
  const startQuery = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`).searchParams
  if (startQuery.get('client_mode') === 'native' || isNativeClientMode(req)) {
    if (startQuery.has('code_challenge') || !isNativeClientMode(req)) {
      nativeStart = nativeStartParamsFromQuery(startQuery)
    } else {
      const body = (await readJsonBody(req)) as Record<string, unknown> | undefined
      nativeStart = validateNativeStartParams(body && typeof body === 'object' ? body : {})
    }
  }
  if (nativeStart) {
    const nativeResult = startGithubOAuth({ cfg, statePrefix: NATIVE_STATE_PREFIX })
    await putOAuthPendingState({
      provider: 'github',
      state: nativeResult.state,
      payload: {
        userId: user.id,
        clientMode: 'native',
        codeChallenge: nativeStart.codeChallenge,
        redirectUri: nativeStart.redirectUri,
      },
      runner: overrides.pendingRunner,
      key: overrides.pendingKey,
    })
    ctx.log.info('github_start_native', { sub: user.id })
    sendJson(res, 200, { authorizeUrl: nativeResult.authorizeUrl, state: nativeResult.state })
    return
  }

  const result = startGithubOAuth({ cfg })
  // pending state 迁 PG:state→userId 绑定原子落库(跨 slot callback 天然成立)。
  // MINOR 1:payload 里 userId **保持字符串**(user.id 本就是 bigint-as-string)——不 Number() 强转,
  // 避免大 uid 精度丢失;到 DB 边界(saveGithubLink 要 number)再局部收敛。
  await putOAuthPendingState({
    provider: 'github',
    state: result.state,
    payload: { userId: user.id },
    runner: overrides.pendingRunner,
    key: overrides.pendingKey,
  })
  setGithubStateCookie(res, result.state, { secure: deps.refreshCookieSecure })
  ctx.log.info('github_start', { sub: user.id })
  sendJson(res, 200, { authorizeUrl: result.authorizeUrl, state: result.state })
}

// ─── GET /api/auth/github/callback ────────────────────────────────────

/**
 * GitHub OAuth callback。
 *
 * 1. state 双因素校验(query.state == cookie.state)
 * 2. exchangeGithubOAuth → access_token + GitHub user profile
 * 3. saveGithubLink → 写入 github_links 表
 * 4. 302 → /?github_linked=1
 *
 * 任何失败:302 → /?github_error=<code>
 *   code: state_mismatch | exchange_failed | account_already_linked | server_error
 */
export async function handleGithubCallback(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: GithubCallbackOverrides = {},
): Promise<void> {
  const exchanger = overrides.exchanger ?? exchangeGithubOAuth
  const poolFactory = overrides.poolFactory ?? getPool
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`)
  const queryState = url.searchParams.get('state') ?? ''
  const queryCode = url.searchParams.get('code') ?? ''
  const queryError = url.searchParams.get('error')
  const cookieState = readGithubStateCookie(req)

  // OCV5-1168: native states (`nat_<32 hex>`, only minted by native start) never use the cookie path.
  if (isNativeState(queryState)) {
    await handleGithubNativeCallback(res, ctx, overrides, { queryState, queryCode, queryError })
    return
  }

  // 1) state 双因素校验先于一切分支
  // (同 LDC 设计:state 不匹配不写 Set-Cookie,不消费 nonce)
  if (!queryState || !cookieState || queryState !== cookieState) {
    ctx.log.warn('github_callback_invalid_state', {
      hasQuery: !!queryState,
      hasCookie: !!cookieState,
      hasErrorParam: !!queryError,
    })
    sendRedirect(res, githubErrorRedirect('state_mismatch'))
    return
  }

  // state 通过,清除 nonce(一次性消费防 replay)
  clearGithubStateCookie(res, { secure: deps.refreshCookieSecure })

  // 2) GitHub 把用户带回时带 ?error=… (如用户拒绝授权)
  if (queryError) {
    ctx.log.info('github_callback_provider_error', { error: queryError })
    // MINOR 2:state 已双因素校验通过,顺手消费(原子 DELETE)对应 pending row —— 用户拒授权后
    // 那条 pending 已无用,best-effort 清掉不留悬挂行(不成功也不影响错误跳转)。
    await consumeOAuthPendingState({
      provider: 'github',
      state: queryState,
      runner: overrides.pendingRunner,
      key: overrides.pendingKey,
    }).catch(() => { /* best-effort 清理,失败由 TTL/GC 兜底 */ })
    sendRedirect(res, githubErrorRedirect('exchange_failed'))
    return
  }
  if (!queryCode) {
    ctx.log.warn('github_callback_missing_code', {})
    sendRedirect(res, githubErrorRedirect('state_mismatch'))
    return
  }

  // 3) 读 GitHub OAuth config
  let cfg: ReturnType<typeof readGithubConfig>
  try {
    cfg = readGithubConfig()
  } catch (err) {
    if (err instanceof GithubConfigMissingError) {
      ctx.log.warn('github_callback_config_missing', {})
      sendRedirect(res, githubErrorRedirect('server_error'))
      return
    }
    throw err
  }

  // 4) 原子消费 pending state(server 端一次性 + TTL + userId 绑定)。
  // 命中 0 行(不存在 / 过期 / 已消费=重放)→ state_mismatch(与旧 pending Map 行为一致)。
  const pending = await consumeOAuthPendingState({
    provider: 'github',
    state: queryState,
    runner: overrides.pendingRunner,
    key: overrides.pendingKey,
  })
  const rawUserId = pending?.userId
  if (typeof rawUserId !== 'string') {
    ctx.log.warn('github_callback_pending_miss', {})
    sendRedirect(res, githubErrorRedirect('state_mismatch'))
    return
  }
  // MINOR 1:payload userId 是字符串;DB 边界(saveGithubLink 要 number)在此局部收敛。
  const userId: string = rawUserId

  // 5) 用 code 换 access_token + user profile
  let exchanged: Awaited<ReturnType<typeof exchangeGithubOAuth>>
  try {
    exchanged = await exchanger({ code: queryCode, cfg })
  } catch (err) {
    if (err instanceof GithubOAuthError) {
      ctx.log.warn('github_callback_exchange_failed', { code: err.code })
      sendRedirect(res, githubErrorRedirect('exchange_failed'))
      return
    }
    throw err
  }

  // 6) 写 github_links
  const pool = poolFactory()
  try {
    await saveGithubLink({
      pool,
      userId: Number(userId), // tokenStore 以 number 建模 user_id;payload 侧保持字符串,仅此边界收敛
      profile: {
        githubUserId: exchanged.githubUser.id,
        login: exchanged.githubUser.login,
        avatarUrl: exchanged.githubUser.avatar_url,
        scopes: exchanged.scopes,
      },
      accessToken: exchanged.accessToken,
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'GITHUB_ACCOUNT_ALREADY_LINKED') {
      ctx.log.warn('github_callback_account_conflict', { sub: userId })
      sendRedirect(res, githubErrorRedirect('account_already_linked'))
      return
    }
    ctx.log.error('github_callback_save_failed', {
      err: err instanceof Error ? err.message : String(err),
    })
    sendRedirect(res, githubErrorRedirect('server_error'))
    return
  }

  // 换绑失效缓存:relink 到新 GitHub 账号后,旧账号的 repos 60s 缓存不能再命中
  // (跨账号数据残留;失效纪律见 githubApi.ts invalidateReposCacheForUser)。
  invalidateReposCacheForUser(userId)
  ctx.log.info('github_callback_success', {
    sub: userId,
    ghId: exchanged.githubUser.id,
    login: exchanged.githubUser.login,
  })
  sendRedirect(res, '/?github_linked=1')
}

// ─── native callback (OCV5-1168) ─────────────────────────────────────

function sendNativeRedirect(res: ServerResponse, location: string): void {
  res.statusCode = 302
  res.setHeader('Location', location)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end('Redirecting to OpenClaude\n')
}

async function handleGithubNativeCallback(
  res: ServerResponse,
  ctx: RequestContext,
  overrides: GithubCallbackOverrides,
  q: { queryState: string; queryCode: string; queryError: string | null },
): Promise<void> {
  const exchanger = overrides.exchanger ?? exchangeGithubOAuth
  const poolFactory = overrides.poolFactory ?? getPool
  const { queryState: state, queryCode, queryError } = q
  const fail = (code: string): void => sendNativeRedirect(res, buildNativeErrorUrl({ error: code, state }))

  const pending = await consumeOAuthPendingState({
    provider: 'github',
    state,
    runner: overrides.pendingRunner,
    key: overrides.pendingKey,
  })
  if (
    !pending ||
    pending.clientMode !== 'native' ||
    typeof pending.userId !== 'string' ||
    !isValidCodeChallenge(pending.codeChallenge) ||
    pending.redirectUri !== NATIVE_REDIRECT_URI
  ) {
    ctx.log.warn('github_native_callback_pending_miss', {})
    fail('state_mismatch')
    return
  }
  const userId = pending.userId
  if (queryError) {
    ctx.log.info('github_native_callback_provider_error', { error: queryError })
    fail('exchange_failed')
    return
  }
  if (!queryCode) {
    fail('state_mismatch')
    return
  }
  let cfg: ReturnType<typeof readGithubConfig>
  try {
    cfg = readGithubConfig()
  } catch (err) {
    if (err instanceof GithubConfigMissingError) {
      fail('server_error')
      return
    }
    throw err
  }
  let exchanged: Awaited<ReturnType<typeof exchangeGithubOAuth>>
  try {
    exchanged = await exchanger({ code: queryCode, cfg })
  } catch (err) {
    if (err instanceof GithubOAuthError) {
      ctx.log.warn('github_native_callback_exchange_failed', { code: err.code })
      fail('exchange_failed')
      return
    }
    throw err
  }
  try {
    await saveGithubLink({
      pool: poolFactory(),
      userId: Number(userId),
      profile: {
        githubUserId: exchanged.githubUser.id,
        login: exchanged.githubUser.login,
        avatarUrl: exchanged.githubUser.avatar_url,
        scopes: exchanged.scopes,
      },
      accessToken: exchanged.accessToken,
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'GITHUB_ACCOUNT_ALREADY_LINKED') {
      fail('account_already_linked')
      return
    }
    ctx.log.error('github_native_callback_save_failed', { err: err instanceof Error ? err.message : String(err) })
    fail('server_error')
    return
  }
  invalidateReposCacheForUser(userId)
  // Account linking creates no session: the one-time code only confirms the link to the app that
  // started it (PKCE-bound); exchange returns `{ linked: 'github' }`, never tokens.
  const code = await issueNativeAuthCode(
    {
      provider: 'github',
      kind: 'link',
      userId,
      codeChallenge: pending.codeChallenge,
      redirectUri: NATIVE_REDIRECT_URI,
    },
    { runner: overrides.pendingRunner, key: overrides.pendingKey },
  )
  ctx.log.info('github_native_callback_success', { sub: userId, ghId: exchanged.githubUser.id })
  sendNativeRedirect(res, buildNativeCallbackUrl({ code, state, profileHint: profileHintFromConfig(cfg.redirectUri) }))
}
