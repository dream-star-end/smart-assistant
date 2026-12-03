import { describe, expect, it } from "vitest";
import type { PublicModel } from "../lib/types";
import { isDraftPreparationEnabled } from "./useAppSessionEffects";

const CODEX_MODELS: PublicModel[] = [
  { id: "gpt-6.2-astra", display_name: "GPT-6.2-Astra", engine: "codex" },
];

function makeBaseInput(overrides: Partial<Parameters<typeof isDraftPreparationEnabled>[0]> = {}) {
  return {
    demo: false,
    laneReady: true,
    view: "app" as const,
    serverListSettled: true,
    activeId: undefined,
    draftProjectId: null,
    projectHome: null,
    boardOpen: false,
    sitesOpen: false,
    libraryOpen: false,
    pluginsSkillsOpen: false,
    automationsOpen: false,
    memoryOpen: false,
    marketOpen: false,
    collabMode: "solo" as const,
    modelId: "gpt-6.2-astra",
    serviceTier: null,
    models: CODEX_MODELS,
    ...overrides,
  };
}

describe("isDraftPreparationEnabled (OCV5-998)", () => {
  it("处于空对话态且满足单兵 Codex 条件时开启预热", () => {
    expect(isDraftPreparationEnabled(makeBaseInput())).toBe(true);
  });

  it("进入资料库、插件与技能、自动化、记忆或能力市场全屏工作区时暂停预热", () => {
    expect(isDraftPreparationEnabled(makeBaseInput({ libraryOpen: true }))).toBe(false);
    expect(isDraftPreparationEnabled(makeBaseInput({ pluginsSkillsOpen: true }))).toBe(false);
    expect(isDraftPreparationEnabled(makeBaseInput({ automationsOpen: true }))).toBe(false);
    expect(isDraftPreparationEnabled(makeBaseInput({ memoryOpen: true }))).toBe(false);
    expect(isDraftPreparationEnabled(makeBaseInput({ marketOpen: true }))).toBe(false);
  });
});
