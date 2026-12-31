import { describe, expect, test } from "vitest";
import { supportsUltraContext } from "./codexUltraTurn";
import { canRunPersistent } from "./persistentTurn";
import type { PublicModel } from "./types";
import {
  effectiveEffortModelId,
  effortForModel,
  extractAutoDreamFeature,
  extractPrefs,
  initialModelFromPreferences,
  resolveAssistantPrimaryModel,
  resolveNewSessionModel,
  resolveSessionModel,
  sessionEffortsFor,
  sessionServiceTiersFor,
} from "./modelPreferences";

const MODELS: PublicModel[] = [
  {
    id: "gpt-5.6-sol",
    display_name: "GPT-5.6-Sol",
    supported_efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "gpt-5.6-terra",
    display_name: "GPT-5.6-Terra",
    supported_efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  { id: "glm-5.2", display_name: "GLM-5.2", supported_efforts: ["high", "max"] },
  { id: "MiniMax-M3", display_name: "MiniMax M3", supported_efforts: [] },
];

describe("model preferences", () => {
  test("projects distinct turn cohorts only for explicitly routed catalog models", () => {
    const context = { enabled: true, mode: "team", session: "s", standardSpeed: true };
    const capabilities = (id: string, engine?: PublicModel["engine"]) => [
      sessionEffortsFor({ id, engine }, context).includes("ultra"),
      supportsUltraContext({ ...context, model: id, engine: engine ?? "" }),
      canRunPersistent({ id, engine }, "team"),
    ];
    expect(capabilities("gpt-6.3-astra", "codex")).toEqual([true, true, true]);
    expect(capabilities("gpt-6.3-astra-400k", "codex")).toEqual([true, false, true]);
    expect(capabilities("gpt-6.2-sol", "codex")).toEqual([true, true, false]);
    expect(capabilities("gpt-6.3-astra", "ccb")).toEqual([false, false, false]);
    expect(capabilities("gpt-6.3-astra")).toEqual([false, false, false]);
    expect(supportsUltraContext({ ...context, model: "gpt-6.3-astra", engine: "constructor" })).toBe(false);
  });

  test("remote turn options require an exact commissioned sibling, explicit placement and independent grants", () => {
    const context = { enabled: true, mode: "team", session: "s", standardSpeed: true };
    const model: PublicModel = {
      id: "gpt-6.3-astra-remote", engine: "codex", placement: "remote_pool",
      remote_codex_options: { ultra: true, persistent: true, service_tiers: ["fast", "ultrafast"] },
    };
    const projection = (row: PublicModel) => [
      sessionEffortsFor(row, context).includes("ultra"),
      canRunPersistent(row, "team"),
      sessionServiceTiersFor(row),
    ];
    expect(projection(model)).toEqual([true, true, ["fast"]]);
    expect(projection({ ...model, id: "gpt-6.2-sol-remote" })).toEqual([true, false, ["fast", "ultrafast"]]);
    expect(projection({ ...model, id: "gpt-6-luna-remote" })).toEqual([false, false, ["fast"]]);
    expect(projection({ ...model, remote_codex_options: { ultra: false, persistent: true, service_tiers: [] } }))
      .toEqual([false, true, []]);
    for (const change of [
      { placement: undefined }, { placement: "local" }, { degraded: true }, { engine: "ccb" },
      { engine: undefined }, { remote_codex_options: undefined }, { id: "gpt-6.3-astra" },
      { id: "gpt-6.3-astra-400k-remote" },
    ] as const) expect(projection({ ...model, ...change })).toEqual([false, false, []]);
    expect(sessionServiceTiersFor(model, "desktop")).toEqual([]);
    expect(supportsUltraContext({ ...context, model: model.id, engine: "codex" })).toBe(false);
    expect(canRunPersistent(model, "team", "fast")).toBe(false);
    expect(effortForModel([model], model.id, "ultra", { ...context, serviceTier: "fast" })).toBeNull();
  });

  test("extracts wrapped snapshots and preferred visible model wins", () => {
    const prefs = extractPrefs({
      prefs: { default_model: "gpt-5.6-terra", default_effort: "max" },
      updated_at: "x",
    });
    expect(initialModelFromPreferences(MODELS, prefs)).toBe("gpt-5.6-terra");
  });

  test("degraded/stale preference falls back to first healthy model", () => {
    const degraded = MODELS.map((m) =>
      m.id === "gpt-5.6-terra" ? { ...m, degraded: true } : m,
    );
    expect(initialModelFromPreferences(degraded, { default_model: "gpt-5.6-terra" })).toBe(
      "gpt-5.6-sol",
    );
    expect(initialModelFromPreferences(MODELS, { default_model: "gpt-5.5" })).toBe(
      "gpt-5.6-sol",
    );
  });

  test("unsupported or cleared effort explicitly resets a warm runner to its model default", () => {
    expect(effortForModel(MODELS, "gpt-5.6-sol", "max")).toBe("max");
    expect(effortForModel(MODELS, "glm-5.2", "xhigh")).toBeNull();
    expect(effortForModel(MODELS, "MiniMax-M3", "high")).toBeNull();
    expect(effortForModel(MODELS, "gpt-5.6-sol", undefined)).toBeNull();
    expect(effortForModel(MODELS, "missing", "max")).toBeUndefined();
  });

  test("team leader effort follows the user selected model and only falls back when none is chosen", () => {
    expect(effectiveEffortModelId("MiniMax-M3", true)).toBe("MiniMax-M3");
    expect(effectiveEffortModelId("gpt-5.6-terra", false)).toBe("gpt-5.6-terra");
    expect(effectiveEffortModelId(undefined, true)).toBe("gpt-6.3-astra");
  });

  test("无 default_model 时优先 deepseek-v4-flash（已选模型不动）", () => {
    const models: PublicModel[] = [
      { id: "gpt-5.6-sol", display_name: "GPT-5.6-Sol" },
      { id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash" },
      { id: "glm-5.3-zai", display_name: "GLM-5.3" },
    ];
    expect(initialModelFromPreferences(models, {})).toBe("deepseek-v4-flash");
    expect(initialModelFromPreferences(models, { default_model: "glm-5.3-zai" })).toBe("glm-5.3-zai");
    const degraded = models.map((m) =>
      m.id === "deepseek-v4-flash" ? { ...m, degraded: true } : m,
    );
    expect(initialModelFromPreferences(degraded, {})).toBe("gpt-5.6-sol");
  });

  test("per-session 恢复解析:会话选择 > default_model > 首个健康模型", () => {
    // 会话自己的持久化选择优先(即使与 default_model 不同)
    expect(
      resolveSessionModel(MODELS, "glm-5.2", { default_model: "gpt-5.6-terra" }),
    ).toBe("glm-5.2");
    // 会话无选择 → default_model
    expect(
      resolveSessionModel(MODELS, undefined, { default_model: "gpt-5.6-terra" }),
    ).toBe("gpt-5.6-terra");
    // 会话无选择且无 default → 首个健康模型
    expect(resolveSessionModel(MODELS, undefined, {})).toBe("gpt-5.6-sol");
  });

  test("per-session 恢复解析:会话模型下架/降级不粘死,回落默认", () => {
    // 下架(不在列表)→ 回落 default_model
    expect(
      resolveSessionModel(MODELS, "retired-model", { default_model: "gpt-5.6-terra" }),
    ).toBe("gpt-5.6-terra");
    // 降级(degraded)→ 同样回落;default 也降级 → 首个健康模型
    const degraded = MODELS.map((m) =>
      m.id === "glm-5.2" || m.id === "gpt-5.6-terra" ? { ...m, degraded: true } : m,
    );
    expect(
      resolveSessionModel(degraded, "glm-5.2", { default_model: "gpt-5.6-terra" }),
    ).toBe("gpt-5.6-sol");
  });

  test("extracts Auto-Dream feature projection from preference snapshots", () => {
    const feature = {
      eligible: true,
      available: true,
      enabled: true,
      effective: true,
      minimum_plan_code: "max",
      min_interval_hours: 24,
      min_new_sessions: 5,
    };
    expect(extractAutoDreamFeature({ prefs: {}, features: { auto_dream: feature } })).toEqual(feature);
    const aging = { ...feature, project_age_fallback: true };
    expect(extractAutoDreamFeature({ features: { auto_dream: aging } })).toEqual(aging);
    expect(extractAutoDreamFeature({ features: { auto_dream: { ...feature, project_age_fallback: "true" } } })).toEqual(feature);
    expect(
      extractAutoDreamFeature({
        prefs: {},
        features: {
          auto_dream: {
            ...feature,
            model_id: "must-not-leak",
            model_name: "Must Not Leak",
          },
        },
      }),
    ).toEqual(feature);
    expect(extractAutoDreamFeature({ prefs: {} })).toBeNull();
  });

  test("新会话只在未设置默认时跟随最近的普通会话", () => {
    const models: PublicModel[] = [
      { id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash" },
      { id: "gpt-5.6-sol", display_name: "GPT-5.6-Sol" },
      { id: "glm-5.2", display_name: "GLM-5.2" },
    ];
    const sessions = [
      // 未发消息的物化草稿(messageCount=0)不算实际使用
      { modelId: "glm-5.2", messageCount: 0, lastAt: 3_000 },
      { modelId: "gpt-5.6-sol", messageCount: 2, lastAt: 2_000 },
      { modelId: "deepseek-v4-flash", messageCount: 5, lastAt: 1_000 },
    ];
    expect(resolveNewSessionModel(models, {}, sessions)).toBe("gpt-5.6-sol");
    // 换端没有页面时间戳，账号默认依然生效。
    expect(resolveNewSessionModel(models, {}, [
      { id: "web-assistant-abc123", modelId: "glm-5.2", messageCount: 1, lastAt: 4_000 },
      ...sessions,
    ])).toBe("gpt-5.6-sol");
    expect(
      resolveNewSessionModel(models, { default_model: "deepseek-v4-flash" }, sessions),
    ).toBe("deepseek-v4-flash");
  });

  test("其他会话用过不同模型也不改写新会话默认", () => {
    const models: PublicModel[] = [
      { id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash" },
      { id: "gpt-5.6-sol", display_name: "GPT-5.6-Sol" },
      { id: "glm-5.2", display_name: "GLM-5.2" },
    ];
    const sessions = [{ modelId: "gpt-5.6-sol", messageCount: 1, lastAt: 2_000 }];
    expect(
      resolveNewSessionModel(
        models,
        { default_model: "glm-5.2", default_model_updated_at: 2_500 },
        sessions,
      ),
    ).toBe("glm-5.2");
    expect(
      resolveNewSessionModel(
        models,
        { default_model: "glm-5.2", default_model_updated_at: 2_500 },
        [{ modelId: "gpt-5.6-sol", messageCount: 2, lastAt: 3_000 }],
      ),
    ).toBe("glm-5.2");
  });

  test("新会话默认模型(U3):最近使用模型已下架或降级时安全回落默认,不翻出更早的旧会话模型", () => {
    const models: PublicModel[] = [
      { id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash" },
      { id: "gpt-5.6-sol", display_name: "GPT-5.6-Sol" },
      { id: "glm-5.2", display_name: "GLM-5.2", degraded: true },
    ];
    expect(
      resolveNewSessionModel(models, {}, [
        { modelId: "glm-5.2", messageCount: 1, lastAt: 2_000 },
        { modelId: "gpt-5.6-sol", messageCount: 4, lastAt: 1_000 },
      ]),
    ).toBe("deepseek-v4-flash");
    expect(
      resolveNewSessionModel(models, { default_model: "gpt-5.6-sol" }, [
        { modelId: "retired-opus", messageCount: 1, lastAt: 2_000 },
      ]),
    ).toBe("gpt-5.6-sol");
    // 更近的已使用会话未显式绑定 modelId（即使用默认模型）时，不越过它翻出更早会话的 modelId
    expect(
      resolveNewSessionModel(models, { default_model: "deepseek-v4-flash" }, [
        { messageCount: 1, lastAt: 4_000 },
        { modelId: "gpt-5.6-sol", messageCount: 2, lastAt: 2_000 },
      ]),
    ).toBe("deepseek-v4-flash");
  });

  test("个人助理新会话优先 GPT-6.3-Astra；已有健康会话模型不被静默迁移", () => {
    const withBoth: PublicModel[] = [
      { id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash" },
      { id: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", supported_efforts: ["low", "medium", "high", "xhigh"] },
      { id: "gpt-6.3-astra-400k", display_name: "GPT-6.3-Astra 400K", supported_efforts: ["low", "medium", "high", "xhigh"] },
    ];
    expect(resolveAssistantPrimaryModel(withBoth, "deepseek-v4-flash", { default_model: "deepseek-v4-flash" })).toBe(
      "deepseek-v4-flash",
    );
    expect(resolveAssistantPrimaryModel(withBoth, "gpt-6.3-astra-400k", { default_model: "deepseek-v4-flash" })).toBe(
      "gpt-6.3-astra-400k",
    );
    expect(resolveAssistantPrimaryModel(withBoth, undefined, { default_model: "deepseek-v4-flash" })).toBe(
      "gpt-6.3-astra",
    );

    const onlyStandard: PublicModel[] = [
      { id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash" },
      { id: "gpt-6.3-astra", display_name: "GPT-6.3-Astra" },
    ];
    expect(resolveAssistantPrimaryModel(onlyStandard, undefined, { default_model: "deepseek-v4-flash" })).toBe(
      "gpt-6.3-astra",
    );

    const degraded400k = withBoth.map((m) =>
      m.id === "gpt-6.3-astra-400k" ? { ...m, degraded: true } : m,
    );
    expect(resolveAssistantPrimaryModel(degraded400k, undefined, {})).toBe("gpt-6.3-astra");

    const withoutAstra: PublicModel[] = [
      { id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash" },
      { id: "antigravity-gemini-4-neon", display_name: "Gemini 4 Neon" },
    ];
    expect(
      resolveAssistantPrimaryModel(withoutAstra, "antigravity-gemini-4-neon", { default_model: "deepseek-v4-flash" }),
    ).toBe("antigravity-gemini-4-neon");
  });
});
