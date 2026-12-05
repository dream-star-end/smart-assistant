import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { paneRequestForSession } from "../components/chat/inspectorState";
import {
  type AppUrlRouteInit,
  useCentersOverlayState,
  useDetailPaneState,
  useDetailPaneSync,
} from "./useCentersOverlayState";

function makeUrlRoute(over: Partial<AppUrlRouteInit> = {}): AppUrlRouteInit {
  return {
    panel: null,
    settingsSection: null,
    tutorialTopic: null,
    tutorialCase: null,
    tutorialCommunity: null,
    tutorialTab: null,
    tutorialWork: null,
    tutorialStep: null,
    ...over,
  };
}

describe("useDetailPaneSync（右侧工作台 B-P0-2）", () => {
  it("跨会话接管浏览器时保留目标会话的 paneRequest 与移动端 paneSheetOpen", () => {
    const setCollapsed = vi.fn();
    const { result, rerender } = renderHook(
      ({ activeId, boardOpen }: { activeId: string | undefined; boardOpen: boolean }) => {
        const pane = useDetailPaneState({
          isWideViewport: false,
          readInitialOpen: () => false,
          writeOpen: () => {},
          widthConfig: { storageKey: "test-pane", min: 360, max: 1120, defaultWidth: 520, edge: "left" },
        });
        pane.activeIdRef.current = activeId ?? null;
        const sync = useDetailPaneSync({
          activeId,
          boardOpen,
          sitesOpen: false,
          projectHome: null,
          demo: false,
          auth: null,
          agentId: "main",
          wsMessageCount: 2,
          viewportClass: "compact",
          isWideViewport: false,
          paneOpen: pane.paneOpen,
          paneSheetOpen: pane.paneSheetOpen,
          paneRequest: pane.paneRequest,
          setPaneRequest: pane.setPaneRequest,
          setPaneActive: pane.setPaneActive,
          setPaneSheetOpen: pane.setPaneSheetOpen,
          setPaneOpen: pane.setPaneOpen,
          setCollapsed,
          closePaneSheet: pane.closePaneSheet,
          openPane: pane.openPane,
          paneToggleRef: pane.paneToggleRef,
          resolveRequestForSession: paneRequestForSession,
        });
        return { pane, sync };
      },
      { initialProps: { activeId: "sess-a", boardOpen: false } },
    );

    // 模拟侧栏跨会话「接管浏览器」：为 sess-b 打开 browser takeover 并切到 sess-b
    act(() => {
      result.current.pane.openPane("browser", null, { takeover: true, expand: true }, "sess-b");
    });
    rerender({ activeId: "sess-b", boardOpen: false });

    expect(result.current.pane.paneRequest?.sessionId).toBe("sess-b");
    expect(result.current.pane.paneRequest?.tab).toBe("browser");
    expect(result.current.pane.paneRequest?.liveBrowser?.takeover).toBe(true);
    expect(result.current.pane.paneSheetOpen).toBe(true);
    expect(result.current.sync.paneRequestHere?.sessionId).toBe("sess-b");

    // 切到无关会话 sess-c 时，旧 sess-b 请求应被清理且关闭移动端抽屉
    rerender({ activeId: "sess-c", boardOpen: false });
    expect(result.current.pane.paneRequest).toBeNull();
    expect(result.current.pane.paneSheetOpen).toBe(false);

    // 打开当前会话后再切入看板工作区，也应清理请求并关闭抽屉
    act(() => {
      result.current.pane.openPane("browser", null, { takeover: true }, "sess-c");
    });
    expect(result.current.pane.paneSheetOpen).toBe(true);
    rerender({ activeId: "sess-c", boardOpen: true });
    expect(result.current.pane.paneRequest).toBeNull();
    expect(result.current.pane.paneSheetOpen).toBe(false);
  });
});

describe("useCentersOverlayState（导航 A-P0-1）", () => {
  it("初始化与 popstate 正确反灌 settingsSection=memory 与移动端详情态", () => {
    const { result } = renderHook(() =>
      useCentersOverlayState(
        makeUrlRoute({ panel: "settings", settingsSection: "memory" }),
        false,
        false,
      ),
    );
    expect(result.current.settingsOpen).toBe(true);
    expect(result.current.settingsSection).toBe("memory");
    expect(result.current.settingsMobileLanding).toBe("detail");

    act(() => {
      result.current.applyPopPanel("settings", null, null, null, {
        tab: null,
        work: null,
        step: null,
        settingsSection: "preferences",
      });
    });
    expect(result.current.settingsOpen).toBe(true);
    expect(result.current.settingsSection).toBe("preferences");
    expect(result.current.settingsMobileLanding).toBe("detail");

    act(() => {
      result.current.applyPopPanel("settings", null, null, null, {
        tab: null,
        work: null,
        step: null,
        settingsSection: null,
      });
    });
    expect(result.current.settingsSection).toBe("account");
    expect(result.current.settingsMobileLanding).toBe("home");
  });
});
