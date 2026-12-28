/**
 * LINUX DO Connect (LDC) OAuth handlers — `/api/auth/linuxdo/{start,callback}`。
 *
 * 与其他 auth handler 不同:
 *   - 这两个端点都是 **GET**,不是 JSON,响应是 302 重定向
 *   - 失败不返 JSON 错误,把错误码塞进重定向 URL 的 query(`?login=1&oauth_error=<code>`),
 *     前端登录页根据该码 toast 提示。原因:OAuth 失败时浏览器在跨站 GET 流里,
 *     展示 JSON 体验糟糕,SPA 接管 toast 才是用户能理解的姿态
 *   - 成功一律 302 到 `/?source=linuxdo`,前端 main.js 的 oauthCallback 分支识别
 *     该 query 后强制 silentRefresh 拿 access token(此时 refresh token 已经
 *     在 HttpOnly cookie 里),完成与现有登录态的一致化
 *
 * 限流:custom 60s / 30/IP(不复用 DEFAULT_RATE_LIMITS.login,因为 OAuth start 是
 * GET 顶层导航,刷新页/多 tab 会产生比 POST login 更频繁的请求,但又是用户主动行为
 * 不该太严)。callback 不限流 —— state cookie 双因素 + pending Map 一次性消费,
 * 攻击者拼不出有效 callback;限流反而会误伤合法用户。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError, refreshClientIpFromRequest } from './util.js'
import { readRefreshCookie, setRefreshCookie } from './cookies.js'
import {
  startLinuxdoOAuth,
  exchangeLinuxdoOAuth,
  readLinuxdoConfig,
  setOAuthStateCookie,
  readOAuthStateCookie,
  clearOAuthStateCookie,
  LinuxdoConfigMissingError,
  LinuxdoOAuthError,
} from '../auth/linuxdo.js'
import { socialLoginOrCreate, SocialLoginError } from '../auth/socialLogin.js'
import { installLoginSubscription } from '../billing/subscription.js'
import { consumeOAuthPendingState, putOAuthPendingState } from '../auth/oauthPendingStore.js'
import {
  NATIVE_STATE_PREFIX,
  buildNativeCallbackUrl,
  buildNativeErrorUrl,
  isAllowedNativeRedirectUri,
  isNativeClientMode,
  isNativeState,
  isValidCodeChallenge,
  issueNativeAuthCode,
  nativeStartParamsFromQuery,
  NATIVE_REDIRECT_URI,
  profileHintFromConfig,
} from '../auth/nativeAuth.js'
import type { QueryRunner } from '../db/queries.js'
import { enforceRateLimit, type CommercialHttpDeps, type RequestContext } from './handlers.js'
import type { RateLimitConfig } from '../middleware/rateLimit.js'
import { getSystemSetting } from '../admin/systemSettings.js'

installLoginSubscription()

const LINUXDO_START_RATE_LIMIT: RateLimitConfig = {
  scope: 'linuxdo_start',
  windowSeconds: 60,
  max: 30,
}

// ─── test-injectable overrides ────────────────────────────────────────
// 生产不传;测试注入以绕开真 PG / 真 LDC。
export interface LinuxdoOverrides {
  /** 注入 pending store 的 QueryRunner,默认走 pool。 */
  pendingRunner?: QueryRunner
  /** 注入 KMS key,默认 loadKmsKey()。 */
  pendingKey?: Buffer
  /** 注入 code→userinfo 交换(避免打 LDC)。 */
  exchanger?: typeof exchangeLinuxdoOAuth
}

/**
 * 302 helper —— 不走 JSON。浏览器要 Set-Cookie + Location,所以必须在 redirect
 * 前把 cookie / 安全头都写好。
 *
 * Cache-Control: no-store —— OAuth 流程的 302 回到登录页,绝不缓存(各家代理 / CF
 * 一旦缓存了带 Set-Cookie 的 302 会让登录态串号)。
 */
function sendRedirect(res: ServerResponse, location: string): void {
  res.statusCode = 302
  res.setHeader('Location', location)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end(`Redirecting to ${location}\n`)
}

/**
 * 把 LDC error code 翻译成前端 toast 友好的短码。原始 LDC code 不直接暴露给用户:
 *   - `access_denied` 是用户在 LDC 同意页点了"拒绝",不是错误,前端只 toast"已取消"
 *   - 其他 LDC server 错都归 `provider_error`,前端统一显示"LINUX DO 登录失败,请稍后再试"
 *   - 我们自己的 INVALID_STATE / TOKEN_FAILED 等映射到具体 user-friendly 码
 */
function mapErrorCode(code: string): string {
  switch (code) {
    case 'access_denied':
      return 'denied'
    case 'INVALID_STATE':
      return 'invalid_state'
    case 'INVALID_CODE':
    case 'TOKEN_FAILED':
      return 'token_failed'
    case 'USERINFO_FAILED':
    case 'USERINFO_INVALID':
      return 'userinfo_failed'
    case 'USER_DISABLED':
      return 'disabled'
    case 'REGISTRATION_DISABLED':
      return 'registration_disabled'
    case 'IP_REGISTRATION_LIMIT':
      return 'ip_registration_limit'
    case 'CONFIG_MISSING':
      return 'unavailable'
    default:
      return 'provider_error'
  }
}

function loginErrorRedirect(code: string): string {
  return `/?login=1&oauth_error=${encodeURIComponent(code)}`
}

// ─── GET /api/auth/linuxdo/start ─────────────────────────────────────

export async function handleLinuxdoStart(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: LinuxdoOverrides = {},
): Promise<void> {
  await enforceRateLimit(deps, LINUXDO_START_RATE_LIMIT, ctx.clientIp)

  // OCV5-1168: native PKCE + Deep Link start (`client_mode=native`). Strictly validated; web unchanged.
  const startQuery = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`).searchParams
  const nativeStart =
    startQuery.get('client_mode') === 'native' || isNativeClientMode(req)
      ? nativeStartParamsFromQuery(startQuery)
      : null

  let result: ReturnType<typeof startLinuxdoOAuth>
  try {
    const cfg = readLinuxdoConfig()
    result = startLinuxdoOAuth(cfg, nativeStart ? { statePrefix: NATIVE_STATE_PREFIX } : {})
  } catch (err) {
    if (err instanceof LinuxdoConfigMissingError) {
      // 503:服务方未配 LDC client。前端按 unavailable toast 处理
      ctx.log.warn('linuxdo_start_config_missing', { err: err.message })
      throw new HttpError(503, 'SERVICE_UNAVAILABLE', 'linuxdo SSO not configured')
    }
    throw err
  }

  if (nativeStart) {
    // No oc_oauth_ld_state cookie: the system browser is not the app, so the CSRF/anti-injection
    // binding is the PKCE code_challenge stored with the state (exchange needs the verifier).
    await putOAuthPendingState({
      provider: 'linuxdo',
      state: result.state,
      payload: { clientMode: 'native', codeChallenge: nativeStart.codeChallenge, redirectUri: nativeStart.redirectUri },
      runner: overrides.pendingRunner,
      key: overrides.pendingKey,
    })
    ctx.log.info('linuxdo_start_native', {})
    sendRedirect(res, result.authUrl)
    return
  }

  // pending state 迁 PG:LDC 登录无 userId 绑定(登录非关联),payload 空,只靠原子
  // 单次消费 + TTL + state cookie 防重放/CSRF。跨 slot callback 天然成立。
  await putOAuthPendingState({
    provider: 'linuxdo',
    state: result.state,
    payload: {},
    runner: overrides.pendingRunner,
    key: overrides.pendingKey,
  })
  setOAuthStateCookie(res, result.state, { secure: deps.refreshCookieSecure })
  ctx.log.info('linuxdo_start', {})
  sendRedirect(res, result.authUrl)
}

// ─── GET /api/auth/linuxdo/callback ──────────────────────────────────

export async function handleLinuxdoCallback(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: LinuxdoOverrides = {},
): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`)
  const queryState = url.searchParams.get('state') ?? ''
  const queryCode = url.searchParams.get('code') ?? ''
  const queryError = url.searchParams.get('error')
  const cookieState = readOAuthStateCookie(req)

  // OCV5-1168: native states (`nat_<32 hex>`, only minted by native start) never use the cookie path.
  if (isNativeState(queryState)) {
    await handleLinuxdoNativeCallback(req, res, ctx, deps, overrides, { queryState, queryCode, queryError })
    return
  }

  // ── 1) state 双因素校验先于一切分支(包括 provider error)
  // (Codex R6 NON_BLOCKING #1):之前不论走哪条分支都先 clearOAuthStateCookie,
  // 攻击者拿一个跨站链接 `/callback?error=access_denied` 让受害者打开,就能擦
  // 掉受害者正在 in-flight 的 oc_oauth_ld_state — 一种 OAuth-DoS。修法:state
  // 不匹配的请求**不写 Set-Cookie**(不消费 nonce),原 cookie 留着等真 callback
  // 回来配对;同时也不告诉攻击者多余信息,统一 redirect 'invalid_state'。
  if (!queryState || !cookieState || queryState !== cookieState) {
    ctx.log.warn('linuxdo_callback_invalid_state', {
      hasQuery: !!queryState,
      hasCookie: !!cookieState,
      hasErrorParam: !!queryError,
    })
    sendRedirect(res, loginErrorRedirect('invalid_state'))
    return
  }

  // 通过 state 校验后,无论后续是 provider error 还是成功,这条 nonce 都用过了,
  // 必须清(一次性消费防 replay)。
  clearOAuthStateCookie(res, { secure: deps.refreshCookieSecure })

  // ── 2) LDC 把用户回退过来时带 ?error=… —— 多半是用户在 LDC 上拒绝授权
  if (queryError) {
    ctx.log.info('linuxdo_callback_provider_error', { error: queryError })
    // MINOR 2:state 双因素已过 → 顺手 best-effort 消费(原子 DELETE)对应 pending row,
    // 不给用户拒授权后的 pending(含 PKCE verifier)留悬挂行(不成功由 TTL/GC 兜底)。
    await consumeOAuthPendingState({
      provider: 'linuxdo',
      state: queryState,
      runner: overrides.pendingRunner,
      key: overrides.pendingKey,
    }).catch(() => { /* best-effort */ })
    sendRedirect(res, loginErrorRedirect(mapErrorCode(queryError)))
    return
  }
  if (!queryCode) {
    ctx.log.warn('linuxdo_callback_missing_code', {})
    sendRedirect(res, loginErrorRedirect('invalid_state'))
    return
  }

  // ── 2.5) 原子消费 pending state(server 端一次性 + TTL);命中 0 行(不存在/过期/
  // 已消费=重放)→ invalid_state(与旧 pending Map 语义一致,跨 slot 也成立)。
  const pending = await consumeOAuthPendingState({
    provider: 'linuxdo',
    state: queryState,
    runner: overrides.pendingRunner,
    key: overrides.pendingKey,
  })
  if (!pending) {
    ctx.log.warn('linuxdo_callback_pending_miss', {})
    sendRedirect(res, loginErrorRedirect('invalid_state'))
    return
  }

  // ── 3) 用 code 换 LDC userinfo
  const exchanger = overrides.exchanger ?? exchangeLinuxdoOAuth
  let userInfo
  try {
    userInfo = await exchanger(queryCode)
  } catch (err) {
    if (err instanceof LinuxdoOAuthError) {
      // 只 log code + status,不带 err.message —— 网络/SDK error.message 不是稳定
      // 的脱敏边界,虽然当前实现不直接拼 client_secret/access_token,但保守处理
      // (Codex R6 NON_BLOCKING #2)。
      ctx.log.warn('linuxdo_callback_exchange_failed', {
        code: err.code,
        status: err.status,
      })
      sendRedirect(res, loginErrorRedirect(mapErrorCode(err.code)))
      return
    }
    if (err instanceof LinuxdoConfigMissingError) {
      ctx.log.warn('linuxdo_callback_config_missing', {})
      sendRedirect(res, loginErrorRedirect('unavailable'))
      return
    }
    throw err
  }

  // ── 4) 落库 + 签 token
  //
  // 2026-05-25:把 system_settings.allow_registration 作为 allowCreate 注入。
  // 关停期间:identity 命中的老 LDC 用户照常登录;identity 未命中(新用户)的会被
  // socialLoginOrCreate 早早拦截抛 REGISTRATION_DISABLED,handler 翻译成
  // ?oauth_error=registration_disabled 让前端 toast。这一步**故意**在 LDC userinfo
  // 拿到之后做,因为 start 时还不知道是不是老用户,先 redirect 到 LDC 再回来才能判定。
  const allowRegSetting = await getSystemSetting('allow_registration')
  let result
  try {
    result = await socialLoginOrCreate(
      {
        provider: 'linuxdo',
        providerUserId: userInfo.providerUserId,
        username: userInfo.username,
        email: userInfo.email,
        trustLevel: userInfo.trustLevel,
        avatarUrl: userInfo.avatarUrl,
      },
      {
        jwtSecret: deps.jwtSecret,
        userAgent: ctx.userAgent ?? undefined,
        bindIp: ctx.authBoundIp,
        registrationIp: ctx.clientIp,
        clientIp: refreshClientIpFromRequest(ctx.authBoundIp, req.headers['cf-connecting-ip']),
        allowCreate: allowRegSetting.value === true,
        replaceRefreshToken: readRefreshCookie(req),
      },
    )
  } catch (err) {
    if (err instanceof SocialLoginError) {
      // 同 exchange 路径,只 log code(R6 NON_BLOCKING #2 一致处理)。
      ctx.log.warn('linuxdo_callback_social_login_failed', {
        code: err.code,
      })
      sendRedirect(res, loginErrorRedirect(mapErrorCode(err.code)))
      return
    }
    throw err
  }

  // ── 5) 写 refresh cookie + 302 回前端
  // SSO 默认"记住我"=true(persistent cookie,30 天),与 socialLogin.ts 里
  // INSERT refresh_tokens(remember_me=TRUE) 对齐。前端 main.js oauthCallback
  // 分支会侦测到 ?source=linuxdo 强制 silentRefresh 拿 access token。
  const ttl = Math.max(1, result.refresh_exp - Math.floor(Date.now() / 1000))
  setRefreshCookie(res, result.refresh_token, ttl, {
    secure: deps.refreshCookieSecure,
    persistent: true,
  })
  ctx.log.info('linuxdo_callback_success', {
    sub: result.user.id,
    isNew: result.isNew,
  })
  sendRedirect(res, '/?source=linuxdo')
}

// ─── native callback (OCV5-1168) ─────────────────────────────────────

function sendNativeRedirect(res: ServerResponse, location: string): void {
  res.statusCode = 302
  res.setHeader('Location', location)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end('Redirecting to 从简\n')
}

async function handleLinuxdoNativeCallback(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: LinuxdoOverrides,
  q: { queryState: string; queryCode: string; queryError: string | null },
): Promise<void> {
  const { queryState: state, queryCode, queryError } = q
  let profileHint = ''
  try {
    profileHint = profileHintFromConfig(readLinuxdoConfig().redirectUri)
  } catch { /* config absent in tests → omit hint */ }
  let redirectUri: string = NATIVE_REDIRECT_URI
  const fail = (code: string): void =>
    sendNativeRedirect(res, buildNativeErrorUrl({ error: code, state, profileHint, redirectUri }))

  // Atomic single-use consume: replay / expiry / unknown state → invalid_state. The unguessable
  // 128-bit state is the anti-injection factor; the PKCE challenge is the binding to the app.
  const pending = await consumeOAuthPendingState({
    provider: 'linuxdo',
    state,
    runner: overrides.pendingRunner,
    key: overrides.pendingKey,
  })
  if (
    !pending ||
    pending.clientMode !== 'native' ||
    !isValidCodeChallenge(pending.codeChallenge) ||
    !isAllowedNativeRedirectUri(pending.redirectUri)
  ) {
    ctx.log.warn('linuxdo_native_callback_pending_miss', {})
    fail('invalid_state')
    return
  }
  redirectUri = pending.redirectUri
  if (queryError) {
    ctx.log.info('linuxdo_native_callback_provider_error', { error: queryError })
    fail(mapErrorCode(queryError))
    return
  }
  if (!queryCode) {
    fail('invalid_state')
    return
  }

  const exchanger = overrides.exchanger ?? exchangeLinuxdoOAuth
  let userInfo
  try {
    userInfo = await exchanger(queryCode)
  } catch (err) {
    if (err instanceof LinuxdoOAuthError) {
      ctx.log.warn('linuxdo_native_callback_exchange_failed', { code: err.code, status: err.status })
      fail(mapErrorCode(err.code))
      return
    }
    if (err instanceof LinuxdoConfigMissingError) {
      fail('unavailable')
      return
    }
    throw err
  }

  const allowRegSetting = await getSystemSetting('allow_registration')
  let result
  try {
    result = await socialLoginOrCreate(
      {
        provider: 'linuxdo',
        providerUserId: userInfo.providerUserId,
        username: userInfo.username,
        email: userInfo.email,
        trustLevel: userInfo.trustLevel,
        avatarUrl: userInfo.avatarUrl,
      },
      {
        jwtSecret: deps.jwtSecret,
        userAgent: ctx.userAgent ?? undefined,
        bindIp: ctx.authBoundIp,
        registrationIp: ctx.clientIp,
        clientIp: refreshClientIpFromRequest(ctx.authBoundIp, req.headers['cf-connecting-ip']),
        allowCreate: allowRegSetting.value === true,
        replaceRefreshToken: null,
      },
    )
  } catch (err) {
    if (err instanceof SocialLoginError) {
      ctx.log.warn('linuxdo_native_callback_social_login_failed', { code: err.code })
      fail(mapErrorCode(err.code))
      return
    }
    throw err
  }

  // The session lives (AEAD-encrypted, 60 s) behind the one-time code; no cookie is ever set.
  const code = await issueNativeAuthCode(
    {
      provider: 'linuxdo',
      kind: 'session',
      userId: result.user.id,
      codeChallenge: pending.codeChallenge,
      redirectUri,
      session: {
        refresh_token: result.refresh_token,
        refresh_exp: result.refresh_exp,
        remember: result.remember,
        user: { ...result.user },
      },
    },
    { runner: overrides.pendingRunner, key: overrides.pendingKey },
  )
  ctx.log.info('linuxdo_native_callback_success', { sub: result.user.id, isNew: result.isNew })
  sendNativeRedirect(res, buildNativeCallbackUrl({ code, state, profileHint, redirectUri }))
}
