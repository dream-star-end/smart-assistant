import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import ComposerPrediction from "./ComposerPrediction";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ComposerPrediction ResizeObserver rAF debounce (OCV5-1412)", () => {
  test("coalesces same-frame ResizeObserver notifications into one rAF callback and cancels pending frame on unmount", () => {
    const roCallbacks: ResizeObserverCallback[] = [];
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallbacks.push(cb);
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    const pendingFrames = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        pendingFrames.set(id, cb);
        return id;
      }),
    );
    const cancelSpy = vi.fn((id: number) => {
      pendingFrames.delete(id);
    });
    vi.stubGlobal("cancelAnimationFrame", cancelSpy);

    const onShown = vi.fn();
    const { unmount } = render(
      <ComposerPrediction value="" rest="预测文本" large={false} hintId="hint-1" onShown={onShown} />,
    );

    const overlay = screen.getByTestId("composer-prediction");
    expect(observeSpy).toHaveBeenCalledWith(overlay);
    // Initial layout measurement fires synchronously once on mount.
    expect(onShown).toHaveBeenCalledTimes(1);
    onShown.mockClear();

    let mockedScrollHeight = 44;
    Object.defineProperty(overlay, "scrollHeight", {
      configurable: true,
      get: () => mockedScrollHeight,
    });

    // Multiple ResizeObserver notifications in the same frame must not synchronously trigger onShown.
    const roCallback = roCallbacks[0];
    expect(roCallback).toBeDefined();
    roCallback?.([], {} as ResizeObserver);
    mockedScrollHeight = 68;
    roCallback?.([], {} as ResizeObserver);
    expect(onShown).not.toHaveBeenCalled();
    expect(pendingFrames.size).toBe(1);

    // Flushing the scheduled frame reports the latest scrollHeight once.
    const [[firstId, firstCb]] = [...pendingFrames.entries()];
    pendingFrames.delete(firstId);
    firstCb(16);
    expect(onShown).toHaveBeenCalledTimes(1);
    expect(onShown).toHaveBeenCalledWith("预测文本", 68);

    // A new resize notification schedules a fresh rAF; unmounting before it fires cancels rAF and disconnects RO.
    mockedScrollHeight = 92;
    roCallback?.([], {} as ResizeObserver);
    expect(pendingFrames.size).toBe(1);
    const [pendingId] = [...pendingFrames.keys()];

    unmount();
    expect(cancelSpy).toHaveBeenCalledWith(pendingId);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(pendingFrames.size).toBe(0);
    expect(onShown).toHaveBeenCalledTimes(1);
  });
});
