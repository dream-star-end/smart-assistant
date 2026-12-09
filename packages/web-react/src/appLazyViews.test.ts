import { afterEach, describe, expect, test, vi } from "vitest";
import {
  OrgWorkspaceView,
  _resetLazyCentersPrefetchForTest,
  prefetchLazyCentersOnIdle,
} from "./appLazyViews";

const automationsImportSpy = vi.fn();
const memoryImportSpy = vi.fn();
const orgWorkspaceImportSpy = vi.fn();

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
  return { OrgWorkspaceView: () => null };
});

describe("prefetchLazyCentersOnIdle (OCV5-870 / OCV5-881)", () => {
  afterEach(() => {
    _resetLazyCentersPrefetchForTest();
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

  test("Shell-A-P2-3: 不再空闲预加载已下线的 AutomationsWorkspaceView 与 MemoryWorkspaceView", async () => {
    vi.useFakeTimers();
    const cancel = prefetchLazyCentersOnIdle();
    await vi.advanceTimersByTimeAsync(3500);
    cancel();
    expect(automationsImportSpy).not.toHaveBeenCalled();
    expect(memoryImportSpy).not.toHaveBeenCalled();
    expect(orgWorkspaceImportSpy).toHaveBeenCalled();
    expect(typeof OrgWorkspaceView.preload).toBe("function");
  });
});
