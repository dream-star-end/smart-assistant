// Socket lifecycle, address boundaries and the pinned HTTP/TLS exchange.
// The credential owner validates both before forwarding and on connection.
import * as http from 'node:http'
import * as https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import type { AuthorizedProxyRoute, CredentialProxyOptions } from '../execEnv/credentialProxy.js'

export const defaultHeaderLimit = http.maxHeaderSize
export function statusText(status: number) { return http.STATUS_CODES[status] }

export class Failure extends Error {
  constructor(readonly status: number) { super('Credential proxy rejected request') }
}
export function requireAllowed(condition: unknown): asserts condition {
  if (!condition) throw new Failure(403)
}

const blocked = new BlockList()
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '168.63.129.16/32',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20',
]) {
  const [ip, prefix] = cidr.split('/')
  blocked.addSubnet(ip, Number(prefix), isIP(ip) === 6 ? 'ipv6' : 'ipv4')
}
const global6 = new BlockList()
global6.addSubnet('2000::', 3, 'ipv6')
const local6 = new BlockList()
local6.addAddress('::1', 'ipv6')

export function validateAddress(ip: string, test: boolean) {
  const family = isIP(ip)
  requireAllowed(family && !ip.includes('%'))
  if (family === 4) {
    requireAllowed(!blocked.check(ip) && (test || !ip.startsWith('127.')))
  } else {
    // Excludes mapped IPv4 (including mapped public IPs), NAT64, ULA and local ranges.
    requireAllowed((test && local6.check(ip, 'ipv6')) ||
      (global6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6')))
  }
  return ip
}

export const safeRequest = new Set(['accept', 'content-type', 'user-agent', 'accept-language'])

export async function selectDestinationAddresses(
  host: string, lookup: NonNullable<CredentialProxyOptions['dnsLookup']>,
) {
  return isIP(host) ? [host] : lookup(host)
}

export function requestUpstream(route: AuthorizedProxyRoute, ip: string, body: Buffer,
  signal: AbortSignal, headerBytes: number, validate: () => void) {
  const { url, headers, credential, method } = route
  const tls = url.protocol === 'https:'
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const outbound: http.OutgoingHttpHeaders = Object.create(null)
  for (const [key, value] of headers) if (safeRequest.has(key)) outbound[key] = value
  outbound.host = url.host
  outbound['accept-encoding'] = 'identity'
  outbound['content-length'] = body.length
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    // The authority is reconstructed, not copied from sandbox headers. No pooled socket
    // or DNS retry. TLS still authenticates the original hostname, never just its IP.
    const client = (tls ? https : http).request({
      hostname: ip, port: url.port || undefined, agent: false, method, signal,
      ...(tls ? { servername: isIP(host) ? '' : host, rejectUnauthorized: true } : {}),
      path: url.pathname + url.search, headers: outbound, maxHeaderSize: headerBytes,
    }, resolve)
    client.maxHeadersCount = 0 // Byte-limited instead; never silently drop header fields.
    client.on('error', reject)
    client.once('socket', socket => {
      socket.once(tls ? 'secureConnect' : 'connect', () => {
        try {
          validate()
          client.setHeader(credential.headerName, (credential.headerPrefix ?? '') + credential.realSecret)
          client.end(body)
        } catch (error) { reject(error); client.destroy() }
      })
    })
  })
}

export async function serveLocal(
  limit: { headers: number; deadline: number },
  socketPath: string | undefined,
  handle: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
) {
  const server = http.createServer({ maxHeaderSize: limit.headers, requestTimeout: limit.deadline,
    headersTimeout: limit.deadline }, (req, res) => { void handle(req, res) })
  server.maxHeadersCount = 0
  server.setTimeout(limit.deadline)
  server.on('connect', (_, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'))
  server.on('upgrade', (_, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    if (socketPath !== undefined) {
      requireAllowed(isAbsolute(socketPath) && !socketPath.includes('\0'))
      server.listen(socketPath, resolve)
    } else server.listen(0, '127.0.0.1', resolve)
  })
  return server
}
