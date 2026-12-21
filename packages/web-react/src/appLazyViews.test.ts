import { afterEach, describe, expect, test, vi } from "vitest";
import {
  OrgWorkspaceView,
  PREFETCH_MAX_CONCURRENCY,
  _resetLazyCentersPrefetchForTest,
  prefetchLazyCentersOnIdle,
} from "./appLazyViews";

const automationsImportSpy = vi.fn();
const memoryImportSpy = vi.fn();
const orgWorkspaceImportSpy = vi.fn();

const concurrencyTracker = {
  inFlight: 0,
  maxInFlight: 0,
  track<T>(val: T): Promise<T> {
    this.inFlight += 1;
    if (this.inFlight > this.maxInFlight) this.maxInFlight = this.inFlight;
    return Promise.resolve().then(() => {
      this.inFlight -= 1;
      return val;
    });
  },
  reset() {
    this.inFlight = 0;
    this.maxInFlight = 0;
  },
};

vi.mock("./components/lazyModelSelectorPanel", () => ({
  preloadModelSelectorPanel: () => concurrencyTracker.track({}),
}));
vi.mock("./components/AppDialogs", () => concurrencyTracker.track({ AppDialogsAdapter: () => null }));
vi.mock("./components/ImageViewer", () => concurrencyTracker.track({ ImageViewer: () => null }));
vi.mock("./components/chat/PinnedHudStack", () => concurrencyTracker.track({ PinnedHudStack: () => null }));
vi.mock("./components/SettingsCenter", () => concurrencyTracker.track({ SettingsCenter: () => null }));
vi.mock("./components/TutorialCenter", () => concurrencyTracker.track({ TutorialCenter: () => null }));
vi.mock("./components/MediaTaskCenter", () => concurrencyTracker.track({ MediaTaskCenter: () => null }));
vi.mock("./components/manage/ExpertsWorkspaceView", () => concurrencyTracker.track({ ExpertsWorkspaceView: () => null }));
vi.mock("./components/manage/SkillsWorkspaceView", () => concurrencyTracker.track({ SkillsWorkspaceView: () => null }));
vi.mock("./components/library/LibraryWorkspaceView", () => concurrencyTracker.track({ LibraryWorkspaceView: () => null }));
vi.mock("./components/manage/PluginsWorkspaceView", () => concurrencyTracker.track({ PluginsWorkspaceView: () => null }));
vi.mock("./components/sites/SitesWorkspaceView", () => concurrencyTracker.track({ SitesWorkspaceView: () => null }));
vi.mock("./components/taskboard/TaskboardView", () => concurrencyTracker.track({ TaskboardView: () => null }));

vi.mock("./components/manage/AutomationsWorkspaceView", () => {
  automationsImportSpy();
  return { AutomationsWorkspaceView: () => null };
});

vi.mock("./components/manage/MemoryWorkspaceView", () => {
  memoryImportSpy();
  return { MemoryWorkspaceView: () => null };
});

vi.mock("./components/org/OrgWorkspaceView", () => {
  orgWorkspaceImportSpy();
  return concurrencyTracker.track({ OrgWorkspaceView: () => null });
});

describe("prefetchLazyCentersOnIdle (OCV5-870 / OCV5-881)", () => {
  afterEach(() => {
    _resetLazyCentersPrefetchForTest();
    concurrencyTracker.reset();
    automationsImportSpy.mockClear();
    memoryImportSpy.mockClear();
    orgWorkspaceImportSpy.mockClear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test("schedules once, cancels cleanly before idle fire, and allows re-scheduling after cancel", () => {
    vi.useFakeTimers();
    const cancel = prefetchLazyCentersOnIdle();
    // Second call while pending is a no-op
    const cancelDup = prefetchLazyCentersOnIdle();
    expect(typeof cancel).toBe("function");
    expect(typeof cancelDup).toBe("function");

    // Cancelling before firing resets the guard so a subsequent authenticated mount can schedule
    cancel();
    const cancelSecond = prefetchLazyCentersOnIdle();
    vi.advanceTimersByTime(3500);
    // Cancelling after fire is a safe no-op
    cancelSecond();
  });

  test("Shell-A-P2-3: 不再空闲预加载已下线的 AutomationsWorkspaceView 与 MemoryWorkspaceView，且限并发 <= 2", async () => {
    vi.useFakeTimers();
    const cancel = prefetchLazyCentersOnIdle();
    await vi.advanceTimersByTimeAsync(3500);
    cancel();
    expect(automationsImportSpy).not.toHaveBeenCalled();
    expect(memoryImportSpy).not.toHaveBeenCalled();
    expect(orgWorkspaceImportSpy).toHaveBeenCalled();
    expect(concurrencyTracker.maxInFlight).toBeLessThanOrEqual(PREFETCH_MAX_CONCURRENCY);
    expect(typeof OrgWorkspaceView.preload).toBe("function");
  });

  test("OCV5-1484: 省流模式下不预取懒块，且并发上限 <= 2", async () => {
    expect(PREFETCH_MAX_CONCURRENCY).toBeLessThanOrEqual(2);
    vi.useFakeTimers();
    const origConn = (navigator as Navigator & { connection?: unknown }).connection;
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true, effectiveType: "4g" },
    });
    try {
      const cancel = prefetchLazyCentersOnIdle();
      await vi.advanceTimersByTimeAsync(4000);
      cancel();
      expect(orgWorkspaceImportSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        value: origConn,
      });
    }
  });
});
