/** Web-context transport. Policy verifies each address before entering here.
 * Every hop has its own Agent; the lookup callback may never fall back to DNS. */
import { Agent as HttpAgent, createServer, request as httpRequest, type RequestListener, type Server } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { connect, isIP, type Socket } from 'node:net'

type PinnedAddress = { address: string; family: 4 | 6 }
type Endpoint = { host: string; port: number }

export function ipFamily(address: string): number {
  return isIP(address)
}

export function connectPinnedSocket({ host, port }: Endpoint): Socket {
  const family = ipFamily(host)
  return connect({ host, port, ...(family ? { family } : {}) })
}

export function normalizeHostname(hostname: string): string {
  const trimmed = hostname.trim().replace(/\.$/, '')
  if (!trimmed) throw new Error('URL host is empty')
  return trimmed.toLowerCase()
}

/** Node dns.lookup-compatible callback (the subset we drive). */
type PinnedLookupCb = (
  err: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number,
) => void

/**
 * Build a DNS `lookup` hook for HttpAgent that always resolves `expectedHost` to
 * a pre-vetted public IP — the SSRF guard, so the socket can't connect to an IP
 * we never checked. Honours BOTH callback contracts: the legacy
 * `(address, family)` triplet and Node ≥18.13's autoSelectFamily `{ all: true }`
 * array form. Returning the triplet under `{ all: true }` made Node index
 * `addresses[0]` off a bare string → `ERR_INVALID_IP_ADDRESS: Invalid IP address:
 * undefined`, which broke every oc-web extract on Node 20.
 */
export function _buildPinnedLookup(
  pinned: { address: string; family: 4 | 6 },
  expectedHost: string,
) {
  return (hostname: string, options: { all?: boolean } | undefined, cb: PinnedLookupCb) => {
    try {
      if (normalizeHostname(hostname) !== expectedHost) {
        cb(new Error('unexpected hostname lookup') as NodeJS.ErrnoException, '', 0)
        return
      }
      if (options?.all) {
        cb(null, [{ address: pinned.address, family: pinned.family }])
      } else {
        cb(null, pinned.address, pinned.family)
      }
    } catch (err) {
      cb(err as NodeJS.ErrnoException, '', 0)
    }
  }
}

export function pinnedHttpHop(pinned: PinnedAddress, expectedHost: string) {
  const agent = new HttpAgent({ lookup: _buildPinnedLookup(pinned, expectedHost) })
  return { agent, request: httpRequest }
}

export function pinnedWebHop(
  url: URL,
  pinned: PinnedAddress,
  expectedHost: string,
  connectSocket?: (endpoint: Endpoint) => Socket,
) {
  if (url.protocol === 'https:') {
    const agent = new HttpsAgent({ lookup: _buildPinnedLookup(pinned, expectedHost) })
    return { agent, request: httpsRequest }
  }
  const hop = pinnedHttpHop(pinned, expectedHost)
  if (connectSocket && url.protocol === 'http:') {
    const port = url.port ? Number(url.port) : 80
    hop.agent.createConnection = () => connectSocket({ host: pinned.address, port })
  }
  return hop
}

export function createWebProxy(handler: RequestListener): Server {
  return createServer(handler)
}

export async function listenWebProxy(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })
}
