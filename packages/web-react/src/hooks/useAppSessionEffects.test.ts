import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PublicModel } from "../lib/types";
import { isDraftPreparationEnabled, useGlobalAppHotkeys } from "./useAppSessionEffects";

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
    expertsOpen: false,
    pluginsSkillsOpen: false,
    automationsOpen: false,
    memoryOpen: false,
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

  it("进入资料库、专家、插件与技能、自动化或记忆全屏工作区时暂停预热", () => {
    expect(isDraftPreparationEnabled(makeBaseInput({ libraryOpen: true }))).toBe(false);
    expect(isDraftPreparationEnabled(makeBaseInput({ expertsOpen: true }))).toBe(false);
    expect(isDraftPreparationEnabled(makeBaseInput({ pluginsSkillsOpen: true }))).toBe(false);
    expect(isDraftPreparationEnabled(makeBaseInput({ automationsOpen: true }))).toBe(false);
    expect(isDraftPreparationEnabled(makeBaseInput({ memoryOpen: true }))).toBe(false);
  });
});

describe("useGlobalAppHotkeys（导航 A-P0-3）", () => {
  it("⌘⇧, 仅在工作区内触发 onOpenSettings", () => {
    const onOpenSettings = vi.fn();
    const { rerender } = renderHook(
      ({ inWorkspace }: { inWorkspace: boolean }) =>
        useGlobalAppHotkeys({
          inWorkspace,
          demo: false,
          gateAccess: true,
          wsMessageCount: 0,
          paneToggleRef: { current: null },
          handleNew: vi.fn(),
          setBoardOpen: vi.fn(),
          setPaletteOpen: vi.fn(),
          setFindOpen: vi.fn(),
          setQuickAsk: vi.fn(),
          onOpenSettings,
        }),
      { initialProps: { inWorkspace: false } },
    );

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "<", code: "Comma", metaKey: true, shiftKey: true }),
    );
    expect(onOpenSettings).not.toHaveBeenCalled();

    rerender({ inWorkspace: true });
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "<", code: "Comma", metaKey: true, shiftKey: true }),
    );
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("Shell-A-P2-3: ⌘⇧O (new) 仅在工作区内触发 handleNew，非工作区忽略", () => {
    const handleNew = vi.fn();
    const setBoardOpen = vi.fn();
    const { rerender } = renderHook(
      ({ inWorkspace }: { inWorkspace: boolean }) =>
        useGlobalAppHotkeys({
          inWorkspace,
          demo: false,
          gateAccess: true,
          wsMessageCount: 0,
          paneToggleRef: { current: null },
          handleNew,
          setBoardOpen,
          setPaletteOpen: vi.fn(),
          setFindOpen: vi.fn(),
          setQuickAsk: vi.fn(),
        }),
      { initialProps: { inWorkspace: false } },
    );

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "O", code: "KeyO", metaKey: true, shiftKey: true }),
    );
    expect(handleNew).not.toHaveBeenCalled();
    expect(setBoardOpen).not.toHaveBeenCalled();

    rerender({ inWorkspace: true });
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "O", code: "KeyO", metaKey: true, shiftKey: true }),
    );
    expect(setBoardOpen).toHaveBeenCalledWith(false);
    expect(handleNew).toHaveBeenCalledTimes(1);
  });

  it("P1 UX-4: 打开弹窗/抽屉层（[role=dialog]）时阻断 new/find/pane/quickAsk/toggleSidebar/copyLink/openSettings 穿透", () => {
    const handleNew = vi.fn();
    const setFindOpen = vi.fn();
    const setQuickAsk = vi.fn();
    const onToggleSidebar = vi.fn();
    const onCopyLink = vi.fn();
    const onOpenSettings = vi.fn();
    const onTogglePane = vi.fn();

    renderHook(() =>
      useGlobalAppHotkeys({
        inWorkspace: true,
        demo: false,
        gateAccess: true,
        wsMessageCount: 3,
        paneToggleRef: { current: onTogglePane },
        handleNew,
        setBoardOpen: vi.fn(),
        setPaletteOpen: vi.fn(),
        setFindOpen,
        setQuickAsk,
        onToggleSidebar,
        onCopyLink,
        onOpenSettings,
      }),
    );

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    try {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "O", code: "KeyO", metaKey: true, shiftKey: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", metaKey: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", code: "Backslash", metaKey: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", altKey: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", code: "Period", metaKey: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "L", code: "KeyL", metaKey: true, shiftKey: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "<", code: "Comma", metaKey: true, shiftKey: true }));

      expect(handleNew).not.toHaveBeenCalled();
      expect(setFindOpen).not.toHaveBeenCalled();
      expect(onTogglePane).not.toHaveBeenCalled();
      expect(setQuickAsk).not.toHaveBeenCalled();
      expect(onToggleSidebar).not.toHaveBeenCalled();
      expect(onCopyLink).not.toHaveBeenCalled();
      expect(onOpenSettings).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
    }

    // 弹层关闭后正常响应
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", metaKey: true }));
    expect(setFindOpen).toHaveBeenCalledWith(true);
  });
});
