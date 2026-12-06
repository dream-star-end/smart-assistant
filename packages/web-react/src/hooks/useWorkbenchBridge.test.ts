import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaneRequest } from "../components/chat/inspectorState";
import { dispatchOpenInWorkbench } from "../lib/workbenchOpen";
import { useWorkbenchBridge } from "./useWorkbenchBridge";

describe("useWorkbenchBridge (Shell-B-P2-1)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("同毫秒连续触发 oc:open-workbench 时 nonce 严格单调递增，避免碰撞丢失", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    const setPaneRequest = vi.fn();
    const setPaneOpen = vi.fn();
    const setPaneSheetOpen = vi.fn();

    renderHook(() =>
      useWorkbenchBridge({
        demo: false,
        activeId: "sess-1",
        activeIdRef: { current: "sess-1" },
        isWideRef: { current: true },
        setPaneRequest,
        setPaneOpen,
        setPaneSheetOpen,
        serviceTier: null,
        setServiceTier: vi.fn(),
      }),
    );

    dispatchOpenInWorkbench({ tab: "outputs", path: "a.md", title: "A" });
    dispatchOpenInWorkbench({ tab: "outputs", path: "b.md", title: "B" });
    dispatchOpenInWorkbench({ tab: "browser" });

    expect(setPaneRequest).toHaveBeenCalledTimes(3);
    const req1 = setPaneRequest.mock.calls[0][0] as PaneRequest;
    const req2 = setPaneRequest.mock.calls[1][0] as PaneRequest;
    const req3 = setPaneRequest.mock.calls[2][0] as PaneRequest;

    expect(req1.nonce).toBe(1_700_000_000_000);
    expect(req2.nonce).toBe(1_700_000_000_001);
    expect(req3.nonce).toBe(1_700_000_000_002);
    expect(req2.nonce).toBeGreaterThan(req1.nonce);
    expect(req3.nonce).toBeGreaterThan(req2.nonce);
    expect(setPaneOpen).toHaveBeenCalledTimes(3);
  });
});
