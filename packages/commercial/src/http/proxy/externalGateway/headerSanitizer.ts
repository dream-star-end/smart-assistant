/**
 * Zero-trust inbound header filter & API key URL/string redactor for the external Developer API gateway.
 *
 * Security invariant: NO caller fingerprint, IP forwarding header, cookie, browser origin, SDK header,
 * or API key credential is EVER forwarded upstream to any OAuth pool or static provider.
 */

import type { IncomingHttpHeaders } from 'node:http'

const BLOCKED_EXACT_HEADERS = new Set([
  'user-agent',
  'accept-language',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'true-client-ip',
  'forwarded',
  'origin',
  'referer',
  'cookie',
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'x-request-id',
  'x-trace-id',
])

const BLOCKED_PREFIXES = [
  'x-forwarded-',
  'x-stainless-',
  'cf-',
  'sec-ch-',
  'sec-fetch-',
  'x-openclaude-',
]

/** Strictly allowlisted non-identifying request headers. */
const SAFE_ALLOWLIST_HEADERS = new Set(['content-type', 'accept', 'anthropic-version'])

export function isBlockedInboundHeader(name: string): boolean {
  const lower = name.toLowerCase()
  if (BLOCKED_EXACT_HEADERS.has(lower)) return true
  for (const prefix of BLOCKED_PREFIXES) {
    if (lower.startsWith(prefix)) return true
  }
  return false
}

/**
 * Returns ONLY explicitly allowlisted non-fingerprint headers.
 * All caller identity/IP/UA/SDK/cookie/auth headers are stripped.
 */
export function sanitizeInboundHeaders(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.toLowerCase()
    if (isBlockedInboundHeader(key)) continue
    if (!SAFE_ALLOWLIST_HEADERS.has(key)) continue
    const val = Array.isArray(rawValue) ? rawValue[0] : rawValue
    if (typeof val === 'string' && val.trim().length > 0) {
      out[key] = val.trim()
    }
  }
  return out
}

const API_KEY_LITERAL_RE = /\b(?:sk-oc|oc-cc)\.[0-9a-z]{8}\.[0-9a-f]{48}\b/gi

/**
 * Redacts `?key=...` / `&key=...` query parameter values and any embedded API keys from a URL string.
 * Safe for logging even on malformed URLs.
 */
export function redactApiKeyFromUrl(url: string): string {
  if (!url) return url
  let result = url
  if (result.includes('?')) {
    result = result.replace(/([?&]key=)[^&#]*/gi, '$1[REDACTED]')
  }
  return result.replace(API_KEY_LITERAL_RE, '[REDACTED_API_KEY]')
}

/** Redacts any plaintext API key tokens from arbitrary log/error text. */
export function redactApiKeyText(text: string): string {
  return text.replace(API_KEY_LITERAL_RE, '[REDACTED_API_KEY]')
}
