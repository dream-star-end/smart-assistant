/**
 * Unit tests for reusing unexpired identical pending checkout orders
 * (prevents duplicate Hupijiao/WeChat pending orders expiring on repeated clicks).
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { Pool } from "pg";
import { resetPool, setPoolOverride } from "../db/index.js";
import { signAccess } from "../auth/jwt.js";
import { createPaymentGateway } from "../payment/gateway.js";
import type { HupijiaoClient } from "../payment/hupijiao/client.js";
import {
  DEFAULT_PENDING_ORDER_REUSE_MIN_REMAINING_MS,
  findReusablePendingOrder,
  runPendingCheckoutSingleflight,
  savePendingOrderCheckoutQr,
} from "../payment/orders.js";
import { handleCreateHupi } from "../http/payment.js";
import { handleBuyPack, handleSubscribe, handleUpgrade } from "../http/subscription.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";

const JWT_SECRET = "r".repeat(64);

interface StoredOrder {
  id: string;
  order_no: string;
  user_id: string;
  provider: string;
  provider_order: string | null;
  amount_cents: string;
  credits: string;
  status: string;
  kind: string;
  plan_code: string | null;
  from_plan_code: string | null;
  org_id: string | null;
  org_name: string | null;
  plan_seats: number | null;
  paid_at: Date | null;
  expires_at: Date;
  callback_payload: Record<string, unknown> | null;
  ledger_id: string | null;
  refunded_ledger_id: string | null;
  created_at: Date;
  updated_at: Date;
}

function createInMemoryPaymentPool(opts?: {
  currentSubPlanCode?: string;
  currentSubTier?: number;
  currentSubPriceCents?: string;
}) {
  const orders: StoredOrder[] = [];
  let nextId = 1;

  const topupPlans: Record<
    string,
    {
      id: string;
      code: string;
      label: string;
      amount_cents: string;
      credits: string;
      sort_order: number;
      enabled: boolean;
      period_scoped: boolean;
    }
  > = {
    "plan-100": {
      id: "1",
      code: "plan-100",
      label: "充值 ¥100",
      amount_cents: "10000",
      credits: "10000",
      sort_order: 10,
      enabled: true,
      period_scoped: false,
    },
    "pack-50": {
      id: "2",
      code: "pack-50",
      label: "加量包 ¥50",
      amount_cents: "5000",
      credits: "5000",
      sort_order: 5,
      enabled: false,
      period_scoped: true,
    },
  };

  const subPlans: Record<
    string,
    {
      code: string;
      name: string;
      price_cents: string;
      monthly_credits: string;
      period_days: number;
      tier: number;
      enabled: boolean;
      sort_order: number;
    }
  > = {
    free: {
      code: "free",
      name: "免费版",
      price_cents: "0",
      monthly_credits: "200",
      period_days: 30,
      tier: 0,
      enabled: true,
      sort_order: 0,
    },
    lite: {
      code: "lite",
      name: "轻量版",
      price_cents: "3800",
      monthly_credits: "4000",
      period_days: 30,
      tier: 1,
      enabled: true,
      sort_order: 1,
    },
    pro: {
      code: "pro",
      name: "专业版",
      price_cents: "8800",
      monthly_credits: "10000",
      period_days: 30,
      tier: 2,
      enabled: true,
      sort_order: 2,
    },
  };

  const curPlanCode = opts?.currentSubPlanCode ?? "lite";
  const curPlan = subPlans[curPlanCode] ?? subPlans.lite!;
  const futurePeriodEnd = new Date(Date.now() + 15 * 86_400_000);

  const runQuery = async (sql: string, params: unknown[] = []) => {
    const norm = sql.replace(/\s+/g, " ").trim();

    if (norm.startsWith("SELECT id::text AS id, code, label") && norm.includes("FROM topup_plans WHERE code = $1")) {
      const p = topupPlans[String(params[0])];
      return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
    }

    if (norm.includes("FROM subscription_plans") && norm.includes("WHERE code = $1")) {
      const p = subPlans[String(params[0])];
      return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
    }

    if (norm.includes("FROM user_subscriptions")) {
      return {
        rows: [
          {
            id: "1",
            user_id: String(params[0]),
            plan_code: curPlan.code,
            plan_name: curPlan.name,
            status: "active",
            period_start: new Date(Date.now() - 86_400_000),
            period_end: futurePeriodEnd,
            period_credits: curPlan.monthly_credits,
            monthly_credits: curPlan.monthly_credits,
            price_cents: opts?.currentSubPriceCents ?? curPlan.price_cents,
            tier: opts?.currentSubTier ?? curPlan.tier,
            period_days: curPlan.period_days,
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.startsWith("INSERT INTO user_subscriptions")) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes("FROM orders WHERE user_id = $1 AND status = 'paid'")) {
      const hit = orders.some((o) => o.user_id === String(params[0]) && o.status === "paid");
      return { rows: hit ? [{ one: 1 }] : [], rowCount: hit ? 1 : 0 };
    }

    if (norm.includes("FROM orders") && norm.includes("callback_payload->>'source' = 'checkout_qr'")) {
      const [uid, orgId, provider, kind, planCode, fromPlanCode, amountCents, credits, minExpiresAt] =
        params;
      const threshold = minExpiresAt instanceof Date ? minExpiresAt.getTime() : new Date(String(minExpiresAt)).getTime();
      const matched = orders
        .filter(
          (o) =>
            o.user_id === String(uid) &&
            o.org_id === (orgId == null ? null : String(orgId)) &&
            o.provider === String(provider) &&
            o.status === "pending" &&
            o.kind === String(kind) &&
            o.plan_code === (planCode == null ? null : String(planCode)) &&
            o.from_plan_code === (fromPlanCode == null ? null : String(fromPlanCode)) &&
            o.amount_cents === String(amountCents) &&
            o.credits === String(credits) &&
            o.expires_at.getTime() > threshold &&
            o.callback_payload?.source === "checkout_qr" &&
            typeof o.callback_payload?.qrcode_url === "string" &&
            o.callback_payload.qrcode_url.length > 0,
        )
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || Number(b.id) - Number(a.id));
      const top = matched[0];
      if (!top) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            ...top,
            qr_url: String(top.callback_payload!.qrcode_url),
            mobile_url:
              typeof top.callback_payload!.mobile_url === "string" &&
              top.callback_payload!.mobile_url.length > 0
                ? top.callback_payload!.mobile_url
                : null,
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.startsWith("INSERT INTO orders")) {
      const now = new Date();
      const insertHead = norm.slice(0, norm.indexOf("VALUES"));
      let row: StoredOrder;
      if (insertHead.includes("from_plan_code")) {
        const [orderNo, uid, provider, amountCents, credits, kind, planCode, fromPlanCode, expiresAt] = params;
        row = {
          id: String(nextId++),
          order_no: String(orderNo),
          user_id: String(uid),
          provider: String(provider),
          provider_order: null,
          amount_cents: String(amountCents),
          credits: String(credits),
          status: "pending",
          kind: String(kind),
          plan_code: planCode == null ? null : String(planCode),
          from_plan_code: fromPlanCode == null ? null : String(fromPlanCode),
          org_id: null,
          org_name: null,
          plan_seats: null,
          paid_at: null,
          expires_at: expiresAt as Date,
          callback_payload: null,
          ledger_id: null,
          refunded_ledger_id: null,
          created_at: now,
          updated_at: now,
        };
      } else if (norm.includes("'pack'")) {
        const [orderNo, uid, provider, amountCents, credits, planCode, expiresAt] = params;
        row = {
          id: String(nextId++),
          order_no: String(orderNo),
          user_id: String(uid),
          provider: String(provider),
          provider_order: null,
          amount_cents: String(amountCents),
          credits: String(credits),
          status: "pending",
          kind: "pack",
          plan_code: String(planCode),
          from_plan_code: null,
          org_id: null,
          org_name: null,
          plan_seats: null,
          paid_at: null,
          expires_at: expiresAt as Date,
          callback_payload: null,
          ledger_id: null,
          refunded_ledger_id: null,
          created_at: now,
          updated_at: now,
        };
      } else {
        const [orderNo, uid, provider, amountCents, credits, kind, planCode, expiresAt] = params;
        row = {
          id: String(nextId++),
          order_no: String(orderNo),
          user_id: String(uid),
          provider: String(provider),
          provider_order: null,
          amount_cents: String(amountCents),
          credits: String(credits),
          status: "pending",
          kind: String(kind),
          plan_code: String(planCode),
          from_plan_code: null,
          org_id: null,
          org_name: null,
          plan_seats: null,
          paid_at: null,
          expires_at: expiresAt as Date,
          callback_payload: null,
          ledger_id: null,
          refunded_ledger_id: null,
          created_at: now,
          updated_at: now,
        };
      }
      orders.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (
      norm.startsWith("UPDATE orders SET callback_payload = $3::jsonb") &&
      norm.includes("AND callback_payload IS NULL")
    ) {
      const [orderNo, provider, payloadJson] = params;
      const found = orders.find(
        (o) =>
          o.order_no === String(orderNo) &&
          o.provider === String(provider) &&
          o.status === "pending" &&
          o.callback_payload === null,
      );
      if (!found) return { rows: [], rowCount: 0 };
      found.callback_payload = JSON.parse(String(payloadJson)) as Record<string, unknown>;
      return { rows: [{ id: found.id }], rowCount: 1 };
    }

    if (norm.startsWith("SELECT status, provider FROM orders WHERE order_no = $1 FOR UPDATE")) {
      const found = orders.find((o) => o.order_no === String(params[0]));
      return { rows: found ? [{ status: found.status, provider: found.provider }] : [], rowCount: found ? 1 : 0 };
    }

    if (norm.startsWith("UPDATE orders SET status = 'canceled'")) {
      const [payloadJson, orderNo] = params;
      const found = orders.find((o) => o.order_no === String(orderNo));
      if (!found) return { rows: [], rowCount: 0 };
      found.status = "canceled";
      found.callback_payload = JSON.parse(String(payloadJson)) as Record<string, unknown>;
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith("INSERT INTO product_friction_events") || norm === "BEGIN" || norm === "COMMIT" || norm === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }

    return { rows: [], rowCount: 0 };
  };

  const client = { query: runQuery, release: () => {} };
  const pool = {
    query: runQuery,
    connect: async () => client,
    end: async () => {},
  } as unknown as Pool;

  return { pool, orders };
}

function makeReq(token: string, bodyObj: unknown): IncomingMessage {
  const payload = JSON.stringify(bodyObj);
  const stream = Readable.from([Buffer.from(payload, "utf8")]) as unknown as IncomingMessage;
  stream.headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  stream.method = "POST";
  stream.url = "/";
  return stream;
}

function makeRes() {
  let statusCode = 200;
  let bodyText = "";
  const headers: Record<string, string> = {};
  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(v: number) {
      statusCode = v;
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v);
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v);
      }
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk) bodyText += chunk.toString();
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    read() {
      return { statusCode, json: bodyText ? (JSON.parse(bodyText) as Record<string, any>) : {} };
    },
  };
}

const dummyCtx = {
  requestId: "req-test",
  log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
} as unknown as RequestContext;

function makeDeps(hupiClient: HupijiaoClient): CommercialHttpDeps {
  const paymentGateway = createPaymentGateway({
    activeProvider: "hupijiao",
    hupijiao: hupiClient,
    hupijiaoConfig: { appId: "APP", appSecret: "SEC" },
  });
  return {
    jwtSecret: JWT_SECRET,
    paymentGateway,
    hupijiao: hupiClient,
    hupijiaoConfig: { appId: "APP", appSecret: "SEC" },
    redis: {
      incr: async () => 1,
      expire: async () => 1,
      ttl: async () => 60,
    },
  } as unknown as CommercialHttpDeps;
}

afterEach(async () => {
  await resetPool();
});

describe("pending checkout order reuse (Hupijiao / multi-channel)", () => {
  test("reuses unexpired pending subscription order on repeated clicks (uid=1379 regression)", async () => {
    const { pool, orders } = createInMemoryPaymentPool();
    setPoolOverride(pool);

    let qrCalls = 0;
    const deps = makeDeps({
      async createQr(input) {
        qrCalls++;
        return {
          qrcodeUrl: `https://pay.test/qr/${input.orderNo}`,
          mobileUrl: `https://pay.test/m/${input.orderNo}`,
          raw: { ok: true },
        };
      },
    });
    const { token } = await signAccess({ sub: "1379", role: "user" }, JWT_SECRET);

    const responses = [];
    for (let i = 0; i < 4; i++) {
      const r = makeRes();
      await handleSubscribe(makeReq(token, { plan_code: "lite" }), r.res, dummyCtx, deps);
      responses.push(r.read());
    }

    assert.equal(orders.length, 1, "4 clicks for same plan must create only 1 pending order");
    assert.equal(qrCalls, 1, "upstream createQr must be called only once");
    const firstOrderNo = responses[0]!.json.data.order_no;
    for (const resp of responses) {
      assert.equal(resp.statusCode, 200);
      assert.equal(resp.json.data.order_no, firstOrderNo);
      assert.equal(resp.json.data.qrcode_url, `https://pay.test/qr/${firstOrderNo}`);
      assert.equal(resp.json.data.mobile_url, `https://pay.test/m/${firstOrderNo}`);
    }
  });

  test("distinguishes different plan/kind/from_plan_code/amount and falls back when <120s remaining", async () => {
    const { pool, orders } = createInMemoryPaymentPool({
      currentSubPlanCode: "lite",
      currentSubTier: 1,
      currentSubPriceCents: "3800",
    });
    setPoolOverride(pool);

    let qrCalls = 0;
    const deps = makeDeps({
      async createQr(input) {
        qrCalls++;
        return {
          qrcodeUrl: `https://pay.test/qr/${input.orderNo}`,
          mobileUrl: null,
          raw: {},
        };
      },
    });
    const { token } = await signAccess({ sub: "2001", role: "user" }, JWT_SECRET);

    // 1. subscription lite
    const subLite = makeRes();
    await handleSubscribe(makeReq(token, { plan_code: "lite" }), subLite.res, dummyCtx, deps);
    // 2. subscription pro (different plan/amount -> must NOT reuse lite)
    const subPro = makeRes();
    await handleSubscribe(makeReq(token, { plan_code: "pro" }), subPro.res, dummyCtx, deps);
    // 3. upgrade lite -> pro (different kind + from_plan_code -> must NOT reuse sub pro)
    const upgPro = makeRes();
    await handleUpgrade(makeReq(token, { plan_code: "pro" }), upgPro.res, dummyCtx, deps);
    // 4. repeat upgrade lite -> pro (identical -> MUST reuse)
    const upgProRepeat = makeRes();
    await handleUpgrade(makeReq(token, { plan_code: "pro" }), upgProRepeat.res, dummyCtx, deps);
    // 5. pack-50 (different kind -> new order)
    const pack1 = makeRes();
    await handleBuyPack(makeReq(token, {}), pack1.res, dummyCtx, deps);
    const pack2 = makeRes();
    await handleBuyPack(makeReq(token, {}), pack2.res, dummyCtx, deps);
    // 6. topup plan-100 (different kind -> new order)
    const topup1 = makeRes();
    await handleCreateHupi(makeReq(token, { plan_code: "plan-100" }), topup1.res, dummyCtx, deps);
    const topup2 = makeRes();
    await handleCreateHupi(makeReq(token, { plan_code: "plan-100" }), topup2.res, dummyCtx, deps);

    assert.equal(orders.length, 5);
    assert.equal(qrCalls, 5);
    assert.notEqual(subLite.read().json.data.order_no, subPro.read().json.data.order_no);
    assert.notEqual(subPro.read().json.data.order_no, upgPro.read().json.data.order_no);
    assert.equal(upgPro.read().json.data.order_no, upgProRepeat.read().json.data.order_no);
    assert.equal(pack1.read().json.data.order_no, pack2.read().json.data.order_no);
    assert.equal(topup1.read().json.data.order_no, topup2.read().json.data.order_no);

    // Expiring soon (< 120s left) must create a fresh order instead of reusing
    const liteOrder = orders.find((o) => o.order_no === subLite.read().json.data.order_no)!;
    liteOrder.expires_at = new Date(Date.now() + DEFAULT_PENDING_ORDER_REUSE_MIN_REMAINING_MS - 10_000);
    const subLiteFresh = makeRes();
    await handleSubscribe(makeReq(token, { plan_code: "lite" }), subLiteFresh.res, dummyCtx, deps);
    assert.notEqual(subLiteFresh.read().json.data.order_no, liteOrder.order_no);
    assert.equal(orders.length, 6);
    assert.equal(qrCalls, 6);
  });

  test("coalesces concurrent double-clicks via singleflight and recovers cleanly on upstream error", async () => {
    const { pool, orders } = createInMemoryPaymentPool();
    setPoolOverride(pool);

    let qrCalls = 0;
    let shouldFail = true;
    const deps = makeDeps({
      async createQr(input) {
        qrCalls++;
        await new Promise((r) => setTimeout(r, 25));
        if (shouldFail) {
          throw new Error("temporary upstream glitch");
        }
        return {
          qrcodeUrl: `https://pay.test/qr/${input.orderNo}`,
          mobileUrl: null,
          raw: {},
        };
      },
    });
    const { token } = await signAccess({ sub: "3001", role: "user" }, JWT_SECRET);

    // Failed upstream must cancel order and release singleflight key
    await assert.rejects(
      handleCreateHupi(makeReq(token, { plan_code: "plan-100" }), makeRes().res, dummyCtx, deps),
      /temporary upstream glitch/,
    );
    assert.equal(orders.length, 1);
    assert.equal(orders[0]!.status, "canceled");

    // Next two concurrent clicks must coalesce into 1 order + 1 upstream QR call
    shouldFail = false;
    const r1 = makeRes();
    const r2 = makeRes();
    await Promise.all([
      handleCreateHupi(makeReq(token, { plan_code: "plan-100" }), r1.res, dummyCtx, deps),
      handleCreateHupi(makeReq(token, { plan_code: "plan-100" }), r2.res, dummyCtx, deps),
    ]);
    assert.equal(orders.length, 2, "only 1 new order created for concurrent double-click");
    assert.equal(qrCalls, 2, "1 failed + 1 coalesced succeeded upstream call");
    assert.equal(r1.read().json.data.order_no, r2.read().json.data.order_no);
  });

  test("savePendingOrderCheckoutQr and findReusablePendingOrder enforce pending status and non-empty QR", async () => {
    const { pool, orders } = createInMemoryPaymentPool();
    setPoolOverride(pool);

    const now = new Date();
    orders.push({
      id: "99",
      order_no: "20261222-deadbeef",
      user_id: "77",
      provider: "hupijiao",
      provider_order: null,
      amount_cents: "3800",
      credits: "4000",
      status: "pending",
      kind: "subscription",
      plan_code: "lite",
      from_plan_code: null,
      org_id: null,
      org_name: null,
      plan_seats: null,
      paid_at: null,
      expires_at: new Date(now.getTime() + 10 * 60_000),
      callback_payload: null,
      ledger_id: null,
      refunded_ledger_id: null,
      created_at: now,
      updated_at: now,
    });

    // Without saved QR -> not reusable
    assert.equal(
      await findReusablePendingOrder({
        userId: "77",
        provider: "hupijiao",
        kind: "subscription",
        planCode: "lite",
        amountCents: 3800n,
        credits: 4000n,
      }),
      null,
    );

    const saved = await savePendingOrderCheckoutQr({
      orderNo: "20261222-deadbeef",
      expectedProvider: "hupijiao",
      qrcodeUrl: "https://pay.test/qr/99",
      mobileUrl: "https://pay.test/m/99",
    });
    assert.equal(saved, true);

    const reused = await findReusablePendingOrder({
      userId: "77",
      provider: "hupijiao",
      kind: "subscription",
      planCode: "lite",
      amountCents: 3800n,
      credits: 4000n,
    });
    assert.ok(reused);
    assert.equal(reused.order.order_no, "20261222-deadbeef");
    assert.equal(reused.qr.qrcodeUrl, "https://pay.test/qr/99");
    assert.equal(reused.qr.mobileUrl, "https://pay.test/m/99");

    // Singleflight helper deduplicates identical key
    let runs = 0;
    const [a, b] = await Promise.all([
      runPendingCheckoutSingleflight("sf-key", async () => {
        runs++;
        // Both calls enter in the same turn, before the first promise resolves.
        await Promise.resolve();
        return "ok";
      }),
      runPendingCheckoutSingleflight("sf-key", async () => {
        runs++;
        return "other";
      }),
    ]);
    assert.equal(runs, 1);
    assert.equal(a, "ok");
    assert.equal(b, "ok");
  });
});
