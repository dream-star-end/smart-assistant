import { isIP } from 'node:net'

// Address policy only. DNS, cache lifetime and browser routing stay in the service.
export function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  const zoneIdx = host.indexOf('%')
  if (zoneIdx >= 0) {
    host = host.slice(0, zoneIdx)
  }
  return host.replace(/\.+$/, '')
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const out: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    out.push(n)
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!]
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmark
  if (a >= 224) return true // multicast & reserved (224.0.0.0/4, 240.0.0.0/4, 255.255.255.255)
  void d
  return false
}

function expandIpv6Groups(raw: string): number[] | null {
  let ip = raw.toLowerCase()
  const mappedDot = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip)
  if (mappedDot) {
    const octets = parseIpv4Octets(mappedDot[1]!)
    if (!octets) return null
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    ip = `${ip.slice(0, mappedDot.index)}:${hi}:${lo}`
  }
  const halves = ip.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : []
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  if (groups.length !== 8) return null
  const nums: number[] = []
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    nums.push(Number.parseInt(g, 16))
  }
  return nums
}

/**
 * 判断给定 IP（IPv4 或 IPv6，含 IPv4-mapped IPv6）是否属于私网、回环、链路本地或保留地址。
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = normalizeHost(rawIp)
  const ipKind = isIP(ip)
  if (ipKind === 4) {
    const octets = parseIpv4Octets(ip)
    return octets ? isPrivateOrReservedIpv4Octets(octets[0], octets[1], octets[2], octets[3]) : true
  }
  if (ipKind === 6) {
    const groups = expandIpv6Groups(ip)
    if (!groups) return true
    const isAllZero = groups.every((g) => g === 0)
    if (isAllZero) return true // ::
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1
    if (isLoopback) return true // ::1
    const isIpv4Mapped =
      groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)
    if (isIpv4Mapped) {
      const a = (groups[6]! >> 8) & 0xff
      const b = groups[6]! & 0xff
      const c = (groups[7]! >> 8) & 0xff
      const d = groups[7]! & 0xff
      return isPrivateOrReservedIpv4Octets(a, b, c, d)
    }
    const g0 = groups[0]!
    if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
    if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((g0 & 0xff00) === 0xff00) return true // ff00::/8 multicast
    if (g0 === 0x2001 && groups[1] === 0x0db8) return true // 2001:db8::/32 documentation
    return false
  }
  return true
}

/**
 * 判断 hostname 字符串本身是否命中 SSRF 黑名单（localhost、内网后缀、私网/回环 IP、混淆数字 IP）。
 */
export function isBlockedSsrfHostname(rawHostname: string): boolean {
  const host = normalizeHost(rawHostname)
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost.localdomain') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    return true
  }
  if (isIP(host)) {
    return isPrivateOrReservedIp(host)
  }
  // 拦截十六进制/八进制/纯整数 IPv4 绕过（如 0x7f000001、2130706433、0177.0.0.1）
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i.test(host)) {
    return true
  }
  return false
}

export function classifyThumbnailHost(host: string): 'blocked' | 'public-ip' | 'resolve' {
  if (isBlockedSsrfHostname(host)) return 'blocked'
  return isIP(host) ? 'public-ip' : 'resolve'
}
