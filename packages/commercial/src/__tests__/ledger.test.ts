/**
 * T-22 — ledger 单元测试(不碰 DB,只测入参校验 / Error 结构)。
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  adminAdjust,
  InsufficientCreditsError,
  LEDGER_REASONS,
  LEDGER_BUCKETS,
} from "../billing/ledger.js";
import { LEDGER_REASONS as ADMIN_LEDGER_REASONS } from "../admin/ledger.js";
import { LEDGER_BUCKETS as CONTRACT_BUCKETS } from "../types/ledgerReasons.js";

test("admin and billing retain one shared SQL enum contract", () => {
  assert.strictEqual(ADMIN_LEDGER_REASONS, LEDGER_REASONS);
  assert.strictEqual(LEDGER_BUCKETS, CONTRACT_BUCKETS);
  assert.deepEqual([...LEDGER_BUCKETS], ["wallet", "period", "org_wallet", "org_period"]);
});

describe("InsufficientCreditsError", () => {
  test("code is ERR_INSUFFICIENT_CREDITS, shortfall = required - balance", () => {
    const e = new InsufficientCreditsError(40n, 100n);
    assert.equal(e.code, "ERR_INSUFFICIENT_CREDITS");
    assert.equal(e.balance, 40n);
    assert.equal(e.required, 100n);
    assert.equal(e.shortfall, 60n);
    assert.ok(e instanceof Error);
  });

  test("message includes balance and required values", () => {
    const e = new InsufficientCreditsError(10n, 25n);
    assert.match(e.message, /balance=10/);
    assert.match(e.message, /required=25/);
  });
});

describe("LEDGER_REASONS (schema sync check)", () => {
  test("expected reasons present", () => {
    for (const r of [
      "topup",
      "chat",
      "agent_chat",
      "agent_subscription",
      "refund",
      "admin_adjust",
      "promotion",
      "minimax_media",
      // 0096 双钱包订阅
      "subscription",
      "subscription_expire",
      "pack",
      // 0131 codex 原生生图按张计费
      "image_generation",
      // 0319 Muse 图片/视频按次计费(OCV5-574)
      "muse_media",
      // 0324 Media Studio 计费
      "media_studio",
      // 20261209141000 站点支付创作者收益单向转入算力钱包(OCV5-1172)
      "site_earnings_transfer",
      // 20261211125513 Google Flow 图片/视频按成功扣费(OCV5-1206)
      "flow_media",
    ]) {
      assert.ok(LEDGER_REASONS.includes(r as (typeof LEDGER_REASONS)[number]));
    }
    // 与 SQL credit_ledger_reason_check 完整 16 项严格一致，且 admin/ledger.ts 共用同一常量。
    assert.equal(LEDGER_REASONS.length, 16);
    assert.deepEqual([...ADMIN_LEDGER_REASONS], [...LEDGER_REASONS]);
  });
});

// 旧 debit/credit/getBalance 已删除(生产扣费收口 billing/spend.ts spendTwoBucket),
// 对应入参校验用例随之移除;user_id 归一化校验由 adminAdjust 路径继续覆盖。
describe("adminAdjust input validation", () => {
  test("delta = 0 → TypeError", async () => {
    await assert.rejects(
      () => adminAdjust(1, 0n, "reason", 2),
      /delta must be != 0/,
    );
  });

  test("memo 空 / 仅空白 → TypeError", async () => {
    await assert.rejects(() => adminAdjust(1, 10n, "", 2), /memo is required/);
    await assert.rejects(() => adminAdjust(1, 10n, "   ", 2), /memo is required/);
  });

  test("user_id number 非正整数 → TypeError", async () => {
    await assert.rejects(() => adminAdjust(0, 10n, "memo", 2), TypeError);
    await assert.rejects(() => adminAdjust(-1, 10n, "memo", 2), TypeError);
    await assert.rejects(() => adminAdjust(1.5, 10n, "memo", 2), TypeError);
  });

  test("user_id string 非十进制 → TypeError", async () => {
    await assert.rejects(() => adminAdjust("abc", 10n, "memo", 2), /decimal digits/);
    await assert.rejects(() => adminAdjust("12x", 10n, "memo", 2), TypeError);
  });
});
