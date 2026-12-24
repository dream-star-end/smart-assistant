import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Composer } from "../components/Composer";
import { api } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import {
  SESSION_PREHEAT_COOLDOWN_MS,
  SESSION_PREHEAT_OPEN_DEBOUNCE_MS,
  useSessionPreheat,
  type UseSessionPreheatArgs,
} from "./useSessionPreheat";

vi.mock("../lib/api", () => ({
  api: {
    preheatSession: vi.fn(() => Promise.resolve({ ok: true, preheated: true })),
  },
}));

const auth = createMemoryAuthSession(() => {});
auth.commitToken(auth.beginIdentity(), "tok-preheat");

function baseArgs(overrides: Partial<UseSessionPreheatArgs> = {}): UseSessionPreheatArgs {
  return {
    auth,
    userId: "u-42",
    activeId: "sess-existing-1",
    draftSessionId: "sess-draft-1",
    agentId: "main",
    modelId: "claude-opus-4-6",
    effortLevel: "high",
    sending: false,
    enabled: true,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useSessionPreheat", () => {
  test("打开已有会话在 350ms 防抖后触发预热，且 50s 冷却期内同会话+同模型聚焦/打字自动去重，过期后重新预热", () => {
    vi.useFakeTimers({ now: 10_000_000 });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    const { result, rerender } = renderHook((props) => useSessionPreheat(props), {
      initialProps: baseArgs(),
    });

    expect(api.preheatSession).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(SESSION_PREHEAT_OPEN_DEBOUNCE_MS);
    });
    expect(api.preheatSession).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.preheatSession).mock.calls[0]?.[1]).toEqual({
      sessionId: "sess-existing-1",
      sessionKey: "agent:main:webchat:dm:sess-existing-1",
      agentId: "main",
      modelId: "claude-opus-4-6",
      model: "claude-opus-4-6",
      effortLevel: "high",
      reason: "session_open",
    });

    // 冷却期内聚焦与键入首字均去重
    act(() => {
      result.current.onComposerFocus();
      result.current.onComposerInputStart();
    });
    expect(api.preheatSession).toHaveBeenCalledTimes(1);

    // 超过冷却期后再聚焦 → 触发 composer_focus 续聊预热
    vi.advanceTimersByTime(SESSION_PREHEAT_COOLDOWN_MS + 100);
    act(() => {
      result.current.onComposerFocus();
    });
    expect(api.preheatSession).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.preheatSession).mock.calls[1]?.[1]).toMatchObject({
      sessionId: "sess-existing-1",
      modelId: "claude-opus-4-6",
      reason: "composer_focus",
    });

    // 切换模型或切换会话突破原键冷却期，在防抖窗口后触发新目标预热
    rerender(baseArgs({ modelId: "gpt-6.1-sol" }));
    act(() => {
      vi.advanceTimersByTime(SESSION_PREHEAT_OPEN_DEBOUNCE_MS);
    });
    expect(api.preheatSession).toHaveBeenCalledTimes(3);
    expect(vi.mocked(api.preheatSession).mock.calls[2]?.[1]).toMatchObject({
      sessionId: "sess-existing-1",
      modelId: "gpt-6.1-sol",
      model: "gpt-6.1-sol",
      reason: "session_open",
    });

    rerender(baseArgs({ activeId: "sess-existing-2", modelId: "gpt-6.1-sol" }));
    act(() => {
      vi.advanceTimersByTime(SESSION_PREHEAT_OPEN_DEBOUNCE_MS);
    });
    expect(api.preheatSession).toHaveBeenCalledTimes(4);
    expect(vi.mocked(api.preheatSession).mock.calls[3]?.[1]).toMatchObject({
      sessionId: "sess-existing-2",
      sessionKey: "agent:main:webchat:dm:sess-existing-2",
      reason: "session_open",
    });
  });

  test("350ms 防抖期内快速切换会话仅对最终停留会话预热，卸载时清理未触发定时器", () => {
    vi.useFakeTimers({ now: 30_000_000 });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    const { rerender, unmount } = renderHook((props) => useSessionPreheat(props), {
      initialProps: baseArgs({ activeId: "sess-fast-1" }),
    });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    rerender(baseArgs({ activeId: "sess-fast-2" }));
    act(() => {
      vi.advanceTimersByTime(150);
    });
    rerender(baseArgs({ activeId: "sess-fast-3" }));
    expect(api.preheatSession).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(SESSION_PREHEAT_OPEN_DEBOUNCE_MS);
    });
    expect(api.preheatSession).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.preheatSession).mock.calls[0]?.[1]).toMatchObject({
      sessionId: "sess-fast-3",
      reason: "session_open",
    });

    rerender(baseArgs({ activeId: "sess-fast-4" }));
    unmount();
    act(() => {
      vi.advanceTimersByTime(SESSION_PREHEAT_OPEN_DEBOUNCE_MS + 100);
    });
    expect(api.preheatSession).toHaveBeenCalledTimes(1);
  });

  test("回合进行中（sending=true）或页面隐藏时不触发预热；草稿页聚焦/打字触发预热；失败静默吞掉", async () => {
    vi.useFakeTimers({ now: 20_000_000 });
    const vis = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    // 1) 回合进行中不触发
    const { result, rerender } = renderHook((props) => useSessionPreheat(props), {
      initialProps: baseArgs({ sending: true }),
    });
    act(() => {
      result.current.onComposerFocus();
      result.current.onComposerInputStart();
    });
    expect(api.preheatSession).not.toHaveBeenCalled();

    // 2) 页面隐藏时不触发
    vis.mockReturnValue("hidden");
    rerender(baseArgs({ sending: false }));
    expect(api.preheatSession).not.toHaveBeenCalled();

    // 3) 草稿页挂载时不走 session_open，但键入首字触发 composer_input，且网络报错静默不影响后续
    vis.mockReturnValue("visible");
    vi.mocked(api.preheatSession).mockRejectedValueOnce(new Error("network down"));
    rerender(baseArgs({ activeId: undefined, draftSessionId: "sess-draft-9", sending: false }));
    expect(api.preheatSession).not.toHaveBeenCalled();

    act(() => {
      result.current.onComposerInputStart();
    });
    expect(api.preheatSession).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.preheatSession).mock.calls[0]?.[1]).toMatchObject({
      sessionId: "sess-draft-9",
      reason: "composer_input",
    });
    await act(async () => {
      await Promise.resolve();
    });
  });

  test("Composer 聚焦触发 onInputFocus，空到非空键入首字触发一次 onInputFirstChar", () => {
    const onInputFocus = vi.fn();
    const onInputFirstChar = vi.fn();
    render(
      <Composer
        onSend={vi.fn()}
        onInputFocus={onInputFocus}
        onInputFirstChar={onInputFirstChar}
      />,
    );

    const ta = screen.getByLabelText("消息输入框");
    fireEvent.focus(ta);
    expect(onInputFocus).toHaveBeenCalledTimes(1);

    // 仅空格不触发首字
    fireEvent.change(ta, { target: { value: "   " } });
    expect(onInputFirstChar).not.toHaveBeenCalled();

    // 键入首个非空字符触发一次
    fireEvent.change(ta, { target: { value: "你" } });
    expect(onInputFirstChar).toHaveBeenCalledTimes(1);

    // 后续继续输入不再重复触发
    fireEvent.change(ta, { target: { value: "你好，请帮我" } });
    expect(onInputFirstChar).toHaveBeenCalledTimes(1);

    // 清空后再输入再次触发
    fireEvent.change(ta, { target: { value: "" } });
    fireEvent.change(ta, { target: { value: "再" } });
    expect(onInputFirstChar).toHaveBeenCalledTimes(2);
  });
});
