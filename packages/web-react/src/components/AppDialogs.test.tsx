import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCentersOverlayController,
  createProjectOverlayController,
} from "../hooks/useCentersOverlayState";
import { DEFAULT_AGENT } from "../lib/agents";
import { AppDialogs, type AppDialogsProps } from "./AppDialogs";

vi.mock("./ChangelogDialog", () => ({
  ChangelogDialog: ({ open, data }: { open: boolean; data: { version?: string } | null }) =>
    open ? <div data-testid="mock-changelog-dialog">{data?.version ?? "changelog"}</div> : null,
}));

vi.mock("./ShareDialog", () => ({
  ShareDialog: ({ open, title }: { open: boolean; title?: string }) =>
    open ? <div data-testid="mock-share-dialog">{title ?? "share"}</div> : null,
}));

vi.mock("./tutorials/FeatureHelpModal", () => ({
  FeatureHelpModal: ({
    open,
    topicId,
    onOpenChange,
  }: {
    open: boolean;
    topicId: string | null;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-testid="mock-feature-help-modal" data-topic={topicId ?? ""}>
        <button type="button" onClick={() => onOpenChange(false)}>
          关闭帮助
        </button>
      </div>
    ) : null,
}));

afterEach(cleanup);

function makeProps(overrides?: Partial<AppDialogsProps>): AppDialogsProps {
  const overlays = createCentersOverlayController({
    panel: null,
    settingsSection: null,
    tutorialTopic: null,
    tutorialCase: null,
    tutorialCommunity: null,
    tutorialTab: null,
    tutorialWork: null,
    tutorialStep: null,
  });
  const projectOverlays = createProjectOverlayController();
  return {
    overlays,
    projectOverlays,
    account: {
      demo: false,
      authed: false,
      auth: null,
      authRef: { current: null as unknown as NonNullable<AppDialogsProps["account"]["auth"]> },
      user: null,
      refreshMe: vi.fn(async () => {}),
      setAuthMode: vi.fn(),
      setView: vi.fn(),
    },
    ui: {
      theme: "light",
      setTheme: vi.fn(),
      toast: vi.fn(),
    },
    session: {
      activeId: "s1",
      activeSess: { id: "s1", title: "测试会话", messages: [] } as unknown as NonNullable<
        AppDialogsProps["session"]["activeSess"]
      >,
      chatViewActiveId: "s1",
      chat: { isSending: () => false, switchAgent: vi.fn() } as unknown as AppDialogsProps["session"]["chat"],
      sessions: [],
      wsMessages: [],
      sending: false,
      agent: DEFAULT_AGENT,
      myAgents: [DEFAULT_AGENT],
      setAgent: vi.fn(),
      setChatError: vi.fn(),
      modelId: undefined,
      models: [],
      selectSession: vi.fn(),
      handleNew: vi.fn(),
      newSession: vi.fn(),
      newSessionInProject: vi.fn(),
    },
    projects: {
      projects: [],
      homeProject: undefined,
      draftProjectId: null,
      setDraftProject: vi.fn(),
      setProjectHome: vi.fn(),
      setPendingRouteProject: vi.fn(),
      createProject: vi.fn(async () => null),
      listDeletedProjects: vi.fn(async () => []),
      restoreProject: vi.fn(async () => true),
      setProjectArchived: vi.fn(async () => {}),
      updateProject: vi.fn(async () => {}),
      moveSessionToProject: vi.fn(async () => {}),
      prepareProjectBoard: vi.fn(async () => true),
    },
    navigation: {
      boardOpen: false,
      setBoardOpen: vi.fn(),
      setBoardOpenState: vi.fn(),
      openManage: vi.fn(),
      openRepo: vi.fn(),
      openTutorial: vi.fn(),
      openFeatureHelp: vi.fn(),
      applyConversationPreferences: vi.fn(),
      settingsFeedbackContext: { sessionId: null, requestId: null },
    },
    palette: {
      userId: null,
      searchAssets: undefined,
      searchMessages: undefined,
    },
    inbox: {
      unreadCount: 0,
      refreshUnread: vi.fn(async () => {}),
      setUnreadCount: vi.fn(),
    },
    changelog: {
      data: { latest: "1.0.0.9", entries: [] } as unknown as AppDialogsProps["changelog"]["data"],
      loading: false,
      error: null,
      version: "1.0.0.9",
      reload: vi.fn(),
    },
    repo: {
      selection: null,
      progressPct: 0,
      showBanner: false,
      confirm: vi.fn(async () => {}),
      unbind: vi.fn(async () => {}),
      refresh: vi.fn(),
      dismissBanner: vi.fn(),
      onRepoStatus: vi.fn(),
      onRepoBindError: vi.fn(),
    },
    liveMediaJob: null,
    ...overrides,
  };
}

describe("AppDialogs 分组 props 与 OverlayStore 订阅", () => {
  it("直接响应 overlays.store 变更打开/关闭懒加载弹窗，无需重传扁平 props", async () => {
    const props = makeProps();
    render(<AppDialogs {...props} />);
    expect(screen.queryByTestId("mock-changelog-dialog")).toBeNull();
    expect(screen.queryByTestId("mock-share-dialog")).toBeNull();

    act(() => {
      props.overlays.actions.setChangelogOpen(true);
      props.overlays.actions.setShareOpen(true);
    });

    expect(await screen.findByTestId("mock-changelog-dialog")).toBeInTheDocument();
    expect(await screen.findByTestId("mock-share-dialog")).toHaveTextContent("测试会话");

    act(() => {
      props.overlays.actions.setChangelogOpen(false);
      props.overlays.actions.setShareOpen(false);
    });
    expect(screen.queryByTestId("mock-changelog-dialog")).toBeNull();
    expect(screen.queryByTestId("mock-share-dialog")).toBeNull();
  });

  it("featureHelpTopic 状态独立触发 FeatureHelpModal，不影响 tutorialOpen 与底层弹窗", async () => {
    const props = makeProps();
    render(<AppDialogs {...props} />);
    expect(screen.queryByTestId("mock-feature-help-modal")).toBeNull();

    act(() => {
      props.overlays.actions.setFeatureHelpTopic("memory-auto-dream");
    });

    const modal = await screen.findByTestId("mock-feature-help-modal");
    expect(modal).toHaveAttribute("data-topic", "memory-auto-dream");
    expect(props.overlays.store.getSnapshot().tutorialOpen).toBe(false);

    act(() => {
      props.overlays.actions.setFeatureHelpTopic(null);
    });
    expect(screen.queryByTestId("mock-feature-help-modal")).toBeNull();
  });
});
