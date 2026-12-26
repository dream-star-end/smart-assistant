/**
 * Types, validation, redaction, SSRF-guarded fetch, and SSE/JSON-RPC parsing
 * helpers for Remote MCP client (`remoteMcpClient.ts`).
 */

import { remoteMcpHttpHosts } from '../configRegistry/integrationSettings.js'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import {
  type DnsResolver,
  type PinnedFetchDeps,
  assertHostnameShape,
  pinnedHttpsFetch,
} from '../connectors/outboundPolicy.js'
import { ConnectorError } from '../connectors/errors.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'commercial.remote_mcp', tier, unit, rationale, onHit, owner: 'commercial-mcp', value }); return _lim.resolve(id) }

export type RemoteMcpTransport = 'streamable-http' | 'sse'
export type RemoteMcpAuthType = 'none' | 'bearer' | 'headers'

export type RemoteMcpCredentials =
  | { authType: 'none'; queryParams?: Record<string, string> }
  | { authType: 'bearer'; token: string; queryParams?: Record<string, string> }
  | { authType: 'headers'; headers: Record<string, string>; queryParams?: Record<string, string> }

export interface RemoteMcpToolSummary {
  name: string
  description: string
  inputSchema?: Record<string, unknown>
}

export interface RemoteMcpServerInfo {
  name?: string
  version?: string
}

export interface RemoteMcpProbeResult {
  ok: true
  protocolVersion: string
  serverInfo?: RemoteMcpServerInfo
  tools: RemoteMcpToolSummary[]
  latencyMs: number
}

export interface RemoteMcpCallResult {
  content: unknown[]
  structuredContent?: unknown
  isError?: boolean
}

export type RemoteMcpErrorCode =
  | 'INVALID_URL'
  | 'SSRF_BLOCKED'
  | 'BAD_REQUEST'
  | 'UPSTREAM_AUTH_FAILED'
  | 'UPSTREAM_ERROR'
  | 'UPSTREAM_TIMEOUT'
  | 'RESPONSE_TOO_LARGE'
  | 'PROTOCOL_ERROR'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'DISABLED'
  | 'LIMIT_EXCEEDED'

export class RemoteMcpError extends Error {
  readonly code: RemoteMcpErrorCode
  readonly httpStatus: number

  constructor(code: RemoteMcpErrorCode, message: string, httpStatus?: number) {
    super(message)
    this.name = 'RemoteMcpError'
    this.code = code
    this.httpStatus = httpStatus ?? defaultStatusForCode(code)
  }
}

function defaultStatusForCode(code: RemoteMcpErrorCode): number {
  switch (code) {
    case 'INVALID_URL':
    case 'BAD_REQUEST':
      return 400
    case 'SSRF_BLOCKED':
    case 'DISABLED':
      return 403
    case 'NOT_FOUND':
      return 404
    case 'CONFLICT':
      return 409
    case 'LIMIT_EXCEEDED':
      return 429
    case 'UPSTREAM_AUTH_FAILED':
      return 502
    case 'UPSTREAM_TIMEOUT':
      return 504
    case 'RESPONSE_TOO_LARGE':
    case 'UPSTREAM_ERROR':
    case 'PROTOCOL_ERROR':
      return 502
  }
}

export const MCP_PROTOCOL_VERSION = '2025-03-26'
export const DEFAULT_MCP_TIMEOUT_MS = reg('commercial.remote_mcp.default_timeout_ms', 25_000, 'ms', 'Default request timeout for Remote MCP probe and tool calls')
export const MAX_MCP_LIST_RESPONSE_BYTES = reg('commercial.remote_mcp.max_list_response_bytes', 1 * 1024 * 1024, 'bytes', 'Maximum buffered response size for initialize and tools/list calls', 'L0_physical')
export const MAX_MCP_CALL_RESPONSE_BYTES = reg('commercial.remote_mcp.max_call_response_bytes', 2 * 1024 * 1024, 'bytes', 'Maximum buffered response size for tools/call and SSE stream', 'L0_physical')
export const MAX_MCP_TOOLS = reg('commercial.remote_mcp.max_tools', 200, 'tools', 'Maximum tools collected from a single Remote MCP server', 'L2_budget', 'truncate_with_ref')
export const MAX_TOOL_PAGES = reg('commercial.remote_mcp.max_tool_pages', 10, 'pages', 'Maximum pagination rounds for tools/list requests', 'L2_budget', 'truncate_with_ref')
const MAX_URL_LENGTH = reg('commercial.remote_mcp.max_url_length', 1024, 'chars', 'Maximum accepted Remote MCP endpoint URL length')
const MAX_CUSTOM_HEADERS = reg('commercial.remote_mcp.max_custom_headers', 20, 'headers', 'Maximum custom auth headers allowed on Remote MCP server config')
const MAX_CUSTOM_QUERY_PARAMS = reg('commercial.remote_mcp.max_custom_query_params', 10, 'params', 'Maximum custom auth query parameters allowed on Remote MCP server config')
const MAX_QUERY_PARAM_VALUE_LENGTH = reg('commercial.remote_mcp.max_query_param_value_length', 512, 'chars', 'Maximum length of each custom auth query parameter value')

const RESERVED_OUTBOUND_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
])

const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/
const QUERY_PARAM_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/

export interface RemoteMcpClientDeps {
  resolver?: DnsResolver
  fetchImpl?: (input: string, init: Record<string, unknown>) => Promise<Response>
  /** Explicit dev-only allowlist of hostnames permitted over plain http:// (default empty). */
  allowHttpHosts?: readonly string[]
  timeoutMs?: number
  maxResponseBytes?: number
  env?: NodeJS.ProcessEnv
}

export interface RemoteMcpServerTarget {
  url: string
  transport: RemoteMcpTransport
  credentials?: RemoteMcpCredentials
}

function resolveAllowHttpHosts(deps?: RemoteMcpClientDeps): Set<string> {
  const out = new Set<string>()
  for (const h of deps?.allowHttpHosts ?? []) {
    const clean = h.trim().toLowerCase()
    if (clean) out.add(clean)
  }
  const envRaw = remoteMcpHttpHosts(deps?.env)
  if (typeof envRaw === 'string' && envRaw.trim()) {
    for (const part of envRaw.split(',')) {
      const clean = part.trim().toLowerCase()
      if (clean) out.add(clean)
    }
  }
  return out
}

/**
 * Validate a Remote MCP server URL.
 * Rejects non-https (unless host is explicitly allowlisted for local dev), userinfo,
 * fragments, IP literals (for https), and malformed hostnames.
 */
export function validateRemoteMcpUrl(
  rawUrl: string,
  deps?: RemoteMcpClientDeps,
): { url: URL; allowPlainHttp: boolean } {
  if (typeof rawUrl !== 'string') {
    throw new RemoteMcpError('INVALID_URL', 'Server URL must be a string')
  }
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw new RemoteMcpError('INVALID_URL', 'Server URL is empty or too long')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new RemoteMcpError('INVALID_URL', 'Server URL is not a valid URL')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new RemoteMcpError('SSRF_BLOCKED', 'URL must not contain userinfo credentials')
  }
  if (parsed.hash !== '') {
    throw new RemoteMcpError('INVALID_URL', 'URL must not contain a fragment')
  }
  const hostLower = parsed.hostname.toLowerCase()
  const allowHttp = resolveAllowHttpHosts(deps)
  if (parsed.protocol === 'http:') {
    if (!allowHttp.has(hostLower)) {
      throw new RemoteMcpError('SSRF_BLOCKED', 'Remote MCP URL must use https://')
    }
    return { url: parsed, allowPlainHttp: true }
  }
  if (parsed.protocol !== 'https:') {
    throw new RemoteMcpError('SSRF_BLOCKED', 'Remote MCP URL must use https://')
  }
  try {
    assertHostnameShape(parsed.hostname)
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'invalid hostname'
    throw new RemoteMcpError('SSRF_BLOCKED', msg)
  }
  const port = parsed.port === '' ? 443 : Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RemoteMcpError('INVALID_URL', 'Invalid URL port')
  }
  return { url: parsed, allowPlainHttp: false }
}

/** Sanitize and build auth headers from credentials without ever logging values. */
export function buildAuthHeaders(credentials?: RemoteMcpCredentials): Record<string, string> {
  if (!credentials || credentials.authType === 'none') return {}
  if (credentials.authType === 'bearer') {
    const token = credentials.token?.trim()
    if (!token) {
      throw new RemoteMcpError('BAD_REQUEST', 'Bearer token must not be empty')
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: block CRLF header injection
    if (/[\x00-\x1f\x7f]/.test(token)) {
      throw new RemoteMcpError('BAD_REQUEST', 'Bearer token contains invalid control characters')
    }
    return { Authorization: `Bearer ${token}` }
  }
  const entries = Object.entries(credentials.headers ?? {})
  if (entries.length === 0) {
    throw new RemoteMcpError('BAD_REQUEST', 'Custom headers must contain at least one header')
  }
  if (entries.length > MAX_CUSTOM_HEADERS) {
    throw new RemoteMcpError(
      'BAD_REQUEST',
      `Custom headers exceed maximum of ${MAX_CUSTOM_HEADERS}`,
    )
  }
  const out: Record<string, string> = {}
  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.trim()
    if (!HEADER_NAME_RE.test(key)) {
      throw new RemoteMcpError('BAD_REQUEST', `Invalid header name: ${key}`)
    }
    if (RESERVED_OUTBOUND_HEADERS.has(key.toLowerCase())) {
      throw new RemoteMcpError('BAD_REQUEST', `Reserved header '${key}' cannot be set`)
    }
    if (typeof rawVal !== 'string') {
      throw new RemoteMcpError('BAD_REQUEST', `Header '${key}' value must be a string`)
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: block CRLF header injection
    if (/[\x00-\x1f\x7f]/.test(rawVal)) {
      throw new RemoteMcpError('BAD_REQUEST', `Header '${key}' contains control characters`)
    }
    out[key] = rawVal
  }
  return out
}

/** Sanitize and build auth query parameters from credentials without ever echoing values. */
export function buildAuthQueryParams(credentials?: RemoteMcpCredentials): Record<string, string> {
  if (!credentials || credentials.queryParams === undefined) return {}
  if (
    typeof credentials.queryParams !== 'object' ||
    credentials.queryParams === null ||
    Array.isArray(credentials.queryParams)
  ) {
    throw new RemoteMcpError('BAD_REQUEST', 'Query parameters must be a key-value object')
  }
  const entries = Object.entries(credentials.queryParams)
  if (entries.length === 0) return {}
  if (entries.length > MAX_CUSTOM_QUERY_PARAMS) {
    throw new RemoteMcpError(
      'BAD_REQUEST',
      `Query parameters exceed maximum of ${MAX_CUSTOM_QUERY_PARAMS}`,
    )
  }
  const out: Record<string, string> = {}
  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.trim()
    if (!QUERY_PARAM_NAME_RE.test(key)) {
      throw new RemoteMcpError('BAD_REQUEST', `Invalid query parameter name: ${key.slice(0, 64)}`)
    }
    if (typeof rawVal !== 'string') {
      throw new RemoteMcpError('BAD_REQUEST', `Query parameter '${key}' value must be a string`)
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: block control character injection
    if (/[\x00-\x1f\x7f]/.test(rawVal)) {
      throw new RemoteMcpError(
        'BAD_REQUEST',
        `Query parameter '${key}' contains invalid control characters`,
      )
    }
    const val = rawVal.trim()
    if (!val) {
      throw new RemoteMcpError('BAD_REQUEST', `Query parameter '${key}' must not be empty`)
    }
    if (rawVal.length > MAX_QUERY_PARAM_VALUE_LENGTH) {
      throw new RemoteMcpError(
        'BAD_REQUEST',
        `Query parameter '${key}' exceeds maximum length of ${MAX_QUERY_PARAM_VALUE_LENGTH}`,
      )
    }
    out[key] = val
  }
  return out
}

/**
 * Clone `baseUrl` and attach validated auth query parameters via `searchParams.set`,
 * preserving any existing non-secret query parameters (e.g. `format=0`).
 */
export function applyAuthQueryParams(baseUrl: URL, queryParams: Record<string, string>): URL {
  const next = new URL(baseUrl.toString())
  for (const [k, v] of Object.entries(queryParams)) {
    next.searchParams.set(k, v)
  }
  return next
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function redactQueryParamValues(message: string, queryParams: Record<string, string>): string {
  const entries = Object.entries(queryParams)
  if (entries.length === 0 || !message) return message
  let out = message
  for (const [k, v] of entries) {
    if (!v) continue
    const encodedKey = encodeURIComponent(k)
    const encodedVal = encodeURIComponent(v)
    for (const keyVariant of k === encodedKey ? [k] : [k, encodedKey]) {
      for (const valVariant of v === encodedVal ? [v] : [v, encodedVal]) {
        const pairRe = new RegExp(
          `([?&]${escapeRegExp(keyVariant)}=)${escapeRegExp(valVariant)}(?=[&#\\s"')\\]]|$)`,
          'g',
        )
        out = out.replace(pairRe, '$1[REDACTED]')
      }
    }
    if (v.length >= 4) {
      out = out.split(v).join('[REDACTED]')
      if (encodedVal !== v && encodedVal.length >= 4) {
        out = out.split(encodedVal).join('[REDACTED]')
      }
    }
  }
  return out
}

export function redactError(err: unknown, authQueryParams: Record<string, string>): unknown {
  if (Object.keys(authQueryParams).length === 0) return err
  if (err instanceof RemoteMcpError) {
    const cleanMsg = redactQueryParamValues(err.message, authQueryParams)
    if (cleanMsg !== err.message) {
      return new RemoteMcpError(err.code, cleanMsg, err.httpStatus)
    }
  }
  return err
}

export async function performGuardedFetch(
  url: URL,
  allowPlainHttp: boolean,
  init: { method: string; headers?: Record<string, string>; body?: string },
  deps: RemoteMcpClientDeps,
  signal: AbortSignal,
): Promise<Response> {
  if (allowPlainHttp) {
    const doFetch =
      deps.fetchImpl ?? ((input: string, i: Record<string, unknown>) => fetch(input, i as RequestInit))
    try {
      return await doFetch(url.toString(), {
        method: init.method,
        headers: init.headers,
        body: init.body,
        redirect: 'error',
        signal,
      })
    } catch (err) {
      throw mapFetchError(err)
    }
  }

  const fetchDeps: PinnedFetchDeps = {
    resolver: deps.resolver,
    fetchImpl: deps.fetchImpl,
    signal,
  }
  try {
    return await pinnedHttpsFetch(url, init, fetchDeps)
  } catch (err) {
    throw mapFetchError(err)
  }
}

function mapFetchError(err: unknown): RemoteMcpError {
  if (err instanceof RemoteMcpError) return err
  if (err instanceof ConnectorError) {
    if (err.code === 'OUTBOUND_BLOCKED') {
      return new RemoteMcpError('SSRF_BLOCKED', err.message, 403)
    }
    return new RemoteMcpError('UPSTREAM_ERROR', err.message, 502)
  }
  const name = (err as { name?: string })?.name
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new RemoteMcpError('UPSTREAM_TIMEOUT', 'Remote MCP server timed out', 504)
  }
  return new RemoteMcpError(
    'UPSTREAM_ERROR',
    err instanceof Error ? err.message : 'Remote MCP network error',
    502,
  )
}

export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const parsedLen = Number(contentLengthHeader)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      try {
        await response.body?.cancel()
      } catch {
        // ignore
      }
      throw new RemoteMcpError(
        'RESPONSE_TOO_LARGE',
        `Remote MCP response exceeded ${maxBytes} byte limit`,
        502,
      )
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            throw new RemoteMcpError(
              'RESPONSE_TOO_LARGE',
              `Remote MCP response exceeded ${maxBytes} byte limit`,
              502,
            )
          }
          chunks.push(value)
        }
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString(
      'utf8',
    )
  }

  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new RemoteMcpError(
      'RESPONSE_TOO_LARGE',
      `Remote MCP response exceeded ${maxBytes} byte limit`,
      502,
    )
  }
  return text
}

export interface JsonRpcResponseEnvelope {
  jsonrpc?: string
  id?: string | number | null
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

/**
 * Parse SSE text into individual events `{ event, data }`.
 */
export function parseSseEvents(raw: string): Array<{ event: string; data: string }> {
  const events: Array<{ event: string; data: string }> = []
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const blocks = normalized.split('\n\n')
  for (const block of blocks) {
    if (!block.trim()) continue
    let eventName = 'message'
    const dataLines: string[] = []
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue
      const colonIdx = line.indexOf(':')
      const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line
      let value = colonIdx >= 0 ? line.slice(colonIdx + 1) : ''
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') eventName = value || 'message'
      else if (field === 'data') dataLines.push(value)
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: dataLines.join('\n') })
    }
  }
  return events
}

function extractMatchingJsonRpc(
  payload: unknown,
  expectedId: number,
): JsonRpcResponseEnvelope | null {
  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (item && typeof item === 'object' && (item as JsonRpcResponseEnvelope).id === expectedId) {
        return item as JsonRpcResponseEnvelope
      }
    }
    return null
  }
  if (payload && typeof payload === 'object') {
    const env = payload as JsonRpcResponseEnvelope
    if (env.id === expectedId || env.id === undefined || env.id === null) {
      return env
    }
  }
  return null
}

export function parseJsonRpcFromResponseBody(
  bodyText: string,
  contentType: string,
  expectedId: number,
): JsonRpcResponseEnvelope {
  const ct = contentType.toLowerCase()
  if (ct.includes('text/event-stream')) {
    const events = parseSseEvents(bodyText)
    let fallback: JsonRpcResponseEnvelope | null = null
    for (const ev of events) {
      const trimmed = ev.data.trim()
      if (!trimmed || trimmed === '[DONE]') continue
      try {
        const parsed = JSON.parse(trimmed) as unknown
        const matched = extractMatchingJsonRpc(parsed, expectedId)
        if (matched) {
          if (matched.id === expectedId) return matched
          fallback = matched
        }
      } catch {
        // Ignore non-JSON SSE control frames
      }
    }
    if (fallback) return fallback
    throw new RemoteMcpError(
      'PROTOCOL_ERROR',
      'SSE response did not contain a matching JSON-RPC message',
      502,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    throw new RemoteMcpError('PROTOCOL_ERROR', 'Remote MCP server returned non-JSON body', 502)
  }
  const matched = extractMatchingJsonRpc(parsed, expectedId)
  if (!matched) {
    throw new RemoteMcpError('PROTOCOL_ERROR', 'Remote MCP JSON-RPC response id mismatch', 502)
  }
  return matched
}

export function checkHttpStatus(status: number, bodyHint: string): void {
  if (status === 401 || status === 403) {
    throw new RemoteMcpError(
      'UPSTREAM_AUTH_FAILED',
      `Remote MCP server rejected credentials (HTTP ${status})`,
      502,
    )
  }
  if (status < 200 || status >= 300) {
    const snippet = bodyHint.slice(0, 200).replace(/\s+/g, ' ').trim()
    throw new RemoteMcpError(
      'UPSTREAM_ERROR',
      `Remote MCP server returned HTTP ${status}${snippet ? `: ${snippet}` : ''}`,
      502,
    )
  }
}
