import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../lib/chat/model";
import type { PublicModel, Session } from "../lib/types";
import {
  isDraftPreparationEnabled,
  useAppDerivedChatState,
  useGlobalAppHotkeys,
  useSessionNeedsYou,
} from "./useAppSessionEffects";

it("partitions the timeline and queued sends in one pass and respects in-place status revisions", () => {
  type Input = Parameters<typeof useAppDerivedChatState>[0];
  let reads = 0;
  const history: ChatMessage[] = Array.from({ length: 120 }, (_, i) => ({
    id: String(i), ts: i, text: "已答",
    get role(): "assistant" {
      reads++;
      return "assistant";
    },
  }));
  const queued: ChatMessage = { id: "q", ts: 122, role: "user", text: "待发", status: "queued" };
  const input: Input = {
    demo: true, gated: false, busy: false, wsSending: false, findOpen: false, setFindOpen: vi.fn(),
    activeId: undefined, activeSess: undefined, messageReplyTarget: null, messages: [],
    chat: { metaVersion: 1 } as Input["chat"], wsMessages: [...history, queued],
  };
  const { result, rerender } = renderHook(useAppDerivedChatState, { initialProps: input });
  expect(reads).toBe(history.length);
  expect(result.current.timelineMessages).toEqual(history);
  expect(result.current.queuedOutgoing).toEqual([queued]);
  expect(result.current.hasToolTimelineMessage).toBe(false);
  queued.status = "replied";
  rerender({ ...input, chat: { ...input.chat, metaVersion: 2 } });
  expect(result.current.timelineMessages.at(-1)).toBe(queued);
  expect(result.current.queuedOutgoing).toEqual([]);
  input.wsMessages.push({ role: "tool", text: "查询", ts: 123, id: "t" });
  rerender({ ...input, chat: { ...input.chat, metaVersion: 2 } });
  expect(result.current.hasToolTimelineMessage).toBe(true);
});

describe("useSessionNeedsYou", () => {
  type Input = Parameters<typeof useSessionNeedsYou>[0];
  const options = '```options\n{"options":[{"label":"A"}]}\n```';
  function preview(id: string, lastMessagePreview = ""): Session {
    return { id, ownerUserId: "me", title: id, updatedAt: "", messageCount: 1, lastMessagePreview };
  }

  it("resolves unloaded sidebar previews without rescanning the session list per row", () => {
    let reads = 0;
    const ids = Array.from({ length: 400 }, (_, i) => `s${i}`);
    const sessions = ids.map((id, i) => ({
      ...preview(id, i % 2 ? options : ""),
      get id() {
        reads++;
        return id;
      },
    }));
    const chat: Input["chat"] = { version: 1, getSession: () => undefined };
    const { result, rerender } = renderHook(useSessionNeedsYou, { initialProps: { demo: false, chat, sessions } });
    const expected = ids.map((_, i) => (i % 2 ? "answer" : null));
    expect(ids.map(result.current)).toEqual(expected);
    rerender({ demo: false, chat: { ...chat, metaVersion: 2 }, sessions });
    expect(ids.map(result.current)).toEqual(expected);
    expect(reads).toBeLessThanOrEqual(2 * ids.length);
  });

  it("keeps live state authoritative, first duplicate, refreshed previews and demo isolation", () => {
    const getSession = vi.fn();
    const chat: Input["chat"] = { version: 1, getSession };
    const sessions = [preview("s", options), preview("s")];
    const { result, rerender } = renderHook(useSessionNeedsYou, { initialProps: { demo: false, chat, sessions } });
    expect(result.current("s")).toBe("answer");
    expect(result.current("other")).toBeNull();
    getSession.mockReturnValue({ messages: [{ role: "user", text: "已选" }] });
    expect(result.current("s")).toBeNull();
    getSession.mockReturnValue({ messages: [] });
    expect(result.current("s")).toBe("answer");
    rerender({ demo: false, chat, sessions: [...sessions].reverse() });
    expect(result.current("s")).toBeNull();
    getSession.mockReturnValue({ messages: [], _turnStatus: "waiting_for_user" });
    expect(result.current("s")).toBe("answer");
    getSession.mockClear();
    rerender({ demo: true, chat, sessions });
    expect(result.current("s")).toBeNull();
    expect(getSession).not.toHaveBeenCalled();
  });
});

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
  afterEach(() => {
    cleanup();
  });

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

  it("OCV5-1484: Mod+F 与 Mod+Shift+L 仅在对话视图（chatOpen=true）生效，其它工作区放行浏览器原生行为", () => {
    const setFindOpen = vi.fn();
    const onCopyLink = vi.fn();
    const handleNew = vi.fn();

    const { rerender } = renderHook(
      ({ chatOpen }: { chatOpen: boolean }) =>
        useGlobalAppHotkeys({
          inWorkspace: true,
          chatOpen,
          demo: false,
          gateAccess: true,
          wsMessageCount: 5,
          paneToggleRef: { current: null },
          handleNew,
          setBoardOpen: vi.fn(),
          setPaletteOpen: vi.fn(),
          setFindOpen,
          setQuickAsk: vi.fn(),
          onCopyLink,
        }),
      { initialProps: { chatOpen: false } },
    );

    const findEv = new KeyboardEvent("keydown", { key: "f", code: "KeyF", metaKey: true, cancelable: true });
    window.dispatchEvent(findEv);
    expect(findEv.defaultPrevented).toBe(false);
    expect(setFindOpen).not.toHaveBeenCalled();

    const copyEv = new KeyboardEvent("keydown", {
      key: "L",
      code: "KeyL",
      metaKey: true,
      shiftKey: true,
      cancelable: true,
    });
    window.dispatchEvent(copyEv);
    expect(copyEv.defaultPrevented).toBe(false);
    expect(onCopyLink).not.toHaveBeenCalled();

    // 切回对话视图后恢复拦截
    rerender({ chatOpen: true });
    const findChatEv = new KeyboardEvent("keydown", { key: "f", code: "KeyF", metaKey: true, cancelable: true });
    window.dispatchEvent(findChatEv);
    expect(findChatEv.defaultPrevented).toBe(true);
    expect(setFindOpen).toHaveBeenCalledWith(true);

    const copyChatEv = new KeyboardEvent("keydown", {
      key: "L",
      code: "KeyL",
      metaKey: true,
      shiftKey: true,
      cancelable: true,
    });
    window.dispatchEvent(copyChatEv);
    expect(copyChatEv.defaultPrevented).toBe(true);
    expect(onCopyLink).toHaveBeenCalledTimes(1);
  });

  it("A5: 监听桌面端 clarvy:open-settings 事件直达设置中心，不受自定义清空或菜单弹层影响", () => {
    const onOpenSettings = vi.fn();
    const clearedOverrides = { openSettings: "" };
    const paneToggleRef = { current: null };
    const noop = vi.fn();
    const { rerender } = renderHook(
      ({ inWorkspace }: { inWorkspace: boolean }) =>
        useGlobalAppHotkeys({
          inWorkspace,
          demo: false,
          gateAccess: true,
          wsMessageCount: 1,
          paneToggleRef,
          handleNew: noop,
          setBoardOpen: noop,
          setPaletteOpen: noop,
          setFindOpen: noop,
          setQuickAsk: noop,
          hotkeyOverrides: clearedOverrides,
          onOpenSettings,
        }),
      { initialProps: { inWorkspace: false } },
    );

    // 非工作区不吞事件也不误开设置
    const outsideEv = new CustomEvent("clarvy:open-settings", { cancelable: true });
    expect(window.dispatchEvent(outsideEv)).toBe(true);
    expect(outsideEv.defaultPrevented).toBe(false);
    expect(onOpenSettings).not.toHaveBeenCalled();

    // 进入工作区且即使存在菜单弹层，桌面菜单 Ctrl/Cmd+, 依然直达设置并 preventDefault
    rerender({ inWorkspace: true });
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    try {
      const insideEv = new CustomEvent("clarvy:open-settings", { cancelable: true });
      expect(window.dispatchEvent(insideEv)).toBe(false);
      expect(insideEv.defaultPrevented).toBe(true);
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
      expect(onOpenSettings).toHaveBeenLastCalledWith();
      const devices = new CustomEvent("clarvy:open-settings", {
        cancelable: true, detail: { section: "devices" },
      });
      expect(window.dispatchEvent(devices)).toBe(false);
      expect(onOpenSettings).toHaveBeenLastCalledWith("devices");
      window.dispatchEvent(new CustomEvent("clarvy:open-settings", { detail: { section: "unknown" } }));
      expect(onOpenSettings).toHaveBeenLastCalledWith();
    } finally {
      menu.remove();
    }
  });
});
