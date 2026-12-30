// Connector and plugin requests must validate the entire resolved address set
// and use the same pin for the connection. Protocol-specific allowlists and
// WebDAV/mail constraints stay in connectors/outboundPolicy.
import { resolve4, resolve6 } from 'node:dns/promises'
import { parseIpLiteral } from './ipLiteral.js'
import type { Agent, Dispatcher } from 'undici'
import { makePinnedDispatcher, sendPinnedTransfer, REMOTE_MCP_CALL_TIMEOUT_MS, TOTAL_TIMEOUT_MS, type PinnedAddress } from './pinnedTransfer.js'
import { ConnectorError } from '../types/connectorErrors.js'

// ─── IP 分类:global unicast 判定 ─────────────────────────────────────────

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null
    const v = Number(p)
    if (v > 255) return null
    n = n * 256 + v
  }
  return n >>> 0
}

function inCidr4(ipInt: number, base: string, bits: number): boolean {
  const baseInt = ipv4ToInt(base)
  if (baseInt === null) return false
  if (bits === 0) return true
  const mask = bits === 32 ? 0xffffffff : ~((1 << (32 - bits)) - 1) >>> 0
  return (ipInt & mask) === (baseInt & mask)
}

/**
 * IPv4 拒绝表(命中任一 → 非 global unicast)。
 * 注:172.30.0.0/16、172.31.0.0/16(平台容器网段)已被 172.16.0.0/12 覆盖,
 * 仍显式列出 —— 平台网段是硬红线,不依赖 RFC1918 条目的存续。
 */
const V4_DENY: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // CGN
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local / cloud metadata
  ['172.16.0.0', 12], // RFC1918
  ['172.30.0.0', 16], // 平台容器网段(显式红线)
  ['172.31.0.0', 16], // 平台容器网段(显式红线)
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
]

export function isGlobalUnicastIpv4(ip: string): boolean {
  // 分类前强制 family(防 v6/垃圾串走 v4 路径)
  if (parseIpLiteral(ip)?.family !== 4) return false
  const n = ipv4ToInt(ip)
  if (n === null) return false
  for (const [base, bits] of V4_DENY) {
    if (inCidr4(n, base, bits)) return false
  }
  return true
}

function ipv6ToBigInt(ip: string): bigint | null {
  // IPv4 尾巴形式 `...::ffff:1.2.3.4`
  const v4tail = ip.match(/^(.*:)([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)$/)
  let normalized = ip
  if (v4tail) {
    const v4 = ipv4ToInt(v4tail[2] ?? '')
    if (v4 === null) return null
    const hex = v4.toString(16).padStart(8, '0')
    normalized = `${v4tail[1] ?? ''}${hex.slice(0, 4)}:${hex.slice(4)}`
  }
  let parts: string[]
  if (normalized.includes('::')) {
    const [l, r] = normalized.split('::', 2)
    const lp = l ? l.split(':') : []
    const rp = r ? r.split(':') : []
    const missing = 8 - lp.length - rp.length
    if (missing < 0) return null
    parts = [...lp, ...Array(missing).fill('0'), ...rp]
  } else {
    parts = normalized.split(':')
  }
  if (parts.length !== 8) return null
  let n = 0n
  for (const p of parts) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return null
    n = (n << 16n) | BigInt(Number.parseInt(p, 16))
  }
  return n
}

/**
 * IPv6 特殊/不可路由/可编码内网 的拒绝表(全部落在 2000::/3 内的特例;/3 之外的
 * loopback/unspecified/IPv4-mapped/NAT64/ULA/link-local/multicast 由 2000::/3 门天然拒)。
 * P1#10 收紧:6to4(可编码任意 IPv4 含 loopback/RFC1918)、文档段、2001::/23 IETF 协议块
 * (含 Teredo/benchmarking/ORCHID/AS112 等)一律拒绝。
 */
const V6_DENY_CIDR: ReadonlyArray<readonly [string, number]> = [
  ['2001:db8::', 32], // documentation(RFC 3849)
  ['2001::', 23], // IETF protocol assignments(Teredo 2001::/32 / benchmarking / ORCHID / AS112 …)
  ['2002::', 16], // 6to4——可把 loopback/RFC1918 IPv4 编码进 v6 地址
  ['3fff::', 20], // documentation(RFC 9637)
  ['0100::', 64], // discard-only(RFC 6666;也在 /3 之外,冗余显式)
] as const

/** n 是否落在 IPv6 CIDR(base/prefix)内。 */
function inV6Cidr(n: bigint, base: string, prefix: number): boolean {
  const baseInt = ipv6ToBigInt(base)
  if (baseInt === null) return false
  if (prefix <= 0) return true
  const shift = BigInt(128 - prefix)
  return n >> shift === baseInt >> shift
}

/**
 * IPv6 global unicast 判定:**只接受 2000::/3**(当前全球单播分配段),并在其内进一步
 * 剔除 IANA special-purpose / 可编码内网的子段(见 V6_DENY_CIDR)。其余(loopback /
 * unspecified / IPv4-mapped / NAT64 64:ff9b::/96 / ULA fc00::/7 / link-local fe80::/10 /
 * multicast ff00::/8)全部落在 2000::/3 之外,天然被拒。IPv4-mapped/transition 按设计
 * **直接拒绝**(合法目标应发布真 AAAA 或 A 记录)。
 */
export function isGlobalUnicastIpv6(ip: string): boolean {
  // 分类前强制 family(防 v4/垃圾串走 v6 路径)
  if (parseIpLiteral(ip)?.family !== 6) return false
  const n = ipv6ToBigInt(ip)
  if (n === null) return false
  // 2000::/3 → 最高 3 bit == 001
  if (n >> 125n !== 0b001n) return false
  for (const [base, prefix] of V6_DENY_CIDR) {
    if (inV6Cidr(n, base, prefix)) return false
  }
  return true
}

/** 任意 IP 字符串的 global unicast 判定(非 IP → false)。 */
export function isGlobalUnicastIp(ip: string): boolean {
  const v = parseIpLiteral(ip)?.family
  if (v === 4) return isGlobalUnicastIpv4(ip)
  if (v === 6) return isGlobalUnicastIpv6(ip)
  return false
}

// ─── 自由域 URL / 端口形状校验 ────────────────────────────────────────────

/** 主机名形状:非 IP 字面量、无空白、合法 DNS 字符。 */
export function assertHostnameShape(hostname: string): void {
  const h = hostname.replace(/^\[|\]$/g, '')
  if (parseIpLiteral(h)) {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'IP literal host not allowed')
  }
  if (
    !/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/.test(h)
  ) {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'malformed hostname')
  }
  if (h.length > 253) {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'hostname too long')
  }
}

/**
 * 规范化 https origin → `https://host:port`（**单一权威**:编译器 audience 归一化与 driver
 * 目标 origin 归一化共用本函数,保证逐字节一致——否则 audience 精确匹配会漏判/误判,是凭据
 * 流向不变量的安全前提）。https-only、禁 userinfo/path/query/fragment、host 小写、禁尾点/`..`/`*`、
 * 非 IP 字面量(经 assertHostnameShape)。失败抛 ConnectorError('OUTBOUND_BLOCKED');编译器可 catch
 * 后转成自己的 spec 错误类型。
 */
export function normalizeHttpsOrigin(raw: string): string {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'unparsable origin')
  }
  if (u.protocol !== 'https:') throw new ConnectorError('OUTBOUND_BLOCKED', 'origin must be https')
  if (u.username !== '' || u.password !== '')
    throw new ConnectorError('OUTBOUND_BLOCKED', 'userinfo not allowed in origin')
  if ((u.pathname !== '' && u.pathname !== '/') || u.search !== '' || u.hash !== '')
    throw new ConnectorError('OUTBOUND_BLOCKED', 'origin must have no path/query/fragment')
  const host = u.hostname
  if (host !== host.toLowerCase())
    throw new ConnectorError('OUTBOUND_BLOCKED', 'origin host must be lowercase')
  if (host.endsWith('.') || host.includes('..') || host.includes('*'))
    throw new ConnectorError('OUTBOUND_BLOCKED', 'malformed origin host')
  assertHostnameShape(host) // 非 IP 字面量 + DNS 形状
  const port = u.port || '443'
  return `https://${host}:${port}`
}

// ─── DNS 解析 + 全记录校验 + IP 钉死 ─────────────────────────────────────

/** DNS 解析器注入点(测试注入假解析器做 rebinding / 私网表驱动)。 */
export interface DnsResolver {
  resolve4(hostname: string): Promise<string[]>
  resolve6(hostname: string): Promise<string[]>
  /** Optional per-request resolver cancellation (used by the local Plugin broker). */
  cancel?(): void
}

const defaultResolver: DnsResolver = {
  resolve4: (h) => resolve4(h),
  resolve6: (h) => resolve6(h),
}

function isTolerableDnsError(err: unknown): boolean {
  const code = (err as { code?: string })?.code
  return code === 'ENODATA' || code === 'ENOTFOUND' || code === 'ESERVFAIL'
}

/**
 * 解析 hostname 的全部 A/AAAA 记录,**每一条**都必须是 global unicast,
 * 任一违规 → OUTBOUND_BLOCKED(不允许"挑好的用" —— 混合应答=rebinding/切换攻击征兆)。
 * 通过后返回钉死地址(优先 IPv4 首条)。后续建连**只用**该 IP,hostname 仅作 SNI。
 */
export async function resolvePinnedAddress(
  hostname: string,
  resolver: DnsResolver = defaultResolver,
): Promise<PinnedAddress> {
  assertHostnameShape(hostname)
  let v4: string[] = []
  let v6: string[] = []
  try {
    v4 = await resolver.resolve4(hostname)
  } catch (err) {
    if (!isTolerableDnsError(err)) {
      throw new ConnectorError('OUTBOUND_BLOCKED', 'dns resolution failed (A)')
    }
  }
  try {
    v6 = await resolver.resolve6(hostname)
  } catch (err) {
    if (!isTolerableDnsError(err)) {
      throw new ConnectorError('OUTBOUND_BLOCKED', 'dns resolution failed (AAAA)')
    }
  }
  if (v4.length === 0 && v6.length === 0) {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'dns returned no records')
  }
  for (const ip of v4) {
    if (!isGlobalUnicastIpv4(ip)) {
      throw new ConnectorError('OUTBOUND_BLOCKED', 'dns A record not global unicast')
    }
  }
  for (const ip of v6) {
    if (!isGlobalUnicastIpv6(ip)) {
      throw new ConnectorError('OUTBOUND_BLOCKED', 'dns AAAA record not global unicast')
    }
  }
  if (v4.length > 0) return { ip: v4[0]!, family: 4 }
  return { ip: v6[0]!, family: 6 }
}

// ─── 钉死 IP 的 fetch dispatcher ─────────────────────────────────────────

export { CONNECT_TIMEOUT_MS, makePinnedDispatcher, makePinnedLookup, type PinnedAddress } from './pinnedTransfer.js'
export { REMOTE_MCP_CALL_TIMEOUT_MS, TOTAL_TIMEOUT_MS }

/**
 * 自由域 https fetch 收口:解析→全记录校验→钉死建连→禁 redirect→默认总超时 60s，远程 MCP 工具执行另有共享截止时间。
 * 用于 webdav 与只读 Plugin HTTPS broker
 * (imap/smtp 走 imapflow/nodemailer 的 host=IP+servername 路径)。
 *
 * fetchImpl 必须是 undici fetch(支持 RequestInit.dispatcher);测试注入 mock。
 */
export interface PinnedFetchDeps {
  resolver?: DnsResolver
  fetchImpl?: (input: string, init: Record<string, unknown>) => Promise<Response>
  /** Only the trusted MCP execution path uses the longer, fixed transport budget. */
  operation?: 'remote-mcp-call'
  /** Optional caller lifecycle signal. When present it also cancels a cancelable resolver. */
  signal?: AbortSignal
}

export async function pinnedHttpsFetch(
  url: URL,
  init: { method: string; headers?: Record<string, string>; body?: string | Buffer },
  deps: PinnedFetchDeps = {},
): Promise<Response> {
  if (url.protocol !== 'https:') {
    throw new ConnectorError('OUTBOUND_BLOCKED', 'pinned fetch requires https')
  }
  const totalSignal = AbortSignal.timeout(
    deps.operation === 'remote-mcp-call' ? REMOTE_MCP_CALL_TIMEOUT_MS : TOTAL_TIMEOUT_MS,
  )
  const signal = deps.signal ? AbortSignal.any([deps.signal, totalSignal]) : totalSignal
  const cancelResolver = () => {
    try {
      deps.resolver?.cancel?.()
    } catch {
      // An abort listener must never surface a resolver implementation error.
    }
  }
  signal.addEventListener('abort', cancelResolver)
  let dispatcher: Dispatcher | null = null
  try {
    if (signal.aborted) throw signal.reason
    const pin = await resolvePinnedAddress(url.hostname, deps.resolver)
    if (signal.aborted) throw signal.reason
    dispatcher = makePinnedDispatcher(pin)
    return await sendPinnedTransfer(deps.fetchImpl, url, dispatcher, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal,
    })
  } finally {
    signal.removeEventListener('abort', cancelResolver)
    // fire-and-forget close:等 in-flight body 读完由 undici 引用计数处理
    if (dispatcher) void (dispatcher as Agent).close().catch(() => {})
  }
}
