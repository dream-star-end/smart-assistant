/**
 * ocRemoteMcpClient — container-side client for Master's Remote MCP internal proxy
 * (`/v3/mcp/servers`, `/v3/mcp/servers/probe`, and `/v3/mcp/servers/:slug/call`).
 *
 * Security invariant ("credentials never enter containers"):
 * - Authenticates to Master solely with the container identity bearer token via
 *   `resolveConnectorEndpoint()` (same paired env/file contract as `oc-connect`).
 * - Third-party MCP Bearer tokens and custom headers never leave Master.
 */

import { createLimitRegistry } from '@openclaude/kernel'
import {
  CONNECTOR_BAD_RESPONSE,
  CONNECTOR_RPC_HTTP,
  CONNECTOR_RPC_NETWORK,
  CONNECTOR_RPC_TIMEOUT,
  ConnectorError,
  resolveConnectorEndpoint,
} from './connectorEndpoint.js'

export type ContainerRemoteMcpTransport = 'streamable-http' | 'sse'

export interface ContainerRemoteMcpTool {
  name: string
  description: string
  inputSchema?: Record<string, unknown>
}

export interface ContainerRemoteMcpServer {
  slug: string
  name: string
  transport: ContainerRemoteMcpTransport
  tools: ContainerRemoteMcpTool[]
  lastProbedAt: string | null
}

export interface ContainerRemoteMcpServerSummary extends ContainerRemoteMcpServer {
  toolCount: number
}

export interface ContainerRemoteMcpServerInfo {
  name?: string
  version?: string
}

export interface ContainerRemoteMcpProbeResult {
  ok: true
  protocolVersion: string
  serverInfo?: ContainerRemoteMcpServerInfo
  tools: ContainerRemoteMcpTool[]
  latencyMs: number
}

export interface RemoteMcpCallOptions {
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  readFile?: (path: string, encoding: BufferEncoding) => string
  timeoutMs?: number
}

/**
 * Extended ConnectorError carrying sanitized Master error metadata (never raw secrets).
 * Remains an `instanceof ConnectorError` for full backward compatibility.
 */
export class RemoteMcpProxyError extends ConnectorError {
  readonly httpStatus?: number
  readonly remoteCode?: string
  readonly remoteMessage?: string

  constructor(
    code: string,
    detail?: string,
    meta?: { httpStatus?: number; remoteCode?: string; remoteMessage?: string },
  ) {
    super(code, detail)
    this.name = 'RemoteMcpProxyError'
    this.httpStatus = meta?.httpStatus
    this.remoteCode = meta?.remoteCode
    this.remoteMessage = meta?.remoteMessage
  }
}

const limits = createLimitRegistry()
limits.register({
  id: 'gateway.remote_mcp_rpc.timeout', domain: 'gateway.remote_mcp_rpc',
  tier: 'L1_protocol', unit: 'ms', value: 60_000, owner: 'gateway',
  rationale: 'Bound Master MCP RPCs when the caller supplies no per-operation deadline',
  onHit: 'fail_loud',
})
limits.register({
  id: 'gateway.remote_mcp_rpc.error_body', domain: 'gateway.remote_mcp_rpc',
  tier: 'L1_protocol', unit: 'chars', value: 4096, owner: 'gateway',
  rationale: 'Cap untrusted error text before parsing and reporting sanitized Master metadata',
  onHit: 'truncate_with_ref',
})
limits.register({
  id: 'gateway.mcp_remote_bridge.default_call_timeout_ms', domain: 'gateway.mcp_remote_bridge',
  tier: 'L1_protocol', unit: 'ms', value: 105_000, owner: 'gateway',
  rationale: 'Allow a 90s Master tool operation plus return time inside the 120s engine window',
  onHit: 'fail_loud',
})
export const DEFAULT_REMOTE_MCP_CALL_TIMEOUT_MS = limits.resolve('gateway.mcp_remote_bridge.default_call_timeout_ms')
const DEFAULT_TIMEOUT_MS = limits.resolve('gateway.remote_mcp_rpc.timeout')
const MAX_ERROR_BODY_CHARS = limits.resolve('gateway.remote_mcp_rpc.error_body')
const REMOTE_CODE_RE = /^[A-Z0-9_]{2,64}$/

function redactContainerToken(text: string, token: string): string {
  if (!text || !token || token.length < 8) return text
  return text.includes(token) ? text.split(token).join('[REDACTED]') : text
}

function collapseControlCharsToSpace(input: string): string {
  let out = ''
  let inCtrl = false
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      if (!inCtrl) {
        out += ' '
        inCtrl = true
      }
    } else {
      out += input[i]
      inCtrl = false
    }
  }
  return out
}

async function parseMasterErrorPayload(
  resp: Response,
  containerToken: string,
): Promise<{ remoteCode?: string; remoteMessage?: string }> {
  let rawText = ''
  try {
    rawText = (await resp.text()).slice(0, MAX_ERROR_BODY_CHARS)
  } catch {
    return {}
  }
  if (!rawText.trim()) return {}
  try {
    const parsed = JSON.parse(rawText) as {
      error?: { code?: unknown; message?: unknown }
      code?: unknown
      message?: unknown
    }
    const rawCode = parsed?.error?.code ?? parsed?.code
    const rawMsg = parsed?.error?.message ?? parsed?.message
    const remoteCode =
      typeof rawCode === 'string' && REMOTE_CODE_RE.test(rawCode.trim())
        ? rawCode.trim()
        : undefined
    const remoteMessage =
      typeof rawMsg === 'string' && rawMsg.trim()
        ? redactContainerToken(
            collapseControlCharsToSpace(rawMsg).trim().slice(0, 400),
            containerToken,
          )
        : undefined
    return {
      ...(remoteCode ? { remoteCode } : {}),
      ...(remoteMessage ? { remoteMessage } : {}),
    }
  } catch {
    return {}
  }
}

/** Non-throwing check whether this container has a valid Master endpoint configured. */
export function hasContainerRemoteMcpEndpoint(
  env?: NodeJS.ProcessEnv,
  readFile?: (path: string, encoding: BufferEncoding) => string,
): boolean {
  try {
    resolveConnectorEndpoint(env, readFile)
    return true
  } catch {
    return false
  }
}

async function fetchMasterJson<T>(
  path: string,
  init: { method: 'GET' | 'POST'; body?: unknown },
  opts: RemoteMcpCallOptions = {},
): Promise<T> {
  const { masterBaseUrl, containerToken } = resolveConnectorEndpoint(opts.env, opts.readFile)
  const doFetch = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const signal = AbortSignal.timeout(timeoutMs)

  let resp: Response
  try {
    resp = await doFetch(`${masterBaseUrl}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${containerToken}`,
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      redirect: 'error',
      signal,
    })
  } catch (err) {
    const name = (err as { name?: string })?.name
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new RemoteMcpProxyError(CONNECTOR_RPC_TIMEOUT)
    }
    throw new RemoteMcpProxyError(CONNECTOR_RPC_NETWORK)
  }

  if (!resp.ok) {
    const meta = await parseMasterErrorPayload(resp, containerToken)
    throw new RemoteMcpProxyError(
      CONNECTOR_RPC_HTTP,
      meta.remoteCode ? `${resp.status} ${meta.remoteCode}` : String(resp.status),
      { httpStatus: resp.status, ...meta },
    )
  }

  try {
    return (await resp.json()) as T
  } catch {
    throw new RemoteMcpProxyError(CONNECTOR_BAD_RESPONSE)
  }
}

/** List enabled Remote MCP servers and their cached tool definitions for this container's user. */
export async function listContainerRemoteMcpServers(
  opts: RemoteMcpCallOptions = {},
): Promise<ContainerRemoteMcpServer[]> {
  const data = await fetchMasterJson<{ servers?: ContainerRemoteMcpServer[] }>(
    '/v3/mcp/servers',
    { method: 'GET' },
    opts,
  )
  return Array.isArray(data?.servers) ? data.servers : []
}

/** Invoke a tool on a user's Remote MCP server via Master proxy (Master injects credentials). */
export async function callContainerRemoteMcpTool(
  slug: string,
  tool: string,
  args: Record<string, unknown> = {},
  opts: RemoteMcpCallOptions = {},
): Promise<{ content: unknown[]; structuredContent?: unknown; isError?: boolean }> {
  const cleanSlug = slug.trim().toLowerCase()
  if (!cleanSlug) throw new ConnectorError(CONNECTOR_BAD_RESPONSE, 'missing slug')
  const data = await fetchMasterJson<{
    ok?: boolean
    result?: { content: unknown[]; structuredContent?: unknown; isError?: boolean }
  }>(
    `/v3/mcp/servers/${encodeURIComponent(cleanSlug)}/call`,
    { method: 'POST', body: { tool, arguments: args } },
    { ...opts, timeoutMs: opts.timeoutMs ?? DEFAULT_REMOTE_MCP_CALL_TIMEOUT_MS },
  )
  if (!data?.result) {
    throw new ConnectorError(CONNECTOR_BAD_RESPONSE, 'missing result')
  }
  return data.result
}

/** Fixed Master endpoint: never accept a URL or arbitrary RPC path here. */
export function probeRemoteMcpRequest(body: Record<string, unknown>, opts: RemoteMcpCallOptions) {
  return fetchMasterJson<{
    ok?: boolean
    probe?: ContainerRemoteMcpProbeResult
  }>('/v3/mcp/servers/probe', { method: 'POST', body }, opts)
}

/** Fixed Master endpoint: never accept a URL or arbitrary RPC path here. */
export function mountRemoteMcpRequest(body: Record<string, unknown>, opts: RemoteMcpCallOptions) {
  return fetchMasterJson<{
    ok?: boolean
    server?: ContainerRemoteMcpServerSummary
    probe?: ContainerRemoteMcpProbeResult
  }>('/v3/mcp/servers', { method: 'POST', body }, opts)
}
