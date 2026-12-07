/**
 * ocRemoteMcpClient — container-side client for Master's Remote MCP internal proxy
 * (`/v3/mcp/servers`, `/v3/mcp/servers/probe`, and `/v3/mcp/servers/:slug/call`).
 *
 * Security invariant ("credentials never enter containers"):
 * - Authenticates to Master solely with the container identity bearer token via
 *   `resolveConnectorEndpoint()` (same paired env/file contract as `oc-connect`).
 * - Third-party MCP Bearer tokens and custom headers never leave Master.
 */

import {
  CONNECTOR_BAD_RESPONSE,
  CONNECTOR_RPC_HTTP,
  CONNECTOR_RPC_NETWORK,
  CONNECTOR_RPC_TIMEOUT,
  ConnectorError,
  resolveConnectorEndpoint,
} from './ocConnectorsClient.js'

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

export interface ProbeContainerRemoteMcpInput {
  url: string
  transport?: ContainerRemoteMcpTransport
}

export interface AddContainerRemoteMcpInput {
  name: string
  url: string
  slug?: string
  transport?: ContainerRemoteMcpTransport
}

export interface AddContainerRemoteMcpResult {
  server: ContainerRemoteMcpServerSummary
  probe: ContainerRemoteMcpProbeResult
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

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_ERROR_BODY_CHARS = 4096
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
  env: NodeJS.ProcessEnv = process.env,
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
    opts,
  )
  if (!data?.result) {
    throw new ConnectorError(CONNECTOR_BAD_RESPONSE, 'missing result')
  }
  return data.result
}

/** Probe an unauthenticated public Remote MCP URL via Master's SSRF-guarded internal proxy. */
export async function probeContainerRemoteMcpServer(
  input: ProbeContainerRemoteMcpInput,
  opts: RemoteMcpCallOptions = {},
): Promise<ContainerRemoteMcpProbeResult> {
  const url = typeof input.url === 'string' ? input.url.trim() : ''
  if (!url) {
    throw new RemoteMcpProxyError(CONNECTOR_BAD_RESPONSE, 'missing url')
  }
  const body: Record<string, unknown> = { url }
  if (input.transport) body.transport = input.transport
  const data = await fetchMasterJson<{
    ok?: boolean
    probe?: ContainerRemoteMcpProbeResult
  }>('/v3/mcp/servers/probe', { method: 'POST', body }, opts)
  if (!data?.probe) {
    throw new RemoteMcpProxyError(CONNECTOR_BAD_RESPONSE, 'missing probe result')
  }
  return data.probe
}

/** Mount an unauthenticated public Remote MCP server for this container's user via Master proxy. */
export async function addContainerRemoteMcpServer(
  input: AddContainerRemoteMcpInput,
  opts: RemoteMcpCallOptions = {},
): Promise<AddContainerRemoteMcpResult> {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const url = typeof input.url === 'string' ? input.url.trim() : ''
  if (!name) {
    throw new RemoteMcpProxyError(CONNECTOR_BAD_RESPONSE, 'missing name')
  }
  if (!url) {
    throw new RemoteMcpProxyError(CONNECTOR_BAD_RESPONSE, 'missing url')
  }
  const body: Record<string, unknown> = { name, url }
  if (typeof input.slug === 'string' && input.slug.trim()) {
    body.slug = input.slug.trim()
  }
  if (input.transport) body.transport = input.transport
  const data = await fetchMasterJson<{
    ok?: boolean
    server?: ContainerRemoteMcpServerSummary
    probe?: ContainerRemoteMcpProbeResult
  }>('/v3/mcp/servers', { method: 'POST', body }, opts)
  if (!data?.server || !data?.probe) {
    throw new RemoteMcpProxyError(CONNECTOR_BAD_RESPONSE, 'missing server or probe result')
  }
  return { server: data.server, probe: data.probe }
}
