import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { before, describe, test } from "node:test";
import { getPool } from "../db/index.js";
import { query } from "../db/queries.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";
import { handleSitePayHupijiaoCallback } from "../http/sitePayRoutes.js";
import { DevMockSiteProvider, HupijiaoSiteProvider } from "../site-pay/providers.js";
import { createPgSitePayRepo } from "../site-pay/repo.js";
import { createSitePayService } from "../site-pay/service.js";
import { startSitePaySweeper } from "../site-pay/sweeper.js";
import { useDedicatedTestDatabase } from "./helpers/db.js";

const db = useDedicatedTestDatabase("oc_site_pay_callbacks_test", { requireByDefault: true });
const appSecret = randomBytes(32).toString("hex");
const appId = "test-merchant";
const created = new Date("2030-02-01T23:50:00Z");
const deadline = new Date("2030-02-02T00:05:00Z");
const success = { status: 200, body: "success" };

async function merchant(slug: string) {
  const user = await query<{ id: string }>(
    "INSERT INTO users(email,password_hash,status) VALUES ($1,'stub','active') RETURNING id::text",
    [slug + "@merchant.test"]);
  const ownerUserId = Number(user.rows[0].id);
  const edgeContentSha256 = "ab".repeat(32);
  const site = await query<{ id: string }>(
    "INSERT INTO user_sites(slug,user_id,edge_revision,content_sha256) VALUES ($1,$2,1,$3) RETURNING id",
    [slug, ownerUserId, edgeContentSha256]);
  const siteId = site.rows[0].id;
  await query(`INSERT INTO site_payment_configs(site_id,slug,owner_user_id,payment_status,last_patrol_at)
    VALUES ($1,$2,$3,'approved',$4)`, [siteId, slug, ownerUserId, created]);
  const repo = createPgSitePayRepo({ pool: getPool() });
  let now = created;
  const service = createSitePayService({
    repo, publicBaseUrl: "https://pay.invalid", sitesBaseDomain: "sites.test", now: () => now,
    providers: {
      hupijiao: new HupijiaoSiteProvider({ appId, appSecret, notifyUrl: "https://pay.invalid/callback" }),
      dev_mock: new DevMockSiteProvider(),
    },
  });

  function order(orderNo: string, provider: "hupijiao" | "dev_mock" = "hupijiao", expiresAt = deadline) {
    return repo.reserveDailyUsageAndCreateOrderTx({
      orderNo, siteId, slug, ownerUserId, edgeRevision: 1, edgeContentSha256, provider,
      sku: "plan", title: "Subscription", amountCents: 1234n, buyerUserId: null, buyerSub: null,
      buyerIp: null, metadata: {}, returnUrl: null, expiresAt, now: created,
    });
  }

  // 独立构造渠道签名向量，不复用被测的排序/签名函数。可在签名后篡改原文。
  async function notify(orderNo: string, signed: Record<string, string> = {}, tamper: Record<string, string> = {}) {
    const fields: Record<string, string> = { appid: appId, trade_order_id: orderNo, total_fee: "12.34",
      status: "OD", transaction_id: "tx-" + orderNo, ...signed };
    const canonical = Object.keys(fields).sort().map(k => k + "=" + fields[k]).join("&");
    const hash = createHash("md5").update(canonical + appSecret).digest("hex");
    const body = new URLSearchParams({ ...fields, hash, ...tamper }).toString();
    const req = Readable.from([Buffer.from(body)]) as IncomingMessage;
    req.headers = { "content-type": "application/x-www-form-urlencoded" };
    let response = "";
    const res = { setHeader() {}, end(chunk: string) { response = chunk; } } as unknown as ServerResponse;
    await handleSitePayHupijiaoCallback(req, res, { clientIp: "127.0.0.1" } as RequestContext,
      { sitePayService: service } as CommercialHttpDeps);
    return { status: res.statusCode, body: response };
  }

  async function reserved() {
    return (await query(`SELECT biz_day::text, reserved_cents::int FROM site_pay_daily_usage
      WHERE site_id=$1 ORDER BY biz_day`, [siteId])).rows;
  }
  async function earnings() {
    return (await query(`SELECT l.ref_id, l.kind, l.delta_frozen_cents::int AS delta,
      a.frozen_cents::int AS frozen, a.available_cents::int AS available
      FROM creator_earning_ledger l JOIN site_creator_accounts a ON a.user_id=l.user_id
      WHERE l.site_id=$1 AND a.user_id=$2 ORDER BY l.id`, [siteId, ownerUserId])).rows;
  }
  return { order, notify, repo, service, reserved, earnings, setTime: (time: Date) => { now = time; } };
}

describe("站点收款：真实验签到账本与跨日关单", () => {
  before(() => assert.ok(db.available, "PostgreSQL required"));

  test("签后改流水、错商户、已签金额差一分均拒绝，原单仍能正常支付", async () => {
    const m = await merchant("invalid-notice");
    const no = "PAY_NEGATIVE";
    await m.order(no);
    assert.deepEqual(await m.notify(no, {}, { transaction_id: "tampered" }),
      { status: 400, body: "fail:SIGNATURE_INVALID" });
    assert.deepEqual(await m.notify(no, { appid: "wrong-merchant" }),
      { status: 400, body: "fail:APPID_MISMATCH" });
    assert.deepEqual(await m.notify(no, { total_fee: "12.33" }),
      { status: 400, body: "fail:SITE_PAY_AMOUNT_MISMATCH" });
    const pending = await m.repo.getOrderByNo(no);
    assert.equal(pending?.status, "pending");
    assert.equal(pending.providerOrder, null);
    assert.deepEqual(await m.earnings(), []);
    assert.deepEqual(await m.notify(no), success);
    assert.equal((await m.repo.getOrderByNo(no))?.status, "paid");
  });

  test("并发重放和事后重试只冻结一次；已绑定的渠道流水不可覆盖或跨单复用", async () => {
    const m = await merchant("repeat-notice");
    const no = "PAY_REPLAY";
    await m.order(no);
    assert.deepEqual(await Promise.all([m.notify(no), m.notify(no)]), [success, success]);
    assert.deepEqual(await m.notify(no), success);
    assert.deepEqual(await m.notify(no, { transaction_id: "another" }),
      { status: 400, body: "fail:SITE_PAY_PROVIDER_ORDER_CONFLICT" });
    const paid = await m.repo.getOrderByNo(no);
    assert.equal(paid?.status, "paid");
    assert.equal(paid.earningStatus, "frozen");
    assert.equal(paid.providerOrder, "tx-" + no);
    assert.deepEqual(await m.reserved(), [{ biz_day: "2030-02-01", reserved_cents: 1234 }]);
    await m.order("PAY_OTHER", "hupijiao", new Date("2030-02-02T01:00:00Z"));
    assert.deepEqual(await m.notify("PAY_OTHER", { transaction_id: "tx-" + no }),
      { status: 400, body: "fail:SITE_PAY_PROVIDER_ORDER_DUPLICATE" });
    assert.equal((await m.repo.getOrderByNo("PAY_OTHER"))?.status, "pending");
    assert.deepEqual(await m.earnings(), [
      { ref_id: no, kind: "order_paid_freeze", delta: 1234, frozen: 1234, available: 0 },
    ]);
  });

  test("到期边界只清待支付单；确认关单释放原日额度，无关单能力保留敞口，重复扫描不多退", async t => {
    const m = await merchant("expiry-boundary");
    await m.order("PAY_CLOSED", "dev_mock");
    await m.order("PAY_LOCAL");
    await m.order("PAY_FUTURE", "dev_mock", new Date(deadline.getTime() + 1));
    await m.order("PAY_SETTLED");
    assert.deepEqual(await m.notify("PAY_SETTLED"), success);
    const sweep = startSitePaySweeper(m.service, { runOnStart: false, onError: err => { throw err; } });
    t.after(() => sweep.stop());
    m.setTime(new Date(deadline.getTime() - 1));
    assert.equal((await sweep.runNow()).expiredOrders, 0);
    assert.deepEqual(await m.reserved(), [{ biz_day: "2030-02-01", reserved_cents: 4936 }]);
    m.setTime(deadline);
    assert.equal((await sweep.runNow()).expiredOrders, 2);
    assert.equal((await sweep.runNow()).expiredOrders, 0);
    for (const [no, status] of [["PAY_CLOSED", "expired"], ["PAY_LOCAL", "expired"],
      ["PAY_FUTURE", "pending"], ["PAY_SETTLED", "paid"]]) {
      assert.equal((await m.repo.getOrderByNo(no))?.status, status, no);
    }
    assert.deepEqual(await m.reserved(), [{ biz_day: "2030-02-01", reserved_cents: 3702 }]);
    assert.deepEqual(await m.earnings(), [
      { ref_id: "PAY_SETTLED", kind: "order_paid_freeze", delta: 1234, frozen: 1234, available: 0 },
    ]);
  });
});
