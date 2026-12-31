import * as assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, describe, it } from 'node:test'
import type { Pool } from 'pg'
import { type V3ContainerStatus, V3_CONTAINER_PORT } from '../agent-sandbox/v3supervisor.js'
import { signAccess } from '../auth/jwt.js'
import { resetPool, setPoolOverride } from '../db/index.js'
import { containerApiProxy, matchContainerApiProxyRoute } from '../http/containerApiProxy.js'
import { createCommercialHandler } from '../http/router.js'
import {
  computeWebhookIngressToken,
  decorateClusterWebhookProxyJson,
  decorateWebhookProxyJson,
  verifyWebhookIngressToken,
  webhookIngressPath,
} from '../http/webhooksProxy.js'
import { _clearMaintenanceCache } from '../middleware/maintenanceMode.js'

const BRIDGE_SECRET = 'test-bridge-secret-32-bytes-long!'
const JWT_SECRET = 'j'.repeat(64)

function makeReq(opts: {
  method?: string
  url?: string
  headers?: Record<string, string>
  body?: Buffer | string
}) {
  const req = Readable.from(opts.body ? [Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body)] : []) as Readable & {
    method: string
    url: string
    headers: Record<string, string>
    socket: { remoteAddress: string }
  }
  req.method = opts.method ?? 'POST'
  req.url = opts.url ?? '/'
  req.headers = opts.headers ?? { host: 'claudeai.chat' }
  req.socket = { remoteAddress: '127.0.0.1' }
  return req
}

function makeRes() {
  const res = new EventEmitter() as EventEmitter & {
    statusCode: number
    headersSent: boolean
    writableEnded: boolean
    headers: Record<string, string | string[]>
    body: Buffer
    writeHead: (status: number, headers?: Record<string, string | string[]>) => void
    end: (body?: string | Buffer) => void
    destroy: () => void
    setHeader: (k: string, v: string) => void
  }
  res.statusCode = 200
  res.headersSent = false
  res.writableEnded = false
  res.headers = {}
  res.body = Buffer.alloc(0)
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status
    res.headersSent = true
    res.headers = { ...res.headers, ...headers }
  }
  res.end = (body) => {
    if (body !== undefined) res.body = Buffer.isBuffer(body) ? body : Buffer.from(body)
    res.writableEnded = true
  }
  res.destroy = () => {
    res.writableEnded = true
  }
  res.setHeader = (k, v) => {
    res.headers[k] = v
  }
  return res
}

function makeStatus(overrides: Partial<V3ContainerStatus> = {}): V3ContainerStatus {
  return {
    containerId: 42,
    userId: 42,
    state: 'running',
    boundIp: '172.30.0.42',
    port: V3_CONTAINER_PORT,
    hostId: 'self',
    lastWsActivity: null,
    dockerContainerId: '0123456789abcdef',
    ...overrides,
  }
}

function makeCtx() {
  const log = {
    info() {},
    warn() {},
    error() {},
    debug() {},
    child() {
      return log
    },
  }
  return {
    requestId: 'req_wh_1',
    clientIp: '1.2.3.4',
    authBoundIp: '127.0.0.1',
    userAgent: 'webhook-client/1.0',
    log,
  }
}

function makeStubPool(opts: { maintenance?: boolean; userActive?: boolean; onUserQuery?: () => void } = {}): Pool {
  return {
    async query(sql: string) {
      const text = sql.replace(/\s+/g, ' ')
      if (text.includes('FROM system_settings')) {
        return {
          rowCount: 1,
          rows: [
            {
              value: opts.maintenance === true,
              description: null,
              updated_at: new Date(),
              updated_by: '1',
            },
          ],
        }
      }
      if (text.includes('FROM users')) {
        opts.onUserQuery?.()
        if (opts.userActive === false) {
          return { rowCount: 0, rows: [] }
        }
        return { rowCount: 1, rows: [{ id: '42', role: 'user', status: 'active' }] }
      }
      return { rowCount: 0, rows: [] }
    },
    async connect() {
      throw new Error('not used')
    },
    async end() {},
    on() {
      return this
    },
  } as unknown as Pool
}

describe('webhooksProxy helpers', () => {
  it('computes and verifies HMAC ingress tokens with domain separation and constant-time check', () => {
    const token = computeWebhookIngressToken(BRIDGE_SECRET, 42, 'gh-push')
    assert.match(token, /^[0-9a-f]{32}$/)

    // Match exact KDF spec
    const expected = createHmac(
      'sha256',
      createHmac('sha256', BRIDGE_SECRET).update('oc-webhook-ingress-v1').digest(),
    )
      .update('42:gh-push')
      .digest('hex')
      .slice(0, 32)
    assert.equal(token, expected)

    assert.equal(verifyWebhookIngressToken(BRIDGE_SECRET, 42, 'gh-push', token), true)
    assert.equal(verifyWebhookIngressToken(BRIDGE_SECRET, '42', 'gh-push', token), true)
    assert.equal(verifyWebhookIngressToken(BRIDGE_SECRET, 42n, 'gh-push', token), true)

    // Forged / tampered / wrong params rejected
    const flipped = (token[0] === 'a' ? 'b' : 'a') + token.slice(1)
    assert.equal(verifyWebhookIngressToken(BRIDGE_SECRET, 42, 'gh-push', flipped), false)
    assert.equal(verifyWebhookIngressToken(BRIDGE_SECRET, 43, 'gh-push', token), false)
    assert.equal(verifyWebhookIngressToken(BRIDGE_SECRET, 42, 'other-hook', token), false)
    assert.equal(verifyWebhookIngressToken('other-secret', 42, 'gh-push', token), false)
    assert.equal(verifyWebhookIngressToken(BRIDGE_SECRET, 42, 'gh-push', token.slice(0, 31)), false)
    assert.equal(verifyWebhookIngressToken(BRIDGE_SECRET, 42, 'gh-push', token.toUpperCase()), false)
    assert.equal(verifyWebhookIngressToken(BRIDGE_SECRET, 42, 'gh-push', 'z'.repeat(32)), false)

    assert.equal(
      webhookIngressPath(BRIDGE_SECRET, 42, 'gh-push'),
      `/api/webhooks/in/42/gh-push/${token}`,
    )
  })

  it('decorates { webhooks: [...] } and { webhook: {...} } responses without altering other fields', () => {
    const listJson = JSON.stringify({
      webhooks: [
        { id: 'gh-push', label: 'GitHub', secret: 'whsec_1', fireCount: 3 },
        { id: 'ci_done', enabled: false },
      ],
      extra: 'keep-me',
    })
    const decoratedList = JSON.parse(decorateWebhookProxyJson(listJson, BRIDGE_SECRET, 42))
    assert.equal(decoratedList.extra, 'keep-me')
    assert.equal(decoratedList.webhooks[0].secret, 'whsec_1')
    assert.equal(decoratedList.webhooks[0].fireCount, 3)
    assert.equal(
      decoratedList.webhooks[0].ingressPath,
      webhookIngressPath(BRIDGE_SECRET, 42, 'gh-push'),
    )
    assert.equal(
      decoratedList.webhooks[1].ingressPath,
      webhookIngressPath(BRIDGE_SECRET, 42, 'ci_done'),
    )

    const singleBuf = Buffer.from(
      JSON.stringify({ ok: true, webhook: { id: 'gh-push', prompt: 'hi' } }),
      'utf8',
    )
    const decoratedSingleBuf = decorateWebhookProxyJson(singleBuf, BRIDGE_SECRET, 42n)
    assert.ok(Buffer.isBuffer(decoratedSingleBuf))
    const parsedSingle = JSON.parse(decoratedSingleBuf.toString('utf8'))
    assert.equal(parsedSingle.ok, true)
    assert.equal(parsedSingle.webhook.prompt, 'hi')
    assert.equal(
      parsedSingle.webhook.ingressPath,
      webhookIngressPath(BRIDGE_SECRET, 42, 'gh-push'),
    )

    // Invalid JSON or unrelated object returns input unchanged
    const badJson = '{broken'
    assert.equal(decorateWebhookProxyJson(badJson, BRIDGE_SECRET, 42), badJson)
    const unrelated = Buffer.from('{"ok":true}', 'utf8')
    assert.equal(decorateWebhookProxyJson(unrelated, BRIDGE_SECRET, 42), unrelated)
  })

  it('decorates cluster webhook responses (top-level webhook, nodes[], snapshot.nodes[]) via decorateClusterWebhookProxyJson', () => {
    const snapJson = JSON.stringify({
      ok: true,
      nodes: [
        { id: 'hub', webhook: null },
        { id: 'scout', webhook: { enabled: true, hookId: 'cwh_aabbccddeeff', endpoint: '/api/assistant/cluster/webhooks/cwh_aabbccddeeff' } },
      ],
    })
    const decoratedSnap = JSON.parse(decorateClusterWebhookProxyJson(snapJson, BRIDGE_SECRET, 42))
    assert.equal(decoratedSnap.nodes[0].webhook, null)
    assert.equal(
      decoratedSnap.nodes[1].webhook.ingressPath,
      webhookIngressPath(BRIDGE_SECRET, 42, 'cwh_aabbccddeeff'),
    )

    const mutateBuf = Buffer.from(
      JSON.stringify({
        ok: true,
        webhook: { enabled: true, hookId: 'cwh_112233445566', hasSecret: true },
        secret: 'whsec_onetime',
        snapshot: {
          nodes: [
            { id: 'scout', webhook: { enabled: true, hookId: 'cwh_112233445566', hasSecret: true } },
          ],
        },
      }),
      'utf8',
    )
    const decoratedMutateBuf = decorateClusterWebhookProxyJson(mutateBuf, BRIDGE_SECRET, 42n)
    assert.ok(Buffer.isBuffer(decoratedMutateBuf))
    const parsedMutate = JSON.parse(decoratedMutateBuf.toString('utf8'))
    assert.equal(parsedMutate.secret, 'whsec_onetime')
    assert.equal(
      parsedMutate.webhook.ingressPath,
      webhookIngressPath(BRIDGE_SECRET, 42, 'cwh_112233445566'),
    )
    assert.equal(
      parsedMutate.snapshot.nodes[0].webhook.ingressPath,
      webhookIngressPath(BRIDGE_SECRET, 42, 'cwh_112233445566'),
    )

    const noHook = Buffer.from(JSON.stringify({ ok: true, nodes: [{ id: 'hub', webhook: null }] }), 'utf8')
    assert.equal(decorateClusterWebhookProxyJson(noHook, BRIDGE_SECRET, 42), noHook)
  })
})

describe('containerApiProxy webhook decoration (local & tunnel)', () => {
  it('allows /api/webhooks management routes in matchContainerApiProxyRoute', () => {
    assert.equal(matchContainerApiProxyRoute('/api/webhooks', 'GET'), true)
    assert.equal(matchContainerApiProxyRoute('/api/webhooks', 'POST'), true)
    assert.equal(matchContainerApiProxyRoute('/api/webhooks/gh-push', 'PUT'), true)
    assert.equal(matchContainerApiProxyRoute('/api/webhooks/gh-push', 'PATCH'), true)
    assert.equal(matchContainerApiProxyRoute('/api/webhooks/gh-push', 'DELETE'), true)
    assert.equal(matchContainerApiProxyRoute('/api/webhooks/gh-push', 'POST'), true)
    assert.equal(matchContainerApiProxyRoute('/api/webhooks/gh-push/test', 'POST'), true)
    assert.equal(matchContainerApiProxyRoute('/api/webhooks/gh-push/test', 'GET'), false)
  })

  it('decorates local /api/webhooks JSON 2xx response and updates Content-Length', async () => {
    const rawUpstream = JSON.stringify({
      webhooks: [{ id: 'gh-push', agent: 'main', prompt: 'hello' }],
    })
    const httpRequestImpl = () => {
      const req = new EventEmitter() as EventEmitter & {
        write: () => void
        end: () => void
        destroy: () => void
      }
      req.write = () => {}
      req.destroy = () => {}
      req.end = () => {
        const upstream = Readable.from([Buffer.from(rawUpstream, 'utf8')]) as Readable & {
          statusCode: number
          headers: Record<string, string>
          socket: { setTimeout: () => void }
        }
        upstream.statusCode = 200
        upstream.headers = { 'content-type': 'application/json; charset=utf-8' }
        upstream.socket = { setTimeout() {} }
        queueMicrotask(() => req.emit('response', upstream))
      }
      return req as any
    }

    const res = makeRes()
    await containerApiProxy(
      makeReq({ method: 'GET', url: '/api/webhooks' }) as any,
      res as any,
      makeCtx() as any,
      {
        v3: {} as any,
        bridgeSecret: BRIDGE_SECRET,
        getStatus: async () => makeStatus(),
        httpRequestImpl: httpRequestImpl as any,
      },
      42n,
    )
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['Content-Length'], String(res.body.length))
    assert.ok(res.body.length > Buffer.byteLength(rawUpstream))
    const parsed = JSON.parse(res.body.toString('utf8'))
    assert.equal(
      parsed.webhooks[0].ingressPath,
      webhookIngressPath(BRIDGE_SECRET, 42, 'gh-push'),
    )
  })

  it('decorates local /api/assistant/cluster JSON 2xx response with cluster webhook ingressPath', async () => {
    const rawUpstream = JSON.stringify({
      ok: true,
      nodes: [
        {
          id: 'scout',
          webhook: { enabled: true, hookId: 'cwh_998877665544', hasSecret: true },
        },
      ],
    })
    const httpRequestImpl = () => {
      const req = new EventEmitter() as EventEmitter & {
        write: () => void
        end: () => void
        destroy: () => void
      }
      req.write = () => {}
      req.destroy = () => {}
      req.end = () => {
        const upstream = Readable.from([Buffer.from(rawUpstream, 'utf8')]) as Readable & {
          statusCode: number
          headers: Record<string, string>
          socket: { setTimeout: () => void }
        }
        upstream.statusCode = 200
        upstream.headers = { 'content-type': 'application/json; charset=utf-8' }
        upstream.socket = { setTimeout() {} }
        queueMicrotask(() => req.emit('response', upstream))
      }
      return req as any
    }

    const res = makeRes()
    await containerApiProxy(
      makeReq({ method: 'GET', url: '/api/assistant/cluster' }) as any,
      res as any,
      makeCtx() as any,
      {
        v3: {} as any,
        bridgeSecret: BRIDGE_SECRET,
        getStatus: async () => makeStatus(),
        httpRequestImpl: httpRequestImpl as any,
      },
      42n,
    )
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['Content-Length'], String(res.body.length))
    const parsed = JSON.parse(res.body.toString('utf8'))
    assert.equal(
      parsed.nodes[0].webhook.ingressPath,
      webhookIngressPath(BRIDGE_SECRET, 42, 'cwh_998877665544'),
    )
  })

  it('decorates tunnel /api/webhooks JSON 2xx response and updates Content-Length', async () => {
    const rawUpstream = JSON.stringify({
      ok: true,
      webhook: { id: 'tunnel-hook', agent: 'main', prompt: 'go' },
    })
    const httpResponse = [
      'HTTP/1.1 201 Created',
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(rawUpstream)}`,
      '',
      rawUpstream,
    ].join('\r\n')

    const tunnelDial = async () => {
      const sock = new PassThrough() as PassThrough & {
        setTimeout: () => void
        destroy: () => void
      }
      sock.setTimeout = () => {}
      const origWrite = sock.write.bind(sock)
      // Ignore outbound request body written by dispatchTunnel; feed only the upstream HTTP response.
      sock.write = (() => true) as any
      queueMicrotask(() => {
        origWrite(Buffer.from(httpResponse, 'utf8'))
        sock.end()
      })
      return sock as any
    }

    const res = makeRes()
    await containerApiProxy(
      makeReq({
        method: 'POST',
        url: '/api/webhooks',
        headers: { host: 'claudeai.chat', 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'tunnel-hook', prompt: 'go' }),
      }) as any,
      res as any,
      makeCtx() as any,
      {
        v3: {} as any,
        bridgeSecret: BRIDGE_SECRET,
        selfHostId: 'self',
        getStatus: async () => makeStatus({ hostId: 'remote-1' }),
        getHostById: async () => ({ status: 'ready' }) as any,
        rowToTarget: (() => ({
          id: 'remote-1',
          host: 'remote.invalid',
          port: 9444,
          ca: Buffer.alloc(0),
          certFingerprintSha256: 'f'.repeat(64),
          psk: Buffer.alloc(16),
        })) as any,
        tunnelDial: tunnelDial as any,
      },
      42n,
    )
    assert.equal(res.statusCode, 201)
    assert.equal(res.headers['Content-Length'], String(res.body.length))
    const parsed = JSON.parse(res.body.toString('utf8'))
    assert.equal(
      parsed.webhook.ingressPath,
      webhookIngressPath(BRIDGE_SECRET, 42, 'tunnel-hook'),
    )
  })
})

describe('Public webhook ingress pre-route via createCommercialHandler', () => {
  afterEach(async () => {
    _clearMaintenanceCache()
    await resetPool()
  })

  it('rejects bad/forged token immediately without touching DB or waking container', async () => {
    let dbQueries = 0
    let containerWakes = 0
    const pool = makeStubPool({
      onUserQuery: () => {
        dbQueries++
      },
    })
    setPoolOverride(pool)

    const handler = createCommercialHandler(
      {
        jwtSecret: JWT_SECRET,
        mailer: { async send() {} },
        redis: { async incr() { return 1 }, async expire() { return 1 } },
        v3Supervisor: { pool } as any,
        bridgeSecret: BRIDGE_SECRET,
        ensureContainerReady: async () => {
          containerWakes++
        },
      },
      { logger: makeCtx().log as any },
    )

    // Forged token → 403, zero DB user queries, zero wakes
    const resForged = makeRes()
    const handled1 = await handler(
      makeReq({
        method: 'POST',
        url: `/api/webhooks/in/42/gh-push/${'a'.repeat(32)}`,
        body: '{}',
      }) as any,
      resForged as any,
    )
    assert.equal(handled1, true)
    assert.equal(resForged.statusCode, 403)
    assert.equal(dbQueries, 0)
    assert.equal(containerWakes, 0)

    // Invalid uid (0 / negative) → 404, zero DB user queries, zero wakes
    const resBadUid = makeRes()
    await handler(
      makeReq({
        method: 'POST',
        url: `/api/webhooks/in/0/gh-push/${'a'.repeat(32)}`,
      }) as any,
      resBadUid as any,
    )
    assert.equal(resBadUid.statusCode, 404)
    assert.equal(dbQueries, 0)
    assert.equal(containerWakes, 0)

    // Non-POST method → 405
    const resGet = makeRes()
    await handler(
      makeReq({
        method: 'GET',
        url: webhookIngressPath(BRIDGE_SECRET, 42, 'gh-push'),
      }) as any,
      resGet as any,
    )
    assert.equal(resGet.statusCode, 405)
    assert.equal(dbQueries, 0)
    assert.equal(containerWakes, 0)
  })

  it('rejects inactive user account and oversized body (>512KB) before waking container', async () => {
    let containerWakes = 0
    const inactivePool = makeStubPool({ userActive: false })
    setPoolOverride(inactivePool)
    const inactiveHandler = createCommercialHandler(
      {
        jwtSecret: JWT_SECRET,
        mailer: { async send() {} },
        redis: { async incr() { return 1 }, async expire() { return 1 } },
        v3Supervisor: { pool: inactivePool } as any,
        bridgeSecret: BRIDGE_SECRET,
        ensureContainerReady: async () => {
          containerWakes++
        },
      },
      { logger: makeCtx().log as any },
    )

    const validPath = webhookIngressPath(BRIDGE_SECRET, 42, 'gh-push')
    const resInactive = makeRes()
    await inactiveHandler(
      makeReq({ method: 'POST', url: validPath, body: '{}' }) as any,
      resInactive as any,
    )
    assert.equal(resInactive.statusCode, 403)
    assert.equal(containerWakes, 0)

    // Active user + oversized body (>512KB) → 413 without waking container
    await resetPool()
    const activePool = makeStubPool({ userActive: true })
    setPoolOverride(activePool)
    const activeHandler = createCommercialHandler(
      {
        jwtSecret: JWT_SECRET,
        mailer: { async send() {} },
        redis: { async incr() { return 1 }, async expire() { return 1 } },
        v3Supervisor: { pool: activePool } as any,
        bridgeSecret: BRIDGE_SECRET,
        ensureContainerReady: async () => {
          containerWakes++
        },
      },
      { logger: makeCtx().log as any },
    )
    const resBig = makeRes()
    await activeHandler(
      makeReq({ method: 'POST', url: validPath, body: Buffer.alloc(512 * 1024 + 1) }) as any,
      resBig as any,
    )
    assert.equal(resBig.statusCode, 413)
    assert.equal(containerWakes, 0)
  })

  it('blocks public webhook ingress with 503 during maintenance mode', async () => {
    const maintPool = makeStubPool({ maintenance: true })
    setPoolOverride(maintPool)
    const handler = createCommercialHandler(
      {
        jwtSecret: JWT_SECRET,
        mailer: { async send() {} },
        redis: { async incr() { return 1 }, async expire() { return 1 } },
        v3Supervisor: { pool: maintPool } as any,
        bridgeSecret: BRIDGE_SECRET,
      },
      { logger: makeCtx().log as any },
    )

    const res = makeRes()
    const handled = await handler(
      makeReq({
        method: 'POST',
        url: webhookIngressPath(BRIDGE_SECRET, 42, 'gh-push'),
        body: '{}',
      }) as any,
      res as any,
    )
    assert.equal(handled, true)
    assert.equal(res.statusCode, 503)
    assert.equal(JSON.parse(res.body.toString('utf8')).error.code, 'MAINTENANCE')
  })

  it('forwards valid public ingress without JWT to container with bridge HMAC + signature headers', async () => {
    const pool = makeStubPool({ userActive: true })
    setPoolOverride(pool)

    const readyCalls: string[] = []
    const captured: { options?: any; body?: Buffer } = {}
    const httpRequestImpl = (options: any) => {
      const req = new EventEmitter() as EventEmitter & {
        write: (c: Buffer) => void
        end: () => void
        destroy: (err?: Error) => void
      }
      const chunks: Buffer[] = []
      req.write = (c) => chunks.push(Buffer.from(c))
      req.destroy = (err) => {
        if (err) req.emit('error', err)
      }
      req.end = () => {
        captured.options = options
        captured.body = Buffer.concat(chunks)
        const upstream = Readable.from([Buffer.from('{"ok":true}')]) as Readable & {
          statusCode: number
          headers: Record<string, string>
          socket: { setTimeout: () => void }
        }
        upstream.statusCode = 200
        upstream.headers = { 'content-type': 'application/json' }
        upstream.socket = { setTimeout() {} }
        queueMicrotask(() => req.emit('response', upstream))
      }
      return req as any
    }

    const handler = createCommercialHandler(
      {
        jwtSecret: JWT_SECRET,
        mailer: { async send() {} },
        redis: { async incr() { return 1 }, async expire() { return 1 } },
        v3Supervisor: { pool } as any,
        bridgeSecret: BRIDGE_SECRET,
        ensureContainerReady: async (uid) => {
          readyCalls.push(uid.toString())
        },
        webhookIngressRouteDeps: {
          containerClientOverrides: {
            getStatus: async () => makeStatus(),
            httpRequestImpl: httpRequestImpl as any,
          },
        },
      },
      { logger: makeCtx().log as any },
    )

    const payload = JSON.stringify({ event: 'push', ref: 'refs/heads/main' })
    const res = makeRes()
    const handled = await handler(
      makeReq({
        method: 'POST',
        url: webhookIngressPath(BRIDGE_SECRET, 42, 'gh-push'),
        headers: {
          host: 'claudeai.chat',
          'content-type': 'application/json',
          'x-hub-signature-256': 'sha256=abc123',
          'x-signature': 'sha256=def456',
          'x-webhook-secret': 'whsec_caller',
          authorization: 'Bearer whsec_caller',
          'user-agent': 'GitHub-Hookshot/1.0',
          'x-request-id': 'ext-req-99',
          cookie: 'must-be-stripped=1',
          'x-evil-header': 'drop-me',
        },
        body: payload,
      }) as any,
      res as any,
    )

    assert.equal(handled, true)
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.toString('utf8'), '{"ok":true}')
    assert.deepEqual(readyCalls, ['42'])
    assert.ok(captured.options)
    assert.equal(captured.options.host, '172.30.0.42')
    assert.equal(captured.options.port, V3_CONTAINER_PORT)
    assert.equal(captured.options.method, 'POST')
    assert.equal(captured.options.path, '/api/webhooks/gh-push')
    assert.equal(captured.body?.toString('utf8'), payload)

    // Bridge HMAC headers attached
    assert.equal(captured.options.headers['X-OpenClaude-Container-Id'], '42')
    assert.equal(
      captured.options.headers['X-OpenClaude-Bridge-Nonce'],
      createHmac('sha256', BRIDGE_SECRET).update('42').digest('hex'),
    )
    // Required webhook headers forwarded
    assert.equal(captured.options.headers['content-type'], 'application/json')
    assert.equal(captured.options.headers['x-hub-signature-256'], 'sha256=abc123')
    assert.equal(captured.options.headers['x-signature'], 'sha256=def456')
    assert.equal(captured.options.headers['x-webhook-secret'], 'whsec_caller')
    assert.equal(captured.options.headers['authorization'], 'Bearer whsec_caller')
    assert.equal(captured.options.headers['user-agent'], 'GitHub-Hookshot/1.0')
    assert.equal(captured.options.headers['x-request-id'], 'ext-req-99')
    // Non-allowlisted headers stripped
    assert.equal(captured.options.headers['cookie'], undefined)
    assert.equal(captured.options.headers['x-evil-header'], undefined)
  })

  it('routes cwh_-prefixed public webhook ingress to /api/assistant/cluster/webhooks/:id', async () => {
    const pool = makeStubPool({ userActive: true })
    setPoolOverride(pool)

    const captured: { options?: any; body?: Buffer } = {}
    const httpRequestImpl = (options: any) => {
      const req = new EventEmitter() as EventEmitter & {
        write: (c: Buffer) => void
        end: () => void
        destroy: (err?: Error) => void
      }
      const chunks: Buffer[] = []
      req.write = (c) => chunks.push(Buffer.from(c))
      req.destroy = (err) => {
        if (err) req.emit('error', err)
      }
      req.end = () => {
        captured.options = options
        captured.body = Buffer.concat(chunks)
        const upstream = Readable.from([Buffer.from('{"ok":true,"nodeId":"scout"}')]) as Readable & {
          statusCode: number
          headers: Record<string, string>
          socket: { setTimeout: () => void }
        }
        upstream.statusCode = 200
        upstream.headers = { 'content-type': 'application/json' }
        upstream.socket = { setTimeout() {} }
        queueMicrotask(() => req.emit('response', upstream))
      }
      return req as any
    }

    const handler = createCommercialHandler(
      {
        jwtSecret: JWT_SECRET,
        mailer: { async send() {} },
        redis: { async incr() { return 1 }, async expire() { return 1 } },
        v3Supervisor: { pool } as any,
        bridgeSecret: BRIDGE_SECRET,
        webhookIngressRouteDeps: {
          containerClientOverrides: {
            getStatus: async () => makeStatus(),
            httpRequestImpl: httpRequestImpl as any,
          },
        },
      },
      { logger: makeCtx().log as any },
    )

    const hookId = 'cwh_a1b2c3d4e5f6'
    const res = makeRes()
    const handled = await handler(
      makeReq({
        method: 'POST',
        url: webhookIngressPath(BRIDGE_SECRET, 42, hookId),
        headers: { host: 'claudeai.chat', 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'ci_failed' }),
      }) as any,
      res as any,
    )
    assert.equal(handled, true)
    assert.equal(res.statusCode, 200)
    assert.equal(captured.options.path, `/api/assistant/cluster/webhooks/${hookId}`)
    assert.equal(JSON.parse(res.body.toString('utf8')).nodeId, 'scout')
  })

  it('keeps BLOCKED_FOR_USER_RULES fallback for /api/webhooks* when host fallback is reached', async () => {
    const pool = makeStubPool({ userActive: true })
    setPoolOverride(pool)
    const { token } = await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)

    const hostFallbackHandler = createCommercialHandler(
      {
        jwtSecret: JWT_SECRET,
        mailer: { async send() {} },
        redis: { async incr() { return 1 }, async expire() { return 1 } },
      },
      { logger: makeCtx().log as any },
    )

    for (const [method, path] of [
      ['GET', '/api/webhooks'],
      ['POST', '/api/webhooks'],
      ['POST', '/api/webhooks/my-hook'],
      ['DELETE', '/api/webhooks/my-hook'],
      ['POST', '/api/webhooks/my-hook/test'],
    ] as const) {
      const res = makeRes()
      const handled = await hostFallbackHandler(
        makeReq({
          method,
          url: path,
          headers: { host: 'claudeai.chat', authorization: `Bearer ${token}` },
        }) as any,
        res as any,
      )
      assert.equal(handled, true, `${method} ${path} must be blocked`)
      assert.equal(res.statusCode, 403, `${method} ${path} must return 403`)
    }
  })
})
