/** Host-only credential authority. No CONNECT, transparent forwarding or redirect following. */
import { randomBytes, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import * as http from 'node:http'
import * as https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { createLimitRegistry } from '@openclaude/kernel'
import { LeaseEpoch } from '@openclaude/protocol/ocp'

type Epoch = string | number
export interface CredentialProxyOptions {
  socketPath?: string
  leaseEpoch?: Epoch
  allowLoopbackForTest?: boolean
  dnsLookup?: (host: string) => Promise<readonly (string | { address: string; family?: number })[]>
  limits?: { maxRequestBytes?: number; maxResponseBytes?: number; maxHeaderBytes?: number; timeoutMs?: number }
}

export interface CredentialRegistration {
  realSecret: string
  /** Exact DNS names or IP literals; include :port for non-default ports. */
  allowedHosts: readonly string[]
  allowedPathPrefixes?: readonly string[]
  headerName: string
  headerPrefix?: string
  expiresAtMs?: number
  leaseEpoch?: Epoch
}

interface Credential extends CredentialRegistration {
  handleId: string
  placeholder: string
  epoch: string
  active: Set<AbortController>
}

function budgets(values: CredentialProxyOptions['limits'] = {}) {
  const registry = createLimitRegistry()
  function cap(key: keyof typeof values, fallback: number, unit = 'bytes') {
    const value = values[key] ?? fallback
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(key)
    const id = 'gateway.credentials.' + key.toLowerCase()
    registry.register({ id, unit, value, domain: 'gateway.credentials', tier: 'L2_budget',
      tunable: true, owner: 'gateway', onHit: 'fail_loud',
      rationale: 'Bound proxy resources during full-message credential validation and redaction: ' + key })
    return registry.resolve(id)
  }
  return {
    input: cap('maxRequestBytes', 1024 ** 2), output: cap('maxResponseBytes', 4 * 1024 ** 2),
    headers: cap('maxHeaderBytes', http.maxHeaderSize), deadline: cap('timeoutMs', 30_000, 'ms'),
  }
}

class Failure extends Error {
  constructor(readonly status: number) { super('Credential proxy rejected request') }
}
function requireAllowed(condition: unknown): asserts condition {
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

function validateAddress(ip: string, test: boolean) {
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

const routingUrl = 'x-ocp-target-url', routingOrigin = 'x-ocp-target-origin'
const safeRequest = new Set(['accept', 'content-type', 'user-agent', 'accept-language'])
const transport = new Set(['host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding',
  'te', 'trailer', 'upgrade', 'proxy-authorization', 'proxy-authenticate', 'content-encoding', 'accept-encoding', 'expect'])
const hasMarker = (s: string) => /oc_cred_/i.test(s) ||
  /oc_cred_/i.test(s.replace(/%([a-f\d]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))))

function checkPath(path: string) {
  // Disallow encoded separators, matrix parameters and double decoding at upstream routers.
  requireAllowed(/^\/[A-Za-z0-9/_~.+:@-]*$/.test(path) && !path.includes('//') &&
    !path.split('/').some(part => part === '.' || part === '..'))
}

function target(raw: string, headers: Map<string, string>) {
  requireAllowed(!hasMarker(raw))
  let text = raw
  const origin = headers.get(routingOrigin), direct = headers.get(routingUrl)
  if (origin !== undefined || direct !== undefined) {
    requireAllowed(/^\/(?!\/)/.test(raw) && !(origin !== undefined && direct !== undefined))
    if (origin !== undefined) {
      requireAllowed(/^https?:\/\/[^/?#]+\/?$/.test(origin))
      text = origin.replace(/\/$/, '') + raw
    } else text = direct!
  }
  // Inspect the raw path before WHATWG URL normalization can erase traversal.
  const parts = /^https?:\/\/([^/?#]+)(\/[^?#]*)?(?:\?[^#]*)?$/.exec(text)
  requireAllowed(parts && !/[\\\s\0]/.test(text) && !hasMarker(text) && !/[@%]/.test(parts[1]))
  checkPath(parts[2] ?? '/')
  let url: URL
  try { url = new URL(text) } catch { throw new Failure(403) }
  requireAllowed(!url.username && !url.password && !url.hostname.endsWith('.'))
  checkPath(url.pathname)
  return url
}

function authorize(req: http.IncomingMessage, credentials: Map<string, Credential>) {
  const headers = new Map<string, string>()
  let credential: Credential | undefined
  requireAllowed(req.method && ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(req.method))
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase(), value = req.rawHeaders[i + 1]
    requireAllowed(!headers.has(name) && !hasMarker(name))
    headers.set(name, value)
    if (!hasMarker(value)) continue
    const key = value.match(/oc_cred_[a-f0-9]+/)?.[0]
    const match = key && credentials.get(key)
    requireAllowed(!credential && match && name === match.headerName &&
      (value === key || value === (match.headerPrefix ?? '') + key))
    credential = match
  }
  requireAllowed(credential && !headers.has('trailer') && !headers.has('content-encoding'))
  requireAllowed(!headers.has('transfer-encoding') || headers.get('transfer-encoding')?.toLowerCase() === 'chunked')
  const url = target(req.url!, headers)
  requireAllowed(credential.allowedHosts.includes(url.host))
  requireAllowed(!credential.allowedPathPrefixes || credential.allowedPathPrefixes.some(prefix =>
    url.pathname === prefix || url.pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')))
  return { credential, url, headers, method: req.method }
}

async function readBody(message: http.IncomingMessage, max: number, status: number) {
  const data: Buffer[] = []
  let size = 0
  for await (const chunk of message.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > max) throw new Failure(status)
    data.push(chunk)
  }
  if (!message.complete) throw new Failure(status)
  return Buffer.concat(data)
}

const mask = '[REDACTED_CREDENTIAL]'
function redact(text: string, secrets: string[], max: number) {
  if (text.length > max) throw new Failure(502)
  for (const secret of secrets) {
    if (!text.includes(secret)) continue
    const parts: string[] = []
    let start = 0, size = 0
    for (let i = text.indexOf(secret); i >= 0; i = text.indexOf(secret, start)) {
      size += i - start + mask.length
      if (size > max) throw new Failure(502)
      parts.push(text.slice(start, i), mask)
      start = i + secret.length
    }
    if (size + text.length - start > max) throw new Failure(502)
    text = parts.join('') + text.slice(start)
  }
  if (secrets.some(secret => text.includes(secret))) throw new Failure(502)
  return text
}

function sendResponse(res: http.ServerResponse, upstream: http.IncomingMessage, body: Buffer,
  limit: ReturnType<typeof budgets>, credentials: Map<string, Credential>) {
  const secrets = [...new Set([...credentials.values()].flatMap(c =>
    [c.realSecret, encodeURIComponent(c.realSecret)]))].sort((a, b) => b.length - a.length)
  const output = Buffer.from(redact(body.toString('latin1'), secrets, limit.output), 'latin1')
  const headers: http.OutgoingHttpHeaders = Object.create(null)
  let remaining = limit.headers
  for (let i = 0; i < upstream.rawHeaders.length; i += 2) {
    const name = upstream.rawHeaders[i], key = name.toLowerCase()
    if (transport.has(key) || secrets.some(secret => key.includes(secret.toLowerCase()))) continue
    const value = redact(upstream.rawHeaders[i + 1], secrets, remaining)
    remaining -= name.length + value.length
    if (remaining < 0) throw new Failure(502)
    const existing = headers[key] as string[] | undefined
    if (existing) existing.push(value)
    else headers[key] = [value]
  }
  // Never reuse upstream status text, framing, trailers or encoded bodies.
  res.writeHead(upstream.statusCode!, { ...headers, 'content-length': output.length, connection: 'close' })
  res.end(output)
}

function requestUpstream(route: ReturnType<typeof authorize>, ip: string, body: Buffer,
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

export async function createCredentialProxy(options: CredentialProxyOptions = {}) {
  const { socketPath, dnsLookup = (name: string) => lookup(name, { all: true }) } = options
  const test = options.allowLoopbackForTest === true
  let epoch = LeaseEpoch(String(options.leaseEpoch ?? '1'))
  const limit = budgets(options.limits)
  const credentials = new Map<string, Credential>()
  let closed = false

  function registerCredential(input: CredentialRegistration) {
    const name = input.headerName.toLowerCase()
    requireAllowed(!closed && /^[a-z][a-z0-9-]*$/.test(name) && !name.startsWith('x-ocp-') &&
      !transport.has(name) && !safeRequest.has(name) && !hasMarker(name) &&
      /^[\x21-\x7e]+$/.test(input.realSecret) && /^[\x20-\x7e]*$/.test(input.headerPrefix ?? '') &&
      !hasMarker(input.headerPrefix ?? '') && input.allowedHosts.length &&
      (input.expiresAtMs === undefined || Number.isSafeInteger(input.expiresAtMs)))
    requireAllowed(input.realSecret.length + (input.headerPrefix?.length ?? 0) + name.length <= limit.headers)
    const allowedHosts = input.allowedHosts.map(host => {
      requireAllowed(/^[a-z0-9.[\]:-]+$/i.test(host) && !host.includes('..') && !host.endsWith('.'))
      return host.toLowerCase()
    })
    const allowedPathPrefixes = input.allowedPathPrefixes?.map(path => { checkPath(path); return path })
    const handleId = randomUUID(), placeholder = 'oc_cred_' + randomBytes(32).toString('hex')
    credentials.set(placeholder, { ...input, headerName: name, allowedHosts, allowedPathPrefixes,
      handleId, placeholder, active: new Set(), epoch: LeaseEpoch(String(input.leaseEpoch ?? epoch)) })
    return { handleId, placeholder }
  }

  function revokeCredential(handleId: string) {
    for (const [key, entry] of credentials) {
      if (entry.handleId !== handleId) continue
      credentials.delete(key)
      for (const controller of entry.active) controller.abort(new Failure(403))
      return true
    }
    return false
  }

  function setLeaseEpoch(next: Epoch) {
    const value = LeaseEpoch(String(next))
    requireAllowed(!closed && BigInt(value) >= BigInt(epoch))
    epoch = value
    for (const entry of credentials.values()) if (entry.epoch !== epoch) revokeCredential(entry.handleId)
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const controller = new AbortController(), { signal } = controller
    const timer = setTimeout(() => controller.abort(new Failure(504)), limit.deadline)
    let entry: Credential | undefined
    res.once('close', () => controller.abort())
    function validate() {
      signal.throwIfAborted()
      requireAllowed(!closed && entry && credentials.get(entry.placeholder) === entry &&
        entry.epoch === epoch && (entry.expiresAtMs === undefined || Date.now() < entry.expiresAtMs))
    }
    async function forward() {
      const route = authorize(req, credentials)
      entry = route.credential
      entry.active.add(controller)
      validate()
      const body = await readBody(req, limit.input, 413)
      requireAllowed(!req.rawTrailers.length && !hasMarker(body.toString('latin1')))
      validate()
      const host = route.url.hostname.replace(/^\[|\]$/g, '')
      const results = isIP(host) ? [host] : await dnsLookup(host)
      requireAllowed(results.length)
      const ips = Array.from(results, answer => {
        const ip = typeof answer === 'string' ? answer : answer?.address
        requireAllowed(typeof ip === 'string')
        return validateAddress(ip, test)
      })
      validate()
      const upstream = await requestUpstream(route, ips[0], body, signal, limit.headers, validate)
      try {
        if (upstream.headers['content-encoding'] && upstream.headers['content-encoding'] !== 'identity') {
          throw new Failure(502)
        }
        const output = await readBody(upstream, limit.output, 502)
        validate()
        sendResponse(res, upstream, output, limit, credentials)
      } finally { upstream.destroy() }
    }
    try {
      await Promise.race([forward(), new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })])
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        const status = error instanceof Failure ? error.status : 502
        res.writeHead(status, { connection: 'close' }).end(http.STATUS_CODES[status])
      } else res.destroy()
    } finally {
      clearTimeout(timer)
      entry?.active.delete(controller)
      controller.abort()
    }
  }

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
  const address = server.address()
  const port = address && typeof address !== 'string' ? address.port : undefined
  let closing: Promise<void> | undefined
  function close() {
    if (closing) return closing
    closed = true
    for (const entry of credentials.values()) revokeCredential(entry.handleId)
    closing = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    return closing
  }
  return { url: port ? 'http://127.0.0.1:' + port : undefined, port, socketPath,
    registerCredential, revokeCredential, setLeaseEpoch, close }
}
