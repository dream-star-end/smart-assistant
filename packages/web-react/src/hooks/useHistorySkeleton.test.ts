import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  countSubstantiveHistoryMessages,
  hasSubstantiveHistory,
  deriveHistoryLoadPhase,
  HISTORY_SKELETON_CAP_MS,
  HISTORY_SKELETON_GRACE_MS,
  HISTORY_SKELETON_SLOW_MS,
  type HistorySkeletonInput,
  useHistorySkeleton,
} from "./useHistorySkeleton";

/**
 * 冷会话骨架（OCV5-466，自 App.tsx 抽出）：
 *  - meta 未知（深链）→ GRACE 窗内骨架，过后 empty；
 *  - 确知有历史 → 骨架至 CAP 封顶；
 *  - 切换 activeId 两个截止标记重置、重新计时；
 *  - demo 不计时、不骨架；消息到达立即切 messages。
 */
const base = (over: Partial<HistorySkeletonInput> = {}): HistorySkeletonInput => ({
  demo: false,
  activeId: "sess-a",
  sessions: [],
  gated: false,
  wsMessageCount: 0,
  wsSending: false,
  demoMessageCount: 0,
  demoBusy: false,
  serverListSettled: false,
  historyLoading: false,
  historyError: null,
  ...over,
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useHistorySkeleton", () => {
  test("冷切首帧和快速回填不再为三个 false 截止标记额外重绘，旧计时不串到新会话", () => {
    vi.useFakeTimers();
    const renders = vi.fn();
    const { result, rerender } = renderHook((input: HistorySkeletonInput) => {
      renders(input.activeId);
      return useHistorySkeleton(input);
    }, { initialProps: base({ wsMessageCount: 1 }) });
    renders.mockClear();
    rerender(base({ activeId: "cold-b", historyLoading: true }));
    expect(result.current.historySurface).toBe("skeleton");
    act(() => { vi.advanceTimersByTime(300); });
    rerender(base({ activeId: "cold-b", wsMessageCount: 1 }));
    expect(result.current.historySurface).toBe("messages");
    rerender(base({ activeId: "cold-c" }));
    expect(renders).toHaveBeenCalledTimes(3);
    act(() => { vi.advanceTimersByTime(HISTORY_SKELETON_GRACE_MS - 1); });
    expect(result.current.historySurface).toBe("skeleton");
    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current.historySurface).toBe("empty");
    rerender(base({ activeId: "cold-b" }));
    expect(result.current.historySurface).toBe("skeleton");
    rerender(base({ activeId: "cold-c" }));
    expect(result.current.historySurface).toBe("skeleton");
    act(() => { vi.advanceTimersByTime(HISTORY_SKELETON_GRACE_MS); });
    expect(result.current.historySurface).toBe("empty");
  });

  test("使用同一时刻判定待确认卡，遇到正文即停", () => {
    const cards = [
      { role: "system" }, { role: "runtime-event" },
      { role: "permission", _resolved: true },
      { role: "permission", _askUserExpiresAt: 100 },
    ];
    expect(hasSubstantiveHistory(cards, 100)).toBe(false);
    expect(hasSubstantiveHistory(cards, 99)).toBe(true);
    const read = vi.fn(() => "user");
    expect(hasSubstantiveHistory([...cards, { role: "assistant" }, { get role() { return read(); } }], 100)).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  test("热会话来回切换不补发空的截止状态更新，回到冷会话仍重新计时", () => {
    vi.useFakeTimers();
    const renders = vi.fn();
    const { result, rerender } = renderHook((input: HistorySkeletonInput) => {
      renders(input.activeId);
      return useHistorySkeleton(input);
    }, { initialProps: base() });
    act(() => { vi.advanceTimersByTime(HISTORY_SKELETON_CAP_MS); });
    expect(result.current.historySurface).toBe("empty");
    rerender(base({ activeId: "hot-a", wsMessageCount: 2 }));
    renders.mockClear();
    for (const activeId of ["hot-b", "hot-a", "hot-b"]) {
      rerender(base({ activeId, wsMessageCount: 1 }));
      expect(result.current.historySurface).toBe("messages");
    }
    expect(renders).toHaveBeenCalledTimes(3);
    rerender(base());
    expect(result.current.historySurface).toBe("skeleton");
    act(() => { vi.advanceTimersByTime(HISTORY_SKELETON_GRACE_MS); });
    expect(result.current.historySurface).toBe("empty");
  });

  test("meta 未知（深链）→ GRACE 窗内骨架，过后 empty", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useHistorySkeleton(base()));
    expect(result.current).toEqual({ loadingHistory: true, historySurface: "skeleton", slowHistory: false });
    act(() => {
      vi.advanceTimersByTime(HISTORY_SKELETON_GRACE_MS);
    });
    expect(result.current).toEqual({ loadingHistory: false, historySurface: "empty", slowHistory: false });
  });

  test("确知有历史 → 骨架持续到 CAP 封顶，5s 后标 slowHistory", () => {
    vi.useFakeTimers();
    const input = base({ serverListSettled: true, sessions: [{ id: "sess-a", messageCount: 5 }] });
    const { result } = renderHook(() => useHistorySkeleton(input));
    act(() => {
      vi.advanceTimersByTime(HISTORY_SKELETON_SLOW_MS);
    });
    expect(result.current.slowHistory).toBe(true);
    expect(result.current.historySurface).toBe("skeleton");
    act(() => {
      vi.advanceTimersByTime(HISTORY_SKELETON_CAP_MS - HISTORY_SKELETON_SLOW_MS - 1);
    });
    expect(result.current.historySurface).toBe("skeleton");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.loadingHistory).toBe(false);
    expect(result.current.slowHistory).toBe(false);
  });

  test("权威已知为空会话 → 直接 empty", () => {
    const { result } = renderHook(() =>
      useHistorySkeleton(base({ serverListSettled: true, sessions: [{ id: "sess-a", messageCount: 0 }] })),
    );
    expect(result.current).toEqual({ loadingHistory: false, historySurface: "empty", slowHistory: false });
  });

  test("切换 activeId → 截止标记重置并重新计时", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook((p: HistorySkeletonInput) => useHistorySkeleton(p), {
      initialProps: base(),
    });
    act(() => {
      vi.advanceTimersByTime(HISTORY_SKELETON_GRACE_MS);
    });
    expect(result.current.loadingHistory).toBe(false);
    rerender(base({ activeId: "sess-b" }));
    expect(result.current.loadingHistory).toBe(true);
    act(() => {
      vi.advanceTimersByTime(HISTORY_SKELETON_GRACE_MS);
    });
    expect(result.current.loadingHistory).toBe(false);
  });

  test("消息到达 → 立即 messages，不等计时器", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook((p: HistorySkeletonInput) => useHistorySkeleton(p), {
      initialProps: base({ historyLoading: true }),
    });
    expect(result.current.historySurface).toBe("skeleton");
    rerender(base({ historyLoading: false, wsMessageCount: 3 }));
    expect(result.current).toEqual({ loadingHistory: false, historySurface: "messages", slowHistory: false });
  });

  test("历史读取失败且确知非空 → 立即 error（OCV5-786 不再被 8s 骨架遮蔽）", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useHistorySkeleton(
        base({
          serverListSettled: true,
          sessions: [{ id: "sess-a", messageCount: 2 }],
          historyError: new Error("boom"),
        }),
      ),
    );
    expect(result.current).toEqual({ loadingHistory: false, historySurface: "error", slowHistory: false });
  });

  test("canonical 已落定为空（historySettled=true）→ 不白等 8s 骨架", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useHistorySkeleton(
        base({
          serverListSettled: true,
          sessions: [{ id: "sess-a", messageCount: 3 }],
          historyLoading: false,
          historySettled: true,
        }),
      ),
    );
    expect(result.current).toEqual({ loadingHistory: false, historySurface: "empty", slowHistory: false });
  });

  test("demo → 不骨架、不计时，surface 取 demo 消息/忙碌态", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useHistorySkeleton(base({ demo: true, demoMessageCount: 2, historyError: new Error("ignored") })),
    );
    expect(result.current).toEqual({ loadingHistory: false, historySurface: "messages", slowHistory: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("未选中会话 → 不计时", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useHistorySkeleton(base({ activeId: undefined })));
    expect(result.current).toEqual({ loadingHistory: false, historySurface: "empty", slowHistory: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("仅残余已完结历史 permission 孤儿卡：冷加载走整屏骨架，失败后走重试面，真消息到达切回 messages", () => {
    vi.useFakeTimers();
    const orphanCount = countSubstantiveHistoryMessages([
      { role: "permission", _resolved: true },
      { role: "system" },
    ]);
    expect(orphanCount).toBe(0);

    const { result, rerender } = renderHook((p: HistorySkeletonInput) => useHistorySkeleton(p), {
      initialProps: base({
        serverListSettled: true,
        sessions: [{ id: "sess-a", messageCount: 78 }],
        wsMessageCount: orphanCount,
        historyLoading: true,
      }),
    });
    expect(result.current).toEqual({ loadingHistory: true, historySurface: "skeleton", slowHistory: false });

    // Even past CAP_MS while canonical GET is still in flight, keep skeleton and flag slowHistory.
    act(() => {
      vi.advanceTimersByTime(HISTORY_SKELETON_CAP_MS);
    });
    expect(result.current).toEqual({ loadingHistory: true, historySurface: "skeleton", slowHistory: true });

    // When canonical GET settles with an error, expose retry error surface instead of hiding behind orphan card.
    rerender(
      base({
        serverListSettled: true,
        sessions: [{ id: "sess-a", messageCount: 78 }],
        wsMessageCount: orphanCount,
        historyLoading: false,
        historyError: new Error("timeout"),
      }),
    );
    expect(result.current).toEqual({ loadingHistory: false, historySurface: "error", slowHistory: false });

    // Once real transcript messages arrive, switch to messages immediately.
    const mergedCount = countSubstantiveHistoryMessages([
      { role: "user" },
      { role: "permission", _resolved: true },
      { role: "assistant" },
    ]);
    rerender(
      base({
        serverListSettled: true,
        sessions: [{ id: "sess-a", messageCount: 78 }],
        wsMessageCount: mergedCount,
        historyLoading: false,
        historyError: null,
      }),
    );
    expect(result.current).toEqual({ loadingHistory: false, historySurface: "messages", slowHistory: false });
  });

  test("命中预取缓存或显式 loadPhase=settled 时跳过 800ms 定时器防闪烁（OCV5-1150）", () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    expect(deriveHistoryLoadPhase(base({ prefetched: true }))).toBe("settled");
    expect(deriveHistoryLoadPhase(base({ historyLoading: true }))).toBe("fetching");
    expect(deriveHistoryLoadPhase(base())).toBe("cold");

    const { result } = renderHook(() => useHistorySkeleton(base({ prefetched: true })));
    expect(result.current).toEqual({ loadingHistory: false, historySurface: "empty", slowHistory: false });
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    setTimeoutSpy.mockRestore();
  });
});
