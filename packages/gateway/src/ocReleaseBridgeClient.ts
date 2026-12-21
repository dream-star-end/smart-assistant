/** Container-side client for the host-owned release/lease bridge.
 *
 * This deliberately exposes only ride registration and read-only status. The
 * host owns the SQLite lease DB, deploy lock, and worker; containers never get
 * those paths or arbitrary shell execution.
 */
import type {
  ReleaseBridgeReceipt,
  ReleaseBridgeStatusResponse,
  ReleaseRideRequest,
} from '@openclaude/protocol'
import { resolveConnectorEndpoint } from './ocConnectorsClient.js'

export class ReleaseBridgeError extends Error {
  constructor(
    readonly code:
      | 'RELEASE_BRIDGE_UNAVAILABLE'
      | 'RELEASE_BRIDGE_HTTP'
      | 'RELEASE_BRIDGE_BAD_RESPONSE',
    message: string = code,
  ) {
    super(message)
    this.name = 'ReleaseBridgeError'
  }
}

export interface ReleaseBridgeClientOptions {
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  readFile?: (path: string, encoding: BufferEncoding) => string
  timeoutMs?: number
}

async function request<T>(
  path: string,
  method: 'GET' | 'POST',
  body: unknown,
  opts: ReleaseBridgeClientOptions,
): Promise<T> {
  let endpoint: ReturnType<typeof resolveConnectorEndpoint>
  try {
    endpoint = resolveConnectorEndpoint(opts.env, opts.readFile)
  } catch {
    throw new ReleaseBridgeError('RELEASE_BRIDGE_UNAVAILABLE', '宿主发布桥未配置')
  }
  const fetchImpl = opts.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetchImpl(`${endpoint.masterBaseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${endpoint.containerToken}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    })
  } catch (err) {
    throw new ReleaseBridgeError(
      'RELEASE_BRIDGE_UNAVAILABLE',
      err instanceof Error ? err.message.slice(0, 240) : '宿主发布桥不可达',
    )
  }
  if (!response.ok) {
    let detail = `${response.status}`
    try {
      const payload = (await response.json()) as {
        error?: { message?: unknown }
        message?: unknown
      }
      const message = payload?.error?.message ?? payload?.message
      if (typeof message === 'string' && message.trim()) detail = message.trim().slice(0, 400)
    } catch {
      // Keep only the HTTP status when the host did not return JSON.
    }
    throw new ReleaseBridgeError('RELEASE_BRIDGE_HTTP', detail)
  }
  try {
    return (await response.json()) as T
  } catch {
    throw new ReleaseBridgeError('RELEASE_BRIDGE_BAD_RESPONSE')
  }
}

export async function registerReleaseRide(
  requestBody: ReleaseRideRequest,
  opts: ReleaseBridgeClientOptions = {},
): Promise<ReleaseBridgeReceipt> {
  const result = await request<ReleaseBridgeReceipt>('/v3/release/ride', 'POST', requestBody, opts)
  if (result?.ok !== true) throw new ReleaseBridgeError('RELEASE_BRIDGE_BAD_RESPONSE')
  return result
}

export async function getReleaseStatus(
  query: { resource?: 'deploy:selfhost'; id: string },
  opts: ReleaseBridgeClientOptions = {},
): Promise<ReleaseBridgeStatusResponse> {
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(query.id)) {
    throw new ReleaseBridgeError('RELEASE_BRIDGE_BAD_RESPONSE', '租约 id 无效')
  }
  const params = new URLSearchParams()
  if (query.resource) params.set('resource', query.resource)
  params.set('id', query.id)
  const result = await request<ReleaseBridgeStatusResponse>(
    `/v3/release/status${params.size ? `?${params}` : ''}`,
    'GET',
    undefined,
    opts,
  )
  if (result?.ok !== true || !Array.isArray(result.leases) || !Array.isArray(result.trains)) {
    throw new ReleaseBridgeError('RELEASE_BRIDGE_BAD_RESPONSE')
  }
  return result
}
