/**
 * ocRemoteMcpClient — container-side client for Master's Remote MCP internal proxy
 * (`/v3/mcp/servers` and `/v3/mcp/servers/:slug/call`).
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

export interface ContainerRemoteMcpTool {
  name: string
  description: string
  inputSchema?: Record<string, unknown>
}

export interface ContainerRemoteMcpServer {
  slug: string
  name: string
  transport: 'streamable-http' | 'sse'
  tools: ContainerRemoteMcpTool[]
  lastProbedAt: string | null
}

export interface RemoteMcpCallOptions {
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  readFile?: (path: string, encoding: BufferEncoding) => string
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 60_000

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
      throw new ConnectorError(CONNECTOR_RPC_TIMEOUT)
    }
    throw new ConnectorError(CONNECTOR_RPC_NETWORK)
  }

  if (!resp.ok) {
    throw new ConnectorError(CONNECTOR_RPC_HTTP, String(resp.status))
  }

  try {
    return (await resp.json()) as T
  } catch {
    throw new ConnectorError(CONNECTOR_BAD_RESPONSE)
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
