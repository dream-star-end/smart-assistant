/** Header projection shared by the Codex relay and its behavioral release proof. */
import type { IncomingMessage } from 'node:http'

export const CODEX_UPSTREAM_AUTH_HEADER = 'x-openclaude-upstream-authorization'

export const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const SAFE_UPSTREAM_REQUEST_HEADERS = new Set([
  'accept',
  'accept-language',
  'content-type',
  'openai-beta',
  'openai-organization',
  'openai-project',
  'user-agent',
  // chatgpt.com/backend-api/codex(official_oauth 数据面)必需的非敏感请求元数据:
  // codex CLI 在 ChatGPT auth 模式下随请求发送 chatgpt-account-id(选择 workspace)、
  // originator / session_id / conversation_id(客户端指纹与会话关联)。均非凭证。
  'chatgpt-account-id',
  'originator',
  // Modern Codex uses session-id for ChatGPT cache affinity and thread-id
  // for thread correlation. These IDs are metadata, never credentials.
  'session-id',
  'thread-id',
  'session_id',
  'conversation_id',
  // Codex 0.144+ uses these headers for within-turn sticky routing and the
  // Responses Lite request path. They contain routing state/capability only;
  // broader client-correlation headers intentionally remain blocked.
  'x-codex-turn-state',
  'x-codex-routing-hint',
  'x-openai-internal-codex-responses-lite',
  // Standard Streamable HTTP MCP transport metadata used by Codex CLI's
  // hosted codex_apps (/ps/mcp) client when OC_CODEX_RELAY_APPS_PLUGINS is on.
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
])

export const CODEX_EXTERNAL_DEFAULT_USER_AGENT = 'codex_cli_rs/0.180.0 (Linux; x86_64)'
export const CODEX_EXTERNAL_DEFAULT_ORIGINATOR = 'codex_cli_rs'

function appendHeader(headers: Headers, key: string, value: string | string[] | undefined): void {
  if (value === undefined) return
  if (Array.isArray(value)) {
    for (const v of value) headers.append(key, v)
    return
  }
  headers.set(key, value)
}

export function buildUpstreamHeaders(
  req: IncomingMessage,
  opts?: { acceptLanguageOverride?: string },
): Headers {
  const headers = new Headers()
  for (const [rawKey, rawValue] of Object.entries(req.headers)) {
    const key = rawKey.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(key)) continue
    if (key === 'host' || key === 'content-length') continue
    if (key === 'authorization' || key === CODEX_UPSTREAM_AUTH_HEADER) continue
    if (key.startsWith('x-openclaude-')) continue
    if (!SAFE_UPSTREAM_REQUEST_HEADERS.has(key)) continue
    appendHeader(headers, rawKey, rawValue)
  }
  if (typeof opts?.acceptLanguageOverride === 'string' && opts.acceptLanguageOverride.trim()) {
    headers.set('accept-language', opts.acceptLanguageOverride.trim())
  }
  const upstreamAuth = req.headers[CODEX_UPSTREAM_AUTH_HEADER]
  if (typeof upstreamAuth === 'string' && upstreamAuth.trim().length > 0) {
    headers.set('authorization', upstreamAuth)
  }
  // Avoid response decompression/header mismatch surprises in the relay. SSE
  // and JSON streaming work fine with identity encoding.
  headers.set('accept-encoding', 'identity')
  return headers
}

/**
 * Zero-trust header constructor for external Developer API Codex calls.
 * Accepts ONLY explicit structured options — never copies headers from external IncomingMessage.
 */
export function buildExternalCodexHeaders(opts: {
  upstreamAuth: string
  chatgptAccountId?: string | null
  acceptLanguage: string
  sessionId: string
  originator?: string
  userAgent?: string
}): Headers {
  const trimmedAuth = opts.upstreamAuth.trim()
  if (!trimmedAuth) {
    throw new TypeError('upstreamAuth must be a non-empty string')
  }
  const authValue = /^bearer\s+/i.test(trimmedAuth) ? trimmedAuth : `Bearer ${trimmedAuth}`
  const acceptLanguage = opts.acceptLanguage.trim()
  if (!acceptLanguage) {
    throw new TypeError('acceptLanguage must be a non-empty string')
  }
  const sessionId = opts.sessionId.trim()
  if (!sessionId) {
    throw new TypeError('sessionId must be a non-empty string')
  }

  const headers = new Headers()
  headers.set('authorization', authValue)
  headers.set('content-type', 'application/json')
  headers.set('accept', 'text/event-stream')
  headers.set('accept-encoding', 'identity')
  headers.set('accept-language', acceptLanguage)
  headers.set('user-agent', opts.userAgent?.trim() || CODEX_EXTERNAL_DEFAULT_USER_AGENT)
  headers.set('originator', opts.originator?.trim() || CODEX_EXTERNAL_DEFAULT_ORIGINATOR)
  headers.set('session_id', sessionId)
  headers.set('session-id', sessionId)
  if (typeof opts.chatgptAccountId === 'string' && opts.chatgptAccountId.trim().length > 0) {
    headers.set('chatgpt-account-id', opts.chatgptAccountId.trim())
  }
  return headers
}
