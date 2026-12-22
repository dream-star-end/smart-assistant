import http from 'node:http'
import https from 'node:https'
import { Transform } from 'node:stream'
import { createOutboundTlsOptions, parseHttpsOrigin } from '../tunnel/bootstrap.mjs'
import {
  checkBearerToken,
  LOCAL_BRIDGE_HEADER,
  timingSafeEqualString,
} from './tokens.mjs'
import {
  closeServers,
  isLoopbackAddress,
  listenLoopbackPair,
  remoteAddressOf,
} from './loopback.mjs'

export const EGRESS_PROXY_PORT = 18791
export const MASTER_PROXY_PORT = 18792
/** Design draft does not specify a body cap; 8 MiB fail-closed. */
export const MAX_PROXY_BODY_BYTES = 8 * 1024 * 1024

export const MASTER_PATH_ALLOWLIST = Object.freeze([
  { method: 'POST', path: '/v1/messages' },
  { method: 'POST', path: '/internal/v3/server-authored-message' },
  { method: 'POST', path: '/internal/v3/turn-cancel-if-queued' },
  { method: 'GET', path: '/internal/v3/turn-tape-state' },
  { method: 'POST', path: '/internal/v3/turn-lease/renew' },
  { method: 'GET', path: '/internal/v3/model-catalog' },
  { method: 'GET', path: '/internal/v3/model-catalog-epoch' },
  { method: 'GET', path: '/internal/v3/marketplace/sync' },
  { method: 'GET', path: '/internal/v3/platform-prompt-slots' },
  { method: 'POST', path: '/internal/v3/delegate/remote-lane/ensure' },
  { method: 'POST', path: '/internal/v3/delegate/remote-lane/release' },
])

export const REMOTE_RELAY_LANE_PREFIX = '/internal/v3/remote-relay/lanes/'
export const REMOTE_RELAY_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
export const REMOTE_RELAY_POST_SUFFIXES = Object.freeze([
  'admit',
  'command',
  'poll',
  'stream',
  'baseline',
  'tool/next',
  'tool/result',
  'tool/ack',
  'tool/stopped',
  'renew',
  'abandon',
  'recycle',
  'stop',
])

const REMOTE_RELAY_POST_SUFFIX_SET = new Set(REMOTE_RELAY_POST_SUFFIXES)

export function matchRemoteRelayRoute(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith(REMOTE_RELAY_LANE_PREFIX)) {
    return null
  }
  if (pathname.includes('..') || pathname.includes('\\') || pathname.includes('//') || pathname.includes('%')) {
    return null
  }
  const rest = pathname.slice(REMOTE_RELAY_LANE_PREFIX.length)
  const slashIdx = rest.indexOf('/')
  if (slashIdx <= 0) return null
  const laneId = rest.slice(0, slashIdx)
  if (!REMOTE_RELAY_UUID_RE.test(laneId)) return null
  const suffix = rest.slice(slashIdx + 1)
  if (!suffix) return null
  if (suffix === 'binding') {
    return { method: 'GET', laneId, suffix }
  }
  if (REMOTE_RELAY_POST_SUFFIX_SET.has(suffix)) {
    return { method: 'POST', laneId, suffix }
  }
  return null
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  LOCAL_BRIDGE_HEADER,
])

function pathnameOf(url) {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').pathname
  } catch {
    return '/'
  }
}

function rawPathnameOf(url) {
  if (typeof url !== 'string' || !url.startsWith('/')) return null
  const q = url.indexOf('?')
  const hash = url.indexOf('#')
  let end = url.length
  if (q >= 0 && q < end) end = q
  if (hash >= 0 && hash < end) end = hash
  const raw = url.slice(0, end)
  if (raw.includes('..') || raw.includes('\\') || raw.includes('//') || raw.includes('%')) {
    return null
  }
  return raw
}

function sendJson(res, status, body) {
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(raw.length),
    connection: 'close',
  })
  res.end(raw)
}

function resolveAllowedMethods(path, rules, matchRoute) {
  const methods = []
  for (const rule of rules) {
    if (rule.path === path) methods.push(String(rule.method || '').toUpperCase())
  }
  if (typeof matchRoute === 'function') {
    const matched = matchRoute(path)
    if (matched && typeof matched.method === 'string') {
      methods.push(matched.method.toUpperCase())
    }
  }
  return methods
}

function isAuthorizedRequest(req, expectedToken, expectedBridgeToken) {
  const authHeader = req.headers.authorization
  const bridgeHeader = req.headers[LOCAL_BRIDGE_HEADER]
  if (authHeader !== undefined && typeof authHeader !== 'string') return false
  if (bridgeHeader !== undefined && typeof bridgeHeader !== 'string') return false

  const hasAuth = typeof authHeader === 'string' && authHeader.length > 0
  const hasBridge = typeof bridgeHeader === 'string' && bridgeHeader.length > 0
  const bridgeConfigured = typeof expectedBridgeToken === 'string' && expectedBridgeToken.length > 0

  if (hasAuth && !checkBearerToken(authHeader, expectedToken)) {
    return false
  }
  if (hasBridge && bridgeConfigured && !timingSafeEqualString(bridgeHeader, expectedBridgeToken)) {
    return false
  }
  if (hasAuth && checkBearerToken(authHeader, expectedToken)) {
    return true
  }
  if (hasBridge && bridgeConfigured && timingSafeEqualString(bridgeHeader, expectedBridgeToken)) {
    return true
  }
  return false
}

function copyHeaders(src) {
  const out = {}
  for (const [key, value] of Object.entries(src || {})) {
    if (HOP_BY_HOP.has(String(key).toLowerCase())) continue
    if (value == null) continue
    out[key] = value
  }
  return out
}

function createBodyLimiter(maxBytes, onTooLarge) {
  let size = 0
  let tooLarge = false
  return new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length
      if (size > maxBytes) {
        if (!tooLarge) {
          tooLarge = true
          onTooLarge()
        }
        cb()
        return
      }
      cb(null, chunk)
    },
  })
}

function proxyHttps({
  origin,
  tls,
  req,
  res,
  identity,
  onOutbound,
  onUpstreamStatus,
  onUpstreamError,
  onTooLarge,
  maxBodyBytes = MAX_PROXY_BODY_BYTES,
}) {
  let url
  try {
    url = parseHttpsOrigin(origin, 'proxyOrigin')
  } catch (err) {
    sendJson(res, 502, { error: { code: 'BAD_ORIGIN', message: err.message } })
    return
  }
  let token
  try {
    token = identity.getToken()
  } catch {
    sendJson(res, 503, { error: { code: 'NO_SESSION', message: 'oc-v3 not minted' } })
    return
  }
  const path = req.url || '/'
  onOutbound?.({ method: req.method, path, origin: url.origin })
  const headers = copyHeaders(req.headers)
  headers.host = url.host
  headers.authorization = `Bearer ${token}`
  let tooLarge = false
  let clientClosed = false
  let upstreamRes = null
  const destroyUpstream = () => {
    if (clientClosed) return
    clientClosed = true
    try { upstreamRes?.destroy() } catch { /* */ }
    try { upstream.destroy() } catch { /* */ }
  }
  const abortTooLarge = () => {
    tooLarge = true
    try { upstream.destroy() } catch { /* */ }
    onTooLarge?.()
    if (!res.headersSent) {
      sendJson(res, 413, { error: { code: 'BODY_TOO_LARGE', message: 'request body exceeds 8 MiB' } })
    } else {
      try { res.destroy() } catch { /* */ }
    }
  }
  const limiter = createBodyLimiter(maxBodyBytes, abortTooLarge)
  const upstream = https.request({
    hostname: url.hostname,
    port: Number(url.port) || 443,
    path,
    method: req.method,
    headers,
    servername: /^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname) ? undefined : url.hostname,
    ca: tls.ca,
    cert: tls.cert,
    key: tls.key,
    minVersion: tls.minVersion ?? 'TLSv1.3',
    maxVersion: tls.maxVersion ?? 'TLSv1.3',
    rejectUnauthorized: true,
    checkServerIdentity: tls.checkServerIdentity,
  }, (up) => {
    upstreamRes = up
    if (tooLarge || clientClosed) {
      up.destroy()
      return
    }
    const status = up.statusCode || 502
    const contentType = String(up.headers['content-type'] || '')
    const isSse = /^text\/event-stream\b/i.test(contentType)
    onUpstreamStatus?.({ status, contentType })
    const outHeaders = copyHeaders(up.headers)
    if (isSse) {
      delete outHeaders['content-length']
      res.socket?.setNoDelay?.(true)
      up.socket?.setNoDelay?.(true)
      req.setTimeout?.(0)
      res.setTimeout?.(0)
      upstream.setTimeout?.(0)
    }
    res.writeHead(status, outHeaders)
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    up.on('error', () => {
      if (!clientClosed) {
        try { res.destroy() } catch { /* */ }
      }
    })
    up.pipe(res)
  })
  req.on('aborted', destroyUpstream)
  res.on('close', () => {
    if (!res.writableEnded) destroyUpstream()
  })
  upstream.on('error', () => {
    if (tooLarge || clientClosed) return
    onUpstreamError?.()
    if (!res.headersSent) sendJson(res, 502, { error: { code: 'UPSTREAM', message: 'upstream failed' } })
    else try { res.destroy() } catch { /* */ }
  })
  req.pipe(limiter).pipe(upstream)
}

export function createLocalProxy({
  kind,
  port,
  expectedToken,
  expectedBridgeToken,
  identity,
  outboundOrigin,
  spkiPin,
  deviceCaPem,
  allowlist,
  matchRoute,
  bindAllForTest = false,
  fallbackToEphemeral = false,
  onPortFallback,
  inspectRemote = remoteAddressOf,
  onUnauth,
  onOutbound,
  maxBodyBytes = MAX_PROXY_BODY_BYTES,
}) {
  const stats = {
    unauth: 0,
    rejected: 0,
    allowed: 0,
    outbound: 0,
    success: 0,
    upstreamError: 0,
    tooLarge: 0,
  }
  let servers = []
  let boundPort = port
  let closed = true

  const tlsFor = () => createOutboundTlsOptions({
    spkiPin,
    deviceCaPem,
    certPem: identity.getCertPem(),
    keyPem: identity.getKeyPem(),
  })

  function onRequest(req, res) {
    const remote = inspectRemote(req)
    if (!isLoopbackAddress(remote)) {
      stats.rejected += 1
      sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'loopback only' } })
      return
    }
    if (!isAuthorizedRequest(req, expectedToken, expectedBridgeToken)) {
      stats.unauth += 1
      onUnauth?.({ kind, path: req.url, remote })
      sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'invalid proxy token' } })
      return
    }
    const rawPath = rawPathnameOf(req.url)
    const normalizedPath = pathnameOf(req.url)
    if (!rawPath || rawPath !== normalizedPath) {
      stats.rejected += 1
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'path not allowed' } })
      return
    }
    const method = String(req.method || 'GET').toUpperCase()
    const allowedMethods = resolveAllowedMethods(rawPath, allowlist, matchRoute)
    if (allowedMethods.length === 0) {
      stats.rejected += 1
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'path not allowed' } })
      return
    }
    if (!allowedMethods.includes(method)) {
      stats.rejected += 1
      sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed' } })
      return
    }
    const declared = Number(req.headers['content-length'] || 0)
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      stats.tooLarge += 1
      sendJson(res, 413, { error: { code: 'BODY_TOO_LARGE', message: 'request body exceeds 8 MiB' } })
      req.destroy()
      return
    }
    stats.allowed += 1
    proxyHttps({
      origin: outboundOrigin,
      tls: tlsFor(),
      req,
      res,
      identity,
      onOutbound: (info) => {
        stats.outbound += 1
        onOutbound?.(info)
      },
      onUpstreamStatus: ({ status }) => {
        if (status >= 400) stats.upstreamError += 1
        else stats.success += 1
      },
      onUpstreamError: () => {
        stats.upstreamError += 1
      },
      onTooLarge: () => {
        stats.tooLarge += 1
      },
      maxBodyBytes,
    })
  }

  function makeHttpServer() {
    const server = http.createServer(onRequest)
    server.requestTimeout = 0
    return server
  }

  return {
    kind,
    get port() {
      return boundPort
    },
    get stats() {
      return { ...stats }
    },
    async start() {
      if (!closed) return boundPort
      if (bindAllForTest) {
        const server = makeHttpServer()
        await new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen({ host: '0.0.0.0', port, exclusive: true }, () => {
            boundPort = server.address().port
            resolve()
          })
        })
        servers = [server]
      } else {
        let pair
        try {
          pair = await listenLoopbackPair(makeHttpServer, port)
        } catch (err) {
          if (fallbackToEphemeral && port > 0 && (err?.code === 'EADDRINUSE' || err?.code === 'EACCES')) {
            pair = await listenLoopbackPair(makeHttpServer, 0)
            onPortFallback?.({ kind, requestedPort: port, boundPort: pair.port, reason: err.code })
          } else {
            throw err
          }
        }
        servers = [pair.v4, pair.v6]
        boundPort = pair.port
      }
      closed = false
      return boundPort
    },
    async stop() {
      closed = true
      await closeServers(servers)
      servers = []
    },
  }
}

export function createEgressProxy(opts) {
  return createLocalProxy({
    kind: 'egress',
    port: opts.port ?? EGRESS_PROXY_PORT,
    expectedToken: opts.lahToken,
    allowlist: [{ method: 'POST', path: '/v1/messages' }],
    outboundOrigin: opts.egressOrigin,
    ...opts,
  })
}

export function createMasterProxy(opts) {
  return createLocalProxy({
    kind: 'master',
    port: opts.port ?? MASTER_PROXY_PORT,
    expectedToken: opts.lahGwToken,
    expectedBridgeToken: opts.localBridgeToken,
    allowlist: MASTER_PATH_ALLOWLIST,
    matchRoute: matchRemoteRelayRoute,
    outboundOrigin: opts.registerOrigin,
    ...opts,
  })
}
