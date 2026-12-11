import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { type IncomingMessage, type ServerResponse, createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHttpSitesEdgeClient, type SitesEdgeClient } from '../edgeClient.js'
import { executeControlPlaneSitePay, resolveBwrapBinary } from '../edgeSandbox.js'
import { createSandboxIpcSession, writeLengthFrame } from '../edgeSandboxHelpers.js'
import { createSitesEdgeServer } from '../edgeServer.js'
import { SANDBOX_CHILD_SCRIPT } from '../edgeSseStream.js'
import { encodeSiteBundle } from '../types.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const OC_SITE_DEV_TS = resolve(HERE, '../../../agent-sandbox/platform-runtime/entrypoint/ocSiteDev.ts')
const EDGE_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'

function hasBwrapAvailable(): boolean {
  try {
    resolveBwrapBinary()
    return true
  } catch {
    return false
  }
}

function sendHttp(opts: {
  port: number
  method?: string
  path: string
  host?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (opts.host) headers.Host = opts.host
    if (opts.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(opts.body))
    const req = httpRequest(
      { hostname: '127.0.0.1', port: opts.port, method: opts.method ?? 'GET', path: opts.path, headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        )
        res.on('error', rejectPromise)
      },
    )
    req.on('error', rejectPromise)
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

function encodeIpcFrame(obj: Record<string, unknown>): Buffer {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  const hdr = Buffer.allocUnsafe(4)
  hdr.writeUInt32BE(payload.length, 0)
  return Buffer.concat([hdr, payload])
}

interface RecordedControlReq {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body: string
}

describe('OCV5-1172 Edge site pay security (#07/#09), ctx.pay IPC, and oc-site dev mock pay', () => {
  let workDir = ''
  let edgePort = 0
  let controlPort = 0
  let closeEdge: () => Promise<void>
  let closeControl: () => Promise<void>
  let edgeClient: SitesEdgeClient
  const controlReqs: RecordedControlReq[] = []

  before(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'oc-edge-site-pay-'))

    const controlServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        controlReqs.push({
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          headers: req.headers,
          body,
        })
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (req.method === 'POST' && /^\/api\/sites\/[^/]+\/pay\/runtime\/orders$/.test(u.pathname)) {
          const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {}
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(
            JSON.stringify({
              order: {
                orderNo: 'SP-20261209-aabbccdd',
                slug: req.headers['x-oc-site-slug'],
                sku: parsed.sku ?? 'pro',
                title: parsed.title ?? 'Pro',
                amountCents: String(parsed.amountCents ?? '1990'),
                status: 'pending',
                buyerUserId: 99999,
                buyerSub: 'clv_buyer_1',
              },
              checkoutUrl: 'https://claudeai.chat/sites/pay/SP-20261209-aabbccdd',
            }),
          )
          return
        }
        const getOrderMatch = /^\/api\/sites\/([^/]+)\/pay\/runtime\/orders\/([^/]+)$/.exec(u.pathname)
        if (req.method === 'GET' && getOrderMatch) {
          // Intentionally include sensitive fields in mock upstream response to prove Edge strips them!
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(
            JSON.stringify({
              order: {
                orderNo: decodeURIComponent(getOrderMatch[2]!),
                slug: decodeURIComponent(getOrderMatch[1]!),
                siteId: 'site-payshop-1',
                ownerUserId: 7,
                buyerUserId: 88888,
                buyerSub: 'clv_private_buyer',
                buyerIp: '203.0.113.55',
                sku: 'pro',
                title: 'Pro 工具包',
                amountCents: '1990',
                provider: 'wechat_v3',
                providerOrder: 'wx_tx_secret_123',
                metadata: { internalSecret: 'do-not-expose' },
                status: 'paid',
                paidAt: '2026-12-09T10:00:00.000Z',
                expiresAt: '2026-12-09T10:15:00.000Z',
              },
            }),
          )
          return
        }
        if (req.method === 'GET' && /^\/api\/sites\/[^/]+\/pay\/runtime\/orders$/.test(u.pathname)) {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(
            JSON.stringify({
              items: [
                {
                  orderNo: 'SP-20261209-11112222',
                  status: u.searchParams.get('status') ?? 'paid',
                  sku: u.searchParams.get('sku') ?? 'pro',
                  buyerUserId: 77777,
                  buyerSub: 'clv_buyer_1',
                },
              ],
            }),
          )
          return
        }
        res.statusCode = 404
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }))
      })
    })
    await new Promise<void>((r) => controlServer.listen(0, '127.0.0.1', () => r()))
    const ctrlAddr = controlServer.address()
    controlPort = typeof ctrlAddr === 'object' && ctrlAddr ? ctrlAddr.port : 0
    closeControl = () => new Promise<void>((r) => controlServer.close(() => r()))

    const edge = createSitesEdgeServer({
      bind: '127.0.0.1',
      port: 0,
      dataRoot: join(workDir, 'edge-data'),
      baseDomain: 'sites.test',
      secret: EDGE_SECRET,
      controlPlaneOrigin: `http://127.0.0.1:${controlPort}`,
    })
    const listenInfo = await edge.listen()
    edgePort = listenInfo.port
    closeEdge = () => edge.close()
    edgeClient = createHttpSitesEdgeClient({ baseUrl: `http://127.0.0.1:${edgePort}`, secret: EDGE_SECRET })

    const bundle = encodeSiteBundle([
      { path: 'index.html', content: Buffer.from('<!doctype html><html><body>Pay Demo</body></html>') },
      {
        path: '__oc_server/api.mjs',
        content: Buffer.from(
          `export default async function handler(ctx) {
            if (ctx.req.pathname === '/api/pay-create' && ctx.req.method === 'POST') {
              const body = ctx.req.json() || {};
              const out = await ctx.pay.createOrder({
                sku: body.sku || 'pro',
                title: body.title || 'Worker Pro',
                amountCents: body.amountCents || 2990,
                returnUrl: body.returnUrl || 'https://payshop.sites.test/done',
                visitorToken: body.spoofVisitorToken,
              });
              return ctx.json(out);
            }
            if (ctx.req.pathname === '/api/pay-get') {
              return ctx.json(await ctx.pay.getOrder(ctx.req.query.orderNo || ''));
            }
            if (ctx.req.pathname === '/api/pay-list') {
              return ctx.json(await ctx.pay.listOrders({ status: 'paid', sku: 'pro', limit: 10 }));
            }
            return ctx.json({ ok: true });
          }`,
          'utf8',
        ),
      },
    ])
    await edgeClient.pushBundle({
      slug: 'payshop',
      revision: 1,
      gzippedBundle: bundle.gzipped,
      hasServerApi: true,
      meta: {
        siteId: 'site-payshop-1',
        title: 'Pay Shop',
        visibility: 'public',
        passwordSalt: null,
        passwordHash: null,
        spaMode: true,
        hasServerApi: true,
      },
    })
  })

  after(async () => {
    await closeEdge?.()
    await closeControl?.()
    if (workDir) rmSync(workDir, { recursive: true, force: true })
  })

  test('#07: POST /__oc_site_pay/orders is disabled for browsers and never reaches control plane', async () => {
    controlReqs.length = 0
    const resPost = await sendHttp({
      port: edgePort,
      method: 'POST',
      host: 'payshop.sites.test',
      path: '/__oc_site_pay/orders',
      headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.42' },
      body: JSON.stringify({ sku: 'starter', title: '篡改低价', amountCents: 1 }),
    })
    assert.equal(resPost.status, 403)
    assert.equal(JSON.parse(resPost.text).error.code, 'SITE_PAY_SERVER_API_REQUIRED')
    assert.equal(controlReqs.length, 0, 'browser arbitrary-price POST must never hit control plane')

    const resGet = await sendHttp({
      port: edgePort,
      method: 'GET',
      host: 'payshop.sites.test',
      path: '/__oc_site_pay/orders',
    })
    assert.equal(resGet.status, 405)
    assert.equal(controlReqs.length, 0)
  })

  test('#09: GET /__oc_site_pay/orders/:orderNo returns only minimal visitor status, forwards site_id, and blocks traversal', async () => {
    controlReqs.length = 0
    const okRes = await sendHttp({
      port: edgePort,
      method: 'GET',
      host: 'payshop.sites.test',
      path: '/__oc_site_pay/orders/SP-20261209-aabbccdd',
      headers: { 'x-real-ip': '203.0.113.42' },
    })
    assert.equal(okRes.status, 200)
    const parsed = JSON.parse(okRes.text) as { order: Record<string, unknown> }
    assert.deepEqual(parsed.order, {
      orderNo: 'SP-20261209-aabbccdd',
      status: 'paid',
      title: 'Pro 工具包',
      amountCents: '1990',
      paidAt: '2026-12-09T10:00:00.000Z',
      expiresAt: '2026-12-09T10:15:00.000Z',
    })
    assert.equal('buyerUserId' in parsed.order, false)
    assert.equal('buyerSub' in parsed.order, false)
    assert.equal('metadata' in parsed.order, false)
    assert.equal('providerOrder' in parsed.order, false)
    assert.equal('ownerUserId' in parsed.order, false)

    assert.equal(controlReqs.length, 1)
    assert.equal(controlReqs[0]!.url, '/api/sites/payshop/pay/runtime/orders/SP-20261209-aabbccdd?view=visitor')
    assert.equal(controlReqs[0]!.headers['x-oc-site-edge-secret'], EDGE_SECRET)
    assert.equal(controlReqs[0]!.headers['x-oc-site-slug'], 'payshop')
    assert.equal(controlReqs[0]!.headers['x-oc-site-id'], 'site-payshop-1')
    assert.equal(controlReqs[0]!.headers['x-oc-site-revision'], '1')
    assert.ok(typeof controlReqs[0]!.headers['x-oc-site-content-sha256'] === 'string' && controlReqs[0]!.headers['x-oc-site-content-sha256'].length > 0)
    assert.equal(controlReqs[0]!.headers['x-forwarded-for'], '203.0.113.42')

    controlReqs.length = 0
    for (const badPath of [
      '/__oc_site_pay/orders/..',
      '/__oc_site_pay/orders/../admin',
      '/__oc_site_pay/orders/../../etc/passwd',
      '/__oc_site_pay/orders/%2e%2e%2fsecret',
      '/__oc_site_pay/orders/ord/sub',
      '/__oc_site_pay/orders/ord.bad',
      '/__oc_site_pay/orders/ord%00123',
    ]) {
      const badRes = await sendHttp({
        port: edgePort,
        method: 'GET',
        host: 'payshop.sites.test',
        path: badPath,
      })
      assert.equal(badRes.status, 400, `expected 400 for ${badPath}, got ${badRes.status}`)
      assert.equal(JSON.parse(badRes.text).error.code, 'INVALID_ORDER_NO')
    }
    assert.equal(controlReqs.length, 0, 'traversal attempts must never reach control plane')

    const unknownSub = await sendHttp({
      port: edgePort,
      method: 'GET',
      host: 'payshop.sites.test',
      path: '/__oc_site_pay/unknown',
    })
    assert.equal(unknownSub.status, 404)
    assert.equal(JSON.parse(unknownSub.text).error.code, 'NOT_FOUND')
  })

  test('ctx.pay IPC forwards site_id & visitor IP, strips buyerUserId, and enforces guards', async () => {
    assert.ok(SANDBOX_CHILD_SCRIPT.includes("type: 'pay_req'"))
    assert.ok(SANDBOX_CHILD_SCRIPT.includes("msg.type === 'pay_res'"))
    assert.ok(SANDBOX_CHILD_SCRIPT.includes('pay: payHelper'))

    controlReqs.length = 0
    const receivedFrames: Array<Record<string, unknown>> = []
    let rejectedErr: Error | null = null
    const abortCtrl = new AbortController()
    const waitForFrame = (id: number) =>
      new Promise<Record<string, unknown>>((resolveFrame, rejectFrame) => {
        const deadline = Date.now() + 3_000
        const check = () => {
          const hit = receivedFrames.find((f) => f.id === id)
          if (hit) return resolveFrame(hit)
          if (Date.now() > deadline) return rejectFrame(new Error(`timeout waiting for pay_res id=${id}`))
          setTimeout(check, 15).unref()
        }
        check()
      })

    const session = createSandboxIpcSession({
      slug: 'payshop',
      mode: 'api',
      startedAt: Date.now(),
      initialDeadlineMs: Date.now() + 10_000,
      maxFrameBytes: 256 * 1024,
      maxResponseBytes: 256 * 1024,
      allowPrivateFetch: false,
      controlPlaneOrigin: `http://127.0.0.1:${controlPort}`,
      siteOrigin: 'https://payshop.sites.test',
      edgeSecret: EDGE_SECRET,
      siteId: 'site-payshop-1',
      contentSha256: 'sha-test-1',
      edgeRevision: 1,
      forwardedFor: '198.51.100.9',
      rawAuthorization: 'Bearer vtok_ipc_999',
      fetchAbortSignal: abortCtrl.signal,
      isSettled: () => false,
      scheduleTimeout: () => {},
      sendToChild: (frame) => receivedFrames.push(frame),
      finishResolve: () => {},
      finishReject: (err) => {
        rejectedErr = err
      },
      executeFetch: async () => {
        throw new Error('unused')
      },
      executeAiChat: () => {},
      executeSitePay: executeControlPlaneSitePay,
    })

    // 1) #10: createOrder forces parent rawAuthorization even when child frame attempts empty or substituted visitorToken
    session.onData(
      encodeIpcFrame({
        type: 'pay_req',
        id: 1,
        op: 'createOrder',
        visitorToken: 'vtok_child_spoof_attempt',
        payload: { sku: 'pro', title: 'IPC 专业版', amountCents: 3990 },
      }),
    )
    const f1 = await waitForFrame(1)
    assert.equal(f1.type, 'pay_res')
    assert.equal(f1.status, 200)
    const d1 = JSON.parse(Buffer.from(String(f1.bodyBase64), 'base64').toString('utf8')) as {
      order: Record<string, unknown>
      checkoutUrl: string
    }
    assert.equal(d1.order.orderNo, 'SP-20261209-aabbccdd')
    assert.equal('buyerUserId' in d1.order, false, 'sandbox must never receive platform global buyerUserId')
    assert.equal(d1.order.buyerSub, 'clv_buyer_1')
    assert.equal(controlReqs[0]!.headers['x-oc-site-edge-secret'], EDGE_SECRET)
    assert.equal(controlReqs[0]!.headers['x-oc-site-id'], 'site-payshop-1')
    assert.equal(controlReqs[0]!.headers['x-oc-site-content-sha256'], 'sha-test-1')
    assert.equal(controlReqs[0]!.headers['x-oc-site-revision'], '1')
    assert.equal(controlReqs[0]!.headers['x-forwarded-for'], '198.51.100.9')
    assert.equal(controlReqs[0]!.headers.authorization, 'Bearer vtok_ipc_999')

    // 1b) #10: malformed rawAuthorization is forwarded verbatim (never swallowed as anonymous); anonymous cannot spoof token
    const malformedFrames: Array<Record<string, unknown>> = []
    const prevMalCount = controlReqs.length
    const malformedSession = createSandboxIpcSession({
      slug: 'payshop',
      mode: 'api',
      startedAt: Date.now(),
      initialDeadlineMs: Date.now() + 10_000,
      maxFrameBytes: 256 * 1024,
      maxResponseBytes: 256 * 1024,
      allowPrivateFetch: false,
      controlPlaneOrigin: `http://127.0.0.1:${controlPort}`,
      edgeSecret: EDGE_SECRET,
      siteId: 'site-payshop-1',
      contentSha256: 'sha-test-1',
      edgeRevision: 1,
      rawAuthorization: 'Basic malformed_creds',
      fetchAbortSignal: abortCtrl.signal,
      isSettled: () => false,
      scheduleTimeout: () => {},
      sendToChild: (f) => malformedFrames.push(f),
      finishResolve: () => {},
      finishReject: () => {},
      executeFetch: async () => {
        throw new Error('unused')
      },
      executeAiChat: () => {},
      executeSitePay: executeControlPlaneSitePay,
    })
    malformedSession.onData(encodeIpcFrame({ type: 'pay_req', id: 11, op: 'createOrder', visitorToken: '', payload: { title: 'M', amountCents: 100 } }))
    await new Promise<void>((r) => {
      const check = () => (malformedFrames.some((f) => f.id === 11) ? r() : setTimeout(check, 15).unref())
      check()
    })
    assert.equal(controlReqs[prevMalCount]!.headers.authorization, 'Basic malformed_creds')

    const anonFrames: Array<Record<string, unknown>> = []
    const prevAnonCount = controlReqs.length
    const anonSession = createSandboxIpcSession({
      slug: 'payshop',
      mode: 'api',
      startedAt: Date.now(),
      initialDeadlineMs: Date.now() + 10_000,
      maxFrameBytes: 256 * 1024,
      maxResponseBytes: 256 * 1024,
      allowPrivateFetch: false,
      controlPlaneOrigin: `http://127.0.0.1:${controlPort}`,
      edgeSecret: EDGE_SECRET,
      siteId: 'site-payshop-1',
      contentSha256: 'sha-test-1',
      edgeRevision: 1,
      fetchAbortSignal: abortCtrl.signal,
      isSettled: () => false,
      scheduleTimeout: () => {},
      sendToChild: (f) => anonFrames.push(f),
      finishResolve: () => {},
      finishReject: () => {},
      executeFetch: async () => {
        throw new Error('unused')
      },
      executeAiChat: () => {},
      executeSitePay: executeControlPlaneSitePay,
    })
    anonSession.onData(encodeIpcFrame({ type: 'pay_req', id: 12, op: 'createOrder', visitorToken: 'vtok_injected_by_child', payload: { title: 'A', amountCents: 100 } }))
    await new Promise<void>((r) => {
      const check = () => (anonFrames.some((f) => f.id === 12) ? r() : setTimeout(check, 15).unref())
      check()
    })
    assert.equal(controlReqs[prevAnonCount]!.headers.authorization, undefined)

    // 2) getOrder returns merchant fields (sku/buyerSub) while stripping buyerUserId
    session.onData(encodeIpcFrame({ type: 'pay_req', id: 2, op: 'getOrder', payload: { orderNo: 'SP-20261209-aabbccdd' } }))
    const f2 = await waitForFrame(2)
    assert.equal(f2.status, 200)
    const d2 = JSON.parse(Buffer.from(String(f2.bodyBase64), 'base64').toString('utf8')) as {
      order: Record<string, unknown>
    }
    assert.equal(d2.order.status, 'paid')
    assert.equal(d2.order.sku, 'pro')
    assert.equal(d2.order.buyerSub, 'clv_private_buyer')
    assert.equal('buyerUserId' in d2.order, false)

    // 3) getOrder traversal blocked before control plane
    const prevCount = controlReqs.length
    session.onData(encodeIpcFrame({ type: 'pay_req', id: 3, op: 'getOrder', payload: { orderNo: '../secret' } }))
    const f3 = await waitForFrame(3)
    assert.equal(f3.error, 'INVALID_ORDER_NO')
    assert.equal(controlReqs.length, prevCount)

    // 4) listOrders strips buyerUserId from every item
    session.onData(
      encodeIpcFrame({
        type: 'pay_req',
        id: 4,
        op: 'listOrders',
        payload: { buyerSub: 'clv_u1', sku: 'pro', status: 'paid', limit: 15 },
      }),
    )
    const f4 = await waitForFrame(4)
    assert.equal(f4.status, 200)
    const d4 = JSON.parse(Buffer.from(String(f4.bodyBase64), 'base64').toString('utf8')) as {
      items: Array<Record<string, unknown>>
    }
    assert.equal(d4.items.length, 1)
    assert.equal('buyerUserId' in d4.items[0]!, false)
    const listReqUrl = new URL(controlReqs[controlReqs.length - 1]!.url, 'http://127.0.0.1')
    assert.equal(listReqUrl.searchParams.get('buyerSub'), 'clv_u1')
    assert.equal(listReqUrl.searchParams.get('sku'), 'pro')
    assert.equal(listReqUrl.searchParams.get('limit'), '15')
    assert.equal(rejectedErr, null)

    // 5) Missing edgeSecret or immutable siteId/revision/sha256 fails closed with SITE_PAY_UNCONFIGURED
    const unconfFrames: Array<Record<string, unknown>> = []
    const unconfSession = createSandboxIpcSession({
      slug: 'payshop',
      mode: 'api',
      startedAt: Date.now(),
      initialDeadlineMs: Date.now() + 5_000,
      maxFrameBytes: 64 * 1024,
      maxResponseBytes: 64 * 1024,
      allowPrivateFetch: false,
      controlPlaneOrigin: `http://127.0.0.1:${controlPort}`,
      edgeSecret: EDGE_SECRET,
      fetchAbortSignal: abortCtrl.signal,
      isSettled: () => false,
      scheduleTimeout: () => {},
      sendToChild: (f) => unconfFrames.push(f),
      finishResolve: () => {},
      finishReject: () => {},
      executeFetch: async () => {
        throw new Error('unused')
      },
      executeAiChat: () => {},
      executeSitePay: executeControlPlaneSitePay,
    })
    unconfSession.onData(encodeIpcFrame({ type: 'pay_req', id: 9, op: 'listOrders', payload: {} }))
    assert.equal(unconfFrames[0]?.error, 'SITE_PAY_UNCONFIGURED')

    // 6) Non-API mode rejects PAY_FORBIDDEN_IN_DB_MODE
    let dbErr: Error | null = null
    const dbSession = createSandboxIpcSession({
      slug: 'payshop',
      mode: 'db-sql',
      startedAt: Date.now(),
      initialDeadlineMs: Date.now() + 5_000,
      maxFrameBytes: 64 * 1024,
      maxResponseBytes: 64 * 1024,
      allowPrivateFetch: false,
      fetchAbortSignal: abortCtrl.signal,
      isSettled: () => Boolean(dbErr),
      scheduleTimeout: () => {},
      sendToChild: () => {},
      finishResolve: () => {},
      finishReject: (e) => {
        dbErr = e
      },
      executeFetch: async () => {
        throw new Error('unused')
      },
      executeAiChat: () => {},
    })
    dbSession.onData(encodeIpcFrame({ type: 'pay_req', id: 10, op: 'listOrders', payload: {} }))
    assert.equal((dbErr as Error | null)?.message, 'PAY_FORBIDDEN_IN_DB_MODE')

    const chunks: Buffer[] = []
    writeLengthFrame({ write: (b: Buffer) => { chunks.push(b); return true } } as unknown as NodeJS.WritableStream, { ok: 1 })
    assert.ok(Buffer.concat(chunks).length > 4)
  })

  test('sandbox worker executes ctx.pay end-to-end with site_id & visitor IP when bwrap is available', async (t) => {
    if (!hasBwrapAvailable()) {
      t.skip('bwrap not available in current environment')
      return
    }
    controlReqs.length = 0
    const resCreate = await sendHttp({
      port: edgePort,
      method: 'POST',
      host: 'payshop.sites.test',
      path: '/api/pay-create',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer vtok_worker_abc',
        'x-real-ip': '203.0.113.88',
      },
      body: JSON.stringify({
        sku: 'pro',
        title: 'Sandbox Pro',
        amountCents: 2990,
        spoofVisitorToken: 'vtok_spoofed_by_worker',
      }),
    })
    if (resCreate.status === 503) {
      t.skip('sandbox runtime unavailable (e.g. cgroup/bwrap restricted in container)')
      return
    }
    assert.equal(resCreate.status, 200, resCreate.text)
    const created = JSON.parse(resCreate.text) as { order: Record<string, unknown>; checkoutUrl: string }
    assert.equal(created.order.orderNo, 'SP-20261209-aabbccdd')
    assert.equal('buyerUserId' in created.order, false)
    assert.equal(controlReqs[0]!.headers['x-oc-site-edge-secret'], EDGE_SECRET)
    assert.equal(controlReqs[0]!.headers['x-oc-site-id'], 'site-payshop-1')
    assert.equal(controlReqs[0]!.headers['x-oc-site-revision'], '1')
    assert.ok(typeof controlReqs[0]!.headers['x-oc-site-content-sha256'] === 'string' && controlReqs[0]!.headers['x-oc-site-content-sha256'].length > 0)
    assert.equal(controlReqs[0]!.headers['x-forwarded-for'], '203.0.113.88')
    assert.equal(controlReqs[0]!.headers.authorization, 'Bearer vtok_worker_abc', 'parent must ignore worker spoofVisitorToken')

    // Malformed Authorization header is forwarded verbatim to control plane (never swallowed as anonymous)
    const resMalformed = await sendHttp({
      port: edgePort,
      method: 'POST',
      host: 'payshop.sites.test',
      path: '/api/pay-create',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Basic not_a_bearer_token',
      },
      body: JSON.stringify({ sku: 'pro', title: 'Malformed Auth', amountCents: 100 }),
    })
    assert.equal(resMalformed.status, 200, resMalformed.text)
    assert.equal(controlReqs[1]!.headers.authorization, 'Basic not_a_bearer_token')

    const resGet = await sendHttp({
      port: edgePort,
      method: 'GET',
      host: 'payshop.sites.test',
      path: '/api/pay-get?orderNo=SP-20261209-aabbccdd',
    })
    assert.equal(resGet.status, 200, resGet.text)
    const got = JSON.parse(resGet.text) as { order: Record<string, unknown> }
    assert.equal(got.order.status, 'paid')
    assert.equal('buyerUserId' in got.order, false)

    const resList = await sendHttp({
      port: edgePort,
      method: 'GET',
      host: 'payshop.sites.test',
      path: '/api/pay-list',
    })
    assert.equal(resList.status, 200, resList.text)
    const listed = JSON.parse(resList.text) as { items: Array<Record<string, unknown>> }
    assert.equal(listed.items.length, 1)
    assert.equal('buyerUserId' in listed.items[0]!, false)
  })

  test('ocSiteDev enforces #07/#09 parity: blocks browser POST /__oc_site_pay/orders, minimal visitor GET, and ctx.pay E2E', async () => {
    const devDir = join(workDir, 'dev-pay-site')
    mkdirSync(join(devDir, 'server'), { recursive: true })
    writeFileSync(join(devDir, 'index.html'), '<!doctype html><html><body>Local Dev Pay</body></html>')
    writeFileSync(
      join(devDir, 'server', 'api.mjs'),
      `export default async function handler(ctx) {
        if (ctx.req.pathname === '/api/checkout' && ctx.req.method === 'POST') {
          const body = ctx.req.json() || {};
          if (body.clearHeader) ctx.req.headers.authorization = '';
          return ctx.json(await ctx.pay.createOrder({
            sku: body.sku || 'starter',
            title: body.title || '本地工具包',
            amountCents: body.amountCents || 1990,
            returnUrl: body.returnUrl,
            buyerSub: body.spoofBuyerSub,
            visitorToken: body.spoofVisitorToken,
            metadata: { internalFlag: 'secret-meta' },
          }));
        }
        if (ctx.req.pathname === '/api/order-status') {
          return ctx.json(await ctx.pay.getOrder(ctx.req.query.orderNo || ''));
        }
        if (ctx.req.pathname === '/api/orders-list') {
          return ctx.json(await ctx.pay.listOrders({ status: ctx.req.query.status || undefined }));
        }
        return ctx.json({ ok: true });
      }`,
      'utf8',
    )

    const { createSiteDevServer } = (await import(pathToFileURL(OC_SITE_DEV_TS).href)) as {
      createSiteDevServer: (opts: { target: string; port?: number; quiet?: boolean }) => Promise<{
        listen(): Promise<{ port: number; address: string }>
        close(): Promise<void>
      }>
    }
    const devSrv = await createSiteDevServer({ target: devDir, port: 0, quiet: true })
    const { port: devPort } = await devSrv.listen()
    try {
      // 1) Browser direct POST /__oc_site_pay/orders is disabled (403 SITE_PAY_SERVER_API_REQUIRED)
      const directPostRes = await sendHttp({
        port: devPort,
        method: 'POST',
        path: '/__oc_site_pay/orders',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: 'ebook', title: '恶意低价', amountCents: 1 }),
      })
      assert.equal(directPostRes.status, 403)
      assert.equal(JSON.parse(directPostRes.text).error.code, 'SITE_PAY_SERVER_API_REQUIRED')

      // 2) Server API creates order via ctx.pay.createOrder: ignores spoofed buyerSub & rejects javascript:/cross-origin returnUrl
      const apiCreate1 = await sendHttp({
        port: devPort,
        method: 'POST',
        path: '/api/checkout',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sku: 'ebook',
          title: '电子书 <script>alert(1)</script>',
          amountCents: 1990,
          returnUrl: 'javascript:alert(1)',
          spoofBuyerSub: 'clv_spoofed_buyer',
          spoofVisitorToken: 'vtok_spoofed_token',
        }),
      })
      assert.equal(apiCreate1.status, 200, apiCreate1.text)
      const created = JSON.parse(apiCreate1.text) as {
        order: { orderNo: string; status: string; amountCents: string; returnUrl: string | null; buyerSub: string | null }
        checkoutUrl: string
      }
      assert.equal(created.order.status, 'pending')
      assert.equal(created.order.amountCents, '1990')
      assert.equal(created.order.returnUrl, null, 'javascript: returnUrl must be rejected')
      assert.equal(created.order.buyerSub, null, 'self-reported buyerSub must be ignored without Bearer token')
      assert.ok(created.checkoutUrl.endsWith(`/__oc_site_pay/checkout/${created.order.orderNo}`))

      const traversalRes = await sendHttp({
        port: devPort,
        method: 'GET',
        path: '/__oc_site_pay/orders/%2e%2e%2fsecret',
      })
      assert.equal(traversalRes.status, 400)

      // 3) Public GET /__oc_site_pay/orders/:orderNo returns ONLY minimal visitor DTO
      const visitorRes = await sendHttp({
        port: devPort,
        method: 'GET',
        path: `/__oc_site_pay/orders/${created.order.orderNo}`,
      })
      assert.equal(visitorRes.status, 200)
      const visitorOrder = JSON.parse(visitorRes.text).order as Record<string, unknown>
      assert.deepEqual(Object.keys(visitorOrder).sort(), [
        'amountCents',
        'expiresAt',
        'orderNo',
        'paidAt',
        'status',
        'title',
      ])
      assert.equal('metadata' in visitorOrder, false)
      assert.equal('buyerSub' in visitorOrder, false)

      // 4) Interactive HTML checkout page escapes title & shows mock pay button
      const pageRes = await sendHttp({
        port: devPort,
        method: 'GET',
        path: `/__oc_site_pay/checkout/${created.order.orderNo}`,
      })
      assert.equal(pageRes.status, 200)
      assert.ok(pageRes.text.includes('模拟支付成功'))
      assert.ok(pageRes.text.includes('¥19.90'))
      assert.ok(!pageRes.text.includes('<script>alert(1)</script>'))
      assert.ok(pageRes.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))

      // 5) POST mock-pay transitions pending -> paid idempotently
      const mockPayRes = await sendHttp({
        port: devPort,
        method: 'POST',
        path: `/__oc_site_pay/checkout/${created.order.orderNo}/mock-pay`,
      })
      assert.equal(mockPayRes.status, 200)
      const paid1 = JSON.parse(mockPayRes.text) as { order: Record<string, unknown> }
      assert.equal(paid1.order.status, 'paid')
      assert.ok(paid1.order.paidAt)
      assert.equal('metadata' in paid1.order, false)

      // 6) Relative returnUrl normalizes to same-origin absolute URL; handler mutating req.headers cannot downgrade parent rawAuthorization; malformed auth rejected
      const apiCreate2 = await sendHttp({
        port: devPort,
        method: 'POST',
        path: '/api/checkout',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer vtok_dev_123456' },
        body: JSON.stringify({ sku: 'pro', title: 'Pro 解锁', amountCents: 2900, returnUrl: '/paid-ok', clearHeader: true }),
      })
      assert.equal(apiCreate2.status, 200, apiCreate2.text)
      const apiOrder = JSON.parse(apiCreate2.text) as {
        order: { orderNo: string; returnUrl: string; buyerSub: string | null }
        checkoutUrl: string
      }
      assert.equal(apiOrder.order.returnUrl, `http://127.0.0.1:${devPort}/paid-ok`)
      assert.equal(apiOrder.order.buyerSub, 'clv_dev_visitor')

      const apiMalformedAuth = await sendHttp({
        port: devPort,
        method: 'POST',
        path: '/api/checkout',
        headers: { 'Content-Type': 'application/json', Authorization: 'Basic bad_auth' },
        body: JSON.stringify({ sku: 'pro', title: 'Bad Auth', amountCents: 2900 }),
      })
      assert.ok(apiMalformedAuth.status >= 400 && apiMalformedAuth.text.includes('INVALID_VISITOR_TOKEN'))

      const apiCreateCrossOrigin = await sendHttp({
        port: devPort,
        method: 'POST',
        path: '/api/checkout',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: 'pro', title: 'Evil Redirect', amountCents: 2900, returnUrl: 'https://evil.example/steal' }),
      })
      assert.equal(apiCreateCrossOrigin.status, 200)
      assert.equal(JSON.parse(apiCreateCrossOrigin.text).order.returnUrl, null)

      await sendHttp({
        port: devPort,
        method: 'POST',
        path: `/__oc_site_pay/checkout/${apiOrder.order.orderNo}/mock-pay`,
      })

      const apiStatus = await sendHttp({
        port: devPort,
        method: 'GET',
        path: `/api/order-status?orderNo=${encodeURIComponent(apiOrder.order.orderNo)}`,
      })
      assert.equal(apiStatus.status, 200, apiStatus.text)
      assert.equal(JSON.parse(apiStatus.text).order.status, 'paid')

      const apiList = await sendHttp({
        port: devPort,
        method: 'GET',
        path: '/api/orders-list?status=paid',
      })
      assert.equal(apiList.status, 200, apiList.text)
      const listed = JSON.parse(apiList.text) as { items: Array<{ orderNo: string }> }
      assert.equal(listed.items.length, 2)
    } finally {
      await devSrv.close()
    }
  })

  test('control-origins.json routes overridden slug to its control plane without affecting default slugs', async () => {
    const overrideHits: string[] = []
    const altControl = createServer((req, res) => {
      overrideHits.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`)
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(
        JSON.stringify({
          order: {
            orderNo: 'sp_alt_1',
            status: 'paid',
            amountCents: 100,
            title: 'Alt Control Order',
            checkoutUrl: 'https://alt-control.example/sites/pay/sp_alt_1',
            expiresAt: '2026-12-11T12:00:00.000Z',
            paidAt: '2026-12-11T11:01:00.000Z',
          },
        }),
      )
    })
    await new Promise<void>((r) => altControl.listen(0, '127.0.0.1', () => r()))
    const altAddr = altControl.address()
    const altPort = typeof altAddr === 'object' && altAddr ? altAddr.port : 0
    const overrideFile = join(workDir, 'edge-data', 'control-origins.json')
    try {
      const { writeFileSync } = await import('node:fs')
      writeFileSync(
        overrideFile,
        JSON.stringify({
          payshop: `http://127.0.0.1:${altPort}`,
          evil: 'javascript:alert(1)',
        }),
        'utf8',
      )
      const res = await sendHttp({
        port: edgePort,
        method: 'GET',
        path: '/__oc_site_pay/orders/sp_alt_1',
        headers: { Host: 'payshop.sites.test' },
      })
      assert.equal(res.status, 200, res.text)
      assert.equal(overrideHits.length, 1)
      assert.ok(overrideHits[0]!.includes('/api/sites/payshop/pay/runtime/orders/sp_alt_1'))
      const parsed = JSON.parse(res.text) as { order: { orderNo: string; status: string } }
      assert.equal(parsed.order.orderNo, 'sp_alt_1')
      assert.equal(parsed.order.status, 'paid')
    } finally {
      rmSync(overrideFile, { force: true })
      await new Promise<void>((r) => altControl.close(() => r()))
    }
  })
})
