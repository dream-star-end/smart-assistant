/**
 * outboundPolicy — 连接器出站 SSRF 防御(设计终稿 §5,P0)。
 *
 * 两类 provider,两套纪律:
 *
 * 1. **固定域 provider(notion / github / feishu)**:目标域名是代码内静态常量白名单
 *    (assertFixedDomainUrl),可走全局 EnvHttpProxyAgent 出海代理或 direct
 *    (目标域可信常量,代理解析 DNS 安全);一律禁 redirect(3xx=报错)。
 *
 * 2. **自由域 provider(webdav / imap / smtp)**:用户可填任意 host → 必须 direct + 全量策略:
 *    - 协议/端口:webdav 仅 https;imap 993 隐式 TLS;smtp 465/587(587 由调用方
 *      requireTLS=true,TLS 升级前不发 AUTH);禁明文、禁 rejectUnauthorized:false。
 *    - URL 形状:禁 userinfo / fragment / IP 字面量;query 一律禁(基址不需要 query,
 *      顺带杜绝 query 里带凭据)。
 *    - DNS:自行解析,**校验全部 A/AAAA 记录只允许 global unicast**(拒 loopback /
 *      RFC1918 / CGN / 链路本地 / ULA / multicast / IPv4-mapped / 169.254 metadata /
 *      平台网段 172.30-31.0.0/16 / 文档段 / 保留段)→ **IP 钉死建连,hostname 只作
 *      SNI / 证书校验**(fetch=undici Agent 自定义 lookup;imapflow/nodemailer=
 *      host=IP + tls.servername —— 二者不走 undici dispatcher)。
 *      钉死 IP = DNS rebinding 免疫:校验与建连用同一个 IP。
 *    - 禁 redirect。明确不支持平台内网私有 WebDAV。
 *
 * 失败一律抛 ConnectorError('OUTBOUND_BLOCKED')/('BAD_REQUEST'),message 只进服务端
 * 日志,不透传给容器/用户。
 */

import { ConnectorError } from '../types/connectorErrors.js'
import { assertHostnameShape } from '../transport/validatedOrigin.js'
export {
  isGlobalUnicastIpv4, isGlobalUnicastIpv6, isGlobalUnicastIp,
  assertHostnameShape, normalizeHttpsOrigin,
  type DnsResolver, resolvePinnedAddress, CONNECT_TIMEOUT_MS,
  makePinnedDispatcher, makePinnedLookup, type PinnedAddress,
  REMOTE_MCP_CALL_TIMEOUT_MS, TOTAL_TIMEOUT_MS, type PinnedFetchDeps, pinnedHttpsFetch,
} from '../transport/validatedOrigin.js'

// ─── 固定域静态白名单 ─────────────────────────────────────────────────────

/** 固定域 provider 的允许主机(代码常量,不可配置 —— §5)。 */
export const FIXED_DOMAIN_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  notion: ['api.notion.com'],
  github: ['api.github.com'],
  // 飞书 API 域(设计 §9):server 侧只 fetch open.feishu.cn;authorize 页
  // (accounts.feishu.cn)是浏览器侧跳转,不经本策略。
  feishu: ['open.feishu.cn'],
}

/** 校验固定域 URL:https + 主机在该 provider 白名单内。失败抛 OUTBOUND_BLOCKED。 */
export function assertFixedDomainUrl(provider: string, rawUrl: string): URL {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    throw new ConnectorError('OUTBOUND_BLOCKED', `fixed-domain url unparsable (${provider})`)
  }
  if (u.protocol !== 'https:') {
    throw new ConnectorError('OUTBOUND_BLOCKED', `fixed-domain url must be https (${provider})`)
  }
  const allowed = FIXED_DOMAIN_ALLOWLIST[provider]
  if (!allowed || !allowed.includes(u.hostname.toLowerCase())) {
    throw new ConnectorError(
      'OUTBOUND_BLOCKED',
      `host not in static allowlist for provider ${provider}`,
    )
  }
  return u
}

export interface ValidatedWebdavBase {
  /** 规范化 origin(https://host[:port],默认端口省略)。 */
  origin: string
  hostname: string
  port: number
  /** 已归一化的基路径(以 / 开头,无尾 /,可为 ""=根)。 */
  basePath: string
}

/**
 * WebDAV 服务器基址校验(绑定与每次调用都过):
 * https-only、禁 userinfo、禁 fragment、禁 query、禁 IP 字面量。
 */
export function validateWebdavBaseUrl(raw: string): ValidatedWebdavBase {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new ConnectorError('BAD_REQUEST', 'webdav url unparsable')
  }
  if (u.protocol !== 'https:') {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'webdav requires https')
  }
  if (u.username !== '' || u.password !== '') {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'userinfo in url not allowed')
  }
  if (u.hash !== '') {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'fragment in url not allowed')
  }
  if (u.search !== '') {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'query in base url not allowed')
  }
  assertHostnameShape(u.hostname)
  const port = u.port === '' ? 443 : Number(u.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'invalid port')
  }
  const hostname = u.hostname.toLowerCase()
  const origin = port === 443 ? `https://${hostname}` : `https://${hostname}:${port}`
  let basePath = u.pathname.replace(/\/+$/, '')
  if (basePath === '/') basePath = ''
  return { origin, hostname, port, basePath }
}

/** IMAP:仅 993 隐式 TLS。 */
export function assertImapPort(port: number): void {
  if (port !== 993) {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'imap only allows port 993 (implicit TLS)')
  }
}

/** SMTP:465(隐式 TLS)或 587(STARTTLS,调用方必须 requireTLS=true)。 */
export function assertSmtpPort(port: number): void {
  if (port !== 465 && port !== 587) {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'smtp only allows ports 465/587')
  }
}
