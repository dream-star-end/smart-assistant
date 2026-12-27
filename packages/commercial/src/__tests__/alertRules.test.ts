/**
 * T-63 — alertRules.ts PolledRule.evaluate() 纯单元测试。
 *
 * evaluate() 只读 snapshot 不摸 DB/HTTP,非常适合用 fixture snapshot 覆盖
 * firing/resolved/边界阈值。
 *
 * 不覆盖的东西:
 *   - collectRuleSnapshot() 的完整真 DB 路径 → 走 integ test(暂未写,见 backlog)
 *   - runRulesOnce() 带 transitionRuleState / enqueueAlert 副作用 → integ
 *
 * 这里锁住"相同输入永远给相同 outcome"的行为 —— 改阈值 / 改规则 / 加新规则时,
 * 相关测试必须同步更新,防止静默回归。
 */

import { readStalledHolds } from "../admin/application/alerts.js";
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import {
  collectRuleSnapshot,
  ruleAccountPoolNotConfigured,
  ruleAccountPoolAllDown,
  ruleAccountPoolLowCapacity,
  evaluateServicePool,
  runServicePoolRules,
  servicePoolRuleId,
  type RunRulesResult,
  ruleSignupSpike,
  ruleRateLimitSpike,
  ruleLoginFailureSpike,
  defaultPolledRules,
  ruleBoxHoldStuck,
  type RuleSnapshot,
} from "../admin/alertRules.js";
import { EVENTS } from "../admin/alertEvents.js";
import { resetPool, setPoolOverride } from "../db/index.js";

afterEach(async () => {
  await resetPool();
});

/** 构造一个"全绿"的基准 snapshot,测试只覆盖感兴趣字段 */
function baseSnapshot(overrides: Partial<RuleSnapshot> = {}): RuleSnapshot {
  return {
    accountHealth: [
      { account_id: "1", health_score: 100, status: "active" },
      { account_id: "2", health_score: 80, status: "active" },
    ],
    signupCountLastWindowMin: 0,
    signupWindowMin: 10,
    rateLimitBlockedLastWindowMin: 0,
    rateLimitWindowMin: 10,
    loginFailureBlockedLastWindowMin: 0,
    loginFailureWindowMin: 10,
    silentNewUserCount24h: 0,
    ...overrides,
  };
}

test("collectRuleSnapshot 只统计 v5 账号池", async () => {
  const pool = {
    async query(sql: string) {
      if (sql.includes("FROM request_finalize_journal")) {
        return { rows: [
          { request_id: "test-12", account_id: null, box_state: "starting", age_min: 52, absent: true },
        ] };
      }
      if (sql.includes("FROM claude_accounts")) {
        assert.match(sql, /WHERE runtime_channel = 'v5'/);
        return {
          rows: [{ id: "57", health_score: 100, status: "active" }],
        };
      }
      if (sql.includes("FROM system_settings")) return { rows: [] };
      return { rows: [{ n: "0" }] };
    },
    async end() {},
  } as unknown as Pool;
  setPoolOverride(pool);

  const snapshot = await collectRuleSnapshot(readStalledHolds);
  assert.deepEqual(snapshot.boxHoldStuck, [
    { requestId: "test-12", accountId: "?", boxState: "starting", ageMin: 52, absent: true },
  ]);
  const unavailable = await collectRuleSnapshot(async () => { throw new Error("fixture read failed"); });
  assert.equal(unavailable.boxHoldStuck, undefined);
  assert.throws(() => ruleBoxHoldStuck.evaluate(unavailable), /box hold snapshot unavailable/);

  assert.deepEqual(snapshot.accountHealth, [
    { account_id: "57", health_score: 100, status: "active" },
  ]);
  assert.equal(ruleAccountPoolLowCapacity.evaluate(snapshot).firing, false);
});

describe("ruleAccountPoolNotConfigured", () => {
  test("firing 当账号池为空", () => {
    const s = baseSnapshot({ accountHealth: [] });
    const o = ruleAccountPoolNotConfigured.evaluate(s);
    assert.equal(o.firing, true);
    if (o.firing) {
      assert.ok(o.title.includes("CRITICAL"));
      assert.equal(o.dedupe_key, `${EVENTS.ACCOUNT_POOL_NOT_CONFIGURED}:global`);
      assert.equal(o.payload.accounts_count, 0);
    }
  });

  test("resolved 当有账号", () => {
    const o = ruleAccountPoolNotConfigured.evaluate(baseSnapshot());
    assert.equal(o.firing, false);
  });
});

describe("ruleAccountPoolAllDown", () => {
  test("不 firing 当账号池为空 (让 not_configured 负责)", () => {
    const o = ruleAccountPoolAllDown.evaluate(baseSnapshot({ accountHealth: [] }));
    assert.equal(o.firing, false);
  });

  test("firing 当所有账号 health_score=0", () => {
    const s = baseSnapshot({
      accountHealth: [
        { account_id: "1", health_score: 0, status: "active" },
        { account_id: "2", health_score: 0, status: "active" },
      ],
    });
    const o = ruleAccountPoolAllDown.evaluate(s);
    assert.equal(o.firing, true);
    if (o.firing) {
      assert.equal(o.payload.healthy, 0);
      assert.equal(o.payload.total, 2);
    }
  });

  test("firing 当所有账号 status != active", () => {
    const s = baseSnapshot({
      accountHealth: [
        { account_id: "1", health_score: 100, status: "disabled" },
        { account_id: "2", health_score: 100, status: "banned" },
      ],
    });
    assert.equal(ruleAccountPoolAllDown.evaluate(s).firing, true);
  });

  test("resolved 当至少一个 active + healthy", () => {
    const s = baseSnapshot({
      accountHealth: [
        { account_id: "1", health_score: 0, status: "banned" },
        { account_id: "2", health_score: 50, status: "active" },
      ],
    });
    assert.equal(ruleAccountPoolAllDown.evaluate(s).firing, false);
  });
});

describe("ruleAccountPoolLowCapacity", () => {
  test("空池 not firing (not_configured 专属)", () => {
    assert.equal(ruleAccountPoolLowCapacity.evaluate(baseSnapshot({ accountHealth: [] })).firing, false);
  });

  test("firing 当 healthy 低于 ceil(total*0.3) 且 > 0", () => {
    // 10 账号,阈值 = ceil(10 * 0.3) = 3,只有 2 healthy → firing
    const health = Array.from({ length: 10 }, (_, i) => ({
      account_id: String(i + 1),
      health_score: i < 2 ? 80 : 0,
      status: i < 2 ? "active" : "disabled",
    }));
    const s = baseSnapshot({ accountHealth: health });
    const o = ruleAccountPoolLowCapacity.evaluate(s);
    assert.equal(o.firing, true);
    if (o.firing) {
      assert.equal(o.payload.total, 10);
      assert.equal(o.payload.healthy, 2);
      assert.equal(o.payload.threshold, 3);
    }
  });

  test("healthy === 0 时 not firing (让 all_down 负责)", () => {
    const s = baseSnapshot({
      accountHealth: [
        { account_id: "1", health_score: 0, status: "active" },
        { account_id: "2", health_score: 0, status: "active" },
      ],
    });
    assert.equal(ruleAccountPoolLowCapacity.evaluate(s).firing, false);
  });

  test("healthy >= threshold 时 resolved", () => {
    // 2 个账号,阈值 ceil(2*0.3)=1,2 healthy → ok
    assert.equal(ruleAccountPoolLowCapacity.evaluate(baseSnapshot()).firing, false);
  });
});

describe("ruleSignupSpike", () => {
  test("默认阈值 20:低于时 not firing", () => {
    const o = ruleSignupSpike.evaluate(baseSnapshot({ signupCountLastWindowMin: 19 }));
    assert.equal(o.firing, false);
  });

  test("默认阈值 20:达到/超过时 firing", () => {
    const o = ruleSignupSpike.evaluate(baseSnapshot({ signupCountLastWindowMin: 25 }));
    assert.equal(o.firing, true);
    if (o.firing) {
      assert.equal(o.payload.threshold, 20);
      assert.equal(o.payload.count, 25);
      assert.ok(o.dedupe_key.startsWith(EVENTS.RISK_SIGNUP_SPIKE + ":"));
    }
  });

  test("注入 _signupThreshold 覆盖默认", () => {
    const s = baseSnapshot({ signupCountLastWindowMin: 5 }) as unknown as RuleSnapshot & {
      _signupThreshold: number;
    };
    s._signupThreshold = 3;
    const o = ruleSignupSpike.evaluate(s);
    assert.equal(o.firing, true);
    if (o.firing) assert.equal(o.payload.threshold, 3);
  });

  test("dedupe_key 按 10min 桶化,同一桶内相同", () => {
    // 两次紧邻调用应拿到相同 bucket(除非真跨 10min 边界)
    const s = baseSnapshot({ signupCountLastWindowMin: 100 });
    const a = ruleSignupSpike.evaluate(s);
    const b = ruleSignupSpike.evaluate(s);
    assert.equal(a.firing, true);
    assert.equal(b.firing, true);
    if (a.firing && b.firing) {
      // 非常罕见恰好跨桶 → 允许最多两组值;但 99.99% 相等
      assert.ok(
        a.dedupe_key === b.dedupe_key,
        `dedupe_key drifted: ${a.dedupe_key} vs ${b.dedupe_key}`,
      );
    }
  });
});

describe("ruleRateLimitSpike", () => {
  test("默认阈值 200:firing 条件", () => {
    assert.equal(
      ruleRateLimitSpike.evaluate(baseSnapshot({ rateLimitBlockedLastWindowMin: 199 })).firing,
      false,
    );
    const o = ruleRateLimitSpike.evaluate(baseSnapshot({ rateLimitBlockedLastWindowMin: 500 }));
    assert.equal(o.firing, true);
    if (o.firing) {
      assert.equal(o.payload.threshold, 200);
      assert.equal(o.payload.count, 500);
    }
  });

  test("注入 _rateLimitThreshold 覆盖", () => {
    const s = baseSnapshot({ rateLimitBlockedLastWindowMin: 50 }) as unknown as RuleSnapshot & {
      _rateLimitThreshold: number;
    };
    s._rateLimitThreshold = 10;
    assert.equal(ruleRateLimitSpike.evaluate(s).firing, true);
  });
});

describe("ruleLoginFailureSpike", () => {
  test("firing 当 login blocked 超阈值", () => {
    const s = baseSnapshot({ loginFailureBlockedLastWindowMin: 50 }) as unknown as RuleSnapshot & {
      _loginFailureThreshold: number;
    };
    s._loginFailureThreshold = 30;
    const o = ruleLoginFailureSpike.evaluate(s);
    assert.equal(o.firing, true);
    if (o.firing) {
      assert.ok(o.dedupe_key.startsWith(`${EVENTS.RISK_LOGIN_FAILURE_SPIKE}:`));
      assert.equal(o.payload.count, 50);
      assert.equal(o.payload.threshold, 30);
      assert.equal(o.payload.window_min, 10);
    }
  });

  test("不 firing 当数值低于阈值", () => {
    const s = baseSnapshot({ loginFailureBlockedLastWindowMin: 5 }) as unknown as RuleSnapshot & {
      _loginFailureThreshold: number;
    };
    s._loginFailureThreshold = 30;
    assert.equal(ruleLoginFailureSpike.evaluate(s).firing, false);
  });

  test("默认阈值 30(snapshot 未注入 _loginFailureThreshold)", () => {
    const s = baseSnapshot({ loginFailureBlockedLastWindowMin: 29 });
    assert.equal(ruleLoginFailureSpike.evaluate(s).firing, false);
    const s2 = baseSnapshot({ loginFailureBlockedLastWindowMin: 30 });
    assert.equal(ruleLoginFailureSpike.evaluate(s2).firing, true);
  });
});

describe("service pool rules (OCV5-424)", () => {
  const snap = (servicePools: RuleSnapshot["servicePools"]) => ({ servicePools } as unknown as RuleSnapshot);
  const harness = (firing: string[] = []) => {
    const state = new Map<string, boolean>(firing.map((id) => [id, true]));
    const sent: Array<{ id: string; title: string }> = [];
    return {
      sent, state,
      deps: {
        transition: (async (id: string, f: boolean) => {
          const prev = state.get(id) ?? false;
          state.set(id, f);
          return { transitioned: prev !== f, previous: prev };
        }) as never,
        enqueue: (async (e: { title: string }, id?: string) => { sent.push({ id: id!, title: e.title }); return {} as never; }) as never,
        firingIds: async () => [...state].filter(([, f]) => f).map(([id]) => id),
      },
    };
  };
  const result = () => ({ evaluated: [], firings: [], resolutions: [], errors: [] }) as RunRulesResult;

  test("each service fires on its own: a second pool going down while the first is firing still alerts", async () => {
    const h = harness();
    await runServicePoolRules(snap([{ service: "gemini", eligible: 2, active: 0, reasons: ["auth"] }]), result(), h.deps);
    const r = result();
    await runServicePoolRules(snap([
      { service: "gemini", eligible: 2, active: 0, reasons: ["auth"] },
      { service: "codex", eligible: 1, active: 0, reasons: ["quota"] },
    ]), r, h.deps);
    assert.deepEqual(r.firings, [servicePoolRuleId("codex")]);
    assert.deepEqual(h.sent.map((x) => x.id), [servicePoolRuleId("gemini"), servicePoolRuleId("codex")]);
    assert.match(h.sent[0]!.title, /gemini/);
  });

  test("an unknown snapshot changes nothing (no false recovery)", async () => {
    const h = harness([servicePoolRuleId("gemini")]);
    const r = result();
    await runServicePoolRules(snap(undefined), r, h.deps);
    assert.deepEqual(r.resolutions, []);
    assert.equal(h.state.get(servicePoolRuleId("gemini")), true);
  });

  test("admin-disabled-only pools never fire; a recovered or vanished pool resolves", async () => {
    const h = harness([servicePoolRuleId("gemini"), servicePoolRuleId("minimax")]);
    const r = result();
    await runServicePoolRules(snap([
      { service: "claude", eligible: 0, active: 0, reasons: [] },
      { service: "gemini", eligible: 2, active: 1, reasons: ["auth"] },
    ]), r, h.deps);
    assert.deepEqual(r.firings, []);
    assert.deepEqual(r.resolutions.sort(), [servicePoolRuleId("gemini"), servicePoolRuleId("minimax")].sort());
  });

  test("the alert text names the reasons", () => {
    const out = evaluateServicePool({ service: "gemini", eligible: 2, active: 0, reasons: ["auth"] });
    assert.equal(out.firing, true);
    if (out.firing) assert.match(out.body, /2 个成员全部不可用\(认证失效/);
  });
});

describe("defaultPolledRules", () => {
  test("包含 8 条默认规则", () => {
    const rules = defaultPolledRules();
    assert.equal(rules.length, 8);
    const ids = rules.map((r) => r.id).sort();
    assert.deepEqual(ids, [
      EVENTS.OPS_BOX_HOLD_STUCK,
      EVENTS.ACCOUNT_POOL_ALL_DOWN,
      EVENTS.ACCOUNT_POOL_LOW_CAPACITY,
      EVENTS.ACCOUNT_POOL_NOT_CONFIGURED,
      EVENTS.RISK_LOGIN_FAILURE_SPIKE,
      EVENTS.RISK_RATE_LIMIT_SPIKE,
      EVENTS.RISK_SIGNUP_SPIKE,
      EVENTS.RISK_SILENT_NEW_USER_COHORT,
    ].sort());
  });

  test("每条规则 rule.id === rule.event_type (dedupe_key 前缀对齐约定)", () => {
    for (const r of defaultPolledRules()) {
      assert.equal(r.id, r.event_type, `${r.id} id/event_type mismatch`);
    }
  });
});

// OCV5-488 (10-17 commercial account 79): three Box runs held their account
// for 78 min with nothing of them left on the Box; only warn logs said so.
describe("ruleBoxHoldStuck", () => {
  test("a run held past what the closers allow fires once per account set", () => {
    const out = ruleBoxHoldStuck.evaluate(baseSnapshot({ boxHoldStuck: [
      { requestId: "1022999abcdef0123", accountId: "79", boxState: "handoff", ageMin: 41, absent: true },
      { requestId: "91fe2b3f00000000", accountId: "79", boxState: "handoff", ageMin: 291, absent: false },
    ] }));
    assert.equal(out.firing, true);
    if (!out.firing) return;
    assert.equal(out.dedupe_key, `${EVENTS.OPS_BOX_HOLD_STUCK}:79`);
    assert.match(out.title, /2 条\(账号 79\)/);
    assert.match(out.body, /1022999abcde handoff 41min Box 上已无进程/);
    assert.match(out.body, /91fe2b3f0000 handoff 291min 超过 4h15m 上限/);
    assert.deepEqual(out.payload.requestIds, ["1022999abcdef0123", "91fe2b3f00000000"]);
  });

  test("nothing stuck resolves; an unreadable snapshot keeps the rule's state", () => {
    assert.equal(ruleBoxHoldStuck.evaluate(baseSnapshot({ boxHoldStuck: [] })).firing, false);
    assert.throws(() => ruleBoxHoldStuck.evaluate(baseSnapshot()), /box hold snapshot unavailable/);
  });
});
