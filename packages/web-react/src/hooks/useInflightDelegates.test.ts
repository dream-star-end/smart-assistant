import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import { fetchInflightDelegatesResult, type InflightDelegateItem } from "../lib/chat/inflightDelegates";
import { cancelInflightDelegate } from "../lib/chat/sessionBackgroundTasks";
import {
  filterVisibleInflightItems,
  readDismissedDelegates,
  TERMINAL_RECENCY_MS,
  useInflightDelegates,
  writeDismissedDelegates,
} from "./useInflightDelegates";

vi.mock("../lib/chat/inflightDelegates", async (original) => ({
  ...await original<typeof import("../lib/chat/inflightDelegates")>(),
  fetchInflightDelegatesResult: vi.fn(),
}));

vi.mock("../lib/chat/sessionBackgroundTasks", async (original) => ({
  ...await original<typeof import("../lib/chat/sessionBackgroundTasks")>(),
  cancelInflightDelegate: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(fetchInflightDelegatesResult).mockReset();
  vi.mocked(cancelInflightDelegate).mockReset();
});

function item(over: Partial<InflightDelegateItem> = {}): InflightDelegateItem {
  return {
    jobId: "dlgjob-1",
    runId: "dlg-1",
    agentId: "coding-assistant",
    goal: "goal",
    state: "running",
    liveHint: "",
    updatedAt: 1_000_000,
    parentSessionKey: "agent:main:webchat:dm:web-1",
    ...over,
  };
}

const none = new Set<string>();

test("the HUD skips roundtable internals but keeps ordinary background jobs", () => {
  const ordinary = item();
  expect(filterVisibleInflightItems(
    [item({ runId: "dlg-rt-planner" }), item({ runId: "dlg-rt-member", state: "completed" }), ordinary],
    { dismissed: none, seenLive: none, now: ordinary.updatedAt },
  )).toEqual([ordinary]);
});

describe("inflight read failures", () => {
  const auth = createMemoryAuthSession(() => {}, "tok");

  test("keeps confirmed jobs after a failed read and polls again after backoff", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const running = item({ updatedAt: Date.now() });
    const completed = { ...running, state: "completed" as const };
    vi.mocked(fetchInflightDelegatesResult)
      .mockResolvedValueOnce({ ok: true, items: [running] })
      .mockResolvedValueOnce({ ok: false, notFound: false })
      .mockResolvedValueOnce({ ok: true, items: [completed] });
    const { result } = renderHook(() => useInflightDelegates({ sessionId: "s1", messages: [], enabled: true, auth }));
    await act(async () => {});
    expect(result.current.items).toEqual([running]);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(result.current.items).toEqual([running]);
    expect(result.current.degraded).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(29_999));
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.items).toEqual([completed]);
    expect(result.current.degraded).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(3);
  });

  test("an initial failure also retries, with backoff capped at 60 seconds", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.mocked(fetchInflightDelegatesResult).mockResolvedValue({ ok: false, notFound: false });
    const { result } = renderHook(() => useInflightDelegates({ sessionId: "s1", messages: [], enabled: true, auth }));
    await act(async () => {});
    expect(result.current.degraded).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(4);
  });

  test("a missing route retains confirmed jobs but keeps the existing no-retry contract", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const running = item();
    vi.mocked(fetchInflightDelegatesResult)
      .mockResolvedValueOnce({ ok: true, items: [running] })
      .mockResolvedValueOnce({ ok: false, notFound: true });
    const { result } = renderHook(() => useInflightDelegates({ sessionId: "s1", messages: [], enabled: true, auth }));
    await act(async () => {});
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(result.current.items).toEqual([running]);
    expect(result.current.degraded).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(2);
  });
});

describe("filterVisibleInflightItems", () => {
  test("running items always visible", () => {
    const out = filterVisibleInflightItems([item()], { dismissed: none, seenLive: none, now: 0 });
    expect(out).toHaveLength(1);
  });

  test("dismissed terminal item hidden", () => {
    const out = filterVisibleInflightItems([item({ state: "completed" })], {
      dismissed: new Set(["dlgjob-1"]),
      seenLive: none,
      now: 1_000_000,
    });
    expect(out).toHaveLength(0);
  });

  test("stale terminal item from an old session is not pinned on open", () => {
    const now = 1_000_000 + TERMINAL_RECENCY_MS + 1;
    const out = filterVisibleInflightItems([item({ state: "completed" })], {
      dismissed: none,
      seenLive: none,
      now,
    });
    expect(out).toHaveLength(0);
  });

  test("recent terminal item is visible", () => {
    const now = 1_000_000 + TERMINAL_RECENCY_MS - 1;
    const out = filterVisibleInflightItems([item({ state: "failed" })], {
      dismissed: none,
      seenLive: none,
      now,
    });
    expect(out).toHaveLength(1);
  });

  test("terminal item this tab watched running stays visible past the window", () => {
    const now = 1_000_000 + TERMINAL_RECENCY_MS * 10;
    const out = filterVisibleInflightItems([item({ state: "completed" })], {
      dismissed: none,
      seenLive: new Set(["dlgjob-1"]),
      now,
    });
    expect(out).toHaveLength(1);
  });
});

function memoryStorage(): Storage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => {
      data.delete(k);
    },
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

describe("dismissed 持久化(H-14)", () => {
  test("按会话读写;空集合删键;换会话互不串", () => {
    const storage = memoryStorage();
    writeDismissedDelegates("s1", new Set(["a", "b"]), storage);
    expect(readDismissedDelegates("s1", storage)).toEqual(new Set(["a", "b"]));
    expect(readDismissedDelegates("s2", storage)).toEqual(new Set());
    writeDismissedDelegates("s1", new Set(), storage);
    expect(storage.data.size).toBe(0);
  });

  test("无 sessionId / 存储不可用 / 脏数据 → 退化成空集合,不抛", () => {
    expect(readDismissedDelegates(null, memoryStorage())).toEqual(new Set());
    expect(readDismissedDelegates("s1", null)).toEqual(new Set());
    const storage = memoryStorage();
    storage.setItem("oc_inflight_dismissed:s1", "{not json");
    expect(readDismissedDelegates("s1", storage)).toEqual(new Set());
    storage.setItem("oc_inflight_dismissed:s1", JSON.stringify([1, "", "ok", null]));
    expect(readDismissedDelegates("s1", storage)).toEqual(new Set(["ok"]));
    const throwing = {
      ...memoryStorage(),
      setItem: () => {
        throw new Error("quota");
      },
    } as unknown as Storage;
    expect(() => writeDismissedDelegates("s1", new Set(["a"]), throwing)).not.toThrow();
  });

  test("超过 64 条只保留最近的 64 条", () => {
    const storage = memoryStorage();
    const many = new Set(Array.from({ length: 70 }, (_, i) => `job-${i}`));
    writeDismissedDelegates("s1", many, storage);
    const back = readDismissedDelegates("s1", storage);
    expect(back.size).toBe(64);
    expect(back.has("job-69")).toBe(true);
    expect(back.has("job-0")).toBe(false);
  });
});

describe("refreshTrigger & cancel (OCV5-844)", () => {
  const auth = createMemoryAuthSession(() => {}, "tok");

  test("进会话时为空，refreshTrigger 递增后带节流补拉并恢复轮询", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const running = item({ updatedAt: Date.now() });
    const completed = { ...running, state: "completed" as const };
    vi.mocked(fetchInflightDelegatesResult)
      .mockResolvedValueOnce({ ok: true, items: [] })
      .mockResolvedValueOnce({ ok: true, items: [running] })
      .mockResolvedValueOnce({ ok: true, items: [completed] });

    const { result, rerender } = renderHook(
      ({ refreshTrigger }) =>
        useInflightDelegates({ sessionId: "s1", messages: [], enabled: true, auth, refreshTrigger }),
      { initialProps: { refreshTrigger: 0 } },
    );
    await act(async () => {});
    expect(result.current.items).toEqual([]);
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(1);

    // 2s 节流窗内连发两次 trigger，只合并成一次尾沿补拉
    rerender({ refreshTrigger: 1 });
    rerender({ refreshTrigger: 2 });
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(2);
    expect(result.current.items).toEqual([running]);

    // 捕到运行中项后自动进入 15s 轮询
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(3);
    expect(result.current.items).toEqual([completed]);
  });

  test("cancel 调用单条取消接口成功后立即重拉刷新状态", async () => {
    const running = item({ updatedAt: Date.now() });
    const cancelled = { ...running, state: "cancelled" as const, resultSummary: "用户取消" };
    vi.mocked(fetchInflightDelegatesResult)
      .mockResolvedValueOnce({ ok: true, items: [running] })
      .mockResolvedValueOnce({ ok: true, items: [cancelled] });
    vi.mocked(cancelInflightDelegate).mockResolvedValueOnce({
      ok: true,
      cancelled: true,
      state: "cancelled",
    });

    const { result } = renderHook(() =>
      useInflightDelegates({ sessionId: "s1", messages: [], enabled: true, auth }),
    );
    await act(async () => {});
    expect(result.current.items).toEqual([running]);

    let ok = false;
    await act(async () => {
      ok = await result.current.cancel("dlgjob-1");
    });
    expect(ok).toBe(true);
    expect(cancelInflightDelegate).toHaveBeenCalledWith("s1", "dlgjob-1", auth);
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(2);
    expect(result.current.items).toEqual([cancelled]);
  });

  test("cancel 失败时返回 false 且不误触发额外拉取", async () => {
    const running = item({ updatedAt: Date.now() });
    vi.mocked(fetchInflightDelegatesResult).mockResolvedValueOnce({ ok: true, items: [running] });
    vi.mocked(cancelInflightDelegate).mockResolvedValueOnce({ ok: false, cancelled: false });

    const { result } = renderHook(() =>
      useInflightDelegates({ sessionId: "s1", messages: [], enabled: true, auth }),
    );
    await act(async () => {});

    let ok = true;
    await act(async () => {
      ok = await result.current.cancel("dlgjob-1");
    });
    expect(ok).toBe(false);
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(1);
  });

  test("R2: 150ms switch debounce coalesces 5 rapid session switches and aborted intermediate fetch never marks degraded", async () => {
    vi.useFakeTimers();
    const signals: Array<AbortSignal | undefined> = [];
    vi.mocked(fetchInflightDelegatesResult).mockImplementation((_sessionId, _auth, signal) => {
      signals.push(signal);
      return new Promise((resolve) => {
        if (signals.length === 1) {
          signal?.addEventListener("abort", () => {
            resolve({ ok: false, notFound: false, aborted: true });
          });
          return;
        }
        resolve({ ok: true, items: [] });
      });
    });

    const { result, rerender } = renderHook(
      ({ sessionId }) =>
        useInflightDelegates({ sessionId, messages: [], enabled: true, auth }),
      { initialProps: { sessionId: "s0" } },
    );
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(1);

    for (const id of ["s1", "s2", "s3", "s4", "s5"]) {
      rerender({ sessionId: id });
      await act(() => vi.advanceTimersByTimeAsync(40));
    }
    expect(signals[0]?.aborted).toBe(true);
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(1);
    expect(result.current.degraded).toBe(false);

    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(fetchInflightDelegatesResult).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetchInflightDelegatesResult).mock.calls[1]?.[0]).toBe("s5");
    expect(result.current.degraded).toBe(false);
  });
});
