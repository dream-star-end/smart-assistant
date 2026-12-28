/** Parse only literal IP addresses. No socket access, DNS or forwarded-header trust decisions. */
import { isIP } from "node:net";

/**
 * 2026-04-22 Codex R2 IMPORTANT#3:header 里的 IP 必须严格解析。
 *
 * 旧 IP_FORMAT_RE `/^[0-9a-fA-F:.]{3,45}$/` 会放过 `::::`、`dead:beef`、
 * `0.0.0.0`、`::`、以及纯字符串 `aaa...` 这种既非真实 IP 又能进 rate-limit key
 * 的垃圾。`0.0.0.0` 尤其危险 —— 攻击者在允许 XFF 伪造的路径上所有请求都能共享
 * 到"0.0.0.0"这个桶,除非 rate-limit 专门跳过,否则会全站踩同一 key。
 *
 * 解决:node:net.isIP() 真正校验格式,并显式拒绝 "通配符 / 保留" 值。任何不干净
 * 的值返回 null,调用方 fallback 回 socketIp。
 */
export function cleanClientIp(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const ip = v.trim();
  if (!isIP(ip)) return null;
  if (ip === "0.0.0.0" || ip === "::") return null;
  return ip;
}

// Cloudflare IPv4 edge ranges(https://www.cloudflare.com/ips-v4 最后校验:2026-04-22)。
// 列表半年以内基本不变;若 CF 新增段,请同步更新。
const CF_IPV4_CIDRS = [
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "108.162.192.0/18",
  "131.0.72.0/22",
  "141.101.64.0/18",
  "162.158.0.0/15",
  "172.64.0.0/13",
  "173.245.48.0/20",
  "188.114.96.0/20",
  "190.93.240.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
] as const;

// Cloudflare IPv6 edge ranges(https://www.cloudflare.com/ips-v6 最后校验:2026-04-22)。
const CF_IPV6_CIDRS = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
] as const;

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = (n * 256) + v;
  }
  return n >>> 0; // 转 unsigned
}

/** 展开 IPv6 到 16 byte BigInt;仅在 CIDR 命中检查里用,不追求美观。 */
function ipv6ToBigInt(ip: string): bigint | null {
  // 处理 IPv4-mapped IPv6:`::ffff:1.2.3.4`
  const v4mapMatch = ip.match(/^(.*:)?([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)$/);
  let normalized = ip;
  if (v4mapMatch) {
    const v4int = ipv4ToInt(v4mapMatch[2] ?? "");
    if (v4int === null) return null;
    const v4hex = v4int.toString(16).padStart(8, "0");
    normalized = `${v4mapMatch[1] ?? ""}${v4hex.slice(0, 4)}:${v4hex.slice(4)}`;
  }
  // 展开 `::` → 中间补零
  let parts: string[];
  if (normalized.includes("::")) {
    const [l, r] = normalized.split("::", 2);
    const lp = l ? l.split(":") : [];
    const rp = r ? r.split(":") : [];
    const missing = 8 - lp.length - rp.length;
    if (missing < 0) return null;
    parts = [...lp, ...Array(missing).fill("0"), ...rp];
  } else {
    parts = normalized.split(":");
  }
  if (parts.length !== 8) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return null;
    n = (n << 16n) | BigInt(Number.parseInt(p, 16));
  }
  return n;
}

function ipInCidrV4(ip: string, cidr: string): boolean {
  const [base, bitsStr] = cidr.split("/", 2);
  const bits = Number(bitsStr);
  const ipInt = ipv4ToInt(ip);
  const baseInt = ipv4ToInt(base ?? "");
  if (ipInt === null || baseInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function ipInCidrV6(ip: string, cidr: string): boolean {
  const [base, bitsStr] = cidr.split("/", 2);
  const bits = Number(bitsStr);
  const ipBig = ipv6ToBigInt(ip);
  const baseBig = ipv6ToBigInt(base ?? "");
  if (ipBig === null || baseBig === null || !Number.isInteger(bits) || bits < 0 || bits > 128) return false;
  if (bits === 0) return true;
  const mask = bits === 128 ? ((1n << 128n) - 1n) : (((1n << BigInt(bits)) - 1n) << BigInt(128 - bits));
  return (ipBig & mask) === (baseBig & mask);
}

export function isCloudflareIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return CF_IPV4_CIDRS.some((c) => ipInCidrV4(ip, c));
  if (v === 6) {
    // 允许 IPv4-mapped 形式:`::ffff:a.b.c.d` → 按 IPv4 判
    const v4 = ip.match(/^::ffff:([0-9.]+)$/i);
    if (v4) return CF_IPV4_CIDRS.some((c) => ipInCidrV4(v4[1] ?? "", c));
    return CF_IPV6_CIDRS.some((c) => ipInCidrV6(ip, c));
  }
  return false;
}

/** 归一化 IPv4-mapped IPv6(`::ffff:1.2.3.4` → `1.2.3.4`),避免 rate-limit 双桶。 */
export function normalizeClientIp(ip: string): string {
  const m = ip.match(/^::ffff:([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)$/i);
  return m?.[1] ? m[1] : ip;
}


/** Preserve missing and non-IP socket labels exactly; only map valid IPv4-mapped addresses. */
export function normalizeSocketAddress(rawSocketIp: string): string {
  return isIP(rawSocketIp) ? normalizeClientIp(rawSocketIp) : rawSocketIp;
}

// 导出给测试用,不是 public API
export const __internal_clientIp = { ipv4ToInt, ipv6ToBigInt, ipInCidrV4, ipInCidrV6, isCloudflareIp, normalizeClientIp };
