import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { paneRequestForSession } from "../components/chat/inspectorState";
import {
  type AppUrlRouteInit,
  createCentersOverlayController,
  createProjectOverlayController,
  useCentersOverlayState,
  useDetailPaneState,
  useDetailPaneSync,
  useProjectOverlayState,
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

  it("OverlayStore 原子批量更新（applyPopPanel / resetForAccountSwitch 仅触发单次订阅通知）并维持 mounted 粘性标记", () => {
    const ctrl = createCentersOverlayController(makeUrlRoute(), false);
    const listener = vi.fn();
    const unsub = ctrl.store.subscribe(listener);

    ctrl.actions.setPaletteOpen(true);
    expect(ctrl.store.getSnapshot().paletteOpen).toBe(true);
    expect(ctrl.store.getSnapshot().paletteMounted).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    // 重复设为同值不触发通知
    ctrl.actions.setPaletteOpen(true);
    expect(listener).toHaveBeenCalledTimes(1);

    ctrl.actions.setPaletteOpen(false);
    expect(ctrl.store.getSnapshot().paletteOpen).toBe(false);
    expect(ctrl.store.getSnapshot().paletteMounted).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);

    // 原子更新：applyPopPanel 同时改 7 个字段但仅通知 1 次
    listener.mockClear();
    ctrl.actions.applyPopPanel("help", "chat-basics", null, "post-1", {
      tab: "blog",
      work: "planet",
      step: 2,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ctrl.store.getSnapshot().tutorialOpen).toBe(true);
    expect(ctrl.store.getSnapshot().tutorialTopic).toBe("chat-basics");
    expect(ctrl.store.getSnapshot().tutorialTab).toBe("blog");

    // 关闭 tutorialOpen 自动清理 blogRequest
    ctrl.actions.setBlogRequest({ kind: "mine", nonce: 1 });
    ctrl.actions.setTutorialOpen(false);
    expect(ctrl.store.getSnapshot().blogRequest).toBeNull();

    // resetForAccountSwitch 原子清理多字段，仅通知 1 次
    ctrl.actions.setSettingsOpen(true);
    ctrl.actions.setChangelogOpen(true);
    ctrl.actions.setOrgOpen(true);
    listener.mockClear();
    const clearJobs = vi.fn();
    ctrl.actions.resetForAccountSwitch(clearJobs);
    expect(clearJobs).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ctrl.store.getSnapshot().settingsOpen).toBe(false);
    expect(ctrl.store.getSnapshot().changelogOpen).toBe(false);
    expect(ctrl.store.getSnapshot().orgOpen).toBe(false);

    unsub();
  });

  it("useProjectOverlayState 通过 store 派生 mounted 标记并在切换账号时清理 saveToProject", () => {
    const projectCtrl = createProjectOverlayController();
    projectCtrl.actions.setCreateProjectFrom({ title: "新项目" });
    expect(projectCtrl.store.getSnapshot().createProjectMounted).toBe(true);
    projectCtrl.actions.setCreateProjectFrom(null);
    expect(projectCtrl.store.getSnapshot().createProjectMounted).toBe(true);

    const { result, rerender } = renderHook(({ uid }: { uid?: string }) => useProjectOverlayState(uid), {
      initialProps: { uid: "u1" },
    });
    act(() => {
      result.current.setUngroupedAssetsOpen(true);
      result.current.setSaveToProject({
        kind: "skill",
        text: "body",
        sessionId: "s1",
        boardProjectId: "b1",
        projectName: "测试项目",
        auth: null as unknown as Parameters<typeof result.current.setSaveToProject>[0] extends infer T
          ? T extends { auth: infer A }
            ? A
            : never
          : never,
        epoch: 1,
        nonce: 1,
      });
    });
    expect(result.current.projectSettingsOpen).toBe(true);
    expect(result.current.projectSettingsMounted).toBe(true);
    expect(result.current.saveToProjectMounted).toBe(true);

    rerender({ uid: "u2" });
    expect(result.current.saveToProject).toBeNull();
    expect(result.current.saveToProjectMounted).toBe(true);
  });
});
