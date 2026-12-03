/**
 * V3 Phase 2 Task 2G — preferences zod schema 单测(无 DB)。
 *
 * 跑法: npx tsx --test src/__tests__/preferences.test.ts
 *
 * DB 行为(upsert / partial merge / null=delete)由 preferences.integ.test.ts 覆盖。
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  PreferencesSchema,
  PreferencesPatchSchema,
} from "../user/preferences.js";

describe("PreferencesSchema (full)", () => {
  test("空对象合法", () => {
    const r = PreferencesSchema.safeParse({});
    assert.equal(r.success, true);
  });

  test("接受全部已知字段的合法值", () => {
    const r = PreferencesSchema.safeParse({
      theme: "dark",
      default_model: "gpt-5.6-sol",
      default_effort: "high",
      notify_email: true,
      notify_telegram: false,
      wechat_show_tool_calls: true,
      auto_dream_enabled: true,
      hotkeys: { send: "Ctrl+Enter" },
    });
    assert.equal(r.success, true);
  });

  test("读回未知字段自动剥离并保留其余有效偏好(strip，滚动发布前向兼容)", () => {
    const r = PreferencesSchema.safeParse({
      theme: "dark",
      random_field: "x",
      system_assistant_profile: {
        enabled: true,
        nickname: "小林",
        sessionId: "scope-1",
        future_nested_field: true,
      },
    });
    assert.equal(r.success, true);
    if (r.success) {
      assert.equal(r.data.theme, "dark");
      assert.equal("random_field" in r.data, false);
      assert.equal(r.data.system_assistant_profile?.nickname, "小林");
      assert.equal("future_nested_field" in (r.data.system_assistant_profile ?? {}), false);
    }
  });

  test("theme 越界值 → 拒绝", () => {
    const r = PreferencesSchema.safeParse({ theme: "neon" });
    assert.equal(r.success, false);
  });

  test("default_effort 必须在枚举内", () => {
    const ok = PreferencesSchema.safeParse({ default_effort: "max" });
    const bad = PreferencesSchema.safeParse({ default_effort: "ultra" });
    assert.equal(ok.success, true);
    assert.equal(bad.success, false);
  });

  test("default_model 长度限制 1..64", () => {
    const ok = PreferencesSchema.safeParse({ default_model: "a" });
    const longOk = PreferencesSchema.safeParse({ default_model: "x".repeat(64) });
    const tooLong = PreferencesSchema.safeParse({ default_model: "x".repeat(65) });
    const empty = PreferencesSchema.safeParse({ default_model: "" });
    assert.equal(ok.success, true);
    assert.equal(longOk.success, true);
    assert.equal(tooLong.success, false);
    assert.equal(empty.success, false);
  });

  test("hotkeys 上限 32 条", () => {
    const map: Record<string, string> = {};
    for (let i = 0; i < 32; i++) map[`k${i}`] = `v${i}`;
    const ok = PreferencesSchema.safeParse({ hotkeys: map });
    map.k32 = "v32";
    const bad = PreferencesSchema.safeParse({ hotkeys: map });
    assert.equal(ok.success, true);
    assert.equal(bad.success, false);
  });

  test("hotkeys key/value 长度限制", () => {
    const longKey = { hotkeys: { ["x".repeat(65)]: "ok" } };
    const longVal = { hotkeys: { send: "x".repeat(65) } };
    assert.equal(PreferencesSchema.safeParse(longKey).success, false);
    assert.equal(PreferencesSchema.safeParse(longVal).success, false);
  });
});

describe("PreferencesPatchSchema", () => {
  test("空 patch 合法(no-op)", () => {
    assert.equal(PreferencesPatchSchema.safeParse({}).success, true);
  });

  test("null 字段 = 删除标记,合法", () => {
    const r = PreferencesPatchSchema.safeParse({
      theme: null,
      default_model: null,
      wechat_show_tool_calls: null,
      auto_dream_enabled: null,
      hotkeys: null,
    });
    assert.equal(r.success, true);
  });

  test("混合 set + unset 合法", () => {
    const r = PreferencesPatchSchema.safeParse({
      theme: "auto",
      default_model: null,
      notify_email: true,
      wechat_show_tool_calls: false,
      auto_dream_enabled: true,
    });
    assert.equal(r.success, true);
  });

  test("拒绝未知字段(strict)", () => {
    const r = PreferencesPatchSchema.safeParse({ theme: "dark", foo: 1 });
    assert.equal(r.success, false);
  });

  test("非法 enum 值不变,拒绝", () => {
    const r = PreferencesPatchSchema.safeParse({ theme: "neon" });
    assert.equal(r.success, false);
  });

  test("auto_dream_enabled 只接受 boolean 或删除标记 null", () => {
    assert.equal(PreferencesPatchSchema.safeParse({ auto_dream_enabled: true }).success, true);
    assert.equal(PreferencesPatchSchema.safeParse({ auto_dream_enabled: false }).success, true);
    assert.equal(PreferencesPatchSchema.safeParse({ auto_dream_enabled: null }).success, true);
    assert.equal(PreferencesPatchSchema.safeParse({ auto_dream_enabled: "true" }).success, false);
  });
});

describe("intelligent_ui(OCV5-361)", () => {
  test("full schema 接受 boolean,拒绝其它类型", () => {
    assert.equal(PreferencesSchema.safeParse({ intelligent_ui: false }).success, true);
    assert.equal(PreferencesSchema.safeParse({ intelligent_ui: "off" }).success, false);
  });
  test("patch 接受 true/false/null(null = 删除,回到默认开)", () => {
    for (const v of [true, false, null]) {
      assert.equal(PreferencesPatchSchema.safeParse({ intelligent_ui: v }).success, true, String(v));
    }
    assert.equal(PreferencesPatchSchema.safeParse({ intelligent_ui: 1 }).success, false);
  });
});

describe("default_swarm_mode (OCV5-927)", () => {
  test("full schema accepts boolean and rejects non-boolean values", () => {
    assert.equal(PreferencesSchema.safeParse({ default_swarm_mode: true }).success, true);
    assert.equal(PreferencesSchema.safeParse({ default_swarm_mode: false }).success, true);
    assert.equal(PreferencesSchema.safeParse({ default_swarm_mode: "true" }).success, false);
  });
  test("patch accepts true/false/null and rejects invalid types", () => {
    for (const v of [true, false, null]) {
      assert.equal(PreferencesPatchSchema.safeParse({ default_swarm_mode: v }).success, true, String(v));
    }
    assert.equal(PreferencesPatchSchema.safeParse({ default_swarm_mode: 1 }).success, false);
  });
});

describe('system assistant consent', () => {
  test('absent means no extra consent; exact profile object is validated and removable', () => {
    assert.deepEqual(PreferencesSchema.parse({}), {})
    const profile = { enabled: true, nickname: ' 小林 ', sessionId: 'scope-a' }
    const parsed = PreferencesPatchSchema.parse({ system_assistant_profile: profile, system_assistant_recommendations: false })
    assert.equal(parsed.system_assistant_profile?.nickname, '小林')
    assert.deepEqual(PreferencesPatchSchema.parse({ system_assistant_profile: null }), { system_assistant_profile: null })
    for (const value of [{ ...profile, admin: true }, { ...profile, sessionId: '' }, { ...profile, nickname: 'x\ny' }, { nickname: 'x' }]) {
      assert.equal(PreferencesPatchSchema.safeParse({ system_assistant_profile: value }).success, false)
    }
  })
})

describe("running_send_behavior (OCV5-997)", () => {
  test("full schema accepts steer/queue/interrupt and rejects legacy or unknown values", () => {
    for (const v of ["steer", "queue", "interrupt"] as const) {
      assert.equal(PreferencesSchema.safeParse({ running_send_behavior: v }).success, true, v);
    }
    assert.equal(
      PreferencesSchema.safeParse({ running_send_behavior: "send-without-interrupting" }).success,
      false,
    );
    assert.equal(PreferencesSchema.safeParse({ running_send_behavior: "explode" }).success, false);
  });

  test("patch schema accepts steer/queue/interrupt/null and rejects invalid values", () => {
    for (const v of ["steer", "queue", "interrupt", null] as const) {
      assert.equal(
        PreferencesPatchSchema.safeParse({ running_send_behavior: v }).success,
        true,
        String(v),
      );
    }
    assert.equal(
      PreferencesPatchSchema.safeParse({ running_send_behavior: "send-without-interrupting" }).success,
      false,
    );
    assert.equal(PreferencesPatchSchema.safeParse({ running_send_behavior: 123 }).success, false);
  });
});
