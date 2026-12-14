/**
 * UTF-8 byte-safe bounding and untrusted-text sanitization for L0 read operations (§4.5).
 *
 * Guarantees:
 * - Never splits multi-byte UTF-8 characters or UTF-16 surrogate pairs.
 * - Drops unpaired UTF-16 surrogates, NUL, C0/DEL/C1 control characters.
 * - Enforces explicit UTF-8 byte caps on optional bodies, snippets, instructions, URLs,
 *   tool metadata, and probe errors.
 */

export const READ_TEXT_BYTE_LIMITS = Object.freeze({
  notificationTitle: 512,
  notificationBody: 4_096,
  notificationPageTotalBody: 32_768,
  sessionTitle: 512,
  sessionSnippet: 1_024,
  projectName: 512,
  projectInstructions: 8_192,
  projectAssetName: 512,
  remoteMcpName: 256,
  remoteMcpUrl: 2_048,
  remoteMcpLastError: 512,
  remoteMcpToolName: 128,
  remoteMcpToolDescription: 512,
  remoteMcpMaxTools: 64,
  remoteMcpMaxKeyCount: 64,
  remoteMcpKeyName: 128,
} as const)

export interface BoundTextOptions {
  /** Replace TAB/CR/LF with ASCII space for single-line titles, names, URLs, and error lines. */
  singleLine?: boolean
}

const SENSITIVE_QUERY_KEY_RE =
  /(?:^|[_.-])(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|passwd|pwd|auth|authorization|credential|creds|bearer|signature|sig|key)(?:$|[_.-])/i

function normalizeByteLimit(maxBytes: number): number {
  return Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0
}

function isUnpairedSurrogate(cp: string): boolean {
  if (cp.length !== 1) return false
  const code = cp.charCodeAt(0)
  return code >= 0xd800 && code <= 0xdfff
}

/**
 * Truncates `raw` so its UTF-8 byte length is `<= maxBytes` without splitting
 * multi-byte UTF-8 sequences or UTF-16 surrogate pairs. Any unpaired UTF-16
 * surrogates in the input are dropped so the output is always well-formed.
 */
export function truncateUtf8Bytes(
  raw: string,
  maxBytes: number,
): { value: string; truncated: boolean } {
  const limit = normalizeByteLimit(maxBytes)
  if (raw.length === 0) return { value: '', truncated: false }
  if (limit === 0) return { value: '', truncated: true }

  let bytes = 0
  let out = ''
  let truncated = false
  for (const cp of raw) {
    if (isUnpairedSurrogate(cp)) continue
    const cpBytes = Buffer.byteLength(cp, 'utf8')
    if (bytes + cpBytes > limit) {
      truncated = true
      break
    }
    out += cp
    bytes += cpBytes
  }
  return { value: out, truncated }
}

function sanitizeAndTruncate(
  raw: string,
  maxBytes: number,
  opts?: BoundTextOptions,
): { text: string; truncated: boolean } {
  const limit = normalizeByteLimit(maxBytes)
  if (raw.length === 0) return { text: '', truncated: false }

  const singleLine = opts?.singleLine === true
  let bytes = 0
  let out = ''
  let truncated = false
  for (const cp of raw) {
    if (isUnpairedSurrogate(cp)) continue
    let ch = cp
    if (cp.length === 1) {
      const code = cp.charCodeAt(0)
      if (code < 0x20) {
        if (code === 0x09 || code === 0x0a || code === 0x0d) {
          ch = singleLine ? ' ' : cp
        } else {
          // Strip NUL and dangerous C0 control characters (including ESC).
          continue
        }
      } else if (code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
        // Strip DEL and C1 control characters.
        continue
      }
    }
    const cpBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + cpBytes > limit) {
      truncated = true
      break
    }
    out += ch
    bytes += cpBytes
  }
  return { text: out, truncated }
}

/**
 * Strips NUL / dangerous control characters / unpaired surrogates and truncates
 * to at most `maxBytes` UTF-8 bytes. Returns `''` for nullish input.
 */
export function boundUntrustedText(
  raw: string | null | undefined,
  maxBytes: number,
  opts?: BoundTextOptions,
): string {
  if (raw == null) return ''
  return sanitizeAndTruncate(raw, maxBytes, opts).text
}

/**
 * Variant of `boundUntrustedText` for optional fields that preserves `null` and
 * reports whether byte truncation occurred.
 */
export function boundOptionalUntrustedText(
  raw: string | null | undefined,
  maxBytes: number,
  opts?: BoundTextOptions,
): { text: string; truncated: boolean } | null {
  if (raw == null) return null
  return sanitizeAndTruncate(raw, maxBytes, opts)
}

/**
 * Allowlist-sanitizes an untrusted HTTP(S) URL for read responses:
 * - Only permits `http:` and `https:` schemes (fail-closed `''` otherwise).
 * - Strips userinfo (`username`/`password`), fragment (`hash`), and credential-like query keys.
 * - Bounds the final URL to `maxBytes` UTF-8 bytes.
 */
export function sanitizeUntrustedUrl(
  raw: string | null | undefined,
  maxBytes: number = READ_TEXT_BYTE_LIMITS.remoteMcpUrl,
): string {
  if (raw == null) return ''
  // Remove control chars without prematurely truncating before URL parsing strips userinfo.
  let cleaned = ''
  for (const cp of raw) {
    if (isUnpairedSurrogate(cp)) continue
    if (cp.length === 1) {
      const code = cp.charCodeAt(0)
      if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) continue
    }
    cleaned += cp
  }
  cleaned = cleaned.trim()
  if (cleaned.length === 0) return ''

  let parsed: URL
  try {
    parsed = new URL(cleaned)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''

  parsed.username = ''
  parsed.password = ''
  parsed.hash = ''

  const toDelete: string[] = []
  for (const key of parsed.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEY_RE.test(key)) toDelete.push(key)
  }
  for (const key of toDelete) {
    parsed.searchParams.delete(key)
  }

  return truncateUtf8Bytes(parsed.toString(), maxBytes).value
}
