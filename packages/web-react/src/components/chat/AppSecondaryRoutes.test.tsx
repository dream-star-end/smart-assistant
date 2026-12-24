import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { Session } from "../../lib/types";
import { WorkspacePageShell } from "../ui/WorkspacePageShell";
import {
  AppDetailInspectorPaneContent,
  AppDynamicOverlaysContent,
  AppNonChatWorkspaceBranch,
} from "./AppSecondaryRoutes";
import type {
  AppDetailInspectorPaneProps,
  AppRouterViews,
  AppWorkspaceMainBranchProps,
  AppWorkspaceOverlaysProps,
} from "../AppViewportRouter";

const mockGetSession = vi.fn();

vi.mock("../../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getSession: (...args: unknown[]) => mockGetSession(...args),
    },
  };
});

afterEach(() => {
  cleanup();
  mockGetSession.mockReset();
});

const auth = createMemoryAuthSession(() => {}, "token");

function makeSession(id: string): Session {
  return {
    id,
    title: `会话 ${id}`,
    ownerUserId: "u1",
    updatedAt: "2026-12-06T00:00:00.000Z",
    messageCount: 2,
  };
}

function makeViews(overrides?: Partial<AppRouterViews>): AppRouterViews {
  const Stub = () => null;
  return {
    BootSplash: Stub,
    SplashFallback: () => <div>loading</div>,
    AccountSwitchNotice: Stub,
    Landing: Stub,
    AuthGate: Stub,
    DesktopEnrollPage: Stub,
    StudioApp: Stub,
    TutorialCenter: Stub,
    TaskboardView: (({ onOpenSession }: { onOpenSession?: (id: string) => void }) => (
      <WorkspacePageShell title="我的任务">
        <button type="button" onClick={() => onOpenSession?.("missing-sess")}>
          打开缺失会话
        </button>
        <button type="button" onClick={() => onOpenSession?.("older-sess")}>
          打开未缓存历史会话
        </button>
      </WorkspacePageShell>
    )) as unknown as AppRouterViews["TaskboardView"],
    SitesWorkspaceView: (({
      onApplyLiveEdit,
    }: {
      onApplyLiveEdit?: (
        site: { slug: string; title: string; originSessionId?: string | null },
        prompt: string,
        opts?: { autoSend?: boolean },
      ) => void;
    }) => (
      <WorkspacePageShell title="网站">
        <button
          type="button"
          onClick={() =>
            onApplyLiveEdit?.(
              { slug: "demo-site", title: "演示站", originSessionId: "s-idle" },
              "把标题改大",
              { autoSend: true },
            )
          }
        >
          直发到空闲会话
        </button>
        <button
          type="button"
          onClick={() =>
            onApplyLiveEdit?.(
              { slug: "demo-site", title: "演示站", originSessionId: "s-busy" },
              "把按钮改红",
              { autoSend: true },
            )
          }
        >
          直发到繁忙会话
        </button>
        <button
          type="button"
          onClick={() =>
            onApplyLiveEdit?.(
              { slug: "demo-site", title: "演示站", originSessionId: "s-idle" },
              "放入输入框微调",
              { autoSend: false },
            )
          }
        >
          仅预填
        </button>
      </WorkspacePageShell>
    )) as unknown as AppRouterViews["SitesWorkspaceView"],
    LibraryWorkspaceView: (({ onOpenSession }: { onOpenSession?: (id: string) => void }) => (
      <WorkspacePageShell title="资料库">
        <button type="button" onClick={() => onOpenSession?.("older-sess")}>
          定位历史会话
        </button>
      </WorkspacePageShell>
    )) as unknown as AppRouterViews["LibraryWorkspaceView"],
    ExpertsWorkspaceView: (({ auth: a }: { auth: unknown }) => (
      <WorkspacePageShell title="专家">
        <div data-testid="experts-auth-state">{a ? "authed" : "guest-guide"}</div>
      </WorkspacePageShell>
    )) as unknown as AppRouterViews["ExpertsWorkspaceView"],
    SkillsWorkspaceView: (({ auth: a }: { auth: unknown }) => (
      <WorkspacePageShell title="技能">
        <div data-testid="skills-auth-state">{a ? "authed" : "guest-guide"}</div>
      </WorkspacePageShell>
    )) as unknown as AppRouterViews["SkillsWorkspaceView"],
    PluginsWorkspaceView: (({ auth: a }: { auth: unknown }) => (
      <WorkspacePageShell title="插件">
        <div data-testid="plugins-auth-state">{a ? "authed" : "guest-guide"}</div>
      </WorkspacePageShell>
    )) as unknown as AppRouterViews["PluginsWorkspaceView"],
    AutomationsWorkspaceView: (() => (
      <WorkspacePageShell title="自动化">
        <div>自动化内容</div>
      </WorkspacePageShell>
    )) as unknown as AppRouterViews["AutomationsWorkspaceView"],
    MemoryWorkspaceView: (() => (
      <WorkspacePageShell title="记忆管理">
        <div>记忆内容</div>
      </WorkspacePageShell>
    )) as unknown as AppRouterViews["MemoryWorkspaceView"],
    OrgWorkspaceView: (({
      section,
      onSectionChange,
      onAskInChat,
    }: {
      section: string;
      onSectionChange: (sec: "overview" | "members") => void;
      onAskInChat?: (text: string) => void;
    }) => (
      <WorkspacePageShell title="组织与团队">
        <div data-testid="stub-org-section">{section}</div>
        <button type="button" onClick={() => onSectionChange("members")}>
          切到成员
        </button>
        <button type="button" onClick={() => onAskInChat?.("分析组织用量")}>
          组织问AI
        </button>
      </WorkspacePageShell>
    )) as unknown as AppRouterViews["OrgWorkspaceView"],
    ProjectHome: Stub,
    InspectorPanel: (({ sidebarWidth }: { sidebarWidth?: number }) => (
      <div
        data-testid="stub-inspector-panel"
        data-sidebar-width={sidebarWidth !== undefined ? String(sidebarWidth) : ""}
      >
        inspector
      </div>
    )) as unknown as AppRouterViews["InspectorPanel"],
    InspectorPanelContent: (() => <div data-testid="stub-inspector-content">sheet</div>) as unknown as AppRouterViews["InspectorPanelContent"],
    QuickAskWindow: Stub,
    ImageAnnotationEditor: Stub,
    ContainerWebPreview: (({
      docked,
      sourceUrl,
    }: {
      docked?: boolean;
      sourceUrl: string;
    }) => (
      <div
        data-testid={docked ? "stub-preview-docked" : "stub-preview-modal"}
        data-source-url={sourceUrl}
      />
    )) as unknown as AppRouterViews["ContainerWebPreview"],
    ...overrides,
  };
}

function makeMainBranchProps(
  overrides?: Partial<AppWorkspaceMainBranchProps>,
): AppWorkspaceMainBranchProps {
  return {
    views: makeViews(),
    demo: false,
    auth,
    authRef: { current: auth },
    boardOpen: false,
    boardView: "board",
    boardTicketId: null,
    boardTicketType: null,
    setBoardView: vi.fn(),
    setBoardTicketId: vi.fn(),
    setBoardTicketType: vi.fn(),
    setBoardOpen: vi.fn(),
    sitesOpen: false,
    activeSiteSlug: null,
    setActiveSiteSlug: vi.fn(),
    homeProject: undefined,
    projectHome: null,
    setProjectHome: vi.fn(),
    activeId: "s-idle",
    userId: "u1",
    sessions: [makeSession("s-idle"), makeSession("s-busy")],
    setSessions: vi.fn(),
    toast: vi.fn(),
    isSessionBusy: (id) => id === "s-busy",
    onSendLiveEditPrompt: vi.fn(),
    projects: [],
    collapsed: false,
    setCollapsed: vi.fn(),
    setMobileNavOpen: vi.fn(),
    unreadCount: 0,
    selectSession: vi.fn(),
    handleNew: vi.fn(),
    newSessionInProject: vi.fn(),
    startInProject: vi.fn(),
    setDraftProject: vi.fn(),
    setComposerPrefill: vi.fn(),
    setUngroupedAssetsOpen: vi.fn(),
    setProjectSettings: vi.fn(),
    renameProjectPrompt: vi.fn(async () => {}),
    deleteProjectConfirm: vi.fn(async () => {}),
    loadArchivedSessions: vi.fn(async () => {}),
    loadingArchived: false,
    prepareProjectBoard: vi.fn(async () => true),
    recipeSchedule: false,
    openManage: vi.fn(),
    chatMain: <div data-testid="chat-main" />,
    ...overrides,
  };
}

describe("AppSecondaryRoutes 跨切片契约与 B-P1-4", () => {
  it("未登录态（auth=null, !demo）放开 Experts / Skills / Plugins 渲染组件内置引导页，并注入统一返回对话", () => {
    const setBoardOpen = vi.fn();
    const { rerender } = render(
      <AppNonChatWorkspaceBranch
        {...makeMainBranchProps({ auth: null, expertsOpen: true, setBoardOpen })}
      />,
    );
    expect(screen.getByTestId("experts-auth-state")).toHaveTextContent("guest-guide");
    fireEvent.click(screen.getByTestId("workspace-back-to-chat"));
    expect(setBoardOpen).toHaveBeenCalledWith(false);

    rerender(
      <AppNonChatWorkspaceBranch
        {...makeMainBranchProps({
          auth: null,
          pluginsSkillsOpen: true,
          pluginsSkillsTab: "plugins",
        })}
      />,
    );
    expect(screen.getByTestId("plugins-auth-state")).toHaveTextContent("guest-guide");

    rerender(
      <AppNonChatWorkspaceBranch
        {...makeMainBranchProps({
          auth: null,
          pluginsSkillsOpen: true,
          pluginsSkillsTab: "skills",
        })}
      />,
    );
    expect(screen.getByTestId("skills-auth-state")).toHaveTextContent("guest-guide");
  });

  it("自动化与记忆管理页补齐 withBackToChat 返回对话导航", () => {
    const setBoardOpen = vi.fn();
    const { rerender } = render(
      <AppNonChatWorkspaceBranch
        {...makeMainBranchProps({ automationsOpen: true, setBoardOpen })}
      />,
    );
    fireEvent.click(screen.getByTestId("workspace-back-to-chat"));
    expect(setBoardOpen).toHaveBeenCalledWith(false);

    setBoardOpen.mockClear();
    rerender(
      <AppNonChatWorkspaceBranch
        {...makeMainBranchProps({ memoryOpen: true, setBoardOpen })}
      />,
    );
    fireEvent.click(screen.getByTestId("workspace-back-to-chat"));
    expect(setBoardOpen).toHaveBeenCalledWith(false);
  });

  it("OCV5-1484: 连接器关闭时访问插件页不白屏，给出明确说明与前往技能/返回对话入口", () => {
    const onOpenPluginsSkills = vi.fn();
    const setBoardOpen = vi.fn();
    render(
      <AppNonChatWorkspaceBranch
        {...makeMainBranchProps({
          pluginsSkillsOpen: true,
          pluginsSkillsTab: "plugins",
          serverFeatures: { connectors: false },
          onOpenPluginsSkills,
          setBoardOpen,
        })}
      />,
    );
    expect(screen.getByTestId("plugins-connectors-disabled")).toBeInTheDocument();
    expect(screen.getByText("插件连接器功能暂未开启")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "前往技能中心" }));
    expect(onOpenPluginsSkills).toHaveBeenCalledWith("skills");
    fireEvent.click(
      within(screen.getByTestId("plugins-connectors-disabled")).getByRole("button", { name: "返回对话" }),
    );
    expect(setBoardOpen).toHaveBeenCalledWith(false);
  });

  it("Library / Taskboard 的 onOpenSession 支持回拉未在首屏缓存的历史会话，不存在时弹出中文 Toast", async () => {
    const selectSession = vi.fn();
    const setSessions = vi.fn();
    const setBoardOpen = vi.fn();
    const toast = vi.fn();
    mockGetSession.mockResolvedValueOnce({
      id: "older-sess",
      userId: "u1",
      agentId: "main",
      title: "历史会话",
      pinned: false,
      createdAt: 1000,
      lastAt: 2000,
      updatedAt: 2000,
      messages: [],
      isPartial: false,
      totalMessageCount: 4,
      maxSeq: 4,
    });

    render(
      <AppNonChatWorkspaceBranch
        {...makeMainBranchProps({
          libraryOpen: true,
          selectSession,
          setSessions,
          setBoardOpen,
          toast,
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "定位历史会话" }));
    await waitFor(() => expect(selectSession).toHaveBeenCalledWith("older-sess"));
    expect(setSessions).toHaveBeenCalled();
    expect(setBoardOpen).toHaveBeenCalledWith(false);
    expect(toast).not.toHaveBeenCalled();

    cleanup();
    mockGetSession.mockRejectedValueOnce(new Error("404"));
    render(
      <AppNonChatWorkspaceBranch
        {...makeMainBranchProps({
          boardOpen: true,
          selectSession,
          setBoardOpen,
          toast,
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "打开缺失会话" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("原会话已归档或不存在", "info"));
  });

  it("SitesWorkspaceView onApplyLiveEdit 支持 opts.autoSend：目标空闲直发、繁忙回落预填并 Toast", () => {
    const onSendLiveEditPrompt = vi.fn();
    const setComposerPrefill = vi.fn();
    const selectSession = vi.fn();
    const toast = vi.fn();

    render(
      <AppNonChatWorkspaceBranch
        {...makeMainBranchProps({
          sitesOpen: true,
          onSendLiveEditPrompt,
          setComposerPrefill,
          selectSession,
          toast,
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "直发到空闲会话" }));
    expect(selectSession).toHaveBeenCalledWith("s-idle");
    expect(onSendLiveEditPrompt).toHaveBeenCalledWith("把标题改大", "s-idle");
    expect(setComposerPrefill).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "直发到繁忙会话" }));
    expect(selectSession).toHaveBeenCalledWith("s-busy");
    expect(setComposerPrefill).toHaveBeenCalledWith(
      expect.objectContaining({ text: "把按钮改红" }),
    );
    expect(toast).toHaveBeenCalledWith("目标会话正在运行中，已为你填入输入框", "info");

    setComposerPrefill.mockClear();
    onSendLiveEditPrompt.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "仅预填" }));
    expect(onSendLiveEditPrompt).not.toHaveBeenCalled();
    expect(setComposerPrefill).toHaveBeenCalledWith(
      expect.objectContaining({ text: "放入输入框微调" }),
    );
  });

  it("B-P1-4: 宽屏下 ContainerWebPreview 停靠于右侧会话工作区位（隐藏保活原 Inspector），移动端维持全屏浮层", () => {
    const views = makeViews();
    const setContainerPreviewUrl = vi.fn();
    const paneProps: AppDetailInspectorPaneProps = {
      views,
      activeId: "s1",
      demo: false,
      auth,
      agentId: "main",
      wsMessages: [],
      chatVersion: 1,
      wsSending: false,
      paneRequestHere: null,
      paneDeferredLoader: {},
      setPaneActive: vi.fn(),
      stopTurn: vi.fn(),
      paneInline: true,
      paneAvailable: true,
      paneSheetOpen: false,
      paneSheetFull: false,
      setPaneSheetFull: vi.fn(),
      isWideViewport: true,
      setPaneOpen: vi.fn(),
      closePaneSheet: vi.fn(),
      paneWidth: {
        width: 480,
        resizing: false,
        min: 320,
        max: 960,
        sidebarWidth: 280,
        onResizeStart: vi.fn(),
        onResizeKeyDown: vi.fn(),
      } as unknown as AppDetailInspectorPaneProps["paneWidth"],
      widthMin: 320,
      widthMax: 960,
      appendToComposer: vi.fn(),
      containerPreviewUrl: "http://localhost:3000/",
      setContainerPreviewUrl,
    };

    render(<AppDetailInspectorPaneContent {...paneProps} />);
    expect(screen.getByTestId("stub-preview-docked")).toHaveAttribute(
      "data-source-url",
      "http://localhost:3000/",
    );
    // 原 InspectorPanel 隐藏保活不卸载，且直传 sidebarWidth 避免 DOM 测量回流
    expect(screen.getByTestId("stub-inspector-panel")).toHaveAttribute("data-sidebar-width", "280");
    expect(screen.getByTestId("stub-inspector-panel").parentElement).toHaveClass("hidden");

    cleanup();
    const overlayProps = {
      sessionGoalsEnabled: false,
      views,
      tutorialProps: {} as AppWorkspaceOverlaysProps["tutorialProps"],
      confirmDialogEl: null,
      stopShortcutDialog: null,
      promptTextEl: null,
      quickAsk: { mounted: false, open: false, seed: null } as unknown as AppWorkspaceOverlaysProps["quickAsk"],
      inWorkspace: true,
      gated: false,
      closeQuickAsk: vi.fn(),
      onQuickAskSending: vi.fn(),
      appendToComposer: vi.fn(),
      sendKey: "enter" as const,
      chat: {} as AppWorkspaceOverlaysProps["chat"],
      auth,
      authRef: { current: auth },
      user: null,
      demo: false,
      agent: { id: "main", name: "全能助手", description: "" },
      models: [],
      modelId: undefined,
      authorizeSwitch: vi.fn() as unknown as AppWorkspaceOverlaysProps["authorizeSwitch"],
      activeId: "s1",
      activeSess: undefined,
      sessions: [],
      wsMessages: [],
      wsSending: false,
      paneInline: false,
      paneWidthPx: 480,
      isMdViewport: false,
      isWideViewport: false,
      localStore: { current: new Map() },
      setMessages: vi.fn(),
      setSessions: vi.fn(),
      setActiveId: vi.fn(),
      setBoardOpen: vi.fn(),
      setProjectHome: vi.fn(),
      imageAnnotationSource: null,
      setImageAnnotationSource: vi.fn(),
      submitImageEdit: vi.fn(async () => {}),
      swarmUi: { boardOpen: false, activeDrawerSwarm: null, boardFocus: {} } as unknown as AppWorkspaceOverlaysProps["swarmUi"],
      stopTurn: vi.fn(),
      containerPreviewUrl: "http://localhost:3000/",
      setContainerPreviewUrl,
    } as AppWorkspaceOverlaysProps;

    render(<AppDynamicOverlaysContent {...overlayProps} />);
    expect(screen.getByTestId("stub-preview-modal")).toBeInTheDocument();
  });

  it("OCV5-1176: AppNonChatWorkspaceBranch 挂载独立 OrgWorkspaceView 并注入返回对话、分区切换与 AI 对话联动", () => {
    const onChangeOrgSection = vi.fn();
    const setBoardOpen = vi.fn();
    const handleNew = vi.fn();
    const setComposerPrefill = vi.fn();

    render(
      <AppNonChatWorkspaceBranch
        {...makeMainBranchProps({
          orgOpen: true,
          orgSection: "overview",
          onChangeOrgSection,
          setBoardOpen,
          handleNew,
          setComposerPrefill,
        })}
      />,
    );

    expect(screen.getByTestId("stub-org-section")).toHaveTextContent("overview");
    fireEvent.click(screen.getByRole("button", { name: "切到成员" }));
    expect(onChangeOrgSection).toHaveBeenCalledWith("members");

    fireEvent.click(screen.getByRole("button", { name: "组织问AI" }));
    expect(setBoardOpen).toHaveBeenCalledWith(false);
    expect(handleNew).toHaveBeenCalledTimes(1);
    expect(setComposerPrefill).toHaveBeenCalledWith(
      expect.objectContaining({ text: "分析组织用量" }),
    );
  });
});
