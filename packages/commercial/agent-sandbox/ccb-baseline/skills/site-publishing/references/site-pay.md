# 方案 B 站点直付收款指南（`ctx.pay` 权威定价 + 查单核价幂等发货）

本文档为 `site-publishing` 技能的站内支付参考细则，涵盖平台审批前提、安全边界、`ctx.pay` 接口签名、服务端完整模板及 `oc-site dev` 本地 Mock 调试闭环。

## 1. 上线前提与平台规则

- **一键开通与审批**：线上真实收款需先在工作台 **「站点 → 支付与收益」** 一键提交开通申请（系统自动带入站点与账号信息，无需手工填写繁琐字段），经平台审核通过后生效。
- **Agent 自主对接边界**：用户通过自然语言让 Agent 为站点接入收款时，由 Agent 自主处理全部 `ctx.pay` 底层接口、服务端下单核价与幂等发货逻辑，无需向普通用户暴露 `ctx.pay` 或底层接口说明。
- **合规范围**：仅支持数字服务 / 工具类商品，禁止实物商品；收益按 T+3 冷静期解冻，支持 0% 手续费单向转算力，或满 ¥100 按 25% 全包手续费提现；严禁站长或协作者自刷。

## 2. 安全边界（权威定价与最小暴露）

- **禁止浏览器直连下单**：公网浏览器已禁用 `POST /__oc_site_pay/orders`（返回 `403 SITE_PAY_SERVER_API_REQUIRED`），防止篡改价格；所有下单必须由站点服务端 `server/api.mjs` 通过 `ctx.pay.createOrder(...)` 按服务端权威目录定价创建。
- **访客查单最小暴露**：公网 `GET /__oc_site_pay/orders/:orderNo` 仅返回极简访客状态（`{ order: { orderNo, status, title, amountCents, paidAt, expiresAt } }`），不暴露 `buyerUserId`、`buyerSub`、`metadata` 或渠道流水。
- **访客身份绑定**：访客身份由 Edge 父进程直接绑定原始 HTTP `Authorization` 请求头（站点脚本无法通过 `ctx.pay.createOrder` 降级、清空或替换访客令牌；若前端传了畸形或失效的 `Authorization` 头，控制面会直接拒绝 `401 INVALID_VISITOR_TOKEN`）。
- **发货核验铁律**：发货前必须核验 `order.status === 'paid'`、**服务端预期 SKU、预期金额（分）以及买家归属 / 购买意图凭证**，且绝不向普通访客暴露他人的订单列表。

## 3. `ctx.pay` 接口签名

```ts
ctx.pay: {
  createOrder(opts: {
    sku?: string
    title: string
    amountCents: number | string
    returnUrl?: string
    metadata?: Record<string, unknown>
    scene?: 'native' | 'h5'
  }): Promise<{ order: any; checkoutUrl: string }>
  getOrder(orderNo: string): Promise<{ order: any }>
  listOrders(opts?: {
    buyerSub?: string
    sku?: string
    status?: string
    limit?: number
  }): Promise<{ items: any[] }>
}
```

## 4. 标准服务端实现模板（`server/api.mjs`）

```js
// server/api.mjs — 服务端权威目录定价 + 购买意图绑定 + 核价/核 SKU/核买家幂等发货
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const CATALOG = {
  starter: { title: '基础版解锁', amountCents: '990' },
  'pro-pack': { title: 'Pro 工具包永久解锁', amountCents: '2900' },
}

const sha256Hex = (s) => createHash('sha256').update(String(s)).digest('hex')
function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb)
}

function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim())
  }
  return ''
}

export default async function handler(ctx) {
  const { req, db, pay, env, json } = ctx
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_intents (
      order_no TEXT PRIMARY KEY,
      sku TEXT NOT NULL,
      expected_amount_cents TEXT NOT NULL,
      buyer_sub TEXT,
      claim_token_hash TEXT NOT NULL,
      fulfilled INTEGER NOT NULL DEFAULT 0,
      license_key TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      delivered_at TEXT
    )
  `)

  // 1) 发起下单：严格按服务端 CATALOG 定价，落库购买意图并下发 HttpOnly 领奖凭证 Cookie
  if (req.pathname === '/api/checkout' && req.method === 'POST') {
    const body = req.json() ?? {}
    const sku = typeof body.sku === 'string' ? body.sku.trim() : ''
    const product = CATALOG[sku]
    if (!product) return json({ error: '无效的商品 SKU' }, 400)

    const { order, checkoutUrl } = await pay.createOrder({
      sku,
      title: product.title,
      amountCents: product.amountCents, // 严格由服务端定价，切勿信任前端金额
      returnUrl: '/?paid_return=1',     // 相对路径由控制面自动规范化为本站权威 origin
      metadata: { sku },
    })
    const claimToken = randomBytes(24).toString('hex')
    db.run(
      `INSERT INTO payment_intents (order_no, sku, expected_amount_cents, buyer_sub, claim_token_hash)
       VALUES (?, ?, ?, ?, ?)`,
      [order.orderNo, sku, product.amountCents, order.buyerSub ?? null, sha256Hex(claimToken)],
    )
    return json(
      { orderNo: order.orderNo, checkoutUrl },
      200,
      { 'Set-Cookie': `pay_claim=${claimToken}; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400` },
    )
  }

  // 2) 查单并幂等发货：严格核验 购买意图凭证 + 支付状态 + SKU + 金额 + 买家归属
  if (req.pathname === '/api/orders/confirm' && req.method === 'POST') {
    const body = req.json() ?? {}
    const orderNo = String(body.orderNo ?? '').trim()
    if (!orderNo) return json({ error: 'orderNo required' }, 400)

    const intent = db.get('SELECT * FROM payment_intents WHERE order_no = ?', [orderNo])
    if (!intent) return json({ error: '未找到对应购买意图' }, 404)

    const claimToken = readCookie(req.headers.cookie, 'pay_claim')
    if (!claimToken || !safeEqualHex(sha256Hex(claimToken), intent.claim_token_hash)) {
      return json({ error: '买家凭证校验失败，禁止领取他人订单' }, 403)
    }

    const { order } = await pay.getOrder(orderNo)
    if (order.status !== 'paid') {
      return json({ paid: false, status: order.status })
    }
    if (order.sku !== intent.sku || String(order.amountCents) !== String(intent.expected_amount_cents)) {
      return json({ error: '订单 SKU 或实付金额与服务端定价不符，已拒绝发货' }, 409)
    }
    if (intent.buyer_sub && order.buyerSub !== intent.buyer_sub) {
      return json({ error: '订单买家身份不匹配，已拒绝发货' }, 403)
    }

    if (!intent.fulfilled) {
      const licenseKey = `LIC-${randomBytes(6).toString('hex').toUpperCase()}`
      db.run(
        `UPDATE payment_intents
         SET fulfilled = 1, license_key = COALESCE(license_key, ?), delivered_at = COALESCE(delivered_at, CURRENT_TIMESTAMP)
         WHERE order_no = ? AND fulfilled = 0`,
        [licenseKey, orderNo],
      )
    }
    const saved = db.get(
      'SELECT order_no, sku, expected_amount_cents, license_key, delivered_at FROM payment_intents WHERE order_no = ?',
      [orderNo],
    )
    return json({ paid: true, idempotent: Boolean(intent.fulfilled), fulfillment: saved })
  }

  // 3) 商户内部对账列表：严禁向匿名访客开放，必须校验商户私有密钥（绝不泄漏他人订单）
  if (req.pathname === '/api/merchant/orders' && req.method === 'GET') {
    const expectedSecret = env.MERCHANT_ADMIN_TOKEN || ''
    const providedSecret = String(req.headers['x-merchant-token'] || '')
    if (!expectedSecret || !safeEqualHex(providedSecret, expectedSecret)) {
      return json({ error: 'forbidden' }, 403)
    }
    const { items } = await pay.listOrders({ status: 'paid', limit: 20 })
    return json({ items })
  }

  return json({ error: 'Not found' }, 404)
}
```

## 5. `oc-site dev` 本地 Mock 调试闭环

与线上安全规则 1:1 对齐，无需真实收款通道或审批即可跑通完整支付闭环：
1. 启动 `oc-site dev ./dist --port 8787`；
2. 前端请求 `POST /api/checkout`（服务端调用 `ctx.pay.createOrder(...)`），拿到本地收银台链接 `http://127.0.0.1:8787/__oc_site_pay/checkout/<orderNo>`；
3. 在浏览器打开收银台点击 **「模拟支付成功」**（或脚本调用 `POST /__oc_site_pay/checkout/<orderNo>/mock-pay`），页面自动安全回跳同源 `returnUrl`；
4. 调用 `GET /__oc_site_pay/orders/<orderNo>`（极简访客态）或 `POST /api/orders/confirm`（服务端 `ctx.pay.getOrder(orderNo)` 核价/核 SKU/核买家）验证幂等发货逻辑。
