/** HTTP trust policy; transport-only clients import the body or response primitives directly. */
import type { IncomingMessage } from "node:http";
import {
  cleanClientIp,
  isCloudflareIp,
  normalizeClientIp,
  normalizeSocketAddress,
} from "../transport/clientAddress.js";

export { __internal_clientIp } from "../transport/clientAddress.js";
export {
  HttpError,
  MAX_BODY_BYTES,
  readBinaryBody,
  readFormBody,
  readJsonBody,
} from "../transport/requestBody.js";
export {
  COMMERCIAL_SESSION_ID_RE,
  REQUEST_ID_HEADER,
  ensureRequestId,
  errMessageShort,
  errSummary,
  isObj,
  isValidCommercialSessionId,
  sendError,
  sendJson,
  sendText,
  setSecurityHeaders,
  userAgentOf,
  type ErrorBody,
  type HttpErrorGuidance,
} from "./primitives.js";

/**
 * 客户端 IP 提取。
 *
 * v3 架构:CF → Caddy:443 → gateway:127.0.0.1:18789。gateway 只监听 loopback
 * + 172.30.0.1(容器内部代理),绝不暴露公网。所以:
 *   - 当 socket.remoteAddress 是 loopback(Caddy 在本机反代过来)→ 信任 CF 注入的
 *     CF-Connecting-IP,回退 X-Forwarded-For 首个段;这两个都是 Caddy 层透传,
 *     攻击者在公网直连 gateway 根本不可达,所以不存在"XFF 伪造"。
 *   - 当 socket.remoteAddress 是 172.30.x(容器来的 internal proxy 流量)→ 直接
 *     用 socket IP;这个路径不是 auth/rate-limit 链路,clientIp 也只做审计用。
 *   - 其他(不应发生)→ 用 socket IP,失败安全。
 *
 * 2026-04-22 Codex R1 IMPORTANT#3 修复:此前 rate limit 拿 socket.remoteAddress,
 * Caddy 后面 gateway 看到的都是 127.0.0.1 → 同 IP 桶 = 全站共享桶,高峰时
 * refresh/logout 限流相互误伤。修后 clientIpOf 返回真实客户端 IP 给 rate limit。
 *
 * 2026-04-22 HIGH#4 回归修:**clientIpOf 只给 rate limit / access log 用。auth
 * 的 bound_ip / sameIp fingerprint **不要**用这个**,要用 `ctx.authBoundIp`
 * (= socket.remoteAddress,Caddy 后恒 loopback)。CF edge IP 每次漂移,clientIpOf
 * 作为 fingerprint 会让合法多 tab race 被误判 theft。见 handlers.ts 的 RequestContext
 * JSDoc。
 */
// IPv4 loopback、IPv6 loopback、IPv6-mapped IPv4 loopback
const LOOPBACK_RE = /^(127\.|::1$|::ffff:127\.)/;

/**
 * 2026-04-22 Codex R3 IMPORTANT:CF-RAY 可被攻击者直连 Caddy 时伪造,单靠 header
 * 判断是否"来自 CF"不构成信任根。真正的信任根必须是"上一跳 TCP peer 是 Cloudflare"。
 *
 * 架构:CF → Caddy(公网 :443) → gateway(127.0.0.1:18789)。Caddyfile 里 XFF 被
 * `header_up X-Forwarded-For {remote_host}` **覆盖**,所以 gateway 看到的 XFF 单段
 * = Caddy 的直接 TCP peer IP:
 *   - 走 CF:该值 ∈ Cloudflare edge IP 段
 *   - 攻击者直连:该值 = 攻击者真实 IP(无法伪造,因为 TCP 三次握手)
 *
 * 只有当 XFF 是 CF IP 时,才信任 CF-Connecting-IP;否则 XFF 本身已经是最可信的客户端
 * IP(攻击者真实 IP)—— 直接用作 rate-limit key。
 *
 * 运维层根治方案(本代码之外):把 Caddy 80/443 限制到 CF IP 段(UFW 白名单)。
 */

export function clientIpOf(req: IncomingMessage): string {
  const rawSocketIp = req.socket.remoteAddress ?? "unknown";
  const socketIp = normalizeSocketAddress(rawSocketIp);
  if (!LOOPBACK_RE.test(rawSocketIp)) return socketIp;

  // loopback 来源:Caddy 反代过来。XFF 首段 = Caddy 直接 TCP peer(Caddyfile 里
  // `header_up X-Forwarded-For {remote_host}` 覆盖写入)。
  const xffHeader = req.headers["x-forwarded-for"];
  let caddyPeerIp: string | null = null;
  if (typeof xffHeader === "string") {
    caddyPeerIp = cleanClientIp(xffHeader.split(",")[0]?.trim());
  }

  // 仅当 Caddy peer 确实在 CF edge 范围内,才信任 CF-Connecting-IP 作为客户端 IP。
  if (caddyPeerIp && isCloudflareIp(caddyPeerIp)) {
    const cfIp = cleanClientIp(req.headers["cf-connecting-ip"]);
    if (cfIp) return normalizeClientIp(cfIp);
    // CF peer 但没 CF-Connecting-IP:非常罕见,回退到 CF edge IP 本身(比直接信 XFF 安全)
    return normalizeClientIp(caddyPeerIp);
  }

  // 非 CF peer:不能信 CF-Connecting-IP(可伪造)。此时 Caddy peer 就是攻击者/直连者
  // 真实 IP,用它作为 rate-limit key 是最安全选择(TCP 三次握手无法伪造)。
  if (caddyPeerIp) return normalizeClientIp(caddyPeerIp);
  return socketIp;
}

/**
 * Real client IP for refresh_tokens.client_ip and the lost-cookie reissue check.
 *
 * Personal ingress is only `cloudflared tunnel --url http://127.0.0.1:18790`,
 * so authBoundIp is 127.0.0.1 for every visitor. Do not use clientIpOf: that
 * takes the first X-Forwarded-For hop, and cloudflared forwards a client-supplied
 * XFF (there is no Caddy overwrite on this edition).
 *
 * Loopback socket: trust a single CF-Connecting-IP. Cloudflare overwrites that
 * header at the edge. A missing header, a comma, or an invalid address is an
 * incomplete fingerprint (null) and refuses reissue. Non-loopback socket: the
 * socket address itself is the client; a spoofed CF-Connecting-IP is ignored.
 * The 45s race grace still uses authBoundIp, not this value.
 */
export function refreshClientIpFromRequest(
  socketIp: string | null | undefined,
  cfConnectingIpHeader: string | string[] | undefined,
): string | null {
  const rawSocket = (socketIp ?? "").trim();
  if (LOOPBACK_RE.test(rawSocket.toLowerCase())) {
    const header = Array.isArray(cfConnectingIpHeader)
      ? (cfConnectingIpHeader.length === 1 ? cfConnectingIpHeader[0] : undefined)
      : cfConnectingIpHeader;
    if (typeof header !== "string" || header.includes(",")) return null;
    const cleaned = cleanClientIp(header);
    return cleaned ? normalizeClientIp(cleaned) : null;
  }
  const cleaned = cleanClientIp(rawSocket);
  return cleaned ? normalizeClientIp(cleaned) : null;
}
