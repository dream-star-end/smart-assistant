import { describe, expect, it } from "vitest";
import { ApiError, apiErrorMessage } from "./api";
import { resolveUserError } from "./chat/userErrorLookup";
import {
  DESKTOP_REQUIRES_REMOTE_POOL_MODEL_CODE,
  DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE,
  filterModelsForExecutionEnv,
  isRemotePoolModel,
  pickRemotePoolFallbackModel,
  supportsStudioPluginMenu,
} from "./modelExecutionEnv";
import type { LockedPublicModel, PublicModel } from "./types";

const SAMPLE_MODELS: PublicModel[] = [
  { id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash", engine: "ccb", placement: "local" },
  { id: "antigravity-gemini-4-neon", display_name: "Gemini 4 Neon", engine: "antigravity", placement: "local" },
  {
    id: "antigravity-gemini-4-neon-remote",
    display_name: "Gemini 4 Neon (远程池)",
    engine: "antigravity",
    placement: "remote_pool",
  },
  { id: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", engine: "codex", placement: "local" },
  { id: "gpt-6.2-sol-1m", display_name: "GPT-6.2 Sol 1M", engine: "codex", placement: "local" },
  { id: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", engine: "codex", placement: "local" },
  {
    id: "gpt-6.2-sol-remote",
    display_name: "GPT-6.2 Sol (远程池)",
    engine: "codex",
    placement: "remote_pool",
  },
];

describe("modelExecutionEnv", () => {
  it("创意插件入口只看明确的引擎能力和执行位置，不从模型名称猜测", () => {
    const model: PublicModel = { id: "custom-model", engine: "codex" };
    expect(supportsStudioPluginMenu(model, "cloud")).toBe(true);
    expect(supportsStudioPluginMenu(model, "desktop")).toBe(false);
    expect(supportsStudioPluginMenu({ ...model, placement: "remote_pool" }, "cloud")).toBe(false);
    expect(supportsStudioPluginMenu({ ...model, id: "custom-remote", placement: "local" }, "cloud")).toBe(false);
    expect(supportsStudioPluginMenu({ id: "gpt-6.2-sol", engine: "ccb" }, "cloud")).toBe(false);
    expect(supportsStudioPluginMenu({ id: "gpt-6.2-sol" }, "cloud")).toBe(false);
    expect(supportsStudioPluginMenu(null, "cloud")).toBe(false);
  });

  it("isRemotePoolModel 认 placement === remote_pool 或 -remote 后缀", () => {
    expect(isRemotePoolModel({ id: "custom-model", placement: "remote_pool" })).toBe(true);
    expect(isRemotePoolModel({ id: "gpt-6-luna-remote" })).toBe(true);
    expect(isRemotePoolModel({ id: "gpt-6-luna", placement: "local" })).toBe(false);
    expect(isRemotePoolModel({ id: "deepseek-v4-flash" })).toBe(false);
  });

  it("filterModelsForExecutionEnv：desktop 仅保留远程服务池模型，cloud 返回全量", () => {
    const desktopModels = filterModelsForExecutionEnv(SAMPLE_MODELS, "desktop");
    expect(desktopModels.map((m) => m.id)).toEqual([
      "antigravity-gemini-4-neon-remote",
      "gpt-6.2-sol-remote",
    ]);

    const cloudModels = filterModelsForExecutionEnv(SAMPLE_MODELS, "cloud");
    expect(cloudModels).toHaveLength(SAMPLE_MODELS.length);
    expect(cloudModels).not.toBe(SAMPLE_MODELS);

    const locked: LockedPublicModel[] = [
      { id: "gpt-6.3-astra", display_name: "Astra", min_plan_code: "pro" },
      { id: "gpt-6.2-sol-remote", display_name: "Sol Remote", min_plan_code: "pro" },
    ];
    expect(filterModelsForExecutionEnv(locked, "desktop").map((m) => m.id)).toEqual([
      "gpt-6.2-sol-remote",
    ]);
  });

  it("pickRemotePoolFallbackModel：智能同族优先（直接孪生 / 剥离变体后缀 / 同引擎）", () => {
    expect(pickRemotePoolFallbackModel("antigravity-gemini-4-neon", SAMPLE_MODELS)?.id).toBe(
      "antigravity-gemini-4-neon-remote",
    );
    expect(pickRemotePoolFallbackModel("gpt-6.2-sol", SAMPLE_MODELS)?.id).toBe(
      "gpt-6.2-sol-remote",
    );
    expect(pickRemotePoolFallbackModel("gpt-6.2-sol-1m", SAMPLE_MODELS)?.id).toBe(
      "gpt-6.2-sol-remote",
    );
    expect(pickRemotePoolFallbackModel("gpt-6.3-astra", SAMPLE_MODELS)?.id).toBe(
      "gpt-6.2-sol-remote",
    );
  });

  it("pickRemotePoolFallbackModel：无同族匹配时取首个健康非降级远程模型，全降级再退首个远程模型，无远程返回 null", () => {
    const withDegraded: PublicModel[] = [
      { id: "deepseek-v4-flash", placement: "local" },
      { id: "gpt-6.2-sol-remote", placement: "remote_pool", degraded: true },
      { id: "antigravity-gemini-4-neon-remote", placement: "remote_pool", degraded: false },
    ];
    expect(pickRemotePoolFallbackModel("deepseek-v4-flash", withDegraded)?.id).toBe(
      "antigravity-gemini-4-neon-remote",
    );

    const allDegraded: PublicModel[] = [
      { id: "deepseek-v4-flash", placement: "local" },
      { id: "gpt-6.2-sol-remote", placement: "remote_pool", degraded: true },
      { id: "antigravity-gemini-4-neon-remote", placement: "remote_pool", degraded: true },
    ];
    expect(pickRemotePoolFallbackModel("deepseek-v4-flash", allDegraded)?.id).toBe(
      "gpt-6.2-sol-remote",
    );

    const localOnly: PublicModel[] = [
      { id: "deepseek-v4-flash", placement: "local" },
      { id: "gpt-6.2-sol", placement: "local" },
    ];
    expect(pickRemotePoolFallbackModel("deepseek-v4-flash", localOnly)).toBeNull();
  });

  it("DESKTOP_REQUIRES_REMOTE_POOL_MODEL 在 apiErrorMessage 与 resolveUserError 中均有友好中文映射", () => {
    const err = new ApiError({
      status: 400,
      code: DESKTOP_REQUIRES_REMOTE_POOL_MODEL_CODE,
      message: "desktop execution requires remote_pool model",
    });
    expect(apiErrorMessage(err, "发送失败")).toBe(DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE);

    const userErr = resolveUserError(undefined, DESKTOP_REQUIRES_REMOTE_POOL_MODEL_CODE);
    expect(userErr.code).toBe(DESKTOP_REQUIRES_REMOTE_POOL_MODEL_CODE);
    expect(userErr.message).toBe(DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE);
    expect(userErr.actions).toContain("switch_model");
  });
});
