/**
 * A1 unit:pendingOrdersExpirer 调度行为(不依赖 PG)。
 *
 * 通过注入 expireFn 验证:
 *   - runOnStart 默认 true(boot 立即跑)
 *   - intervalMs 触发 tick
 *   - stop 后 tick 不再调
 *   - expire 抛错被 onError 接住,不冒泡
 *   - intervalMs < 1000 钳到下限
 *   - runNow 同步暴露
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { startPendingOrdersExpirer } from "../payment/pendingOrdersExpirer.js";

describe("pendingOrdersExpirer", () => {
  test("runOnStart 默认 true,boot 立即跑一次", (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let n = 0;
    const h = startPendingOrdersExpirer({
      intervalMs: 60_000,
      expireFn: async () => ++n,
    });
    assert.equal(n, 1);
    t.mock.timers.tick(59_999);
    assert.equal(n, 1);
    h.stop();
  });

  test("runOnStart=false 时 boot 不跑,到配置的间隔才周期性触发", (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let n = 0;
    const h = startPendingOrdersExpirer({
      intervalMs: 2_500,
      runOnStart: false,
      expireFn: async () => ++n,
    });
    t.mock.timers.tick(2_499);
    assert.equal(n, 0);
    t.mock.timers.tick(1);
    assert.equal(n, 1);
    t.mock.timers.tick(2_500);
    assert.equal(n, 2);
    h.stop();
  });

  test("stop 后不再 tick", (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let n = 0;
    const h = startPendingOrdersExpirer({
      intervalMs: 1000,
      runOnStart: false,
      expireFn: async () => ++n,
    });
    t.mock.timers.tick(1000);
    assert.equal(n, 1);
    h.stop();
    t.mock.timers.tick(3000);
    assert.equal(n, 1);
  });

  test("expire 抛错走 onError,下一轮照常调度", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const errs: unknown[] = [];
    const failure = new Error("boom");
    let calls = 0;
    const h = startPendingOrdersExpirer({
      intervalMs: 60_000,
      runOnStart: true,
      expireFn: async () => {
        if (++calls === 1) throw failure;
        return 0;
      },
      onError: (e) => errs.push(e),
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(errs, [failure]);
    t.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 2);
    assert.deepEqual(errs, [failure]);
    h.stop();
  });

  test("intervalMs < 1000 → 取下限 1000", (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let n = 0;
    const h = startPendingOrdersExpirer({
      intervalMs: 1,
      runOnStart: false,
      expireFn: async () => ++n,
    });
    t.mock.timers.tick(999);
    assert.equal(n, 0);
    t.mock.timers.tick(1);
    assert.equal(n, 1);
    h.stop();
  });

  test("runNow 同步暴露,可被测试主动驱动", async () => {
    let n = 0;
    const h = startPendingOrdersExpirer({
      intervalMs: 60_000,
      runOnStart: false,
      expireFn: async () => {
        n++;
        return 7;
      },
    });
    const affected = await h.runNow();
    assert.equal(affected, 7);
    assert.equal(n, 1);
    h.stop();
  });
});
