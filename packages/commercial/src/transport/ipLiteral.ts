import { isIP } from 'node:net'

/** No DNS, trimming, bracket removal or mapped-v4 conversion. Only the caller
 * that stores a client fingerprint should collapse mapped addresses. */
export function parseIpLiteral(ip: string): { ip: string; family: 4 | 6 } | null {
  const family = isIP(ip)
  return family === 4 || family === 6 ? { ip, family } : null
}

/**
 * A client address safe to store on refresh_tokens.client_ip.
 * Blank, invalid, and wildcard values are an incomplete fingerprint (null).
 * IPv4-mapped IPv6 is stored as dotted IPv4 so the two spellings compare equal.
 */
export function validClientIp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!isIP(trimmed)) return null;
  if (trimmed === "0.0.0.0" || trimmed === "::") return null;
  const mapped = /^::ffff:([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)$/i.exec(trimmed);
  return mapped?.[1] ?? trimmed;
}
