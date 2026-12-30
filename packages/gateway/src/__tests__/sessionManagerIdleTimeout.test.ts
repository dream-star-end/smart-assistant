/**
 * Per-turn idle watchdog 阈值选择策略测试。
 *
 * 锁住 `pickIdleTimeoutMs` 的真值表 —— 防止以后有人把"compacting → 15min"
 * 这个 OR 分支无意识地"清理"掉,从而再次让 auto-compact 期间被 5min 看门狗
 * 误杀(参见 sessionManager.ts 顶部 IDLE_TIMEOUT_*_MS 注释里的 2026-05-25
 * 触发记录)。
 *
 * 这里**只测纯函数**,不引 fakeTimer,不构造真 runner,不模拟 reject 行为。
 * watchdog 生命周期由 `submit()` 的 setInterval 拥有,与阈值选择策略解耦。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/sessionManagerIdleTimeout.test.ts
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  BOX_ACTIVE_TURN_IDLE_MS,
  BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS,
  IDLE_TIMEOUT_DEFAULT_MS,
  IDLE_TIMEOUT_TOOL_MS,
  applyTurnIdleTimeoutTick,
  pickIdleTimeoutMs,
  pickTurnSilentBackstopMs,
  shouldFireTurnIdleTimeout,
  shouldTripIdleWatchdog,
} from "../sessionManager.js";
import { ENGINE_IDLE_TIMEOUT_MS } from "../engine/engineIdleTimeouts.js";

describe("pickIdleTimeoutMs", () => {
  test("box-gpt-6-astra-pro keeps both silence clocks past 6h (6h 15m)", () => {
    const pro = "box-gpt-6-astra-pro";
    assert.equal(BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS, 6 * 60 * 60_000 + 15 * 60_000);
    assert.equal(pickIdleTimeoutMs(null, 0, "cursor", pro), BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS);
    assert.equal(pickIdleTimeoutMs(null, 0, "ccb", pro), BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS);
    assert.equal(pickTurnSilentBackstopMs("cursor", pro), BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS);
    assert.equal(pickTurnSilentBackstopMs("ccb", pro), BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS);
    for (const elapsed of [30 * 60_000 + 1, 2 * 60 * 60_000, 6 * 60 * 60_000]) {
      assert.equal(
        shouldTripIdleWatchdog({
          waitingForUserInput: false,
          idleMs: elapsed,
          thresholdMs: pickIdleTimeoutMs(null, 0, "cursor", pro),
        }),
        false,
      );
    }
    assert.equal(
      shouldTripIdleWatchdog({
        waitingForUserInput: false,
        idleMs: BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS + 1,
        thresholdMs: pickIdleTimeoutMs(null, 0, "cursor", pro),
      }),
      true,
    );
  });
  test("only authenticated Box CCB turn keeps both silence clocks past 4h", () => {
    const box = "box-api-claude-opus-5-5";
    assert.equal(BOX_ACTIVE_TURN_IDLE_MS, 4 * 60 * 60_000 + 5 * 60_000);
    assert.equal(pickIdleTimeoutMs(null, 0, "ccb", box), BOX_ACTIVE_TURN_IDLE_MS);
    assert.equal(pickIdleTimeoutMs("compacting", 1, "ccb", box), BOX_ACTIVE_TURN_IDLE_MS);
    assert.equal(pickTurnSilentBackstopMs("ccb", box), BOX_ACTIVE_TURN_IDLE_MS);
    for (const elapsed of [15 * 60_000 + 1, 30 * 60_000 + 1, 4 * 60 * 60_000]) {
      assert.equal(shouldTripIdleWatchdog({ waitingForUserInput: false,
        idleMs: elapsed, thresholdMs: pickIdleTimeoutMs(null, 0, "ccb", box) }), false);
    }
    assert.equal(shouldTripIdleWatchdog({ waitingForUserInput: false,
      idleMs: BOX_ACTIVE_TURN_IDLE_MS + 1,
      thresholdMs: pickIdleTimeoutMs(null, 0, "ccb", box) }), true);
    assert.equal(pickIdleTimeoutMs(null, 0, "ccb", "claude-opus-5-5"),
      15 * 60_000);
    assert.equal(pickIdleTimeoutMs(null, 0, "codex", box), 15 * 60_000);
    assert.equal(pickTurnSilentBackstopMs("codex", box), 60 * 60_000);
    assert.equal(pickTurnSilentBackstopMs("ccb", "claude-opus-5-5"), 60 * 60_000);
  });
  test("没有 pending tool 且非 compacting → DEFAULT 档(5min)", () => {
    assert.equal(pickIdleTimeoutMs(null, 0), IDLE_TIMEOUT_DEFAULT_MS);
    assert.equal(pickIdleTimeoutMs(undefined, 0), IDLE_TIMEOUT_DEFAULT_MS);
  });

  test("pending tool > 0 → TOOL 档(30min)", () => {
    assert.equal(pickIdleTimeoutMs(null, 1), IDLE_TIMEOUT_TOOL_MS);
    assert.equal(pickIdleTimeoutMs(null, 5), IDLE_TIMEOUT_TOOL_MS);
    assert.equal(pickIdleTimeoutMs(undefined, 1), IDLE_TIMEOUT_TOOL_MS);
  });

  test("compacting 且无 pending tool → 15min(本次修复核心 case)", () => {
    assert.equal(pickIdleTimeoutMs("compacting", 0), 15 * 60_000);
  });

  test("compacting 且有 pending tool → TOOL 档(两条件都命中)", () => {
    assert.equal(pickIdleTimeoutMs("compacting", 2), IDLE_TIMEOUT_TOOL_MS);
  });

  test("已解析的 CCB/Codex engine 高推理静默 → 15min", () => {
    // M1a:第三参从 providerTag('codex-native')泛化为 engine id('codex')。
    assert.equal(pickIdleTimeoutMs(null, 0, "codex"), 15 * 60_000);
    assert.equal(pickIdleTimeoutMs(undefined, 0, "codex"), 15 * 60_000);
    // 旧 provider 语义 tag 不再命中 codex 档(engine tag 是唯一入口)。
    assert.equal(pickIdleTimeoutMs(null, 0, "codex-native"), IDLE_TIMEOUT_DEFAULT_MS);
    // 真实科研/编码 turn 已证明 CCB 一次模型请求可合法静默超过 5min。
    assert.equal(pickIdleTimeoutMs(null, 0, "ccb"), 15 * 60_000);
  });

  test("ODF-18: ENGINE_IDLE_TIMEOUT_MS 显式覆盖全部 7 个标准引擎，且不命中原型链键", () => {
    const engines = ["ccb", "codex", "grok", "cursor", "zcode", "antigravity", "pi"] as const;
    for (const engine of engines) {
      assert.equal(ENGINE_IDLE_TIMEOUT_MS[engine], 15 * 60_000);
      assert.equal(pickIdleTimeoutMs(null, 1, engine), 30 * 60_000);
      assert.equal(pickTurnSilentBackstopMs(engine), 60 * 60_000);
      assert.equal(pickIdleTimeoutMs(null, 0, engine), 15 * 60_000);
    }
    assert.equal(pickIdleTimeoutMs(null, 0, "toString"), IDLE_TIMEOUT_DEFAULT_MS);
  });

  test("两档常量值正确(防止有人随手调小 DEFAULT)", () => {
    assert.equal(IDLE_TIMEOUT_TOOL_MS, 30 * 60_000);
    assert.equal(IDLE_TIMEOUT_DEFAULT_MS, 5 * 60_000);
  });

  test("明确等待用户时跳过 idle，但同一阈值在普通执行态仍触发", () => {
    assert.equal(shouldTripIdleWatchdog({
      waitingForUserInput: true,
      idleMs: IDLE_TIMEOUT_TOOL_MS + 1,
      thresholdMs: IDLE_TIMEOUT_TOOL_MS,
    }), false);
    assert.equal(shouldTripIdleWatchdog({
      waitingForUserInput: false,
      idleMs: IDLE_TIMEOUT_TOOL_MS + 1,
      thresholdMs: IDLE_TIMEOUT_TOOL_MS,
    }), true);
  });
});

describe("shouldFireTurnIdleTimeout / applyTurnIdleTimeoutTick", () => {
  test("等待用户回答期间不触发 60min 硬背书，并重新武装定时器", () => {
    assert.equal(shouldFireTurnIdleTimeout({
      waitingForUserInput: true,
      finalized: false,
    }), false);
    let refreshed = 0;
    const fire = applyTurnIdleTimeoutTick({
      waitingForUserInput: true,
      finalized: false,
      refresh: () => {
        refreshed += 1;
      },
    });
    assert.equal(fire, false);
    assert.equal(refreshed, 1);
    // Waiting can span many 60min windows; each tick re-arms.
    const fireAgain = applyTurnIdleTimeoutTick({
      waitingForUserInput: true,
      finalized: false,
      refresh: () => {
        refreshed += 1;
      },
    });
    assert.equal(fireAgain, false);
    assert.equal(refreshed, 2);
  });

  test("非等待且未 finalized → 触发 interrupt/免单，不 refresh", () => {
    assert.equal(shouldFireTurnIdleTimeout({
      waitingForUserInput: false,
      finalized: false,
    }), true);
    let refreshed = 0;
    const fire = applyTurnIdleTimeoutTick({
      waitingForUserInput: false,
      finalized: false,
      refresh: () => {
        refreshed += 1;
      },
    });
    assert.equal(fire, true);
    assert.equal(refreshed, 0);
  });

  test("finalized 不触发、不 refresh（含同时仍标 waiting）", () => {
    assert.equal(shouldFireTurnIdleTimeout({
      waitingForUserInput: false,
      finalized: true,
    }), false);
    assert.equal(shouldFireTurnIdleTimeout({
      waitingForUserInput: true,
      finalized: true,
    }), false);
    let refreshed = 0;
    const refresh = () => {
      refreshed += 1;
    };
    assert.equal(applyTurnIdleTimeoutTick({
      waitingForUserInput: false,
      finalized: true,
      refresh,
    }), false);
    assert.equal(applyTurnIdleTimeoutTick({
      waitingForUserInput: true,
      finalized: true,
      refresh,
    }), false);
    assert.equal(refreshed, 0);
  });
});
