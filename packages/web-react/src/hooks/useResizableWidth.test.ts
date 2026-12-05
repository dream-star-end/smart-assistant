import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DETAIL_PANE_WIDTH } from "../components/InspectorPanel";
import { useCentersOverlayState, useDetailPaneState } from "./useCentersOverlayState";
import { getLiveResizableWidth, subscribeResizableWidth, useResizableWidth } from "./useResizableWidth";
import { useSidebarWidth } from "./useSidebarWidth";

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.body.style.cursor = "";
  document.body.style.userSelect = "";
  vi.restoreAllMocks();
});

for (const m of ["setPointerCapture", "releasePointerCapture"] as const) {
  if (!(m in Element.prototype)) {
    Object.defineProperty(Element.prototype, m, { value: () => {}, configurable: true, writable: true });
  }
}

describe("useResizableWidth(详情面板:把手在左缘)", () => {
  test("默认宽、读回记忆并夹回范围", () => {
    expect(renderHook(() => useResizableWidth(DETAIL_PANE_WIDTH)).result.current.width).toBe(440);
    cleanup();
    localStorage.setItem(DETAIL_PANE_WIDTH.storageKey, "9999");
    expect(renderHook(() => useResizableWidth(DETAIL_PANE_WIDTH)).result.current.width).toBe(DETAIL_PANE_WIDTH.max);
  });

  test("往左拖变宽、松手落盘;键盘 ← 变宽 → 变窄;双击复位", () => {
    const { result } = renderHook(() => useResizableWidth(DETAIL_PANE_WIDTH));
    const handle = document.createElement("div");
    document.body.appendChild(handle);
    act(() => {
      result.current.onResizeStart({
        button: 0,
        detail: 1,
        pointerId: 1,
        clientX: 800,
        currentTarget: handle,
        preventDefault() {},
      } as unknown as import("react").PointerEvent);
    });
    act(() => {
      document.dispatchEvent(new PointerEvent("pointermove", { clientX: 700, pointerId: 1 }));
      document.dispatchEvent(new PointerEvent("pointerup", { clientX: 700, pointerId: 1 }));
    });
    expect(result.current.width).toBe(540);
    expect(localStorage.getItem(DETAIL_PANE_WIDTH.storageKey)).toBe("540");
    const key = (k: string) =>
      act(() => {
        result.current.onResizeKeyDown({ key: k, shiftKey: false, preventDefault() {} } as unknown as import("react").KeyboardEvent);
      });
    key("ArrowLeft");
    expect(result.current.width).toBe(556);
    key("ArrowRight");
    key("ArrowRight");
    expect(result.current.width).toBe(524);
    act(() => {
      result.current.onResizeStart({
        button: 0,
        detail: 2,
        pointerId: 2,
        clientX: 0,
        currentTarget: handle,
        preventDefault() {},
      } as unknown as import("react").PointerEvent);
    });
    expect(result.current.width).toBe(440);
    handle.remove();
  });

  test("B-P1-3: 动态 max 收敛同步到 width / End 键 / 拖拽起点，往左拖超上限后立即往右回拖无死区", () => {
    localStorage.setItem(DETAIL_PANE_WIDTH.storageKey, "700");
    const { result, rerender } = renderHook(
      ({ max }) => useResizableWidth({ ...DETAIL_PANE_WIDTH, max }),
      { initialProps: { max: 760 } },
    );
    expect(result.current.width).toBe(700);
    expect(result.current.max).toBe(760);

    // 侧栏拉宽或视口收窄导致动态 max 降到 480：width 立刻收敛到 480（单一真相源）
    rerender({ max: 480 });
    expect(result.current.width).toBe(480);
    expect(result.current.max).toBe(480);

    // 往左拖 200px 超过上限后松手，再往右拖 30px 立刻缩到 450px（零死区）
    const handle = document.createElement("div");
    document.body.appendChild(handle);
    act(() => {
      result.current.onResizeStart({
        button: 0,
        detail: 1,
        pointerId: 11,
        clientX: 600,
        currentTarget: handle,
        preventDefault() {},
      } as unknown as import("react").PointerEvent);
    });
    act(() => {
      document.dispatchEvent(new PointerEvent("pointermove", { clientX: 400, pointerId: 11 }));
      document.dispatchEvent(new PointerEvent("pointerup", { clientX: 400, pointerId: 11 }));
    });
    expect(result.current.width).toBe(480);

    act(() => {
      result.current.onResizeStart({
        button: 0,
        detail: 1,
        pointerId: 12,
        clientX: 400,
        currentTarget: handle,
        preventDefault() {},
      } as unknown as import("react").PointerEvent);
    });
    act(() => {
      document.dispatchEvent(new PointerEvent("pointermove", { clientX: 430, pointerId: 12 }));
      document.dispatchEvent(new PointerEvent("pointerup", { clientX: 430, pointerId: 12 }));
    });
    expect(result.current.width).toBe(450);

    // 键盘 End 到达动态上限 480，Home 回到 min
    act(() => {
      result.current.onResizeKeyDown({ key: "End", shiftKey: false, preventDefault() {} } as unknown as import("react").KeyboardEvent);
    });
    expect(result.current.width).toBe(480);
    act(() => {
      result.current.onResizeKeyDown({ key: "Home", shiftKey: false, preventDefault() {} } as unknown as import("react").KeyboardEvent);
    });
    expect(result.current.width).toBe(DETAIL_PANE_WIDTH.min);
    handle.remove();
  });

  test("B-P1-3: live width 订阅可实时感知侧栏宽度变化并在卸载时清理", () => {
    const onNotify = vi.fn();
    const unsub = subscribeResizableWidth("oc_test_sidebar_sync", onNotify);
    const { result, unmount } = renderHook(() =>
      useResizableWidth({
        storageKey: "oc_test_sidebar_sync",
        defaultWidth: 268,
        min: 220,
        max: 460,
        edge: "right",
      }),
    );
    expect(getLiveResizableWidth("oc_test_sidebar_sync")).toBe(268);
    act(() => {
      result.current.onResizeKeyDown({ key: "ArrowRight", shiftKey: true, preventDefault() {} } as unknown as import("react").KeyboardEvent);
    });
    expect(getLiveResizableWidth("oc_test_sidebar_sync")).toBe(332);
    expect(onNotify).toHaveBeenCalled();
    unmount();
    expect(getLiveResizableWidth("oc_test_sidebar_sync")).toBeUndefined();
    unsub();
  });

  test("B-P1-3: useDetailPaneState 与侧栏拖宽/折叠态保持单一真相源，同步收敛 paneWidth.width 与 max", () => {
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true, writable: true });
    localStorage.setItem(DETAIL_PANE_WIDTH.storageKey, "750");
    try {
      const { result } = renderHook(() => {
        const overlays = useCentersOverlayState(
          {
            panel: null,
            tutorialTopic: null,
            tutorialCase: null,
            tutorialCommunity: null,
            tutorialTab: null,
            tutorialWork: null,
            tutorialStep: null,
          },
          true,
        );
        const sidebar = useSidebarWidth();
        const pane = useDetailPaneState({
          isWideViewport: true,
          readInitialOpen: () => true,
          writeOpen: () => {},
          widthConfig: DETAIL_PANE_WIDTH,
        });
        return { overlays, sidebar, pane };
      });

      // 默认侧栏未折叠(268px)：1280 - 268 - 420 = 592px，右栏 750px 同步收敛为 592px
      expect(result.current.pane.paneWidth.max).toBe(592);
      expect(result.current.pane.paneWidth.width).toBe(592);

      // 左侧栏拉宽到 420px（Shift+→ 多次）：1280 - 420 - 420 = 440px
      act(() => {
        result.current.sidebar.onResizeKeyDown({
          key: "End",
          shiftKey: false,
          preventDefault() {},
        } as unknown as import("react").KeyboardEvent);
      });
      // sidebar max = 460 -> 1280 - 460 - 420 = 400px
      expect(result.current.sidebar.width).toBe(460);
      expect(result.current.pane.paneWidth.max).toBe(400);
      expect(result.current.pane.paneWidth.width).toBe(400);

      // 折叠左侧栏（effectiveSidebarWidth = 0）：上限放开到 floor(1280 * 0.62) = 793px，右栏无损恢复到 750px
      act(() => {
        result.current.overlays.setCollapsed(true);
      });
      expect(result.current.pane.paneWidth.max).toBe(793);
      expect(result.current.pane.paneWidth.width).toBe(750);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: prevInnerWidth, configurable: true, writable: true });
    }
  });
});
