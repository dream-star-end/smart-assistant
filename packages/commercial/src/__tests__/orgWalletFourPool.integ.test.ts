import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { getPool } from "../db/index.js";
import { query, tx } from "../db/queries.js";
import { createOrg } from "../org/orgs.js";
import { settleUsageAndLedger } from "../billing/proxyBilling.js";
import { applyTurnWaiver } from "../billing/refund.js";
import { reserveImageUsage, settleImageCharge } from "../billing/imageBilling.js";
import { InMemoryPreCheckRedis, preCheckExactCost, releasePreCheck } from "../billing/preCheck.js";
import { useDedicatedTestDatabase } from "./helpers/db.js";

const db = useDedicatedTestDatabase("oc_org_four_pool_test", { requireByDefault: true });

async function fixture(label: string) {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO users(email,password_hash,credits,status,email_verified,free_bootstrap_settled)
     VALUES ($1,'stub',40,'active',true,true) RETURNING id::text`, [label + "@pool.test"],
  );
  const uid = rows[0].id;
  const { id: orgId } = await tx(c => createOrg({
    name: "Pool " + label, ownerUserId: uid, createdBy: uid, maxMembers: 5,
  }, c));
  await query("UPDATE orgs SET credits=20 WHERE id=$1", [orgId]);
  await query(`INSERT INTO org_subscriptions(org_id,plan_code,seats,status,period_start,period_end,period_credits)
    VALUES ($1,'org-pro',5,'active',now()-interval '1 day',now()+interval '1 day',10)`, [orgId]);
  await query(`INSERT INTO user_subscriptions(user_id,plan_code,status,period_start,period_end,period_credits)
    VALUES ($1,'free','active',now()-interval '1 day',now()+interval '1 day',30)`, [uid]);

  async function balances() {
    const result = await query<{ pools: number[] }>(
      `SELECT ARRAY[os.period_credits,o.credits,us.period_credits,u.credits]::int[] AS pools
       FROM orgs o JOIN org_subscriptions os ON os.org_id=o.id
       JOIN org_memberships m ON m.org_id=o.id JOIN users u ON u.id=m.user_id
       JOIN user_subscriptions us ON us.user_id=u.id WHERE o.id=$1 AND u.id=$2`, [orgId, uid]);
    return result.rows[0].pools;
  }
  const userId = BigInt(uid);
  function settle(requestId: string, costCredits: bigint, turnKey?: string) {
    return settleUsageAndLedger(getPool(), {
      userId, requestId, costCredits, turnKey, accountId: null, model: "test-model",
      usage: { input_tokens: 100, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
      snapshotJson: "{}", sessionId: null, status: "success",
    });
  }
  async function ledger() {
    return (await query(`SELECT bucket, delta::int, balance_after::int AS balance, org_id::text
      FROM credit_ledger WHERE user_id=$1 ORDER BY id`, [uid])).rows;
  }
  return { userId, orgId, balances, settle, ledger };
}

describe("组织四池：实际结算、预占与冲正的资金守恒", () => {
  before(() => assert.ok(db.available, "PostgreSQL required"));
  test("逐次跨过每个桶的边界，后续桶不能提前动用", async () => {
    const f = await fixture("cascade");
    for (const [amount, expected] of [
      [7n, [3, 20, 30, 40]], [8n, [0, 15, 30, 40]],
      [24n, [0, 0, 21, 40]], [26n, [0, 0, 0, 35]],
    ] as const) {
      const result = await f.settle("cascade-" + amount, amount);
      assert.equal(result.debitedCredits, amount);
      assert.deepEqual(await f.balances(), expected);
    }
  });

  test("同请求并发仅扣一次；同一轮并发退款仅一张回执，按原归属逐桶冲正", async () => {
    const f = await fixture("replay");
    await query(`INSERT INTO users(email,password_hash,role,status)
      VALUES ('receipt@pool.test','stub','admin','active')`);
    const turnKey = "b3".repeat(32);
    const pair = await Promise.all([f.settle("same", 85n, turnKey), f.settle("same", 85n, turnKey)]);
    assert.equal(pair[0].usageId, pair[1].usageId);
    assert.deepEqual(pair.map(r => r.debitedCredits).sort(), [85n, null]);
    assert.deepEqual(await f.balances(), [0, 0, 0, 15]);
    const reverse = () => applyTurnWaiver(getPool(), { userId: f.userId, turnKey, reason: "idle_timeout" });
    const [a, b] = await Promise.all([reverse(), reverse()]);
    assert.notEqual(a.newlyApplied, b.newlyApplied);
    assert.equal(a.refundedCredits, 85n);
    assert.ok(a.inboxMessageId);
    assert.equal(a.inboxMessageId, b.inboxMessageId);
    assert.deepEqual(await f.balances(), [10, 20, 30, 40]);
    const org_id = f.orgId;
    assert.deepEqual(await f.ledger(), [
      { bucket: "org_period", delta: -10, balance: 0, org_id },
      { bucket: "org_wallet", delta: -20, balance: 0, org_id },
      { bucket: "period", delta: -30, balance: 0, org_id: null },
      { bucket: "wallet", delta: -25, balance: 15, org_id: null },
      { bucket: "org_period", delta: 10, balance: 10, org_id },
      { bucket: "org_wallet", delta: 20, balance: 20, org_id },
      { bucket: "period", delta: 30, balance: 30, org_id: null },
      { bucket: "wallet", delta: 25, balance: 40, org_id: null },
    ]);
  });

  test("不同聊天请求并发争用 100 分，只能实扣 75 + 25", async () => {
    const f = await fixture("race");
    const pair = await Promise.all([f.settle("race-a", 75n), f.settle("race-b", 75n)]);
    assert.deepEqual(pair.map(r => r.debitedCredits).sort(), [25n, 75n]);
    assert.equal(pair.find(r => r.clamped)?.debitedCredits, 25n);
    assert.deepEqual(await f.balances(), [0, 0, 0, 0]);
    assert.equal((await f.ledger()).reduce((sum, row) => sum + row.delta, 0), -100);
  });

  test("固定价预占覆盖全部四池，释放一次后可重新预占", async () => {
    const f = await fixture("release");
    const redis = new InMemoryPreCheckRedis();
    const hold = (requestId: string) => preCheckExactCost(redis, { userId: f.userId, requestId, maxCost: 100n });
    const first = await hold("first");
    await assert.rejects(hold("second"), { code: "ERR_INSUFFICIENT_CREDITS" });
    assert.equal(await releasePreCheck(redis, first.reservation), true);
    assert.equal(await releasePreCheck(redis, first.reservation), false);
    assert.equal((await hold("second")).maxCost, 100n);
    assert.deepEqual(await f.balances(), [10, 20, 30, 40]);
    assert.deepEqual(await f.ledger(), []);
  });

  test("固定价图片结算差 1 分：部分扣款、流水和成功状态全部回滚", async () => {
    const f = await fixture("rollback");
    const input = { userId: f.userId, requestId: "image-pair", operation: "native_image" as const,
      containerId: null, imageCount: 2 };
    await reserveImageUsage(getPool(), input);
    await f.settle("other", 1n);
    const beforeDebit = await f.ledger();
    await assert.rejects(settleImageCharge(getPool(), { ...input, responseBody: Buffer.from("{}") }),
      { code: "ERR_INSUFFICIENT_CREDITS", balance: 99n, required: 100n });
    assert.deepEqual(await f.balances(), [9, 20, 30, 40]);
    assert.deepEqual(await f.ledger(), beforeDebit);
    assert.deepEqual((await query(`SELECT status,ledger_id,response_body FROM image_generation_usage_records
      WHERE user_id=$1 AND request_id=$2`, [String(f.userId), input.requestId])).rows,
      [{ status: "reserved", ledger_id: null, response_body: null }]);
  });
});
