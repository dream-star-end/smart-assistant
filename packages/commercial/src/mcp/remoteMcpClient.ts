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

import { REMOTE_MCP_CALL_TIMEOUT_MS } from '../connectors/outboundPolicy.js'
import {
  applyAuthQueryParams,
  buildAuthHeaders,
  buildAuthQueryParams,
  checkHttpStatus,
  DEFAULT_MCP_TIMEOUT_MS,
  type JsonRpcResponseEnvelope,
  MAX_MCP_CALL_RESPONSE_BYTES,
  MAX_MCP_LIST_RESPONSE_BYTES,
  MAX_MCP_TOOLS,
  MAX_TOOL_PAGES,
  MCP_PROTOCOL_VERSION,
  parseJsonRpcFromResponseBody,
  parseSseEvents,
  performGuardedFetch,
  readBoundedText,
  redactError,
  type RemoteMcpAuthType,
  type RemoteMcpCallResult,
  type RemoteMcpClientDeps,
  type RemoteMcpCredentials,
  RemoteMcpError,
  type RemoteMcpErrorCode,
  type RemoteMcpProbeResult,
  type RemoteMcpServerInfo,
  type RemoteMcpServerTarget,
  type RemoteMcpToolSummary,
  type RemoteMcpTransport,
  validateRemoteMcpUrl,
} from './remoteMcpClientHelpers.js'

export {
  applyAuthQueryParams,
  buildAuthHeaders,
  buildAuthQueryParams,
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_CALL_RESPONSE_BYTES,
  MAX_MCP_LIST_RESPONSE_BYTES,
  MAX_MCP_TOOLS,
  MCP_PROTOCOL_VERSION,
  parseSseEvents,
  RemoteMcpError,
  validateRemoteMcpUrl,
  type RemoteMcpAuthType,
  type RemoteMcpCallResult,
  type RemoteMcpClientDeps,
  type RemoteMcpCredentials,
  type RemoteMcpErrorCode,
  type RemoteMcpProbeResult,
  type RemoteMcpServerInfo,
  type RemoteMcpServerTarget,
  type RemoteMcpToolSummary,
  type RemoteMcpTransport,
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
  const timeoutMs = deps.timeoutMs ?? REMOTE_MCP_CALL_TIMEOUT_MS
  const maxBytes = deps.maxResponseBytes ?? MAX_MCP_CALL_RESPONSE_BYTES
  const signal = AbortSignal.timeout(timeoutMs)

  const session = await openInitializedSession(target, { ...deps, operation: 'remote-mcp-call' }, signal)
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
