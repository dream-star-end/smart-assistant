import { afterEach, describe, expect, test, vi } from "vitest";
import {
  _resetMarkdownIdlePrefetchForTest,
  MARKDOWN_IDLE_FALLBACK_MS,
  MARKDOWN_IDLE_PREFETCH_TIMEOUT_MS,
  prefetchMarkdownImpl,
  prefetchMarkdownOnIdle,
} from "./Markdown";

afterEach(() => {
  _resetMarkdownIdlePrefetchForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("prefetchMarkdownOnIdle", () => {
  test("使用 requestIdleCallback 空闲预加载并在卸载时正确取消", async () => {
    vi.resetModules();
    const idleCallbacks: Array<() => void> = [];
    const ric = vi.fn((cb: () => void) => {
      idleCallbacks.push(cb);
      return 101;
    });
    const cic = vi.fn();
    vi.stubGlobal("requestIdleCallback", ric);
    vi.stubGlobal("cancelIdleCallback", cic);

    const mod = await import("./Markdown");
    const cancel = mod.prefetchMarkdownOnIdle();
    expect(ric).toHaveBeenCalledTimes(1);
    expect(ric).toHaveBeenCalledWith(expect.any(Function), {
      timeout: MARKDOWN_IDLE_PREFETCH_TIMEOUT_MS,
    });

    // 重复调用去重，不重复注册 idle callback
    mod.prefetchMarkdownOnIdle();
    expect(ric).toHaveBeenCalledTimes(1);

    // 触发前取消会调 cancelIdleCallback，并允许后续重新调度
    cancel();
    expect(cic).toHaveBeenCalledWith(101);

    const cancel2 = mod.prefetchMarkdownOnIdle();
    expect(ric).toHaveBeenCalledTimes(2);
    idleCallbacks.at(-1)!();
    // 已触发后取消为安全 no-op
    cancel2();
    expect(cic).toHaveBeenCalledTimes(1);
  });

  test("无 requestIdleCallback 环境退化到短 fallback timeout 并支持取消", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.stubGlobal("cancelIdleCallback", undefined);

    const mod = await import("./Markdown");
    const cancelEarly = mod.prefetchMarkdownOnIdle();
    cancelEarly();
    await vi.advanceTimersByTimeAsync(MARKDOWN_IDLE_FALLBACK_MS + 50);

    // 重新调度并让 fallback 定时器触发预加载
    const cancelAfter = mod.prefetchMarkdownOnIdle();
    await vi.advanceTimersByTimeAsync(MARKDOWN_IDLE_FALLBACK_MS + 10);
    cancelAfter();

    // 预加载完成后，prefetchMarkdownImpl 应返回可用模块且同一 promise 复用
    const first = mod.prefetchMarkdownImpl();
    const second = mod.prefetchMarkdownImpl();
    expect(second).toBe(first);
    const loaded = await first;
    expect(typeof loaded.default).toBe("function");
  });

  test("SSR（无 window）环境下安全 no-op 不抛错", () => {
    vi.stubGlobal("window", undefined);
    const cancel = prefetchMarkdownOnIdle();
    expect(() => cancel()).not.toThrow();
  });
});

describe("prefetchMarkdownImpl", () => {
  test("进会话预取会加载 MarkdownImpl chunk，且同一 promise 复用", async () => {
    const first = prefetchMarkdownImpl();
    const second = prefetchMarkdownImpl();
    expect(second).toBe(first);
    const mod = await first;
    expect(typeof mod.default).toBe("function");
  });
});
