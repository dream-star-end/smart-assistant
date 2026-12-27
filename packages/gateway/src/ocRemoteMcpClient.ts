/** CLI owns the management inputs and validation. The bridge uses only the
 * fixed wire operations; neither the bridge nor this client can select an
 * arbitrary Master target. Keep historical named exports for existing CLIs. */
import { CONNECTOR_BAD_RESPONSE } from './transport/connectorEndpoint.js'
import {
  type ContainerRemoteMcpTransport,
  type ContainerRemoteMcpServerSummary,
  type ContainerRemoteMcpProbeResult,
  type RemoteMcpCallOptions,
  RemoteMcpProxyError,
  probeRemoteMcpRequest,
  mountRemoteMcpRequest,
} from './transport/remoteMcpRpc.js'

export {
  type ContainerRemoteMcpTransport,
  type ContainerRemoteMcpTool,
  type ContainerRemoteMcpServer,
  type ContainerRemoteMcpServerSummary,
  type ContainerRemoteMcpServerInfo,
  type ContainerRemoteMcpProbeResult,
  type RemoteMcpCallOptions,
  RemoteMcpProxyError,
  hasContainerRemoteMcpEndpoint,
  listContainerRemoteMcpServers,
  callContainerRemoteMcpTool,
} from './transport/remoteMcpRpc.js'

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
  const data = await probeRemoteMcpRequest(body, opts)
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
  const data = await mountRemoteMcpRequest(body, opts)
  if (!data?.server || !data?.probe) {
    throw new RemoteMcpProxyError(CONNECTOR_BAD_RESPONSE, 'missing server or probe result')
  }
  return { server: data.server, probe: data.probe }
}
