/**
 * 2026-04-21 安全审计 HIGH#4 — refresh token 移到 HttpOnly cookie。
 *
 * 旧路径:login 把 refresh_token 放 JSON body → 前端 localStorage → JS 可读
 *   → XSS 一旦得手就拿走 30 天会话;
 * 新路径:login 写 Set-Cookie(HttpOnly + Secure + SameSite=Strict + Path=/api/auth)
 *   → 浏览器自动随后续 /api/auth/refresh /api/auth/logout 携带,JS 永远读不到。
 *
 * CSRF 兜底:SameSite=Strict 让浏览器在跨站请求里**不发**该 cookie,即使攻击
 * 站触发 fetch(POST /api/auth/refresh) 也拿不到 cookie → refresh 失败 → 没法
 * 替用户续期。Path=/api/auth 进一步把 cookie 范围收窄到 auth 端点,主页面
 * 任何业务 API 都不会带它,降攻击面。
 *
 * 迁移期(2 周):/api/auth/{refresh,logout} 同时接受 cookie 和 body
 * (`refresh_token` 字段);旧前端缓存 localStorage 里的 token 还能再用一次
 * 后被 cookie 替代。第二次发版才完全删 body 兼容路径,见 docs/v3/06-MIGRATIONS.md。
 *
 * 这里只提供薄 helper,不引入 cookie 解析三方包(node:http 自己拼 string 够用,
 * 我们只关心一个 cookie name)。
 */

import type { IncomingMessage, ServerResponse } from "node:http";

/** 选短名,降抓包/排查噪音;`oc_rt` = OpenClaude Refresh Token */
export const REFRESH_COOKIE_NAME = "oc_rt";

/** HttpOnly session cookie carrying the short-lived access JWT for `/api/*` media/file requests. */
export const SESSION_COOKIE_NAME = "oc_session";
export const SESSION_COOKIE_PATH = "/api/";

/**
 * 仅在 `/api/auth/*` 路径下随请求发送。
 * 主页面任何 `/api/me`、`/api/chat` 之类业务 API 都拿不到该 cookie,降低 XSS
 * 时被随业务 API 一起带出去的可能(虽然 HttpOnly 已经挡住读,但 path 收窄
 * 等同于"非 auth 路径根本不带" → 多一道防御)。
 */
export const REFRESH_COOKIE_PATH = "/api/auth";

export interface CookieOptions {
  /**
   * `Secure` 标志。生产 claudeai.chat 全 HTTPS → 必须 true;
   * 单测和本地 dev 是 http://localhost,Secure cookie 不会回传 → 必须 false。
   * 默认 true,测试通过 deps 注入 false。
   */
  secure?: boolean;
  /**
   * 2026-04-24 "记住我" 语义:
   *   - true(默认):持久 cookie,带 `Max-Age`,关浏览器仍保留(30 天)
   *   - false:session cookie,**不**输出 `Max-Age/Expires`,浏览器关闭即清除
   * login 时根据用户是否勾选 "记住我" 决定;refresh 继承 refresh_tokens.remember_me
   * 不在 rotate 时发生漂移。
   */
  persistent?: boolean;
}

/**
 * 把 raw refresh token 写成 Set-Cookie 头。
 * 同一响应里如果已经有 Set-Cookie(比如多 cookie 场景),走 append 而非覆盖。
 */
export function setRefreshCookie(
  res: ServerResponse,
  rawToken: string,
  maxAgeSeconds: number,
  opts: CookieOptions = {},
): void {
  const secure = opts.secure ?? true;
  const persistent = opts.persistent ?? true;
  const parts = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    `Path=${REFRESH_COOKIE_PATH}`,
    "HttpOnly",
    "SameSite=Strict",
  ];
  // persistent=false 省略 Max-Age / Expires:浏览器当 session cookie 处理,
  // 关窗口即清。persistent=true 走原逻辑(30 天 Max-Age)。
  if (persistent) {
    parts.splice(1, 0, `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
  }
  if (secure) parts.push("Secure");
  appendSetCookie(res, parts.join("; "));
}

/**
 * 清除 refresh cookie。Max-Age=0 + 同样 Path/属性 → 浏览器立即删除。
 *
 * 注意:浏览器删 cookie 必须严格匹配 Path / Secure / SameSite / HttpOnly,
 * 否则会被当作"另一个 cookie"忽略。
 */
export function clearRefreshCookie(res: ServerResponse, opts: CookieOptions = {}): void {
  const secure = opts.secure ?? true;
  const parts = [
    `${REFRESH_COOKIE_NAME}=`,
    "Max-Age=0",
    `Path=${REFRESH_COOKIE_PATH}`,
    "HttpOnly",
    "SameSite=Strict",
  ];
  if (secure) parts.push("Secure");
  appendSetCookie(res, parts.join("; "));
}

/**
 * Determine whether `oc_session` should carry the `Secure` attribute for `req`.
 * Matches `handleCreateSession` / `handleClearSession` so set and clear attributes stay identical.
 */
export function isSecureCookieRequest(req: IncomingMessage): boolean {
  const socket = req.socket as { encrypted?: boolean } | undefined;
  const xfp = req.headers["x-forwarded-proto"];
  const isLoopback = /^(::1|127\.|::ffff:127\.)/.test(req.socket?.remoteAddress ?? "");
  return Boolean(socket?.encrypted || (isLoopback && xfp === "https"));
}

/** Set the HttpOnly `oc_session` cookie (used by `/api/auth/session` and `/api/auth/native/web-session`). */
export function setSessionCookie(
  res: ServerResponse,
  value: string,
  maxAgeSeconds: number,
  opts: { secure?: boolean } = {},
): void {
  const secure = opts.secure ?? true;
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    "HttpOnly",
    "SameSite=Strict",
    ...(secure ? ["Secure"] : []),
    `Path=${SESSION_COOKIE_PATH}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  appendSetCookie(res, parts.join("; "));
}

/** Clear `oc_session` with matching `Path=/api/` and security attributes (`Max-Age=0`). */
export function clearSessionCookie(res: ServerResponse, opts: { secure?: boolean } = {}): void {
  setSessionCookie(res, "", 0, opts);
}

/** 从请求 cookie 头里读 refresh token,没有 → null。 */
export function readRefreshCookie(req: IncomingMessage): string | null {
  const header = req.headers.cookie;
  if (typeof header !== "string" || header.length === 0) return null;
  // RFC 6265:cookie 由 `; ` 分隔,key=value 间不允许等号但 value 可以含 =
  // 我们只关心一个 name,简单 split 够用,不引三方包。
  for (const segment of header.split(";")) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx);
    if (name !== REFRESH_COOKIE_NAME) continue;
    const value = trimmed.slice(eqIdx + 1);
    try {
      return decodeURIComponent(value);
    } catch {
      // 损坏 cookie:当作不存在
      return null;
    }
  }
  return null;
}

// ─── P3 cohort lane cookie(RFC-v5-dual-master-cohort §4 D1）──────────────
//
// oc_v5lane=g<generation>.<slot>(如 g42.B)——Caddy matcher 只认当前 generation
// 的 candidate 值路由到 candidate slot;陈旧/缺失 → 落 active。Path=/ 让 Caddy 在
// 全站请求上都能读到(与 oc_v5user 同层)。HttpOnly + SameSite=Lax(顶层导航需带,
// 与 oc_v5user 一致);非安全边界(RFC m2:cookie 可被手工构造,candidate 按"可被
// 任意生产用户访问"运维,allowlist 只是流量选择)。

/** oc_v5lane = OpenClaude v5 cohort lane routing hint */
export const LANE_COOKIE_NAME = "oc_v5lane";
const LANE_COOKIE_MAX_AGE_SECONDS = 86_400; // 1d;每次 /api/me 重评刷新,陈旧代次由 Caddy 自动落 active

/**
 * 下发 lane cookie(candidate 决策时)。value = 'g<generation>.<slot>'。
 * 每次评估都刷新 Max-Age,长会话不丢 candidate 归属;代次推进后旧值由 Caddy 兜底失效。
 */
export function setLaneCookie(res: ServerResponse, value: string, opts: { secure?: boolean } = {}): void {
  const secure = opts.secure ?? true;
  const parts = [
    `${LANE_COOKIE_NAME}=${encodeURIComponent(value)}`,
    `Max-Age=${LANE_COOKIE_MAX_AGE_SECONDS}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  appendSetCookie(res, parts.join("; "));
}

/** 清除 lane cookie(active 决策且请求确实带了 oc_v5lane 时);属性须与下发严格一致才会被浏览器删除。 */
export function clearLaneCookie(res: ServerResponse, opts: { secure?: boolean } = {}): void {
  const secure = opts.secure ?? true;
  const parts = [`${LANE_COOKIE_NAME}=`, "Max-Age=0", "Path=/", "HttpOnly", "SameSite=Lax"];
  if (secure) parts.push("Secure");
  appendSetCookie(res, parts.join("; "));
}

/** 从请求里读 oc_v5lane 当前值,没有 → null(下发点据此判断是否需要清除)。 */
export function readLaneCookie(req: IncomingMessage): string | null {
  const header = req.headers.cookie;
  if (typeof header !== "string" || header.length === 0) return null;
  for (const segment of header.split(";")) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    if (trimmed.slice(0, eqIdx) !== LANE_COOKIE_NAME) continue;
    try {
      return decodeURIComponent(trimmed.slice(eqIdx + 1));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 把一行 Set-Cookie 追加到响应头。
 * res.setHeader("Set-Cookie", ...) 单独调用第二次会**覆盖**第一次,
 * 必须传数组才能多 cookie 共存。
 *
 * 2026-04-28: 公开供 auth/linuxdo.ts 复用(写 OAuth state nonce cookie),
 * 不需要在两个文件里重写一份相同的累加逻辑。
 */
export function appendSetCookie(res: ServerResponse, line: string): void {
  const existing = res.getHeader("Set-Cookie");
  if (existing == null) {
    res.setHeader("Set-Cookie", line);
  } else if (Array.isArray(existing)) {
    res.setHeader("Set-Cookie", [...existing, line]);
  } else {
    res.setHeader("Set-Cookie", [String(existing), line]);
  }
}
