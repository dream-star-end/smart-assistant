/**
 * T-24 集成:/api/payment/* HTTP 路由。
 *
 * 用 mock HupijiaoClient(返回固定 qrcode),避免外网请求。
 * 用虎皮椒 MD5 签名工具自签回调 body → 校验 path。
 *
 * 覆盖:
 *   - GET  /api/payment/plans                     → 200,4 档
 *   - POST /api/payment/hupi/create 正常          → 200,订单 pending,qrcode_url 来自 mock
 *   - POST /api/payment/hupi/create 未知 plan     → 400 PLAN_NOT_FOUND
 *   - POST /api/payment/hupi/create 缺 Authorization → 401
 *   - POST /api/payment/hupi/create mock 抛 → 502
 *   - POST /api/payment/hupi/callback 签名错       → 400 SIGNATURE_INVALID
 *   - POST /api/payment/hupi/callback 正确        → 200 "success" + orders paid + credits 到账
 *   - POST /api/payment/hupi/callback status != OD → 200 "success" + 订单仍 pending(不推进)
 *   - POST /api/payment/hupi/callback 重复        → 200 "success" + 积分只加一次
 *   - GET  /api/payment/orders/:order_no 属主     → 200
 *   - GET  /api/payment/orders/:order_no 非属主   → 404
 */

import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createSign, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import IORedis from "ioredis";
import { createPool, closePool, setPoolOverride, resetPool } from "../db/index.js";
import { query } from "../db/queries.js";
import { runMigrations } from "../db/migrate.js";
import { createCommercialHandler } from "../http/router.js";
import { wrapIoredis } from "../middleware/rateLimit.js";
import { signAccess } from "../auth/jwt.js";
import { signHupijiao } from "../payment/hupijiao/sign.js";
import type { HupijiaoClient } from "../payment/hupijiao/client.js";
import { HupijiaoError } from "../payment/hupijiao/client.js";
import { createHttpWechatPayV3Client, type WechatPayV3Client } from "../payment/wechat/client.js";
import { createPaymentGateway } from "../payment/gateway.js";
import {
  createPendingOrder,
  expirePendingOrders,
  getOrderByNo,
  markOrderCanceled,
  markOrderPaid,
  OrderCallbackTamperedError,
} from "../payment/orders.js";
import { startPendingOrdersExpirer } from "../payment/pendingOrdersExpirer.js";
import type { Mailer, MailMessage } from "../auth/mail.js";
import { resetTestSchemaForTest } from "./helpers/db.js";

const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://test:test@127.0.0.1:55432/openclaude_test";
const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:56379/0";
// This suite flushdb()s the Redis it is given. 6379 (also the port of a URL without one) is the
// default service Redis on dev hosts, so refuse it instead of wiping it on a misset env (P2b §5).
if ((new URL(TEST_REDIS_URL).port || "6379") === "6379") {
  throw new Error("payment.integ: TEST_REDIS_URL points at port 6379; use the test Redis (default 56379)");
}
const REQUIRE_TEST_DB = process.env.CI === "true" || process.env.REQUIRE_TEST_DB === "1";

const JWT_SECRET = "p".repeat(64);
const HUPI_APP_ID = "TEST_APP";
const HUPI_SECRET = "TEST_SECRET_12345";
const WX_MCH_ID = "1900000109";
const WX_APP_ID = "wx1111111111111111";
const WX_API_V3_KEY = "0123456789abcdef0123456789abcdef";
const WX_PUB_KEY_ID = "PUB_KEY_ID_INTEG";
const wxMerchantKeys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const wxPlatformKeys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
let mockWxQueryHandler: ((orderNo: string) => Response) | null = null;
let wechatPayClient: WechatPayV3Client | null = null;

function signWxResponse(bodyObj: Record<string, unknown>, status = 200): Response {
  const bodyText = JSON.stringify(bodyObj);
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = "wx-integ-nonce";
  const sig = createSign("RSA-SHA256")
    .update(`${ts}\n${nonce}\n${bodyText}\n`, "utf8")
    .sign(wxPlatformKeys.privateKey, "base64");
  return new Response(bodyText, {
    status,
    headers: {
      "content-type": "application/json",
      "wechatpay-timestamp": ts,
      "wechatpay-nonce": nonce,
      "wechatpay-signature": sig,
      "wechatpay-serial": WX_PUB_KEY_ID,
    },
  });
}

function buildSignedWechatCallbackRequest(plain: Record<string, unknown>): {
  bodyText: string;
  headers: Record<string, string>;
} {
  const nonce = "1234567890ab";
  const aad = "transaction";
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(WX_API_V3_KEY, "utf8"),
    Buffer.from(nonce, "utf8"),
  );
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const enc = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(plain), "utf8")),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const bodyText = JSON.stringify({
    id: `EV-${Date.now()}`,
    event_type: "TRANSACTION.SUCCESS",
    resource_type: "encrypt-resource",
    resource: {
      algorithm: "AEAD_AES_256_GCM",
      ciphertext: enc.toString("base64"),
      associated_data: aad,
      nonce,
    },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const sigNonce = "cb-nonce-integ";
  const sig = createSign("RSA-SHA256")
    .update(`${ts}\n${sigNonce}\n${bodyText}\n`, "utf8")
    .sign(wxPlatformKeys.privateKey, "base64");
  return {
    bodyText,
    headers: {
      "content-type": "application/json",
      "wechatpay-timestamp": ts,
      "wechatpay-nonce": sigNonce,
      "wechatpay-signature": sig,
      "wechatpay-serial": WX_PUB_KEY_ID,
    },
  };
}

class NullMailer implements Mailer { async send(_msg: MailMessage): Promise<void> {} }

let pgAvailable = false;
let redis: IORedis | null = null;
let server: Server | null = null;
let baseUrl = "";

// mock hupijiao client 的可变状态
let mockNextCreate:
  | { kind: "ok"; qrcode: string; providerOrder?: string | null }
  | { kind: "err"; code: string; message: string }
  | null = null;

const mockHupi: HupijiaoClient = {
  async createQr(_input) {
    const next = mockNextCreate ?? { kind: "ok" as const, qrcode: "weixin://wxpay/bizpayurl?pr=MOCK" };
    mockNextCreate = null;
    if (next.kind === "err") throw new HupijiaoError(next.code, next.message);
    return { qrcodeUrl: next.qrcode, mobileUrl: null, providerOrder: next.providerOrder ?? "MOCK_PX", raw: {} };
  },
};

async function probePg(): Promise<boolean> {
  const p = createPool({ connectionString: TEST_DB_URL, max: 2, connectionTimeoutMillis: 1500 });
  try { await p.query("SELECT 1"); await p.end(); return true; }
  catch { try { await p.end(); } catch { /* */ } return false; }
}
async function probeRedis(): Promise<IORedis | null> {
  const r = new IORedis(TEST_REDIS_URL, { lazyConnect: true, connectTimeout: 1500, maxRetriesPerRequest: 1 });
  try { await r.connect(); await r.ping(); return r; }
  catch { try { r.disconnect(); } catch { /* */ } return null; }
}

before(async () => {
  pgAvailable = await probePg();
  if (pgAvailable) {
    await resetPool();
    setPoolOverride(createPool({ connectionString: TEST_DB_URL, max: 10 }));
    await resetTestSchemaForTest();
    await runMigrations();
  } else if (REQUIRE_TEST_DB) {
    throw new Error("Postgres test fixture required");
  }

  redis = await probeRedis();
  if (!redis && REQUIRE_TEST_DB) throw new Error("Redis test fixture required");

  if (pgAvailable && redis) {
    wechatPayClient = createHttpWechatPayV3Client({
      mchId: WX_MCH_ID,
      appId: WX_APP_ID,
      serialNo: "SERIAL_INTEG_01",
      notifyUrl: "https://billing.example.com/api/payment/wechat/callback",
      apiV3Key: WX_API_V3_KEY,
      privateKeyPem: wxMerchantKeys.privateKey,
      publicKeyId: WX_PUB_KEY_ID,
      publicKeyPem: wxPlatformKeys.publicKey,
      fetchImpl: async (input) => {
        const url = String(input);
        const m = /\/out-trade-no\/([^/?]+)/.exec(url);
        const orderNo = m ? decodeURIComponent(m[1]!) : "";
        if (mockWxQueryHandler) {
          return mockWxQueryHandler(orderNo);
        }
        return signWxResponse({ code: "ORDERNOTEXIST" }, 404);
      },
    });
    const paymentGateway = createPaymentGateway({
      activeProvider: "hupijiao",
      hupijiao: mockHupi,
      hupijiaoConfig: { appId: HUPI_APP_ID, appSecret: HUPI_SECRET },
      wechatPay: wechatPayClient,
    });
    const handler = createCommercialHandler({
      jwtSecret: JWT_SECRET,
      mailer: new NullMailer(),
      redis: wrapIoredis(redis),
      turnstileBypass: true,
      paymentGateway,
      wechatPay: wechatPayClient,
      hupijiao: mockHupi,
      hupijiaoConfig: { appId: HUPI_APP_ID, appSecret: HUPI_SECRET },
      rateLimits: {
        register: { scope: "rg_pt", windowSeconds: 60, max: 100 },
        login: { scope: "lg_pt", windowSeconds: 60, max: 100 },
        requestReset: { scope: "rr_pt", windowSeconds: 60, max: 100 },
        hupiCreate: { scope: "hc_pt", windowSeconds: 60, max: 100 },
      },
    });
    server = createServer(async (req, res) => {
      const ok = await handler(req, res);
      if (!ok) { res.statusCode = 404; res.end("nope"); }
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }
});

after(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  if (redis) { try { await redis.flushdb(); } catch { /* */ } await redis.quit(); }
  if (pgAvailable) {
    try { await resetTestSchemaForTest(); } catch { /* */ }
    await closePool();
  }
});

beforeEach(async () => {
  if (!pgAvailable || !redis) return;
  // A paid callback deliberately emits alert discovery out of band after the
  // HTTP response. Its short orders/users read can overlap the next fixture
  // reset, making PostgreSQL choose TRUNCATE as a 40P01 victim. Retry only that
  // exact transient; every other reset failure remains fatal.
  let reset = false;
  for (let attempt = 0; attempt < 3 && !reset; attempt++) {
    try {
      await query("TRUNCATE TABLE orders, credit_ledger, refresh_tokens, email_verifications, users RESTART IDENTITY CASCADE");
      reset = true;
    } catch (error) {
      if ((error as { code?: string }).code !== "40P01" || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  await redis.flushdb();
  mockNextCreate = null;
  mockWxQueryHandler = null;
});

function skipIfMissing(t: { skip: (reason: string) => void }): boolean {
  if (!pgAvailable || !redis || !server) { t.skip("pg/redis/server not available"); return true; }
  return false;
}

async function createUserWithToken(email: string, credits = 0n): Promise<{ id: string; token: string }> {
  const r = await query<{ id: string }>(
    "INSERT INTO users(email, password_hash, credits, email_verified, status) VALUES($1,'argon2$stub',$2,true,'active') RETURNING id::text AS id",
    [email, credits.toString()],
  );
  const id = r.rows[0].id;
  const issued = await signAccess({ sub: id, role: "user" as const }, JWT_SECRET);
  return { id, token: issued.token };
}

async function postJson(path: string, body: unknown, token?: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const resp = await fetch(`${baseUrl}${path}`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  let json: Record<string, unknown> = {};
  try { json = (await resp.json()) as Record<string, unknown>; } catch { /* */ }
  return { status: resp.status, json };
}

async function postForm(path: string, form: Record<string, string>) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) sp.set(k, v);
  const resp = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: sp.toString(),
  });
  const text = await resp.text();
  return { status: resp.status, text };
}

describe("GET /api/payment/plans", () => {
  test("公开访问(未登录):返回所有 enabled 档,含 plan-10 首充", async (t) => {
    if (skipIfMissing(t)) return;
    const resp = await fetch(`${baseUrl}/api/payment/plans`);
    assert.equal(resp.status, 200);
    const json = await resp.json() as { ok: boolean; data: { plans: Array<{ code: string }> } };
    assert.equal(json.ok, true);
    const codes = json.data.plans.map((p) => p.code).sort();
    // 0022 之后:plan-10/100/200/500;0096 的 pack-50 enabled=FALSE（v3 隔离），不出现在公开列表。
    assert.deepEqual(codes, ["plan-10", "plan-100", "plan-200", "plan-500"]);
  });

  test("已登录老用户:plan-10 被过滤掉(已用过首充)", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid, token } = await createUserWithToken("plans-veteran-http@example.com");
    // 让用户成为"老用户":创建 + 标记 paid 一笔 plan-100 订单
    const { order } = await (await import("../payment/orders.js")).createPendingOrder({
      userId: uid, planCode: "plan-100",
    });
    await markOrderPaid({
      orderNo: order.order_no, providerOrder: "TX_VET_HTTP", expectedProvider: order.provider, callbackPayload: { status: "OD" },
    });
    const resp = await fetch(`${baseUrl}/api/payment/plans`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(resp.status, 200);
    const json = await resp.json() as { ok: boolean; data: { plans: Array<{ code: string }> } };
    const codes = json.data.plans.map((p) => p.code).sort();
    assert.deepEqual(codes, ["plan-100", "plan-200", "plan-500"]);
  });
});

describe("POST /api/payment/hupi/create", () => {
  test("正常:200 + 订单 pending + qrcode_url 来自 mock", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid, token } = await createUserWithToken("create-ok@example.com");
    mockNextCreate = { kind: "ok", qrcode: "weixin://wxpay/MOCK_QR_1", providerOrder: "PX_A" };
    const r = await postJson("/api/payment/hupi/create", { plan_code: "plan-10" }, token);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const data = r.json.data as { order_no: string; qrcode_url: string; amount_cents: string; credits: string };
    assert.equal(data.qrcode_url, "weixin://wxpay/MOCK_QR_1");
    assert.equal(data.amount_cents, "1000");
    assert.equal(data.credits, "1000");
    assert.match(data.order_no, /^\d{8}-[0-9a-f]{8}$/);

    // DB 有 pending 订单
    const dbo = await query<{ status: string; user_id: string }>(
      "SELECT status, user_id::text AS user_id FROM orders WHERE order_no=$1",
      [data.order_no],
    );
    assert.equal(dbo.rows.length, 1);
    assert.equal(dbo.rows[0].status, "pending");
    assert.equal(dbo.rows[0].user_id, uid);

    const funnel = await query<{ stage: string; code: string; outcome: string }>(
      `SELECT stage, code, outcome FROM product_friction_events
        WHERE user_id = $1 AND surface = 'payment'`,
      [uid],
    );
    assert.equal(funnel.rows.length, 1, JSON.stringify(funnel.rows));
    assert.equal(funnel.rows[0].stage, "checkout");
    assert.equal(funnel.rows[0].outcome, "succeeded");
    assert.equal(funnel.rows[0].code, "topup_plan_10");
  });

  test("plan_code 不存在:400 PLAN_NOT_FOUND", async (t) => {
    if (skipIfMissing(t)) return;
    const { token } = await createUserWithToken("create-badplan@example.com");
    const r = await postJson("/api/payment/hupi/create", { plan_code: "nonexistent" }, token);
    assert.equal(r.status, 400);
    assert.equal((r.json.error as Record<string, unknown>).code, "PLAN_NOT_FOUND");
  });

  test("缺 plan_code:400 VALIDATION", async (t) => {
    if (skipIfMissing(t)) return;
    const { token } = await createUserWithToken("create-noplan@example.com");
    const r = await postJson("/api/payment/hupi/create", {}, token);
    assert.equal(r.status, 400);
    assert.equal((r.json.error as Record<string, unknown>).code, "VALIDATION");
  });

  test("缺 Authorization:401", async (t) => {
    if (skipIfMissing(t)) return;
    const r = await postJson("/api/payment/hupi/create", { plan_code: "plan-10" });
    assert.equal(r.status, 401);
    assert.equal((r.json.error as Record<string, unknown>).code, "UNAUTHORIZED");
  });

  test("plan-10 首充已用 → 409 FIRST_TOPUP_USED", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid, token } = await createUserWithToken("create-first-used@example.com");
    // 让用户成为已付费"老用户":先建一笔 paid 的 plan-100
    const seed = await (await import("../payment/orders.js")).createPendingOrder({
      userId: uid, planCode: "plan-100",
    });
    await markOrderPaid({
      orderNo: seed.order.order_no, providerOrder: "TX_FIRST_USED", expectedProvider: seed.order.provider, callbackPayload: { status: "OD" },
    });
    // 再尝试买 plan-10 → 409
    mockNextCreate = { kind: "ok", qrcode: "weixin://wxpay/SHOULD_NOT_USE", providerOrder: "X" };
    const r = await postJson("/api/payment/hupi/create", { plan_code: "plan-10" }, token);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.equal((r.json.error as Record<string, unknown>).code, "FIRST_TOPUP_USED");
  });

  test("mock 抛 HupijiaoError → 502 UPSTREAM_*", async (t) => {
    if (skipIfMissing(t)) return;
    const { token } = await createUserWithToken("create-upfail@example.com");
    mockNextCreate = { kind: "err", code: "UPSTREAM_BAD_JSON", message: "bad" };
    const r = await postJson("/api/payment/hupi/create", { plan_code: "plan-10" }, token);
    assert.equal(r.status, 502);
    assert.equal((r.json.error as Record<string, unknown>).code, "UPSTREAM_BAD_JSON");
    // 二维码从未交付给用户，不应伪装成“用户看到后放弃”的 pending/expired 漏斗。
    const order = await query<{ status: string; callback_payload: { source?: string } }>(
      "SELECT status,callback_payload FROM orders ORDER BY id DESC LIMIT 1",
    );
    assert.equal(order.rows[0]!.status, "canceled");
    assert.equal(order.rows[0]!.callback_payload.source, "qr_issue_failed");
    assert.equal((await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM orders WHERE status='pending'",
    )).rows[0]!.cnt, "0");
    const friction = await query<{ surface: string; stage: string; code: string; outcome: string }>(
      "SELECT surface,stage,code,outcome FROM product_friction_events ORDER BY created_at DESC LIMIT 1",
    );
    assert.deepEqual(friction.rows[0], {
      surface: "payment", stage: "qr_issue", code: "QR_ISSUE_FAILED", outcome: "failed",
    });
  });
});

describe("POST /api/payment/hupi/callback", () => {
  async function seedPendingOrder(uid: string, planCode = "plan-10"): Promise<string> {
    const { order } = await (await import("../payment/orders.js")).createPendingOrder({
      userId: uid, planCode,
    });
    return order.order_no;
  }

  test("签名错:400 SIGNATURE_INVALID + 订单仍 pending", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-badsig@example.com");
    const orderNo = await seedPendingOrder(uid);
    const r = await postForm("/api/payment/hupi/callback", {
      trade_order_id: orderNo,
      total_fee: "10.00",
      status: "OD",
      transaction_id: "WX1",
      hash: "a".repeat(32), // 胡写
    });
    assert.equal(r.status, 400);
    const json = JSON.parse(r.text) as { error: { code: string } };
    assert.equal(json.error.code, "SIGNATURE_INVALID");
    const o = await query<{ status: string; credits: string }>(
      "SELECT status FROM orders WHERE order_no=$1", [orderNo],
    );
    assert.equal(o.rows[0].status, "pending");
  });

  test("正确签名 + status=OD:200 'success' + paid + credits 到账", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-ok@example.com", 0n);
    const orderNo = await seedPendingOrder(uid, "plan-100");
    const form: Record<string, string> = {
      version: "1.1",
      appid: HUPI_APP_ID,
      trade_order_id: orderNo,
      transaction_id: "WX_TX_OK",
      total_fee: "100.00",
      status: "OD",
      nonce_str: "xxx",
      time: "1800000000",
    };
    form.hash = signHupijiao(form, HUPI_SECRET);
    const r = await postForm("/api/payment/hupi/callback", form);
    assert.equal(r.status, 200);
    assert.equal(r.text, "success");

    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1", [uid],
    );
    assert.equal(u.rows[0].credits, "10500"); // plan-100 credits(¥100 +5%)

    const o = await query<{ status: string; provider_order: string }>(
      "SELECT status, provider_order FROM orders WHERE order_no=$1", [orderNo],
    );
    assert.equal(o.rows[0].status, "paid");
    assert.equal(o.rows[0].provider_order, "WX_TX_OK");

    const funnel = await query<{ stage: string; outcome: string; latency_ms: number | null }>(
      `SELECT stage, outcome, latency_ms FROM product_friction_events
        WHERE user_id = $1 AND surface = 'payment' AND stage = 'paid'`,
      [uid],
    );
    assert.equal(funnel.rows.length, 1, JSON.stringify(funnel.rows));
    assert.equal(funnel.rows[0].outcome, "succeeded");
    assert.ok(funnel.rows[0].latency_ms == null || funnel.rows[0].latency_ms >= 0);
  });

  test("status != OD (如 PN) + 签名正确:200 'success' + 订单仍 pending", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-pn@example.com", 0n);
    const orderNo = await seedPendingOrder(uid);
    const form: Record<string, string> = {
      trade_order_id: orderNo,
      total_fee: "10.00",
      status: "PN",
      transaction_id: "WX_PN",
      appid: HUPI_APP_ID,
    };
    form.hash = signHupijiao(form, HUPI_SECRET);
    const r = await postForm("/api/payment/hupi/callback", form);
    assert.equal(r.status, 200);
    assert.equal(r.text, "success");
    const o = await query<{ status: string }>(
      "SELECT status FROM orders WHERE order_no=$1", [orderNo],
    );
    assert.equal(o.rows[0].status, "pending");
    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1", [uid],
    );
    assert.equal(u.rows[0].credits, "0");
  });

  test("重复回调:200 'success',积分只加一次", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-dup@example.com", 0n);
    const orderNo = await seedPendingOrder(uid);
    const form1: Record<string, string> = {
      trade_order_id: orderNo, total_fee: "10.00", status: "OD", transaction_id: "X", appid: HUPI_APP_ID,
    };
    form1.hash = signHupijiao(form1, HUPI_SECRET);
    const r1 = await postForm("/api/payment/hupi/callback", form1);
    assert.equal(r1.status, 200);
    // 重放完全相同的 payload
    const r2 = await postForm("/api/payment/hupi/callback", form1);
    assert.equal(r2.status, 200);
    assert.equal(r2.text, "success");

    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1", [uid],
    );
    assert.equal(u.rows[0].credits, "1000");
    const cnt = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM credit_ledger WHERE user_id=$1", [uid],
    );
    assert.equal(cnt.rows[0].cnt, "1");
  });

  test("订单不存在:400 ORDER_NOT_FOUND", async (t) => {
    if (skipIfMissing(t)) return;
    const form: Record<string, string> = {
      trade_order_id: "NOPE-12345678",
      status: "OD",
      total_fee: "10.00",
      appid: HUPI_APP_ID,
      transaction_id: "WX_NOPE",
    };
    form.hash = signHupijiao(form, HUPI_SECRET);
    const r = await postForm("/api/payment/hupi/callback", form);
    assert.equal(r.status, 400);
    const json = JSON.parse(r.text) as { error: { code: string } };
    assert.equal(json.error.code, "ORDER_NOT_FOUND");
  });

  test("P1-1: 虎皮椒 OD 回调缺少 transaction_id 与 open_order_id → 400 MISSING_PROVIDER_ORDER 拒结算", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-no-txid@example.com", 0n);
    const orderNo = await seedPendingOrder(uid, "plan-10");
    const form: Record<string, string> = {
      appid: HUPI_APP_ID,
      trade_order_id: orderNo,
      total_fee: "10.00",
      status: "OD",
    };
    form.hash = signHupijiao(form, HUPI_SECRET);
    const r = await postForm("/api/payment/hupi/callback", form);
    assert.equal(r.status, 400);
    const json = JSON.parse(r.text) as { error: { code: string } };
    assert.equal(json.error.code, "MISSING_PROVIDER_ORDER");
    assert.equal((await getOrderByNo(orderNo))?.status, "pending");
  });

  test("P1-1: 已付订单重放不同流水号或篡改金额 → 400 拒绝（不静默返回幂等成功）", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-replay-tamper@example.com", 0n);
    const orderNo = await seedPendingOrder(uid, "plan-10");
    const first: Record<string, string> = {
      appid: HUPI_APP_ID,
      trade_order_id: orderNo,
      total_fee: "10.00",
      status: "OD",
      open_order_id: "HUPI_OPEN_001",
    };
    first.hash = signHupijiao(first, HUPI_SECRET);
    const r1 = await postForm("/api/payment/hupi/callback", first);
    assert.equal(r1.status, 200);
    assert.equal((await getOrderByNo(orderNo))?.provider_order, "HUPI_OPEN_001");

    // Replay with DIFFERENT transaction_id -> 400 PROVIDER_ORDER_CONFLICT
    const diffTx: Record<string, string> = {
      appid: HUPI_APP_ID,
      trade_order_id: orderNo,
      total_fee: "10.00",
      status: "OD",
      transaction_id: "HUPI_DIFF_999",
    };
    diffTx.hash = signHupijiao(diffTx, HUPI_SECRET);
    const rDiffTx = await postForm("/api/payment/hupi/callback", diffTx);
    assert.equal(rDiffTx.status, 400);
    assert.equal((JSON.parse(rDiffTx.text) as { error: { code: string } }).error.code, "PROVIDER_ORDER_CONFLICT");

    // Replay with WRONG amount -> 400 AMOUNT_MISMATCH (even though order is already paid!)
    const diffAmt: Record<string, string> = {
      appid: HUPI_APP_ID,
      trade_order_id: orderNo,
      total_fee: "1.00",
      status: "OD",
      open_order_id: "HUPI_OPEN_001",
    };
    diffAmt.hash = signHupijiao(diffAmt, HUPI_SECRET);
    const rDiffAmt = await postForm("/api/payment/hupi/callback", diffAmt);
    assert.equal(rDiffAmt.status, 400);
    assert.equal((JSON.parse(rDiffAmt.text) as { error: { code: string } }).error.code, "AMOUNT_MISMATCH");

    // Cross-provider markOrderCanceled rejected with OrderCallbackTamperedError
    await assert.rejects(
      () =>
        markOrderCanceled({
          orderNo,
          expectedProvider: "wechat_v3",
          callbackPayload: {},
        }),
      (err: unknown) => err instanceof OrderCallbackTamperedError && err.field === "provider",
    );
  });

  test("total_fee 篡改:400 AMOUNT_MISMATCH + 订单仍 pending + 积分不到账", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-tampered-fee@example.com", 0n);
    // plan-100 订单实际是 ¥100 = 10000 cents
    const orderNo = await seedPendingOrder(uid, "plan-100");
    // 回调伪造成 ¥1,并用合法 appSecret 重新签名 → 签名能过,但金额对不上本地
    const form: Record<string, string> = {
      version: "1.1",
      appid: HUPI_APP_ID,
      trade_order_id: orderNo,
      transaction_id: "WX_TAMPER",
      total_fee: "1.00",
      status: "OD",
      nonce_str: "aaa",
      time: "1800000001",
    };
    form.hash = signHupijiao(form, HUPI_SECRET);
    const r = await postForm("/api/payment/hupi/callback", form);
    assert.equal(r.status, 400);
    const json = JSON.parse(r.text) as { error: { code: string } };
    assert.equal(json.error.code, "AMOUNT_MISMATCH");

    // 订单仍 pending,用户积分未到账,ledger 未写
    const o = await query<{ status: string }>(
      "SELECT status FROM orders WHERE order_no=$1", [orderNo],
    );
    assert.equal(o.rows[0].status, "pending");
    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1", [uid],
    );
    assert.equal(u.rows[0].credits, "0");
    const cnt = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM credit_ledger WHERE user_id=$1", [uid],
    );
    assert.equal(cnt.rows[0].cnt, "0");
  });

  test("appid 篡改:400 APPID_MISMATCH + 订单仍 pending", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-tampered-appid@example.com", 0n);
    const orderNo = await seedPendingOrder(uid, "plan-10");
    // 篡改 appid + 用合法 secret 重签 → 签名过,但 appid 对不上 deps.hupijiaoConfig.appId
    const form: Record<string, string> = {
      appid: "WRONG_APP",
      trade_order_id: orderNo,
      total_fee: "10.00",
      status: "OD",
      transaction_id: "WX_TAMPER_APPID",
    };
    form.hash = signHupijiao(form, HUPI_SECRET);
    const r = await postForm("/api/payment/hupi/callback", form);
    assert.equal(r.status, 400);
    const json = JSON.parse(r.text) as { error: { code: string } };
    assert.equal(json.error.code, "APPID_MISMATCH");

    const o = await query<{ status: string }>(
      "SELECT status FROM orders WHERE order_no=$1", [orderNo],
    );
    assert.equal(o.rows[0].status, "pending");
  });

  // fail-closed 覆盖:签名验过但 callback 缺 / 非法字段 → 仍走 tampered 告警,不推进订单
  test("total_fee 缺失:400 AMOUNT_MISMATCH + 订单仍 pending + 积分不到账", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-missing-fee@example.com", 0n);
    const orderNo = await seedPendingOrder(uid, "plan-10");
    // 故意不传 total_fee(虎皮椒签名算法跳过空字段,所以仍可合法签名)
    const form: Record<string, string> = {
      appid: HUPI_APP_ID,
      trade_order_id: orderNo,
      status: "OD",
      transaction_id: "WX_NO_FEE",
    };
    form.hash = signHupijiao(form, HUPI_SECRET);
    const r = await postForm("/api/payment/hupi/callback", form);
    assert.equal(r.status, 400);
    const json = JSON.parse(r.text) as { error: { code: string } };
    assert.equal(json.error.code, "AMOUNT_MISMATCH");

    const o = await query<{ status: string }>(
      "SELECT status FROM orders WHERE order_no=$1", [orderNo],
    );
    assert.equal(o.rows[0].status, "pending");
    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1", [uid],
    );
    assert.equal(u.rows[0].credits, "0");
  });

  test("total_fee 非法格式:400 AMOUNT_MISMATCH(拒绝 abc / 指数 / 过度精度)", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-invalid-fee@example.com", 0n);
    for (const bad of ["abc", "1e2", "10.123", "-10.00", " 10.00", "NaN", "1,000"]) {
      const orderNo = await seedPendingOrder(uid, "plan-10");
      const form: Record<string, string> = {
        appid: HUPI_APP_ID,
        trade_order_id: orderNo,
        total_fee: bad,
        status: "OD",
        transaction_id: `WX_BAD_${bad}`,
      };
      form.hash = signHupijiao(form, HUPI_SECRET);
      const r = await postForm("/api/payment/hupi/callback", form);
      assert.equal(r.status, 400, `value ${JSON.stringify(bad)} should be rejected`);
      const json = JSON.parse(r.text) as { error: { code: string } };
      assert.equal(json.error.code, "AMOUNT_MISMATCH");
      const o = await query<{ status: string }>(
        "SELECT status FROM orders WHERE order_no=$1", [orderNo],
      );
      assert.equal(o.rows[0].status, "pending");
    }
  });

  test("appid 缺失:400 APPID_MISMATCH", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("cb-missing-appid@example.com", 0n);
    const orderNo = await seedPendingOrder(uid, "plan-10");
    const form: Record<string, string> = {
      trade_order_id: orderNo,
      total_fee: "10.00",
      status: "OD",
      transaction_id: "WX_NO_APPID",
    };
    form.hash = signHupijiao(form, HUPI_SECRET);
    const r = await postForm("/api/payment/hupi/callback", form);
    assert.equal(r.status, 400);
    const json = JSON.parse(r.text) as { error: { code: string } };
    assert.equal(json.error.code, "APPID_MISMATCH");
    const o = await query<{ status: string }>(
      "SELECT status FROM orders WHERE order_no=$1", [orderNo],
    );
    assert.equal(o.rows[0].status, "pending");
  });
});

describe("GET /api/payment/orders/:order_no", () => {
  test("属主可读:200", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid, token } = await createUserWithToken("get-own@example.com");
    const { order } = await (await import("../payment/orders.js")).createPendingOrder({
      userId: uid, planCode: "plan-10",
    });
    const resp = await fetch(`${baseUrl}/api/payment/orders/${order.order_no}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(resp.status, 200);
    const json = await resp.json() as { data: { order_no: string; status: string } };
    assert.equal(json.data.order_no, order.order_no);
    assert.equal(json.data.status, "pending");
  });

  test("非属主:404 ORDER_NOT_FOUND", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uidOwner } = await createUserWithToken("owner@example.com");
    const { token: otherToken } = await createUserWithToken("intruder@example.com");
    const { order } = await (await import("../payment/orders.js")).createPendingOrder({
      userId: uidOwner, planCode: "plan-10",
    });
    const resp = await fetch(`${baseUrl}/api/payment/orders/${order.order_no}`, {
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    assert.equal(resp.status, 404);
  });

  test("非法 order_no 字符:400 VALIDATION", async (t) => {
    if (skipIfMissing(t)) return;
    const { token } = await createUserWithToken("badchar@example.com");
    const resp = await fetch(`${baseUrl}/api/payment/orders/ab%20cd`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    // route 能匹配但 handler 里 extractOrderNoFromUrl → null → 400
    assert.equal(resp.status, 400);
  });
});

describe("P0-1 真实 PG：微信单清理查单对账与晚到通知不丢账", () => {
  test("微信单过期后先跑清理任务但实际已付 → sweeper 查单自动入账 + 晚到回调幂等 200，积分仅加一次", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("wx-late-sweeper@example.com", 0n);
    const { order } = await createPendingOrder({
      userId: uid,
      planCode: "plan-100",
      provider: "wechat_v3",
      nowFn: () => new Date(Date.now() - 30 * 60 * 1000), // expired 15 min ago
    });

    // 1) 批量 expirePendingOrders() 只过期 hupijiao，绝不盲目过期 wechat_v3！
    const batchExpired = await expirePendingOrders();
    assert.equal(batchExpired, 0);
    assert.equal((await getOrderByNo(order.order_no))?.status, "pending");

    // 2) Sweeper tick queries WeChat -> sees signed SUCCESS -> settles atomically!
    const wxTxnId = `4200002499${Date.now()}`;
    mockWxQueryHandler = (ordNo) =>
      signWxResponse({
        mchid: WX_MCH_ID,
        appid: WX_APP_ID,
        out_trade_no: ordNo,
        transaction_id: wxTxnId,
        trade_state: "SUCCESS",
        success_time: new Date().toISOString(),
        amount: { total: 10000, currency: "CNY" },
      });
    const expirer = startPendingOrdersExpirer({
      runOnStart: false,
      wechatPay: wechatPayClient!,
    });
    try {
      const expiredCount = await expirer.runNow();
      assert.equal(expiredCount, 0);
    } finally {
      expirer.stop();
    }

    const afterSweep = await getOrderByNo(order.order_no);
    assert.equal(afterSweep?.status, "paid");
    assert.equal(afterSweep?.provider_order, wxTxnId);

    // 3) Late WeChat callback arrives after sweeper -> idempotent 200 SUCCESS, credits added ONLY once!
    const cbReq = buildSignedWechatCallbackRequest({
      mchid: WX_MCH_ID,
      appid: WX_APP_ID,
      out_trade_no: order.order_no,
      transaction_id: wxTxnId,
      trade_state: "SUCCESS",
      success_time: new Date().toISOString(),
      amount: { total: 10000, currency: "CNY" },
    });
    const cbResp = await fetch(`${baseUrl}/api/payment/wechat/callback`, {
      method: "POST",
      headers: cbReq.headers,
      body: cbReq.bodyText,
    });
    assert.equal(cbResp.status, 200);
    const cbJson = (await cbResp.json()) as { code: string };
    assert.equal(cbJson.code, "SUCCESS");

    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1",
      [uid],
    );
    assert.equal(u.rows[0].credits, "10500");
    const ledgerCnt = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM credit_ledger WHERE user_id=$1",
      [uid],
    );
    assert.equal(ledgerCnt.rows[0].cnt, "1");
  });

  test("双保险：微信单已落 expired 后收到真实已验签回调 → 原子补单履约入账（不返 409 丢账）；canceled 单仍返 409", async (t) => {
    if (skipIfMissing(t)) return;
    const { id: uid } = await createUserWithToken("wx-expired-comp@example.com", 0n);
    const { order: expOrder } = await createPendingOrder({
      userId: uid,
      planCode: "plan-10",
      provider: "wechat_v3",
    });
    await query("UPDATE orders SET status = 'expired' WHERE order_no = $1", [expOrder.order_no]);

    const wxTxnId = `4200009999${Date.now()}`;
    const cbReq = buildSignedWechatCallbackRequest({
      mchid: WX_MCH_ID,
      appid: WX_APP_ID,
      out_trade_no: expOrder.order_no,
      transaction_id: wxTxnId,
      trade_state: "SUCCESS",
      success_time: new Date().toISOString(),
      amount: { total: 1000, currency: "CNY" },
    });
    const resp = await fetch(`${baseUrl}/api/payment/wechat/callback`, {
      method: "POST",
      headers: cbReq.headers,
      body: cbReq.bodyText,
    });
    assert.equal(resp.status, 200);
    assert.equal(((await resp.json()) as { code: string }).code, "SUCCESS");
    assert.equal((await getOrderByNo(expOrder.order_no))?.status, "paid");
    assert.equal(
      (await query<{ credits: string }>("SELECT credits::text AS credits FROM users WHERE id=$1", [uid]))
        .rows[0].credits,
      "1000",
    );

    // Canceled WeChat order MUST still reject with 409 FAIL
    const { order: canceledOrder } = await createPendingOrder({
      userId: uid,
      planCode: "plan-100",
      provider: "wechat_v3",
    });
    await markOrderCanceled({
      orderNo: canceledOrder.order_no,
      expectedProvider: "wechat_v3",
      callbackPayload: { source: "test" },
    });
    const cbCanceled = buildSignedWechatCallbackRequest({
      mchid: WX_MCH_ID,
      appid: WX_APP_ID,
      out_trade_no: canceledOrder.order_no,
      transaction_id: `4200008888${Date.now()}`,
      trade_state: "SUCCESS",
      amount: { total: 10000, currency: "CNY" },
    });
    const respCanceled = await fetch(`${baseUrl}/api/payment/wechat/callback`, {
      method: "POST",
      headers: cbCanceled.headers,
      body: cbCanceled.bodyText,
    });
    assert.equal(respCanceled.status, 409);
  });
});
