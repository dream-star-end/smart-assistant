/**
 * Master-side Remote MCP (Streamable HTTP / SSE) JSON-RPC 2.0 client.
 *
 * Security invariants:
 * - Credentials stay strictly on Master and are injected only on outbound Master requests.
 * - Strict SSRF protection: enforces https:// by default (explicit dev host allowlist optional),
 *   rejects userinfo/fragments/IP literals, resolves DNS and verifies ALL A/AAAA records are
 *   global unicast, and pins the validated IP via `pinnedHttpsFetch` (redirect: 'error').
 * - Bounded response body reads prevent upstream OOM / amplification attacks.
 */

import {
  type DnsResolver,
  type PinnedFetchDeps,
  assertHostnameShape,
  pinnedHttpsFetch,
} from '../connectors/outboundPolicy.js'
import { ConnectorError } from '../connectors/errors.js'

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
export const DEFAULT_MCP_TIMEOUT_MS = 25_000
export const MAX_MCP_LIST_RESPONSE_BYTES = 1 * 1024 * 1024
export const MAX_MCP_CALL_RESPONSE_BYTES = 2 * 1024 * 1024
export const MAX_MCP_TOOLS = 200
const MAX_TOOL_PAGES = 10
const MAX_URL_LENGTH = 1024
const MAX_CUSTOM_HEADERS = 20
const MAX_CUSTOM_QUERY_PARAMS = 10
const MAX_QUERY_PARAM_VALUE_LENGTH = 512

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
  const envRaw = (deps?.env ?? process.env).OPENCLAUDE_REMOTE_MCP_ALLOW_HTTP_HOSTS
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

function redactError(err: unknown, authQueryParams: Record<string, string>): unknown {
  if (Object.keys(authQueryParams).length === 0) return err
  if (err instanceof RemoteMcpError) {
    const cleanMsg = redactQueryParamValues(err.message, authQueryParams)
    if (cleanMsg !== err.message) {
      return new RemoteMcpError(err.code, cleanMsg, err.httpStatus)
    }
  }
  return err
}

async function performGuardedFetch(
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

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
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

interface JsonRpcResponseEnvelope {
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

function parseJsonRpcFromResponseBody(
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

function checkHttpStatus(status: number, bodyHint: string): void {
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

interface McpSessionTransport {
  request(method: string, params?: Record<string, unknown>, maxBytes?: number): Promise<unknown>
  notify(method: string, params?: Record<string, unknown>): Promise<void>
  close(): Promise<void>
}

function createStreamableHttpTransport(
  targetUrl: URL,
  allowPlainHttp: boolean,
  authHeaders: Record<string, string>,
  deps: RemoteMcpClientDeps,
  signal: AbortSignal,
): McpSessionTransport {
  let sessionId: string | null = null
  let nextId = 1

  const sendPost = async (
    payload: Record<string, unknown>,
    expectedId: number | null,
    maxBytes: number,
  ): Promise<unknown> => {
    const headers: Record<string, string> = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...authHeaders,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    }
    const resp = await performGuardedFetch(
      targetUrl,
      allowPlainHttp,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      deps,
      signal,
    )
    const returnedSession = resp.headers.get('mcp-session-id')
    if (returnedSession && returnedSession.trim()) {
      sessionId = returnedSession.trim()
    }
    if (expectedId === null) {
      // Notification: consume/cancel body cleanly and ignore non-fatal status.
      try {
        await resp.body?.cancel()
      } catch {
        // ignore
      }
      return undefined
    }
    const text = await readBoundedText(resp, maxBytes)
    checkHttpStatus(resp.status, text)
    if (!text.trim()) {
      throw new RemoteMcpError('PROTOCOL_ERROR', 'Remote MCP server returned empty body', 502)
    }
    const contentType = resp.headers.get('content-type') ?? 'application/json'
    const env = parseJsonRpcFromResponseBody(text, contentType, expectedId)
    if (env.error) {
      const code = env.error.code
      if (code === -32001 || code === 401 || code === 403) {
        throw new RemoteMcpError(
          'UPSTREAM_AUTH_FAILED',
          env.error.message || 'Remote MCP authentication failed',
          502,
        )
      }
      throw new RemoteMcpError(
        'UPSTREAM_ERROR',
        env.error.message || `Remote MCP JSON-RPC error (${code ?? 'unknown'})`,
        502,
      )
    }
    return env.result
  }

  return {
    async request(method, params, maxBytes = MAX_MCP_LIST_RESPONSE_BYTES) {
      const id = nextId++
      return sendPost(
        { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) },
        id,
        maxBytes,
      )
    },
    async notify(method, params) {
      try {
        await sendPost(
          { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) },
          null,
          64 * 1024,
        )
      } catch {
        // Notifications are best-effort for stateless MCP servers.
      }
    },
    async close() {
      // Stateless / request-scoped HTTP transport requires no teardown.
    },
  }
}

/**
 * Legacy MCP SSE transport:
 * 1) GET baseUrl with Accept: text/event-stream
 * 2) Wait for `event: endpoint` carrying relative/same-origin POST path
 * 3) POST JSON-RPC to messageEndpoint; read response from POST body or open SSE stream
 */
async function createLegacySseTransport(
  baseUrl: URL,
  allowPlainHttp: boolean,
  authHeaders: Record<string, string>,
  deps: RemoteMcpClientDeps,
  signal: AbortSignal,
): Promise<McpSessionTransport> {
  const sseAbort = new AbortController()
  const combinedSignal = AbortSignal.any([signal, sseAbort.signal])

  const getResp = await performGuardedFetch(
    baseUrl,
    allowPlainHttp,
    {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        ...authHeaders,
      },
    },
    deps,
    combinedSignal,
  )

  if (getResp.status === 401 || getResp.status === 403) {
    await getResp.body?.cancel().catch(() => {})
    throw new RemoteMcpError(
      'UPSTREAM_AUTH_FAILED',
      `Remote MCP SSE endpoint rejected credentials (HTTP ${getResp.status})`,
      502,
    )
  }

  // Some servers configured as 'sse' actually speak Streamable HTTP on POST directly.
  if (getResp.status === 405 || !getResp.body || typeof getResp.body.getReader !== 'function') {
    await getResp.body?.cancel().catch(() => {})
    return createStreamableHttpTransport(baseUrl, allowPlainHttp, authHeaders, deps, signal)
  }

  if (getResp.status < 200 || getResp.status >= 300) {
    const errBody = await readBoundedText(getResp, 8 * 1024).catch(() => '')
    checkHttpStatus(getResp.status, errBody)
  }

  const reader = getResp.body.getReader()
  const decoder = new TextDecoder()
  let sseBuffer = ''
  let sseBytesRead = 0
  const maxSseBytes = deps.maxResponseBytes ?? MAX_MCP_CALL_RESPONSE_BYTES
  const pendingEvents: Array<{ event: string; data: string }> = []

  const pumpNextEvent = async (): Promise<{ event: string; data: string } | null> => {
    if (pendingEvents.length > 0) return pendingEvents.shift()!
    while (true) {
      const normalized = sseBuffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      const sepIdx = normalized.indexOf('\n\n')
      if (sepIdx >= 0) {
        const block = normalized.slice(0, sepIdx)
        sseBuffer = normalized.slice(sepIdx + 2)
        const parsed = parseSseEvents(block)
        if (parsed.length > 0) {
          pendingEvents.push(...parsed)
          return pendingEvents.shift()!
        }
        continue
      }
      const { done, value } = await reader.read()
      if (done) {
        if (sseBuffer.trim()) {
          const parsed = parseSseEvents(sseBuffer)
          sseBuffer = ''
          if (parsed.length > 0) {
            pendingEvents.push(...parsed)
            return pendingEvents.shift()!
          }
        }
        return null
      }
      if (value) {
        sseBytesRead += value.byteLength
        if (sseBytesRead > maxSseBytes) {
          throw new RemoteMcpError(
            'RESPONSE_TOO_LARGE',
            `Remote MCP SSE stream exceeded ${maxSseBytes} byte limit`,
            502,
          )
        }
        sseBuffer += decoder.decode(value, { stream: true })
      }
    }
  }

  // Wait for initial `endpoint` event
  let postUrl: URL | null = null
  for (let attempts = 0; attempts < 32; attempts++) {
    const ev = await pumpNextEvent()
    if (!ev) break
    if (ev.event === 'endpoint' && ev.data.trim()) {
      let resolved: URL
      try {
        resolved = new URL(ev.data.trim(), baseUrl)
      } catch {
        throw new RemoteMcpError('PROTOCOL_ERROR', 'Invalid SSE endpoint URL', 502)
      }
      // Security: SSE endpoint event MUST stay on the same origin to prevent SSRF redirect!
      if (resolved.origin !== baseUrl.origin) {
        throw new RemoteMcpError(
          'SSRF_BLOCKED',
          'SSE endpoint event attempted cross-origin redirect',
          403,
        )
      }
      postUrl = resolved
      break
    }
  }

  if (!postUrl) {
    sseAbort.abort()
    await reader.cancel().catch(() => {})
    reader.releaseLock()
    throw new RemoteMcpError('PROTOCOL_ERROR', 'SSE server did not emit an endpoint event', 502)
  }

  let nextId = 1
  const bufferedMessages = new Map<number, JsonRpcResponseEnvelope>()

  const waitForSseJsonRpc = async (expectedId: number): Promise<JsonRpcResponseEnvelope> => {
    const cached = bufferedMessages.get(expectedId)
    if (cached) {
      bufferedMessages.delete(expectedId)
      return cached
    }
    for (let i = 0; i < 128; i++) {
      const ev = await pumpNextEvent()
      if (!ev) break
      if (ev.event !== 'message') continue
      try {
        const parsed = JSON.parse(ev.data) as JsonRpcResponseEnvelope
        if (typeof parsed.id === 'number') {
          if (parsed.id === expectedId) return parsed
          bufferedMessages.set(parsed.id, parsed)
        }
      } catch {
        // ignore non-JSON events
      }
    }
    throw new RemoteMcpError(
      'PROTOCOL_ERROR',
      'SSE stream closed before delivering JSON-RPC response',
      502,
    )
  }

  return {
    async request(method, params, maxBytes = MAX_MCP_LIST_RESPONSE_BYTES) {
      const id = nextId++
      const resp = await performGuardedFetch(
        postUrl!,
        allowPlainHttp,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            ...authHeaders,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
        },
        deps,
        combinedSignal,
      )
      const text = await readBoundedText(resp, maxBytes)
      checkHttpStatus(resp.status, text)

      let env: JsonRpcResponseEnvelope
      if (resp.status === 202 || !text.trim()) {
        env = await waitForSseJsonRpc(id)
      } else {
        env = parseJsonRpcFromResponseBody(
          text,
          resp.headers.get('content-type') ?? 'application/json',
          id,
        )
      }
      if (env.error) {
        const code = env.error.code
        if (code === -32001 || code === 401 || code === 403) {
          throw new RemoteMcpError(
            'UPSTREAM_AUTH_FAILED',
            env.error.message || 'Remote MCP authentication failed',
            502,
          )
        }
        throw new RemoteMcpError(
          'UPSTREAM_ERROR',
          env.error.message || `Remote MCP JSON-RPC error (${code ?? 'unknown'})`,
          502,
        )
      }
      return env.result
    },
    async notify(method, params) {
      try {
        const resp = await performGuardedFetch(
          postUrl!,
          allowPlainHttp,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...authHeaders,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              method,
              ...(params !== undefined ? { params } : {}),
            }),
          },
          deps,
          combinedSignal,
        )
        await resp.body?.cancel().catch(() => {})
      } catch {
        // best-effort
      }
    },
    async close() {
      sseAbort.abort()
      await reader.cancel().catch(() => {})
      try {
        reader.releaseLock()
      } catch {
        // ignore
      }
    },
  }
}

function sanitizeToolSummary(raw: unknown): RemoteMcpToolSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const name = typeof obj.name === 'string' ? obj.name.trim() : ''
  if (!name || name.length > 256) return null
  const description =
    typeof obj.description === 'string' ? obj.description.trim().slice(0, 500) : ''
  const inputSchema =
    obj.inputSchema && typeof obj.inputSchema === 'object' && !Array.isArray(obj.inputSchema)
      ? (obj.inputSchema as Record<string, unknown>)
      : undefined
  return {
    name,
    description,
    ...(inputSchema ? { inputSchema } : {}),
  }
}

async function openInitializedSession(
  target: RemoteMcpServerTarget,
  deps: RemoteMcpClientDeps,
  signal: AbortSignal,
): Promise<{
  transport: McpSessionTransport
  protocolVersion: string
  serverInfo?: RemoteMcpServerInfo
  authQueryParams: Record<string, string>
}> {
  const { url, allowPlainHttp } = validateRemoteMcpUrl(target.url, deps)
  const authHeaders = buildAuthHeaders(target.credentials)
  const authQueryParams = buildAuthQueryParams(target.credentials)
  const requestUrl = applyAuthQueryParams(url, authQueryParams)
  let transport: McpSessionTransport
  try {
    transport =
      target.transport === 'sse'
        ? await createLegacySseTransport(requestUrl, allowPlainHttp, authHeaders, deps, signal)
        : createStreamableHttpTransport(requestUrl, allowPlainHttp, authHeaders, deps, signal)
  } catch (err) {
    throw redactError(err, authQueryParams)
  }

  try {
    const initResult = (await transport.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'openclaude-master', version: '5.0.0' },
      },
      deps.maxResponseBytes ?? MAX_MCP_LIST_RESPONSE_BYTES,
    )) as Record<string, unknown> | undefined

    await transport.notify('notifications/initialized')

    const protocolVersion =
      typeof initResult?.protocolVersion === 'string'
        ? initResult.protocolVersion
        : MCP_PROTOCOL_VERSION
    const rawInfo = initResult?.serverInfo
    const serverInfo: RemoteMcpServerInfo | undefined =
      rawInfo && typeof rawInfo === 'object' && !Array.isArray(rawInfo)
        ? {
            name:
              typeof (rawInfo as Record<string, unknown>).name === 'string'
                ? String((rawInfo as Record<string, unknown>).name).slice(0, 128)
                : undefined,
            version:
              typeof (rawInfo as Record<string, unknown>).version === 'string'
                ? String((rawInfo as Record<string, unknown>).version).slice(0, 64)
                : undefined,
          }
        : undefined
    return { transport, protocolVersion, serverInfo, authQueryParams }
  } catch (err) {
    await transport.close().catch(() => {})
    throw redactError(err, authQueryParams)
  }
}

/**
 * Probe a Remote MCP server: `initialize` -> `notifications/initialized` -> `tools/list`.
 */
export async function probeRemoteMcpServer(
  target: RemoteMcpServerTarget,
  deps: RemoteMcpClientDeps = {},
): Promise<RemoteMcpProbeResult> {
  const startedAt = Date.now()
  const timeoutMs = deps.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS
  const signal = AbortSignal.timeout(timeoutMs)

  const session = await openInitializedSession(target, deps, signal)
  try {
    const tools: RemoteMcpToolSummary[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const listResult = (await session.transport.request(
        'tools/list',
        cursor ? { cursor } : {},
        deps.maxResponseBytes ?? MAX_MCP_LIST_RESPONSE_BYTES,
      )) as Record<string, unknown> | undefined
      const rawTools = Array.isArray(listResult?.tools) ? listResult.tools : []
      for (const item of rawTools) {
        const clean = sanitizeToolSummary(item)
        if (clean) {
          tools.push(clean)
          if (tools.length >= MAX_MCP_TOOLS) break
        }
      }
      if (tools.length >= MAX_MCP_TOOLS) break
      const nextCursor =
        typeof listResult?.nextCursor === 'string' && listResult.nextCursor.trim()
          ? listResult.nextCursor.trim()
          : undefined
      if (!nextCursor) break
      cursor = nextCursor
    }

    return {
      ok: true,
      protocolVersion: session.protocolVersion,
      ...(session.serverInfo ? { serverInfo: session.serverInfo } : {}),
      tools,
      latencyMs: Math.max(0, Date.now() - startedAt),
    }
  } catch (err) {
    throw redactError(err, session.authQueryParams)
  } finally {
    await session.transport.close().catch(() => {})
  }
}

/**
 * Call a tool on a Remote MCP server: `initialize` -> `tools/call`.
 * Enforces bounded response size to prevent OOM.
 */
export async function callRemoteMcpTool(
  target: RemoteMcpServerTarget,
  toolName: string,
  args: Record<string, unknown> = {},
  deps: RemoteMcpClientDeps = {},
): Promise<RemoteMcpCallResult> {
  const cleanName = typeof toolName === 'string' ? toolName.trim() : ''
  if (!cleanName || cleanName.length > 256) {
    throw new RemoteMcpError('BAD_REQUEST', 'tool name must be a non-empty string')
  }
  const timeoutMs = deps.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS
  const maxBytes = deps.maxResponseBytes ?? MAX_MCP_CALL_RESPONSE_BYTES
  const signal = AbortSignal.timeout(timeoutMs)

  const session = await openInitializedSession(target, deps, signal)
  try {
    const raw = (await session.transport.request(
      'tools/call',
      { name: cleanName, arguments: args ?? {} },
      maxBytes,
    )) as Record<string, unknown> | undefined

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { content: [{ type: 'text', text: JSON.stringify(raw ?? null) }] }
    }
    const content = Array.isArray(raw.content) ? raw.content : []
    return {
      content,
      ...(raw.structuredContent !== undefined ? { structuredContent: raw.structuredContent } : {}),
      ...(typeof raw.isError === 'boolean' ? { isError: raw.isError } : {}),
    }
  } catch (err) {
    throw redactError(err, session.authQueryParams)
  } finally {
    await session.transport.close().catch(() => {})
  }
}
