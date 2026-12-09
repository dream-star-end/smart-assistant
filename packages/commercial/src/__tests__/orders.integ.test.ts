/**
 * T-24 集成:orders 模块在真 PG 上的行为。
 *
 * 覆盖:
 *   1. listPlans / getPlanByCode — 种子数据可读
 *   2. createPendingOrder — INSERT pending + expires_at = now+15min
 *   3. createPendingOrder 传入 disabled plan → PlanNotFoundError
 *   4. markOrderPaid 首次 — status→paid + credit + ledger(reason=topup) + users.credits 增加
 *   5. markOrderPaid 重放 — 幂等,不重复加积分
 *   6. markOrderPaid 对 expired 订单 — InvalidOrderStateError
 *   7. expirePendingOrders — 过期订单一次性推到 expired
 *   8. 并发 markOrderPaid(同一订单 2 次)— 只加一次积分(行锁)
 */

import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createPool, closePool, setPoolOverride, resetPool } from "../db/index.js";
import { query } from "../db/queries.js";
import { runMigrations } from "../db/migrate.js";
import {
  listPlans,
  getPlanByCode,
  createPendingOrder,
  markOrderPaid,
  getOrderByNo,
  expirePendingOrders,
  PlanNotFoundError,
  FirstTopupAlreadyUsedError,
  InvalidOrderStateError,
} from "../payment/orders.js";
import { resetTestSchemaForTest } from "./helpers/db.js";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  "postgres://test:test@127.0.0.1:55432/openclaude_test";
const REQUIRE_TEST_DB = process.env.CI === "true" || process.env.REQUIRE_TEST_DB === "1";

let pgAvailable = false;

async function probe(): Promise<boolean> {
  const p = createPool({ connectionString: TEST_DB_URL, max: 2, connectionTimeoutMillis: 1500 });
  try { await p.query("SELECT 1"); await p.end(); return true; }
  catch { try { await p.end(); } catch { /* */ } return false; }
}

before(async () => {
  pgAvailable = await probe();
  if (!pgAvailable) {
    if (REQUIRE_TEST_DB) throw new Error("Postgres test fixture required");
    return;
  }
  await resetPool();
  setPoolOverride(createPool({ connectionString: TEST_DB_URL, max: 10 }));
  await resetTestSchemaForTest();
  await runMigrations();
});

after(async () => {
  if (pgAvailable) {
    try { await resetTestSchemaForTest(); } catch { /* */ }
    await closePool();
  }
});

beforeEach(async () => {
  if (!pgAvailable) return;
  await query("TRUNCATE TABLE orders, credit_ledger, users RESTART IDENTITY CASCADE");
});

function skipIfNoDb(t: { skip: (reason: string) => void }): boolean {
  if (!pgAvailable) { t.skip("pg not available"); return true; }
  return false;
}

async function makeUser(email: string, credits = 0n): Promise<string> {
  const r = await query<{ id: string }>(
    "INSERT INTO users(email, password_hash, credits, email_verified, status) VALUES($1,'argon2$stub',$2, true, 'active') RETURNING id::text AS id",
    [email, credits.toString()],
  );
  return r.rows[0].id;
}

describe("plans", () => {
  test("listPlans 启用 4 档(0096 加量包 pack-50 在共享表里 enabled=FALSE,对 v3 隐藏)", async (t) => {
    if (skipIfNoDb(t)) return;
    const plans = await listPlans();
    // 0096 的 pack-50 enabled=FALSE（v3 现网隔离），故公开 listPlans 仍只 4 档。
    assert.equal(plans.length, 4, `expected 4 enabled plans (10/100/200/500), got ${plans.length}`);
    // sort_order DESC: plan-10 (100) → plan-100 (95) → plan-200 (90) → plan-500 (75)
    assert.deepEqual(
      plans.map((p) => p.code),
      ["plan-10", "plan-100", "plan-200", "plan-500"],
    );
    assert.equal(plans[0].amount_cents, 1000n);
    assert.equal(plans[0].credits, 1000n);
    // plan-100: ¥100 → 10500 积分(赠 5%)
    assert.equal(plans[1].amount_cents, 10000n);
    assert.equal(plans[1].credits, 10500n);
    // plan-200: ¥200 → 22000 积分(赠 10%)
    assert.equal(plans[2].amount_cents, 20000n);
    assert.equal(plans[2].credits, 22000n);
    // plan-500: ¥500 → 57500 积分(赠 15%)
    assert.equal(plans[3].amount_cents, 50000n);
    assert.equal(plans[3].credits, 57500n);
  });

  test("getPlanByCode 命中 / 不存在 / disabled 仍可读", async (t) => {
    if (skipIfNoDb(t)) return;
    const p = await getPlanByCode("plan-100");
    assert.ok(p);
    assert.equal(p.credits, 10500n);
    // plan-50 在 0022 之后 enabled=false,但 getPlanByCode 不过滤 enabled
    const old = await getPlanByCode("plan-50");
    assert.ok(old);
    assert.equal(old.enabled, false);
    assert.equal(await getPlanByCode("nonexistent"), null);
  });

  test("listPlans({ userId }) 已付费用户看不到 plan-10 首充档", async (t) => {
    if (skipIfNoDb(t)) return;
    const newbie = await makeUser("plans-newbie@example.com");
    const veteran = await makeUser("plans-veteran@example.com");

    // veteran 走完一次完整付款 → 进入"老用户"状态
    const { order } = await createPendingOrder({ userId: veteran, planCode: "plan-100" });
    await markOrderPaid({
      orderNo: order.order_no, providerOrder: "TX_VET", expectedProvider: order.provider, callbackPayload: { status: "OD" },
    });

    const newPlans = await listPlans({ userId: newbie });
    assert.ok(newPlans.find((p) => p.code === "plan-10"), "newbie should still see plan-10");

    const vetPlans = await listPlans({ userId: veteran });
    assert.equal(vetPlans.find((p) => p.code === "plan-10"), undefined,
      "veteran should NOT see plan-10");
    // 其它套餐仍然可见
    assert.ok(vetPlans.find((p) => p.code === "plan-100"));
    assert.ok(vetPlans.find((p) => p.code === "plan-200"));
    assert.ok(vetPlans.find((p) => p.code === "plan-500"));

    // 不传 userId(冷访客)→ 全量
    const anon = await listPlans();
    assert.ok(anon.find((p) => p.code === "plan-10"));
  });
});

describe("createPendingOrder", () => {
  test("INSERT pending + expires_at ≈ now + 15min + credits/amount 来自 plan", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("order-create@example.com");
    const fixedNow = new Date("2026-04-17T12:00:00Z");
    const { order, plan } = await createPendingOrder({
      userId: uid,
      planCode: "plan-100",
      nowFn: () => fixedNow,
    });
    assert.equal(order.status, "pending");
    assert.equal(order.amount_cents, 10000n);
    assert.equal(order.credits, 10500n);
    assert.equal(plan.code, "plan-100");
    // 15min default
    const diff = order.expires_at.getTime() - fixedNow.getTime();
    assert.equal(diff, 15 * 60 * 1000);
  });

  test("PLAN 未启用 → PlanNotFoundError", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("disabled-plan@example.com");
    // plan-50 在 0022 之后已 enabled=false,直接拿来当 disabled fixture
    await assert.rejects(
      createPendingOrder({ userId: uid, planCode: "plan-50" }),
      (err: unknown) => err instanceof PlanNotFoundError,
    );
  });

  test("plan-10 首充:新用户 OK", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("first-topup-newbie@example.com");
    const { order, plan } = await createPendingOrder({ userId: uid, planCode: "plan-10" });
    assert.equal(order.status, "pending");
    assert.equal(order.amount_cents, 1000n);
    assert.equal(plan.code, "plan-10");
  });

  test("plan-10 首充:已付费用户 → FirstTopupAlreadyUsedError", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("first-topup-veteran@example.com");
    // 先让用户成为"老用户":付一次 plan-100
    const { order } = await createPendingOrder({ userId: uid, planCode: "plan-100" });
    await markOrderPaid({
      orderNo: order.order_no, providerOrder: "TX_VET2", expectedProvider: order.provider, callbackPayload: { status: "OD" },
    });
    // 现在再买 plan-10 应该被拒
    await assert.rejects(
      createPendingOrder({ userId: uid, planCode: "plan-10" }),
      (err: unknown) => err instanceof FirstTopupAlreadyUsedError,
    );
  });

  test("plan-10 首充:仅 pending 订单不算老用户,仍可下首充单", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("first-topup-pending@example.com");
    // pending plan-100 不应触发首充限制(只看 paid)
    await createPendingOrder({ userId: uid, planCode: "plan-100" });
    // 仍可下 plan-10
    const { order } = await createPendingOrder({ userId: uid, planCode: "plan-10" });
    assert.equal(order.amount_cents, 1000n);
  });
});

describe("markOrderPaid", () => {
  test("首次回调:pending → paid + credit + ledger(topup) + users.credits 增加", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("pay-ok@example.com", 100n);
    const { order } = await createPendingOrder({ userId: uid, planCode: "plan-10" });
    const r = await markOrderPaid({
      orderNo: order.order_no,
      providerOrder: "WX_TX_1",
      expectedProvider: order.provider,
      callbackPayload: { status: "OD", total_fee: "10.00" },
    });
    assert.equal(r.newlyPaid, true);
    assert.equal(r.order.status, "paid");
    assert.ok(r.order.paid_at, "paid_at should be set");
    assert.equal(r.order.provider_order, "WX_TX_1");
    assert.ok(r.ledgerId);

    // users.credits += plan.credits(1000)
    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1", [uid],
    );
    assert.equal(u.rows[0].credits, "1100");

    // ledger 一行 delta=+1000 reason=topup ref=order:order_id
    const l = await query<{
      delta: string; reason: string; ref_type: string; ref_id: string;
    }>(
      "SELECT delta::text AS delta, reason, ref_type, ref_id FROM credit_ledger WHERE user_id=$1",
      [uid],
    );
    assert.equal(l.rows.length, 1);
    assert.equal(l.rows[0].delta, "1000");
    assert.equal(l.rows[0].reason, "topup");
    assert.equal(l.rows[0].ref_type, "order");
    assert.equal(l.rows[0].ref_id, r.order.id.toString());

    // orders.ledger_id 指向该 ledger
    const saved = await getOrderByNo(order.order_no);
    assert.equal(saved?.ledger_id, r.ledgerId);
    // callback_payload 留证
    const cb = await query<{ payload: Record<string, unknown> }>(
      "SELECT callback_payload AS payload FROM orders WHERE order_no=$1", [order.order_no],
    );
    assert.equal((cb.rows[0].payload as Record<string, unknown>).status, "OD");
  });

  test("幂等回调:再调一次不重复加积分,newlyPaid=false", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("pay-idempotent@example.com", 0n);
    const { order } = await createPendingOrder({ userId: uid, planCode: "plan-10" });
    const r1 = await markOrderPaid({
      orderNo: order.order_no, providerOrder: "TX_1", expectedProvider: order.provider, callbackPayload: { status: "OD" },
    });
    const r2 = await markOrderPaid({
      orderNo: order.order_no, providerOrder: "TX_1", expectedProvider: order.provider, callbackPayload: { status: "OD", dup: true },
    });
    assert.equal(r1.newlyPaid, true);
    assert.equal(r2.newlyPaid, false);
    assert.equal(r2.ledgerId, r1.ledgerId); // 返已存在的 ledger_id

    // users.credits 只增加一次
    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1", [uid],
    );
    assert.equal(u.rows[0].credits, "1000");
    const cnt = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM credit_ledger WHERE user_id=$1", [uid],
    );
    assert.equal(cnt.rows[0].cnt, "1");
  });

  test("expired 订单收到回调:InvalidOrderStateError,不扣不加", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("pay-expired@example.com", 0n);
    const { order } = await createPendingOrder({ userId: uid, planCode: "plan-10" });
    // 手动把订单推到 expired
    await query("UPDATE orders SET status='expired' WHERE id=$1", [order.id.toString()]);
    await assert.rejects(
      markOrderPaid({ orderNo: order.order_no, expectedProvider: order.provider, callbackPayload: { status: "OD" } }),
      (err: unknown) => err instanceof InvalidOrderStateError && (err as InvalidOrderStateError).currentStatus === "expired",
    );
    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1", [uid],
    );
    assert.equal(u.rows[0].credits, "0");
  });

  test("A1 易用性兼容:expires_at 已过但仍 pending(sweeper 未 tick)→ markOrderPaid 仍可成功", async (t) => {
    // 设计意图:不在 markOrderPaid 内对 expires_at 做硬防线。用户超时几秒扫码
    // 的真实路径常见,硬拒会让"扣了钱但订单未入账"广泛出现。过期清理由 sweeper
    // 负责;订单仍 pending 时 markOrderPaid 仍认账。
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("pay-stale-pending@example.com", 0n);
    const { order } = await createPendingOrder({ userId: uid, planCode: "plan-10" });
    // 模拟 sweeper 还没 tick 到的窗口:status 仍是 pending,但 expires_at 已经过去
    await query(
      "UPDATE orders SET expires_at = NOW() - INTERVAL '1 second' WHERE id=$1",
      [order.id.toString()],
    );
    const r = await markOrderPaid({
      orderNo: order.order_no,
      expectedProvider: order.provider,
      callbackPayload: { status: "OD" },
    });
    assert.equal(r.newlyPaid, true);
    // 用户拿到积分
    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1", [uid],
    );
    assert.equal(u.rows[0].credits, "1000");
  });

  test("并发同单 2 次:只加一次积分(行锁)", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("pay-race@example.com", 0n);
    const { order } = await createPendingOrder({ userId: uid, planCode: "plan-10" });
    const results = await Promise.all([
      markOrderPaid({ orderNo: order.order_no, expectedProvider: order.provider, callbackPayload: { i: 1 } }),
      markOrderPaid({ orderNo: order.order_no, expectedProvider: order.provider, callbackPayload: { i: 2 } }),
    ]);
    const firsts = results.filter((r) => r.newlyPaid);
    assert.equal(firsts.length, 1, "exactly 1 should be newlyPaid");
    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1", [uid],
    );
    assert.equal(u.rows[0].credits, "1000");
  });
});

describe("expirePendingOrders", () => {
  test("pending 且 expires_at<now → expired;已 paid 不动", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("exp-user@example.com");
    // 造一个立即过期的 pending
    const { order: expSoon } = await createPendingOrder({
      userId: uid, planCode: "plan-10",
      nowFn: () => new Date(Date.now() - 30 * 60 * 1000), // 30min 前的"现在",ttl 15min → expires_at 是 15min 前
    });
    // 另一个未来到期的 pending
    const { order: future } = await createPendingOrder({ userId: uid, planCode: "plan-10" });
    // 已 paid 的订单(造一个 pending 然后 markPaid)
    const { order: paid } = await createPendingOrder({ userId: uid, planCode: "plan-10" });
    await markOrderPaid({ orderNo: paid.order_no, expectedProvider: paid.provider, callbackPayload: { ok: 1 } });

    const affected = await expirePendingOrders();
    assert.ok(affected >= 1);

    const sexp = await getOrderByNo(expSoon.order_no);
    const sfut = await getOrderByNo(future.order_no);
    const spaid = await getOrderByNo(paid.order_no);
    assert.equal(sexp?.status, "expired");
    assert.equal(sfut?.status, "pending");
    assert.equal(spaid?.status, "paid");
  });
});

// P2b 资金原子性（docs/ARCH_P2B_FUND_ENTRY_GATES.md T1/T2）。故障用测试库里的临时触发器注入：
// 真 PG 在履约写完 users/credit_ledger 之后、orders→paid 那条 UPDATE 上报错，不改产品代码。
describe("P2b 订单履约原子性", () => {
  test("T1 orders→paid 写失败:余额、流水、订单状态整体回滚;去掉故障后重试正常入账一次", async (t) => {
    if (skipIfNoDb(t)) return;
    const uid = await makeUser("p2b-t1@example.com", 0n);
    const { order } = await createPendingOrder({ userId: uid, planCode: "plan-10" });
    await query(`CREATE FUNCTION p2b_fail_paid() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'p2b injected failure'; END $$`);
    try {
      await query(`CREATE TRIGGER p2b_fail_paid BEFORE UPDATE ON orders FOR EACH ROW
        WHEN (NEW.status = 'paid') EXECUTE FUNCTION p2b_fail_paid()`);
      await assert.rejects(
        markOrderPaid({ orderNo: order.order_no, expectedProvider: order.provider, callbackPayload: { status: "OD" } }),
        /p2b injected failure/,
      );
    } finally {
      await query("DROP TRIGGER IF EXISTS p2b_fail_paid ON orders");
      await query("DROP FUNCTION IF EXISTS p2b_fail_paid()");
    }
    const u = await query<{ credits: string }>("SELECT credits::text AS credits FROM users WHERE id=$1", [uid]);
    assert.equal(u.rows[0].credits, "0", "users.credits rolled back");
    const l = await query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM credit_ledger WHERE user_id=$1", [uid]);
    assert.equal(l.rows[0].cnt, "0", "ledger row rolled back");
    assert.equal((await getOrderByNo(order.order_no))?.status, "pending");

    const r = await markOrderPaid({ orderNo: order.order_no, expectedProvider: order.provider, callbackPayload: { status: "OD" } });
    assert.equal(r.newlyPaid, true);
    const u2 = await query<{ credits: string }>("SELECT credits::text AS credits FROM users WHERE id=$1", [uid]);
    assert.equal(u2.rows[0].credits, "1000");
    const l2 = await query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM credit_ledger WHERE user_id=$1", [uid]);
    assert.equal(l2.rows[0].cnt, "1");
  });

  test("T2 过期器与支付回调并发:要么 paid 且只入账一次,要么 expired 且分文未动", async (t) => {
    if (skipIfNoDb(t)) return;
    const seen = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const uid = await makeUser(`p2b-t2-${i}@example.com`, 0n);
      // expires_at 已过但仍 pending:过期器和回调都有资格动这张单
      const { order } = await createPendingOrder({
        userId: uid, planCode: "plan-10",
        nowFn: () => new Date(Date.now() - 30 * 60 * 1000),
      });
      const [paid, expirer] = await Promise.allSettled([
        markOrderPaid({ orderNo: order.order_no, expectedProvider: order.provider, callbackPayload: { i } }),
        expirePendingOrders(),
      ]);
      assert.equal(expirer.status, "fulfilled", String(expirer.status === "rejected" && expirer.reason));
      const status = (await getOrderByNo(order.order_no))?.status;
      const credits = (await query<{ credits: string }>(
        "SELECT credits::text AS credits FROM users WHERE id=$1", [uid])).rows[0].credits;
      const ledger = (await query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM credit_ledger WHERE user_id=$1", [uid])).rows[0].cnt;
      seen.add(String(status));
      if (status === "paid") {
        assert.equal(paid.status, "fulfilled");
        assert.equal(credits, "1000");
        assert.equal(ledger, "1");
      } else {
        assert.equal(status, "expired");
        assert.equal(paid.status, "rejected");
        assert.ok(paid.status === "rejected" && paid.reason instanceof InvalidOrderStateError);
        assert.equal(credits, "0");
        assert.equal(ledger, "0");
      }
    }
    t.diagnostic(`outcomes: ${[...seen].sort().join(",")}`);
  });
});
