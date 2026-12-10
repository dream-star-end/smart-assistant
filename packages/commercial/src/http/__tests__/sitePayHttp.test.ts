import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { after, before, describe, test } from 'node:test'
import type { Pool } from 'pg'
import { signAccess } from '../../auth/jwt.js'
import { closePool, setPoolOverride } from '../../db/index.js'
import type { SitePayService } from '../../site-pay/service.js'
import { SitePayError } from '../../site-pay/types.js'
import { SitesService } from '../../sites/service.js'
import { createCommercialHandler } from '../router.js'
import type { CommercialHttpDeps } from '../routes/shared.js'

const JWT_SECRET = 'site-pay-http-test-jwt-secret-must-be-at-least-32-chars'
const EDGE_SECRET = 'site-pay-edge-secret-must-be-at-least-32-chars-long'
const TEST_UUID = '11111111-1111-4111-8111-111111111111'
const TEST_CONTENT_SHA = 'a'.repeat(64)

const VALID_EDGE_HEADERS = {
  'x-oc-site-edge-secret': EDGE_SECRET,
  'x-oc-site-slug': 'demo-shop',
  'x-oc-site-id': TEST_UUID,
  'x-oc-site-revision': '7',
  'x-oc-site-content-sha256': TEST_CONTENT_SHA,
}

interface CapturedResponse {
  status: number
  headers: Record<string, string>
  text: string
  json: () => any
}

function makeReq(
  method: string,
  url: string,
  opts: {
    token?: string
    headers?: Record<string, string>
    body?: unknown
    rawBody?: string | Buffer
  } = {},
): IncomingMessage {
  const payload =
    opts.rawBody !== undefined
      ? Buffer.isBuffer(opts.rawBody)
        ? opts.rawBody
        : Buffer.from(opts.rawBody, 'utf8')
      : opts.body !== undefined
        ? Buffer.from(JSON.stringify(opts.body), 'utf8')
        : null
  const stream = Readable.from(payload ? [payload] : []) as IncomingMessage
  stream.method = method
  stream.url = url
  stream.headers = {
    host: 'localhost',
    'user-agent': 'site-pay-test-agent',
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    ...(opts.headers ?? {}),
  }
  ;(stream as unknown as { socket: { remoteAddress: string } }).socket = {
    remoteAddress: '127.0.0.1',
  }
  return stream
}

async function runRequest(
  handler: ReturnType<typeof createCommercialHandler>,
  req: IncomingMessage,
): Promise<CapturedResponse> {
  let status = 200
  const headers: Record<string, string> = {}
  const chunks: Buffer[] = []
  const res = {
    headersSent: false,
    get statusCode() {
      return status
    },
    set statusCode(v: number) {
      status = v
    },
    setHeader(name: string, val: string | number | string[]) {
      headers[name.toLowerCase()] = Array.isArray(val) ? val.join(', ') : String(val)
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
      }
      ;(res as { headersSent: boolean }).headersSent = true
    },
  } as unknown as ServerResponse

  const handled = await handler(req, res)
  assert.equal(handled, true, `expected commercialHandler to claim ${req.method} ${req.url}`)
  const text = Buffer.concat(chunks).toString('utf8')
  return {
    status,
    headers,
    text,
    json: () => JSON.parse(text),
  }
}

function makeDeps(overrides: Partial<CommercialHttpDeps> = {}): CommercialHttpDeps {
  return {
    jwtSecret: JWT_SECRET,
    mailer: { send: async () => {} } as unknown as CommercialHttpDeps['mailer'],
    redis: {
      eval: async () => [1, 1, 60],
    } as unknown as CommercialHttpDeps['redis'],
    siteEdgeSecret: EDGE_SECRET,
    ...overrides,
  }
}

const mockDbRoles = new Map<string, { role: string; status: string }>([
  ['1', { role: 'admin', status: 'active' }],
  ['42', { role: 'user', status: 'active' }],
  ['77', { role: 'user', status: 'banned' }],
])

describe('Site Pay HTTP routes (OCV5-1172)', () => {
  before(async () => {
    await closePool().catch(() => {})
    const fakePool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM users') && params?.[0] !== undefined) {
          const row = mockDbRoles.get(String(params[0]))
          if (!row) return { rows: [], rowCount: 0 }
          if (sql.includes("status = 'active'") && row.status !== 'active') {
            return { rows: [], rowCount: 0 }
          }
          return { rows: [{ id: String(params[0]), ...row }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      },
      end: async () => {},
    } as unknown as Pool
    setPoolOverride(fakePool)
  })

  after(async () => {
    await closePool().catch(() => {})
  })

  test('Edge runtime routes enforce secret, slug, immutable site_id (#09), version headers (#05), strict visitor token (#10) and ignore spoofed buyerSub', async () => {
    let createCalls = 0
    const captured: {
      input: Record<string, unknown> | null
      visitorSiteId: string | null
      listOpts: Record<string, unknown> | null
    } = { input: null, visitorSiteId: null, listOpts: null }
    const service = {
      createSiteCheckoutOrder: async (input: Record<string, unknown>) => {
        createCalls += 1
        captured.input = input
        return {
          order: { orderNo: 'SP-001', amountCents: String(input.amountCents), status: 'pending' },
          checkoutUrl: 'https://example.com/sites/pay/SP-001',
        }
      },
      getSiteOrderForRuntime: async (slug: string, orderNo: string, expectedSiteId: string) => ({
        slug,
        orderNo,
        siteId: expectedSiteId,
        status: 'pending',
      }),
      getVisitorOrderStatus: async (_slug: string, orderNo: string, expectedSiteId: string) => {
        captured.visitorSiteId = expectedSiteId
        return {
          orderNo,
          status: 'pending',
          title: 'Pro Pass',
          amountCents: '1990',
          paidAt: null,
          expiresAt: '2026-12-09T16:00:00.000Z',
        }
      },
      listSiteOrdersForRuntime: async (_slug: string, opts: Record<string, unknown>) => {
        captured.listOpts = opts
        return []
      },
    } as unknown as SitePayService

    const sitesStub = {
      verifyVisitorToken: (slug: string, tok: string) =>
        slug === 'demo-shop' && tok === 'vtok-valid-123'
          ? { userId: 99, sub: 'clv_buyer_99', slug, siteId: TEST_UUID, displayName: 'Buyer', scopes: [] }
          : null,
    } as unknown as CommercialHttpDeps['sites']

    const handler = createCommercialHandler(makeDeps({ sitePayService: service, sites: sitesStub }))

    // 1. Missing edge secret -> 401
    const rMissing = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo-shop/pay/runtime/orders', {
        headers: { 'x-oc-site-slug': 'demo-shop', 'x-oc-site-id': TEST_UUID },
        body: { title: 'Pro Pass', amountCents: '1990' },
      }),
    )
    assert.equal(rMissing.status, 401)
    assert.equal(rMissing.json().error.code, 'EDGE_AUTH_REQUIRED')

    // 2. Wrong edge secret -> 403
    const rWrong = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo-shop/pay/runtime/orders', {
        headers: {
          ...VALID_EDGE_HEADERS,
          'x-oc-site-edge-secret': 'wrong-secret-0000000000000000000000000000',
        },
        body: { title: 'Pro Pass', amountCents: '1990' },
      }),
    )
    assert.equal(rWrong.status, 403)
    assert.equal(rWrong.json().error.code, 'EDGE_SECRET_INVALID')

    // 3. Slug mismatch -> 403
    const rSlugMismatch = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo-shop/pay/runtime/orders', {
        headers: { ...VALID_EDGE_HEADERS, 'x-oc-site-slug': 'other-shop' },
        body: { title: 'Pro Pass', amountCents: '1990' },
      }),
    )
    assert.equal(rSlugMismatch.status, 403)
    assert.equal(rSlugMismatch.json().error.code, 'SITE_SLUG_MISMATCH')

    // 3b. Missing x-oc-site-id -> 403 SITE_ID_MISMATCH (#09)
    const rNoSiteId = await runRequest(
      handler,
      makeReq('GET', '/api/sites/demo-shop/pay/runtime/orders', {
        headers: { 'x-oc-site-edge-secret': EDGE_SECRET, 'x-oc-site-slug': 'demo-shop' },
      }),
    )
    assert.equal(rNoSiteId.status, 403)
    assert.equal(rNoSiteId.json().error.code, 'SITE_ID_MISMATCH')

    // 3c. Missing x-oc-site-revision / x-oc-site-content-sha256 on POST -> 403 SITE_VERSION_REQUIRED (#05)
    const rNoVersion = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo-shop/pay/runtime/orders', {
        headers: {
          'x-oc-site-edge-secret': EDGE_SECRET,
          'x-oc-site-slug': 'demo-shop',
          'x-oc-site-id': TEST_UUID,
        },
        body: { title: 'Pro Pass', amountCents: '1990' },
      }),
    )
    assert.equal(rNoVersion.status, 403)
    assert.equal(rNoVersion.json().error.code, 'SITE_VERSION_REQUIRED')

    // 4. Invalid Bearer visitor token -> 401 INVALID_VISITOR_TOKEN (no silent downgrade)
    const rBadTok = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo-shop/pay/runtime/orders', {
        headers: {
          ...VALID_EDGE_HEADERS,
          authorization: 'Bearer vtok-expired-or-tampered',
        },
        body: { title: 'Pro Pass', amountCents: '1990' },
      }),
    )
    assert.equal(rBadTok.status, 401)
    assert.equal(rBadTok.json().error.code, 'INVALID_VISITOR_TOKEN')

    // 4b. Visitor token siteId mismatch with x-oc-site-id -> 401 INVALID_VISITOR_TOKEN (#10)
    const rSiteIdMismatch = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo-shop/pay/runtime/orders', {
        headers: {
          ...VALID_EDGE_HEADERS,
          'x-oc-site-id': '22222222-2222-4222-8222-222222222222',
          authorization: 'Bearer vtok-valid-123',
        },
        body: { title: 'Pro Pass', amountCents: '1990' },
      }),
    )
    assert.equal(rSiteIdMismatch.status, 401)
    assert.equal(rSiteIdMismatch.json().error.code, 'INVALID_VISITOR_TOKEN')
    assert.equal(createCalls, 0)

    // 5. Anonymous order ignores self-reported body.buyerSub & forwards Edge version context (#05/#10)
    const rAnon = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo-shop/pay/runtime/orders', {
        headers: VALID_EDGE_HEADERS,
        body: { title: 'Pro Pass', amountCents: '1990', buyerSub: 'clv_spoofed_attacker' },
      }),
    )
    assert.equal(rAnon.status, 200)
    assert.equal(captured.input?.edgeSiteId, TEST_UUID)
    assert.equal(captured.input?.edgeRevision, 7)
    assert.equal(captured.input?.edgeContentSha256, TEST_CONTENT_SHA)
    assert.equal(captured.input?.buyerUserId, null)
    assert.equal(captured.input?.buyerSub, null)
    assert.equal(captured.input?.buyerTokenSiteId, null)

    // 6. Valid secret + matching slug + site_id + version + visitor token -> 200
    const rOk = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo-shop/pay/runtime/orders', {
        headers: {
          ...VALID_EDGE_HEADERS,
          authorization: 'Bearer vtok-valid-123',
        },
        body: { title: 'Pro Pass', sku: 'pro', amountCents: '1990' },
      }),
    )
    assert.equal(rOk.status, 200)
    const bodyOk = rOk.json()
    assert.equal(bodyOk.order.orderNo, 'SP-001')
    assert.equal(bodyOk.order.amountCents, '1990')
    assert.equal(captured.input?.amountCents, 1990n)
    assert.equal(captured.input?.buyerUserId, 99)
    assert.equal(captured.input?.buyerSub, 'clv_buyer_99')
    assert.equal(captured.input?.buyerTokenSiteId, TEST_UUID)
    assert.equal(createCalls, 2)

    // 7. Visitor scope order lookup (?view=visitor as sent by Edge) binds expectedSiteId (#09)
    const rVis = await runRequest(
      handler,
      makeReq('GET', '/api/sites/demo-shop/pay/runtime/orders/SP-001?view=visitor', {
        headers: VALID_EDGE_HEADERS,
      }),
    )
    assert.equal(rVis.status, 200)
    assert.equal(captured.visitorSiteId, TEST_UUID)
    assert.deepEqual(Object.keys(rVis.json().order).sort(), [
      'amountCents',
      'expiresAt',
      'orderNo',
      'paidAt',
      'status',
      'title',
    ])

    // 8. Runtime list orders passes expectedSiteId (#09)
    const rList = await runRequest(
      handler,
      makeReq('GET', '/api/sites/demo-shop/pay/runtime/orders?sku=pro', {
        headers: VALID_EDGE_HEADERS,
      }),
    )
    assert.equal(rList.status, 200)
    assert.equal(captured.listOpts?.expectedSiteId, TEST_UUID)
  })

  test('Public checkout is accessible without login and maps SitePayError accurately', async () => {
    const service = {
      getPublicCheckout: async (orderNo: string) => ({
        orderNo,
        slug: 'demo-shop',
        siteTitle: 'Demo Shop',
        title: 'VIP',
        amountCents: '2990',
        status: 'pending',
        provider: 'dev_mock',
        qrcodeUrl: null,
        h5Url: null,
        returnUrl: 'https://demo-shop.congjianai.com/thanks',
        expiresAt: '2026-12-09T15:00:00.000Z',
        paidAt: null,
        devMockAvailable: true,
      }),
      simulateMockPaid: async () => {
        throw new SitePayError(403, 'SITE_PAY_DEV_MOCK_DISABLED', '模拟支付未开启')
      },
    } as unknown as SitePayService

    const handler = createCommercialHandler(makeDeps({ sitePayService: service }))

    const rGet = await runRequest(handler, makeReq('GET', '/api/site-pay/checkout/SP-20261209-1'))
    assert.equal(rGet.status, 200)
    assert.equal(rGet.json().checkout.orderNo, 'SP-20261209-1')
    assert.equal(rGet.json().checkout.amountCents, '2990')

    const rMock = await runRequest(
      handler,
      makeReq('POST', '/api/site-pay/checkout/SP-20261209-1/mock-pay'),
    )
    assert.equal(rMock.status, 403)
    assert.equal(rMock.json().error.code, 'SITE_PAY_DEV_MOCK_DISABLED')
  })

  test('Payment callbacks never return "success" when signature verification fails', async () => {
    const service = {
      handleProviderCallback: async (provider: string, _req: IncomingMessage, rawBody: Buffer) => {
        const text = rawBody.toString('utf8')
        if (text.includes('bad-sig')) {
          return {
            ok: false,
            statusCode: 400,
            responseBody:
              provider === 'wechat_v3'
                ? JSON.stringify({ code: 'FAIL', message: 'SIGNATURE_INVALID' })
                : 'SIGNATURE_INVALID',
            contentType:
              provider === 'wechat_v3'
                ? 'application/json; charset=utf-8'
                : 'text/plain; charset=utf-8',
          }
        }
        return {
          ok: true,
          statusCode: 200,
          responseBody: provider === 'wechat_v3' ? JSON.stringify({ code: 'SUCCESS', message: '成功' }) : 'success',
          contentType:
            provider === 'wechat_v3'
              ? 'application/json; charset=utf-8'
              : 'text/plain; charset=utf-8',
        }
      },
    } as unknown as SitePayService

    const handler = createCommercialHandler(makeDeps({ sitePayService: service }))

    const rWxFail = await runRequest(
      handler,
      makeReq('POST', '/api/site-pay/callbacks/wechat', { rawBody: '{"bad-sig":true}' }),
    )
    assert.equal(rWxFail.status, 400)
    assert.ok(!rWxFail.text.toLowerCase().includes('success'))

    const rHupiFail = await runRequest(
      handler,
      makeReq('POST', '/api/site-pay/callbacks/hupijiao', { rawBody: 'hash=bad-sig&trade_order_id=SP1' }),
    )
    assert.equal(rHupiFail.status, 400)
    assert.notEqual(rHupiFail.text.trim().toLowerCase(), 'success')

    const rHupiOk = await runRequest(
      handler,
      makeReq('POST', '/api/site-pay/callbacks/hupijiao', { rawBody: 'hash=good&trade_order_id=SP1' }),
    )
    assert.equal(rHupiOk.status, 200)
    assert.equal(rHupiOk.text, 'success')
  })

  test('User cash writes enforce DB active-account check (#08), owner-only site-bound refund (#08), and Idempotency-Key (#13)', async () => {
    const captured: {
      transfer?: { userId: number; amountCents: bigint; idempotencyKey: string }
      ownerRefund?: { userId: number; isAdmin: boolean; orderNo: string; expectedSiteId?: string }
    } = {}
    const service = {
      resolveSiteIdBySlug: async () => TEST_UUID,
      transferEarningsToCredits: async (userId: number, amountCents: bigint, idempotencyKey: string) => {
        captured.transfer = { userId, amountCents, idempotencyKey }
        return {
          transferId: 'tr-1',
          amountCents: amountCents.toString(),
          creditsAdded: amountCents.toString(),
          walletBalanceAfter: '5000',
          account: { userId },
          idempotentReplay: false,
        }
      },
      requestSiteOrderRefund: async (
        userId: number,
        isAdmin: boolean,
        orderNo: string,
        _reason: string,
        _auditCtx: unknown,
        expectedSiteId?: string,
      ) => {
        captured.ownerRefund = { userId, isAdmin, orderNo, expectedSiteId }
        return {
          order: { orderNo, status: 'refund_pending' },
          refund: { refundNo: 'RF-1', status: 'refund_pending' },
        }
      },
      requestCashWithdrawal: async () => ({ id: TEST_UUID }),
      submitApplication: async () => ({ id: TEST_UUID }),
    } as unknown as SitePayService

    const handler = createCommercialHandler(makeDeps({ sitePayService: service }))
    const { token: bannedTok } = await signAccess({ sub: '77', role: 'user' }, JWT_SECRET)
    const { token: activeUserTok } = await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)
    const { token: adminRoleTok } = await signAccess({ sub: '1', role: 'admin' }, JWT_SECRET)

    // Banned user with unexpired JWT is blocked (403) on every cash write endpoint
    for (const [url, body] of [
      ['/api/creator/earnings/transfer-credits', { amountCents: '1000', idempotencyKey: 'idem-banned-1234' }],
      [
        '/api/creator/earnings/withdraw',
        { grossCents: '10000', payeeType: 'wechat', payeeName: '张三', payeeAccount: 'wx_1' },
      ],
      [
        '/api/sites/demo/pay/apply',
        { businessSummary: 's', pricingDesc: 'p', refundPolicy: 'r', contactInfo: 'c' },
      ],
      ['/api/sites/demo/pay/orders/SP-1/refund', { reason: 'user asked' }],
    ] as const) {
      const r = await runRequest(handler, makeReq('POST', url, { token: bannedTok, body }))
      assert.equal(r.status, 403, `banned account must get 403 on ${url}`)
    }

    // Missing Idempotency-Key -> 400
    const rNoIdem = await runRequest(
      handler,
      makeReq('POST', '/api/creator/earnings/transfer-credits', {
        token: activeUserTok,
        body: { amountCents: '1500' },
      }),
    )
    assert.equal(rNoIdem.status, 400)

    // Valid Idempotency-Key header -> 200
    const rIdemOk = await runRequest(
      handler,
      makeReq('POST', '/api/creator/earnings/transfer-credits', {
        token: activeUserTok,
        headers: { 'idempotency-key': 'tx-idem-20261209-001' },
        body: { amountCents: '1500' },
      }),
    )
    assert.equal(rIdemOk.status, 200)
    assert.deepEqual(captured.transfer, {
      userId: 42,
      amountCents: 1500n,
      idempotencyKey: 'tx-idem-20261209-001',
    })

    // Site owner refund NEVER derives isAdmin from JWT role AND passes expectedSiteId (#08)
    const rSiteRefund = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo/pay/orders/SP-100/refund', {
        token: adminRoleTok,
        body: { reason: 'buyer requested' },
      }),
    )
    assert.equal(rSiteRefund.status, 200)
    assert.equal(captured.ownerRefund?.isAdmin, false)
    assert.equal(captured.ownerRefund?.expectedSiteId, TEST_UUID)
    assert.equal(rSiteRefund.json().refund.status, 'refund_pending')
  })

  test('Amount parameter validation rejects floats, zero, negatives, and non-numeric strings', async () => {
    let called = false
    const service = {
      transferEarningsToCredits: async () => {
        called = true
        return {}
      },
      requestCashWithdrawal: async () => {
        called = true
        return {}
      },
      createSiteCheckoutOrder: async () => {
        called = true
        return {}
      },
    } as unknown as SitePayService

    const handler = createCommercialHandler(makeDeps({ sitePayService: service }))
    const { token: userTok } = await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)

    for (const badAmount of ['0', '-100', '12.5', '1e3', 'abc', 0, -5, 12.34]) {
      const r1 = await runRequest(
        handler,
        makeReq('POST', '/api/creator/earnings/transfer-credits', {
          token: userTok,
          headers: { 'idempotency-key': 'idem-bad-amount-123' },
          body: { amountCents: badAmount },
        }),
      )
      assert.equal(r1.status, 400, `transfer-credits should reject ${String(badAmount)}`)

      const r2 = await runRequest(
        handler,
        makeReq('POST', '/api/sites/demo-shop/pay/runtime/orders', {
          headers: VALID_EDGE_HEADERS,
          body: { title: 'Item', amountCents: badAmount },
        }),
      )
      assert.equal(r2.status, 400, `runtime/orders should reject ${String(badAmount)}`)
    }
    assert.equal(called, false)
  })

  test('Admin routes enforce verified admin role and cover claim (#04), reconcile (#04), admin refund (#08), forceReconcile refund confirm (#01) & audit ctx (#15)', async () => {
    const captured: {
      decision: Record<string, unknown> | null
      claim: Record<string, unknown> | null
      reconcile: Record<string, unknown> | null
      adminRefund: Record<string, unknown> | null
      confirmRefund: Record<string, unknown> | null
      patrolAudit: Record<string, unknown> | null
    } = {
      decision: null,
      claim: null,
      reconcile: null,
      adminRefund: null,
      confirmRefund: null,
      patrolAudit: null,
    }
    const service = {
      adminListApplications: async () => ({ items: [], total: 0 }),
      adminDecideApplication: async (adminId: number, appId: string, input: Record<string, unknown>) => {
        captured.decision = { adminId, appId, ...input }
        return { id: appId, status: 'approved' }
      },
      adminClaimPayout: async (adminId: number, payoutId: string, auditCtx: Record<string, unknown>) => {
        captured.claim = { adminId, payoutId, ...auditCtx }
        return { id: payoutId, status: 'paying', claimedByAdminId: adminId }
      },
      adminReconcileStalePayout: async (
        adminId: number,
        payoutId: string,
        input: Record<string, unknown>,
      ) => {
        captured.reconcile = { adminId, payoutId, ...input }
        return { id: payoutId, status: input.action === 'confirm_paid' ? 'settled' : 'pending_admin' }
      },
      requestSiteOrderRefund: async (
        actorUserId: number,
        isAdmin: boolean,
        orderNo: string,
        reason: string,
        auditCtx: Record<string, unknown>,
      ) => {
        captured.adminRefund = { actorUserId, isAdmin, orderNo, reason, ...auditCtx }
        return {
          order: { orderNo, status: 'refund_pending' },
          refund: { refundNo: 'RF-ADMIN-1', status: 'refund_pending' },
        }
      },
      adminListRefunds: async () => ({ items: [{ refundNo: 'RF-ADMIN-1', status: 'refund_pending' }], total: 1 }),
      adminConfirmManualRefund: async (
        adminId: number,
        refundNo: string,
        input: Record<string, unknown>,
      ) => {
        captured.confirmRefund = { adminId, refundNo, ...input }
        return {
          order: { orderNo: 'SP-1', status: 'refunded' },
          refund: { refundNo, status: 'refunded', manualReceiptNo: input.manualReceiptNo },
        }
      },
      adminRunSitePatrol: async (adminId: number, siteId: string, auditCtx: Record<string, unknown>) => {
        captured.patrolAudit = { adminId, siteId, ...auditCtx }
        return { clean: true, summary: 'ok' }
      },
      adminListPayouts: async () => ({ items: [], total: 0 }),
      adminListPatrolAlerts: async () => ({ items: [], total: 0 }),
    } as unknown as SitePayService

    const handler = createCommercialHandler(makeDeps({ sitePayService: service }))
    const { token: userTok } = await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)
    const { token: adminTok } = await signAccess({ sub: '1', role: 'admin' }, JWT_SECRET)

    // Anonymous -> 401
    assert.equal(
      (await runRequest(handler, makeReq('GET', '/api/admin/site-pay/applications'))).status,
      401,
    )
    // Ordinary user -> 403
    assert.equal(
      (await runRequest(handler, makeReq('GET', '/api/admin/site-pay/refunds', { token: userTok }))).status,
      403,
    )

    // Admin claim payout -> 200 with audit ctx
    const rClaim = await runRequest(
      handler,
      makeReq('POST', `/api/admin/site-pay/payouts/${TEST_UUID}/claim`, { token: adminTok }),
    )
    assert.equal(rClaim.status, 200)
    assert.equal(rClaim.json().payout.status, 'paying')
    assert.equal(captured.claim?.adminId, 1)

    // Admin reconcile stale payout validation (#04)
    assert.equal(
      (
        await runRequest(
          handler,
          makeReq('POST', `/api/admin/site-pay/payouts/${TEST_UUID}/reconcile`, {
            token: adminTok,
            body: { action: 'confirm_unpaid_reopen', reconciliationNote: 'short' },
          }),
        )
      ).status,
      400,
    )
    const rReconcileOk = await runRequest(
      handler,
      makeReq('POST', `/api/admin/site-pay/payouts/${TEST_UUID}/reconcile`, {
        token: adminTok,
        body: {
          action: 'confirm_unpaid_reopen',
          reconciliationNote: '已核对银行对公账户流水，确认该笔超时认领未发生出款',
        },
      }),
    )
    assert.equal(rReconcileOk.status, 200)
    assert.equal(rReconcileOk.json().payout.status, 'pending_admin')
    assert.equal(captured.reconcile?.action, 'confirm_unpaid_reopen')
    assert.equal(captured.reconcile?.userAgent, 'site-pay-test-agent')

    // Admin cross-site refund -> 200 with isAdmin=true & audit ctx
    const rAdminRefund = await runRequest(
      handler,
      makeReq('POST', '/api/admin/site-pay/orders/SP-777/refund', {
        token: adminTok,
        body: { reason: 'chargeback dispute' },
      }),
    )
    assert.equal(rAdminRefund.status, 200)
    assert.equal(captured.adminRefund?.isAdmin, true)

    // Admin list refunds -> 200
    const rRefunds = await runRequest(
      handler,
      makeReq('GET', '/api/admin/site-pay/refunds?status=refund_pending', { token: adminTok }),
    )
    assert.equal(rRefunds.status, 200)
    assert.equal(rRefunds.json().total, 1)

    // Admin confirm refund forceReconcile without reconciliationEvidence -> 400 (#01)
    assert.equal(
      (
        await runRequest(
          handler,
          makeReq('POST', '/api/admin/site-pay/refunds/RF-ADMIN-1/confirm', {
            token: adminTok,
            body: {
              decision: 'confirm',
              manualReceiptNo: 'WX-RCPT-1',
              note: 'reconcile',
              forceReconcile: true,
            },
          }),
        )
      ).status,
      400,
    )

    // Admin confirm refund with forceReconcile + evidence -> 200
    const rConfirmOk = await runRequest(
      handler,
      makeReq('POST', '/api/admin/site-pay/refunds/RF-ADMIN-1/confirm', {
        token: adminTok,
        body: {
          decision: 'confirm',
          manualReceiptNo: 'WX-RCPT-9988',
          note: 'verified bank slip',
          forceReconcile: true,
          reconciliationEvidence: 'WeChat merchant portal refund reconciliation CSV #20261209',
        },
      }),
    )
    assert.equal(rConfirmOk.status, 200)
    assert.equal(captured.confirmRefund?.forceReconcile, true)
    assert.equal(
      captured.confirmRefund?.reconciliationEvidence,
      'WeChat merchant portal refund reconciliation CSV #20261209',
    )

    // Admin patrol passes audit ctx (#15)
    const rPatrol = await runRequest(
      handler,
      makeReq('POST', `/api/admin/site-pay/sites/${TEST_UUID}/patrol`, { token: adminTok }),
    )
    assert.equal(rPatrol.status, 200)
    assert.equal(captured.patrolAudit?.adminId, 1)

    // Admin decide application -> 200
    const rAdminDecide = await runRequest(
      handler,
      makeReq('POST', `/api/admin/site-pay/applications/${TEST_UUID}/decide`, {
        token: adminTok,
        body: {
          decision: 'approve',
          note: '数字工具核验通过',
          singleLimitCents: '50000',
          dailyLimitCents: '300000',
        },
      }),
    )
    assert.equal(rAdminDecide.status, 200)
    assert.equal(captured.decision?.singleLimitCents, 50000n)
  })

  test('SitesService.deleteSite blocks deletion BEFORE touching Edge when payment guard rejects (#18)', async () => {
    let edgeDeleteCalled = false
    const fakeRepo = {
      listUnleasedPendingByUser: async () => [],
      listPendingByUser: async () => [],
      getByUserAndSlug: async () => ({
        id: TEST_UUID,
        userId: 42,
        slug: 'paid-site',
        title: 'Paid Site',
        visibility: 'public',
        accessRole: 'owner',
        edgeRevision: 3,
      }),
      prepareDelete: async () => {
        throw new Error('prepareDelete must not be called when sitePayDeleteGuard rejects')
      },
    }
    const fakeEdge = {
      deleteSite: async () => {
        edgeDeleteCalled = true
      },
    }
    const sitesService = new SitesService({
      enabled: true,
      baseDomain: 'congjianai.com',
      edgeSecret: EDGE_SECRET,
      repo: fakeRepo as never,
      edge: fakeEdge as never,
      thumbnailService: null,
    })
    sitesService.setSitePayDeleteGuard(async () => {
      throw new SitePayError(409, 'SITE_PAY_DELETE_BLOCKED_HAS_ORDERS', '站点存在支付记录，禁止删除')
    })

    await assert.rejects(
      () => sitesService.deleteSite(42, 'paid-site'),
      (err: unknown) =>
        err instanceof SitePayError &&
        err.status === 409 &&
        err.code === 'SITE_PAY_DELETE_BLOCKED_HAS_ORDERS',
    )
    assert.equal(edgeDeleteCalled, false)
  })

  test('SitesService.verifyEdgeSecret uses constant-time comparison and does not disrupt /api/sites/:slug', async () => {
    const sitesService = new SitesService({
      enabled: false,
      baseDomain: 'congjianai.com',
      edgeSecret: EDGE_SECRET,
      thumbnailService: null,
    })
    assert.equal(sitesService.verifyEdgeSecret(EDGE_SECRET), true)
    assert.equal(sitesService.verifyEdgeSecret('wrong-secret'), false)
    assert.equal(sitesService.verifyEdgeSecret(''), false)

    const { token: userTok } = await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)
    const handler = createCommercialHandler(makeDeps({ sitePayService: {} as SitePayService }))
    const rSite = await runRequest(handler, makeReq('GET', '/api/sites/demo', { token: userTok }))
    assert.equal(rSite.status, 503)
    assert.equal(rSite.json().error.code, 'SITES_DISABLED')
  })

  test('POST /api/sites/:slug/pay/apply accepts empty/partial bodies for autofill while enforcing string & length validation', async () => {
    const capturedInputs: Array<Record<string, unknown>> = []
    const service = {
      submitApplication: async (
        _userId: number,
        _slug: string,
        input: Record<string, unknown>,
      ) => {
        capturedInputs.push(input)
        return {
          id: TEST_UUID,
          businessSummary: input.businessSummary ?? 'default-summary',
          pricingDesc: input.pricingDesc ?? 'default-pricing',
          refundPolicy: input.refundPolicy ?? 'default-refund',
          contactInfo: input.contactInfo ?? 'default-contact',
          status: 'pending_admin',
        }
      },
    } as unknown as SitePayService

    const handler = createCommercialHandler(makeDeps({ sitePayService: service }))
    const { token: userTok } = await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)

    // Empty object {} -> all 4 fields passed as undefined so service can autofill
    const rEmpty = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo/pay/apply', {
        token: userTok,
        body: {},
      }),
    )
    assert.equal(rEmpty.status, 200)
    assert.deepEqual(capturedInputs[0], {
      businessSummary: undefined,
      pricingDesc: undefined,
      refundPolicy: undefined,
      contactInfo: undefined,
    })

    // Partial & whitespace-only fields -> trimmed non-empty kept, blank/omitted become undefined
    const rPartial = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo/pay/apply', {
        token: userTok,
        body: {
          businessSummary: '  AI 简历优化工具  ',
          pricingDesc: '   ',
          refundPolicy: null,
        },
      }),
    )
    assert.equal(rPartial.status, 200)
    assert.deepEqual(capturedInputs[1], {
      businessSummary: 'AI 简历优化工具',
      pricingDesc: undefined,
      refundPolicy: undefined,
      contactInfo: undefined,
    })

    // Non-string field -> 400 VALIDATION
    const rNonString = await runRequest(
      handler,
      makeReq('POST', '/api/sites/demo/pay/apply', {
        token: userTok,
        body: { pricingDesc: 123 },
      }),
    )
    assert.equal(rNonString.status, 400)
    assert.equal(rNonString.json().error.code, 'VALIDATION')

    // Over-length fields -> 400 VALIDATION
    for (const [field, maxLen] of [
      ['businessSummary', 2000],
      ['pricingDesc', 1000],
      ['refundPolicy', 1000],
      ['contactInfo', 300],
    ] as const) {
      const rTooLong = await runRequest(
        handler,
        makeReq('POST', '/api/sites/demo/pay/apply', {
          token: userTok,
          body: { [field]: 'x'.repeat(maxLen + 1) },
        }),
      )
      assert.equal(rTooLong.status, 400, `${field} > ${maxLen} must return 400`)
      assert.equal(rTooLong.json().error.code, 'VALIDATION')
    }
  })
})
