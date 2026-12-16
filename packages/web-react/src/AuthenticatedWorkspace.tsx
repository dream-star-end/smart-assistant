import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  isAssistantPrimarySessionId,
  type ModelSwitchCostRequest,
  type RoundtableHandoffPayload,
  type SwarmSnapshot,
} from "@openclaude/protocol/browser";
import { clearAssistantReturnTarget, mergeSyncedSidebarSessions } from "./lib/assistantMode";
import { appUpdate } from "./lib/appUpdate";
import {
  AccountSwitchNotice, ActionsCenterPage, AgentGate, AppDialogs, AuthGate, AutomationsWorkspaceView,
  ContainerWebPreview, DesktopEnrollPage, ErrorBanner, ExpertsWorkspaceView, IdentityRecoveryNotice,
  ImageAnnotationEditor, InspectorPanel, InspectorPanelContent, Landing, LibraryWorkspaceView,
  MemoryWorkspaceView, OrgWorkspaceView, PinnedHudStack, PluginsWorkspaceView, ProjectHome,
  QuickAskWindow, RepoStatusBanner, SitesWorkspaceView, SkillsWorkspaceView, SplashFallback,
  StudioApp, TaskboardView, TurnCostReminder, TutorialCenter, UpdateBanner, prefetchLazyCentersOnIdle,
} from "./appLazyViews";
import { BootSplash } from "./components/BootSplash";
import { resetComposerAttachmentCache } from "./components/Composer";
import { Sidebar } from "./components/Sidebar";
import {
  AppChatViewport,
  preloadChatLiveTimeline,
  type AppChatLazyViews,
} from "./components/chat/AppChatViewport";
import type { AssistantArtifactTarget } from "./components/chat/AssistantArtifactModal";
import type { AssistantBrowserTakeoverTarget } from "./components/chat/AssistantBrowserTakeoverModal";
import {
  AppDetailInspectorPane,
  AppWorkspaceMainBranch,
  AppWorkspaceOverlays,
  renderPreWorkspaceView,
  type AppRouterViews,
} from "./components/AppViewportRouter";
import { ImageEditActionsContext } from "./components/chat/imageEditActions";
import {
  DETAIL_PANE_WIDTH,
  type DeferredPayloadLoader,
  paneRequestForSession,
  readDetailPaneOpen,
  writeDetailPaneOpen,
} from "./lib/chat/inspectorState";
import { MediaSignProvider } from "./components/chat/media";
import {
  ArtifactInspectActiveContext,
  ArtifactInspectContext,
  ChatInteractionContext,
  ToolCardActionsContext,
} from "./components/tool/context";
import { Sheet, TooltipProvider, useConfirm, usePrompt, useToast } from "./components/ui";
import { LazyBoundary } from "./components/ChunkErrorBoundary";
import { createRetryableLazy } from "./components/ui/retryableLazy";
import type { ChatError } from "./components/ErrorBanner";
import { useAgentGate } from "./hooks/useAgentGate";
import { useAppDeepLinks } from "./hooks/useAppDeepLinks";
import { useAppNavigationActions } from "./hooks/useAppNavigationActions";
import {
  buildModelSwitchOptions,
  isDraftPreparationEnabled,
  resolveEffortState,
  resolveVisibleCatalog,
  useActiveSessionAgentSync,
  useAppDerivedChatState,
  useAppRouteSync,
  useGlobalAppHotkeys,
  useModelCatalogState,
  usePaletteRecentsAndSearch,
  useSessionGoalController,
  useSessionNeedsYou,
} from "./hooks/useAppSessionEffects";
import { buildAppSidebarProps } from "./hooks/useAppSidebarProps";
import { useActionsRoute } from "./hooks/useAppRoute";
import { useAppWorkspaceState } from "./hooks/useAppWorkspaceState";
import { useArchiveScrollPagination } from "./hooks/useArchiveScrollPagination";
import type { AuthenticatedWorkspaceProps } from "./AppShellGate";
import { useBackgroundTurn } from "./hooks/useBackgroundTurn";
import { useChangelog } from "./hooks/useChangelog";
import {
  useCentersOverlayState,
  useDetailPaneState,
  useDetailPaneSync,
  useProjectOverlayState,
} from "./hooks/useCentersOverlayState";
import { type BlogOpenTarget, useChatCardActions } from "./hooks/useChatCardActions";
import { useChatProjects } from "./hooks/useChatProjects";
import { type UseChatSocket, useChatSocket } from "./hooks/useChatSocket";
import { useComposerSend } from "./hooks/useComposerSend";
import {
  findLastUserText,
  useContextCompactAction,
  useSessionInputPrediction,
} from "./hooks/useContextGovernance";
import { useDraftPreparation } from "./hooks/useDraftPreparation";
import { clearDesktopExecutionEnvStore } from "./hooks/useDesktopExecutionEnv";
import { filterModelsForExecutionEnv } from "./lib/modelExecutionEnv";
import { countSubstantiveHistoryMessages, useHistorySkeleton } from "./hooks/useHistorySkeleton";
import { useInflightDelegates } from "./hooks/useInflightDelegates";
import { useLocalComposerPrefs } from "./hooks/useLocalComposerPrefs";
import { useMdViewport, useViewportClass } from "./hooks/useMdViewport";
import { useModelSwitchCost } from "./hooks/useModelSwitchCost";
import { ProjectScopeProvider } from "./hooks/useProjectScope";
import {
  useFeatureCapabilityProbes,
  usePublicConfigFlags,
} from "./hooks/usePublicAndFeatureGates";
import { useRepoBinding } from "./hooks/useRepoBinding";
import { type ImplicitReason, useResponseRatings } from "./hooks/useResponseRatings";
import {
  useBackgroundTaskTriggers,
  useLiveMediaJobStore,
  useSessionBackgroundTasks,
  useTrackedSwarmSessionIds,
} from "./hooks/useSessionBackgroundTasks";
import { useAssistantSession } from "./hooks/useAssistantSession";
import { useSessionEngineOptions } from "./hooks/useSessionEngineOptions";
import { useSessionExecution } from "./hooks/useSessionExecution";
import { genWsSessionId, useSessionList } from "./hooks/useSessionList";
import { useSessionModelAndCollab } from "./hooks/useSessionModelAndCollab";
import { useSessionPreheat } from "./hooks/useSessionPreheat";
import { useSidebarWidth } from "./hooks/useSidebarWidth";
import { useStopShortcut } from "./hooks/useStopShortcut";
import { useSubscriptionSummary } from "./hooks/useSubscriptionSummary";
import { SwarmFamilyContext, useSwarmBoard } from "./hooks/useSwarmUi";
import { isAntigravityModelForUi } from "./lib/chat/swarmDetect";
import { registerUiToMarkdownLoader } from "./lib/iuiPlainText";
import { useSystemActionCardActions } from "./hooks/useSystemActionCardActions";
import { useUnreadSessions } from "./hooks/useUnreadSessions";
import { useWorkbenchBridge } from "./hooks/useWorkbenchBridge";
import { DEFAULT_AGENT, type Agent } from "./lib/agents";
import type { ExpertTeamPreset } from "./lib/expertCatalog";
import type { SummonExpertPayload } from "./components/manage/ExpertsWorkspaceView";
import { api, apiErrorMessage } from "./lib/api";
import type { RepoBindErrorWire, RepoStatusWire } from "./lib/chat/frames";
import { imageByteCache } from "./lib/chat/imageBytes";
import type { ChatMessage } from "./lib/chat/model";
import { teardownComposerDrafts } from "./lib/composerDraft";
import type { ImplicitTarget } from "./lib/implicitFeedback";
import { useLiveTerminals } from "./lib/liveTerminals";
import { effectiveEffortModelId, effortForModel } from "./lib/modelPreferences";
import { projectChipsBoardId } from "./lib/projectChips";
import { clearContextTierForSession } from "./lib/sessionContextTier";
import { clearSessionEffort } from "./lib/sessionEffort";
import { writeSessionServiceTier } from "./lib/sessionServiceTier";
import { clearSessionSwarmMode } from "./lib/sessionSwarmMode";
import { isTaskboardEnabled } from "./lib/taskboardFeature";
import { clearTeamModeForSession } from "./lib/teamMode";
import type { ChatProject, Message, ToolCard } from "./lib/types";

export { prefetchLazyCentersOnIdle } from "./appLazyViews";

registerUiToMarkdownLoader(() =>
  import("./components/iui/toMarkdown").then((m) => (text) => m.uiFencesToMarkdown(text)),
);

const EMPTY_WS_MESSAGES: ChatMessage[] = [];

const ChatAppsDialog = createRetryableLazy(() => import("./components/settings/ChatAppsDialog"));
const DemoMessageStream = createRetryableLazy(() =>
  import("./components/Message").then(({ AssistantMessage, UserMessage }) => ({
    default: ({ messages, busy, streamText, toolCards, onRegenerate }: {
      messages: Message[]; busy: boolean; streamText: string; toolCards: ToolCard[]; onRegenerate: () => void;
    }) => (
      <div className="mx-auto flex max-w-3xl flex-col gap-4 px-5 py-8">
        {messages.map((m, i) => m.role === "user"
          ? <UserMessage key={m.id} content={m.content} />
          : <AssistantMessage key={m.id} message={m} toolCards={[]} onRegenerate={i === messages.length - 1 && !busy ? onRegenerate : undefined} />)}
        {busy && <AssistantMessage message={{ id: "streaming", role: "assistant", content: streamText, createdAt: new Date().toISOString() }} streaming toolCards={toolCards} />}
      </div>
    ),
  })),
);

const CHAT_LAZY_VIEWS: AppChatLazyViews = {
  IdentityRecoveryNotice, RepoStatusBanner, AgentGate, PinnedHudStack,
  ErrorBanner, UpdateBanner, TurnCostReminder, DemoMessageStream,
};

const ROUTER_VIEWS: AppRouterViews = {
  BootSplash, SplashFallback, AccountSwitchNotice,
  Landing, AuthGate, DesktopEnrollPage,
  StudioApp,
  TutorialCenter,
  TaskboardView,
  SitesWorkspaceView,
  LibraryWorkspaceView,
  ExpertsWorkspaceView,
  SkillsWorkspaceView,
  PluginsWorkspaceView,
  AutomationsWorkspaceView,
  MemoryWorkspaceView,
  OrgWorkspaceView,
  ProjectHome,
  InspectorPanel,
  InspectorPanelContent,
  QuickAskWindow,
  ImageAnnotationEditor,
  ContainerWebPreview,
};

export function AuthenticatedWorkspace({
  authState,
  themeState,
  view,
  setView,
  authMode,
  setAuthMode,
  publicCfg: shellPublicCfg,
  setPublicCfg: setShellPublicCfg,
  publicCfgRetryNonce: shellPublicCfgRetryNonce,
  setPublicCfgRetryNonce: setShellPublicCfgRetryNonce,
  initialOrgOpen,
  onConsumedInitialOrgOpen,
  siteAuth,
  authCallbacksRef,
  pendingImageCacheClearRef,
}: AuthenticatedWorkspaceProps) {
  const {
    urlRoute, demo, resetToken, desktopEnroll, studio, routingEnabled, initialSettingsMemory, initialNewChat,
    pendingRouteSession, setPendingRouteSession, boardOpen, setBoardOpen, setBoardOpenState,
    sitesOpen, setSitesOpenState, activeSiteSlug, setActiveSiteSlug, openSites,
    libraryOpen, setLibraryOpenState, openLibrary,
    expertsOpen, setExpertsOpenState, openExperts,
    pluginsSkillsOpen, setPluginsSkillsOpenState, pluginsSkillsTab, openPluginsSkills,
    automationsOpen, setAutomationsOpenState, openAutomations,
    memoryOpen, setMemoryOpenState,
    orgWorkspaceOpen, setOrgWorkspaceOpenState, orgWorkspaceSection, setOrgWorkspaceSection, openOrgWorkspace,
    actionsOpen, setActionsOpenState, openActions,
    projectHome, setProjectHome, pendingRouteProject, setPendingRouteProject, boardView, setBoardView,
    boardTicketId, setBoardTicketId, boardTicketType, setBoardTicketType,
  } = useAppWorkspaceState();
  const { theme, setTheme, cycle, syncThemeFromServer } = themeState;
  const [messages, setMessages] = useState<Message[]>([]);
  const [busy, setBusy] = useState(false);
  const [streamText, setStreamText] = useState("");
  const [toolCards] = useState<ToolCard[]>([]);
  const composerPrefs = useLocalComposerPrefs();
  const [agent, setAgent] = useState(DEFAULT_AGENT);
  const [activeExpertTeam, setActiveExpertTeam] = useState<ExpertTeamPreset | null>(null);
  const [chatAppsOwner, setChatAppsOwner] = useState<string | null>(null);
  const [myAgents, setMyAgents] = useState<Agent[]>([DEFAULT_AGENT]);
  const [chatError, setChatError] = useState<ChatError | null>(null);
  const updateBannerVisible = useSyncExternalStore(appUpdate.subscribe, appUpdate.getBannerVisible);
  const isMdViewport = useMdViewport();
  const viewportClass = useViewportClass();
  const isWideViewport = viewportClass === "expanded" || viewportClass === "wide";
  const overlays = useCentersOverlayState(urlRoute, isMdViewport, initialSettingsMemory);
  useEffect(() => {
    if (initialOrgOpen) {
      openOrgWorkspace("overview");
      onConsumedInitialOrgOpen();
    }
  }, [initialOrgOpen, onConsumedInitialOrgOpen, openOrgWorkspace]);
  useEffect(() => {
    if (isMdViewport) overlays.setMobileNavOpen(false);
  }, [isMdViewport, overlays.setMobileNavOpen]);
  const openMemory = useCallback(() => {
    overlays.setSubscribeOpenSignal(0);
    overlays.setSettingsMobileLanding("detail");
    overlays.setSettingsSection("memory");
    overlays.setSettingsOpen(true);
  }, [
    overlays.setSubscribeOpenSignal,
    overlays.setSettingsMobileLanding,
    overlays.setSettingsSection,
    overlays.setSettingsOpen,
  ]);
  const pane = useDetailPaneState({ isWideViewport, readInitialOpen: readDetailPaneOpen, writeOpen: writeDetailPaneOpen, widthConfig: DETAIL_PANE_WIDTH });
  const { liveMediaJobs, liveMediaJob, mediaJobVersion, onMediaJob, clearLiveMediaJobs } = useLiveMediaJobStore();
  const catalog = useModelCatalogState({ demo, activeIdRef: pane.activeIdRef, setMessages });
  const stopRef = useRef(false);
  const sockRef = useRef<UseChatSocket | null>(null);
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const [promptText, promptTextEl] = usePrompt();
  const repoStatusHandlerRef = useRef<(f: RepoStatusWire) => void>(() => {});
  const repoBindErrorHandlerRef = useRef<(f: RepoBindErrorWire) => void>(() => {});
  const sendImplicitRatingRef = useRef<((target: ImplicitTarget, opts: { reason: ImplicitReason }) => void) | null>(null);
  const sendScrollRef = useRef<(() => void) | null>(null);
  const stoppedTurnRef = useRef(false);
  const localStore = useRef<Map<string, Message[]>>(new Map());
  const sessionsResetRef = useRef<() => void>(() => {});

  const {
    auth, authRef, resolvedIdentity, pendingAccount, accountSwitchReady,
    acceptAccountSwitch, authed, user, authLoading, authError, authRecoveryAvailable,
    retryBoot, dismissAuthRecovery, booting, laneReady, login, register, verifyEmail,
    resendVerification, requestReset, confirmReset, logout, refreshMe,
  } = authState;

  // Consume any image-cache clear signal queued before AuthenticatedWorkspace mounted.
  if (pendingImageCacheClearRef.current === "persistent") {
    pendingImageCacheClearRef.current = null;
    imageByteCache.clear({ clearPersistent: true });
  } else if (pendingImageCacheClearRef.current === "memory") {
    pendingImageCacheClearRef.current = null;
    imageByteCache.clear();
  }

  authCallbacksRef.current = {
    onClearAuth: () => {
      catalog.clearModelCatalog();
      clearDesktopExecutionEnvStore();
      teardownComposerDrafts(user?.id);
      clearAssistantReturnTarget(user?.id);
      resetComposerAttachmentCache();
      imageByteCache.clear({ clearPersistent: true });
      localStore.current.clear();
      sessionsResetRef.current();
      setMessages([]);
      setChatError(null);
      setActiveExpertTeam(null);
      overlays.resetForClearAuth(routingEnabled, clearLiveMediaJobs);
    },
    onLogout: () => {
      clearDesktopExecutionEnvStore();
      clearAssistantReturnTarget(user?.id);
      imageByteCache.clear({ clearPersistent: true });
      void sockRef.current?.wipePersistence();
    },
    onAccountSwitchPending: () => {
      catalog.clearModelCatalog();
      clearDesktopExecutionEnvStore();
      clearAssistantReturnTarget(user?.id);
      setActiveExpertTeam(null);
      overlays.resetForAccountSwitch(clearLiveMediaJobs);
    },
    onBootAuthed: () => {
      imageByteCache.clear();
    },
    onLoginSuccess: () => {
      catalog.clearModelCatalog();
      clearDesktopExecutionEnvStore();
      imageByteCache.clear({ clearPersistent: true });
      sessionsResetRef.current();
      setMessages([]);
      setActiveExpertTeam(null);
    },
  };
  useEffect(() => () => {
    authCallbacksRef.current = {};
  }, [authCallbacksRef]);

  const { models, lockedModels } = resolveVisibleCatalog({
    demo,
    catalogOwner: catalog.catalogOwner,
    resolvedIdentity,
    auth,
    userId: user?.id,
    catalogModels: catalog.catalogModels,
    catalogLockedModels: catalog.catalogLockedModels,
  });

  useEffect(() => {
    if (!authed && !demo) return;
    if (authed && !demo) preloadChatLiveTimeline();
    return prefetchLazyCentersOnIdle();
  }, [authed, demo]);

  const publicFlags = usePublicConfigFlags({ demo, authed, tutorialOpen: overlays.tutorialOpen });
  const effectivePublicCfg = publicFlags.publicCfg ?? shellPublicCfg;
  const assistantModeEnabled =
    !demo &&
    (user?.assistantModeAvailable ??
      publicFlags.signedInAssistantMode ??
      effectivePublicCfg?.featureAssistantMode === true);
  useEffect(() => {
    if (shellPublicCfg && !publicFlags.publicCfg) {
      publicFlags.setPublicCfg(shellPublicCfg);
    }
  }, [shellPublicCfg, publicFlags.publicCfg, publicFlags.setPublicCfg]);
  const changelog = useChangelog({
    demo,
    userId: user?.id ?? null,
    enabled: authed || overlays.changelogOpen,
  });
  useEffect(() => {
    if (overlays.changelogOpen && changelog.latestVersion) {
      changelog.markSeen(changelog.latestVersion);
    }
  }, [overlays.changelogOpen, changelog.latestVersion, changelog.markSeen]);
  const openContainerPreview = useCallback((url: string) => overlays.setContainerPreviewUrl(url), [overlays.setContainerPreviewUrl]);
  const featureProbes = useFeatureCapabilityProbes({
    demo, userId: user?.id ?? null, signedIn: !!user, auth, authRef, authed,
    studioAvailableHint: user?.studioAvailable, toast,
    onOpenContainerPreview: openContainerPreview,
  });

  const interrupt = useCallback(() => {
    stopRef.current = true;
    setBusy(false);
    setStreamText("");
    setChatError(null);
  }, []);

  const sessionList = useSessionList({
    demo, auth, authSession: authRef.current, user, agentId: agent.id, sockRef, confirmDialog, promptText,
    clearChatError: () => setChatError(null),
    onDemoSelect: (id) => {
      if (catalog.demoModRef.current) setMessages(catalog.demoModRef.current.DEMO_MESSAGES_BY_SESSION[id] ?? []);
      else {
        setMessages([]);
        void import("./lib/demo").then((m) => {
          catalog.demoModRef.current = m;
          if (pane.activeIdRef.current === id) setMessages(m.DEMO_MESSAGES_BY_SESSION[id] ?? []);
        });
      }
    },
    onNewSessionReset: () => {
      interrupt();
      setMessages([]);
      setChatError(null);
      setPendingRouteSession(null);
      setPendingRouteProject(null);
    },
    onDeleteSession: (id) => {
      localStore.current.delete(id);
      clearTeamModeForSession(id);
      clearSessionEffort(id);
      clearContextTierForSession(id);
      writeSessionServiceTier(id, null);
      clearSessionSwarmMode(id);
    },
    onActiveSessionDeleted: () => { setMessages([]); setChatError(null); setActiveExpertTeam(null); },
    holdAutoSelect:
      pendingRouteSession !== null ||
      initialNewChat ||
      Boolean(assistantModeEnabled && overlays.assistantMode && !demo),
  });
  useEffect(() => {
    if (!initialNewChat) return;
    const current = new URLSearchParams(location.search);
    if (!current.has("new")) return;
    current.delete("new");
    const q = current.toString();
    history.replaceState({}, "", location.pathname + (q ? `?${q}` : "") + location.hash);
  }, [initialNewChat]);
  const { sessions, setSessions, activeId, setActiveId, selectSession: selectSessionRaw, newSession } = sessionList;
  const routeSessionIsAssistant = Boolean(pendingRouteSession && isAssistantPrimarySessionId(pendingRouteSession));
  const routeSessionIsNormal = Boolean(pendingRouteSession && !isAssistantPrimarySessionId(pendingRouteSession));
  const assistantPreferredRef = useRef(false);
  const selectSession = useCallback(
    (id: string) => {
      if (isAssistantPrimarySessionId(id)) {
        if (!assistantPreferredRef.current) overlays.setAssistantMode(true);
      } else if (assistantPreferredRef.current) {
        overlays.setAssistantMode(false);
      }
      setActiveExpertTeam(null);
      selectSessionRaw(id);
    },
    [overlays.setAssistantMode, selectSessionRaw],
  );

  const draftProjectRef = useRef<string | null>(null);
  const [draftProjectId, setDraftProjectIdState] = useState<string | null>(null);
  const setDraftProject = useCallback((projectId: string | null) => {
    draftProjectRef.current = projectId;
    setDraftProjectIdState(projectId);
  }, []);
  const handleNew = useCallback(() => {
    setDraftProject(null);
    setActiveExpertTeam(null);
    newSession();
  }, [newSession, setDraftProject]);
  const newSessionInProject = useCallback(
    (projectId: string) => {
      setDraftProject(projectId);
      setActiveExpertTeam(null);
      newSession();
    },
    [newSession, setDraftProject],
  );

  const projectOverlays = useProjectOverlayState(user?.id);
  const projectsRef = useRef<ChatProject[]>([]);
  const openProject = useCallback((projectId: string) => {
    if (!projectsRef.current.some((x) => x.id === projectId)) return;
    setPendingRouteProject(null);
    setBoardOpenState(false);
    setSitesOpenState(false);
    setActiveSiteSlug(null);
    setLibraryOpenState(false);
    setExpertsOpenState(false);
    setPluginsSkillsOpenState(false);
    setAutomationsOpenState(false);
    setMemoryOpenState(false); setOrgWorkspaceOpenState(false); setActionsOpenState(false);
    setProjectHome({ projectId, tab: "overview" });
  }, [setPendingRouteProject, setBoardOpenState, setSitesOpenState, setActiveSiteSlug, setLibraryOpenState, setExpertsOpenState, setPluginsSkillsOpenState, setAutomationsOpenState, setMemoryOpenState, setOrgWorkspaceOpenState, setActionsOpenState, setProjectHome]);

  const chatProjects = useChatProjects({
    demo, auth, authSession: authRef.current, userId: user?.id, promptText, confirmDialog,
    onUngroupProjectSessions: (projectId) => {
      let moved: string[] = [];
      setSessions((c) => {
        moved = c.filter((s) => s.projectId === projectId).map((s) => s.id);
        return c.map((s) => (s.projectId === projectId ? { ...s, projectId: null } : s));
      });
      return moved;
    },
    onRestoreProjectSessions: (projectId, sessionIds) => {
      const ids = new Set(sessionIds);
      setSessions((c) => c.map((s) => (ids.has(s.id) ? { ...s, projectId } : s)));
    },
  });
  const { projects, projectsLoaded } = chatProjects;
  projectsRef.current = projects;
  const homeProject = projectHome ? projects.find((p) => p.id === projectHome.projectId) : undefined;
  const activeProjectId = activeId ? sessions.find((s) => s.id === activeId)?.projectId : undefined;
  const activeChatProject = activeProjectId ? projects.find((p) => p.id === activeProjectId) : undefined;
  const chipsBoardProjectId = projectChipsBoardId({
    demo, taskboardEnabled: isTaskboardEnabled(featureProbes.serverFeatures), chipsFlag: featureProbes.serverFeatures.chips, project: activeChatProject,
  });
  const chipsProjectName = activeChatProject?.name ?? "";

  const prepareProjectBoard = useCallback(async (boardProjectId: string): Promise<boolean> => {
    try {
      const { taskboardApi } = await import("./lib/taskboard");
      await taskboardApi.getProject(authRef.current, boardProjectId);
      return true;
    } catch (e) {
      toast(apiErrorMessage(e, "项目看板暂时打不开，请稍后再试"), "error");
      return false;
    }
  }, [authRef, toast]);
  useEffect(() => {
    if (projectHome && projectsLoaded && !homeProject) setProjectHome(null);
  }, [projectHome, projectsLoaded, homeProject, setProjectHome]);

  const chatOpen = !boardOpen && !sitesOpen && !libraryOpen && !expertsOpen && !pluginsSkillsOpen && !automationsOpen && !memoryOpen && !orgWorkspaceOpen && !actionsOpen && !projectHome;
  const chatViewActiveId = chatOpen ? activeId : undefined;
  const palette = usePaletteRecentsAndSearch({
    demo, auth, authRef, userId: user?.id, homeProjectId: homeProject?.id ?? null,
    chatViewActiveId, searchSessionMessages: sessionList.searchSessionMessages,
  });
  const sidebarWidth = useSidebarWidth();
  const authorizeSwitch = useModelSwitchCost({ authRef, confirmDialog, toast });
  const switchOptionsRef = useRef<Partial<Pick<ModelSwitchCostRequest, "teamMode" | "collabMode" | "advisorModel" | "contextTier" | "serviceTier">>>({});
  const getSwitchOptions = useCallback(() => switchOptionsRef.current, []);
  const { sessionEffort, setSessionEffort, contextTier, setContextTier, serviceTier, setServiceTier } =
    useSessionEngineOptions(activeId);
  const [assistantArtifact, setAssistantArtifact] = useState<AssistantArtifactTarget | null>(null);
  const [assistantBrowserTakeover, setAssistantBrowserTakeover] =
    useState<AssistantBrowserTakeoverTarget | null>(null);
  const assistantModeRef = useRef(false);
  useWorkbenchBridge({
    demo, activeId, activeIdRef: pane.activeIdRef, isWideRef: pane.isWideRef,
    assistantModeRef,
    onOpenAssistantArtifact: (req) => {
      const targetPath = req.path?.trim() ?? "";
      if (!targetPath && !req.previewUrl) return;
      setAssistantArtifact({ path: targetPath, name: req.title, previewUrl: req.previewUrl });
    },
    setPaneRequest: pane.setPaneRequest, setPaneOpen: pane.setPaneOpen,
    setPaneSheetOpen: pane.setPaneSheetOpen, serviceTier, setServiceTier,
  });

  const draftSessionId = useMemo(() => {
    void activeId; void user?.id; void agent.id;
    return genWsSessionId();
  }, [activeId, user?.id, agent.id]);
  const executionId = activeId ?? draftSessionId;
  const canChangeExecution = useCallback(
    () => sockRef.current?.execution?.sessionId === executionId &&
      Boolean(sockRef.current.canChangeExecution?.(executionId)), [executionId]);
  const desktopExecEnv = useSessionExecution(demo ? null : auth, user?.id, executionId, canChangeExecution);
  const effectiveExecutionEnv = demo ? "cloud" : desktopExecEnv.executionEnv;
  const swarmStateRef = useRef<{ swarmMode: boolean; swarmRunning: boolean; disableSwarm?: () => void }>({
    swarmMode: false, swarmRunning: false,
  });
  const modelCollab = useSessionModelAndCollab({
    activeId, authorizeSwitch, getSwitchOptions, getSwarmState: () => swarmStateRef.current,
    agent, auth, confirmDialog, demo, handleNew, modelId: catalog.modelId, modelPrefs: catalog.modelPrefs,
    modelSwitchPreparing: catalog.modelSwitchPreparing, models, queueModelPatch: sessionList.queueModelPatch,
    resetSessionList: sessionList.reset, sessions, sessionsResetRef, serviceTier, setServiceTier,
    userId: user?.id, legacyDefaultSwarmMode: catalog.modelPrefs.default_swarm_mode,
    executionEnv: effectiveExecutionEnv,
    setModelId: catalog.setModelId, setModelSwitchPreparing: catalog.setModelSwitchPreparing,
    setSessions, sockRef, toast,
  });
  switchOptionsRef.current = buildModelSwitchOptions({
    agentId: agent.id, teamMode: modelCollab.teamMode, collabUi: modelCollab.collabUi, contextTier, serviceTier,
  });

  const assistantPreferred = Boolean(
    assistantModeEnabled &&
      (overlays.assistantMode || routeSessionIsAssistant) &&
      !routeSessionIsNormal &&
      !demo &&
      auth &&
      user &&
      view === "app",
  );
  assistantPreferredRef.current = assistantPreferred;
  const assistantMode = Boolean(assistantPreferred && chatOpen);
  assistantModeRef.current = assistantMode;

  useEffect(() => {
    if (demo || !auth || !user || view !== "app") return;
    if (routeSessionIsNormal && overlays.assistantMode) {
      overlays.setAssistantMode(false);
    } else if (routeSessionIsAssistant) {
      if (!overlays.assistantMode) overlays.setAssistantMode(true);
      setPendingRouteSession(null);
    }
  }, [
    demo,
    auth,
    user,
    view,
    routeSessionIsNormal,
    routeSessionIsAssistant,
    overlays.assistantMode,
    overlays.setAssistantMode,
    setPendingRouteSession,
  ]);

  const { stopPreparing } = useDraftPreparation({
    sessionId: draftSessionId,
    auth, userId: user?.id ?? null, activeId, agentId: agent.id, modelId: catalog.modelId,
    effortLevel: effortForModel(models, effectiveEffortModelId(catalog.modelId, false),
      sessionEffort !== undefined ? sessionEffort : catalog.preferenceEffort),
    enabled: !desktopExecEnv.deviceId && !assistantPreferred && !actionsOpen && isDraftPreparationEnabled({
      demo, laneReady, view, serverListSettled: sessionList.serverListSettled, activeId, draftProjectId,
      projectHome, boardOpen, sitesOpen, libraryOpen, expertsOpen, pluginsSkillsOpen, automationsOpen, memoryOpen, orgOpen: orgWorkspaceOpen, collabMode: modelCollab.collabMode, modelId: catalog.modelId,
      serviceTier, models,
    }),
  });
  const selectedSessionIdRef = useRef(activeId);
  selectedSessionIdRef.current = activeId;

  // Expensive opt-in stays with this account and draft/session, never a new-chat default.
  const swarmScope = JSON.stringify([user?.id, activeId ?? draftSessionId]);
  const [crossFamilyScope, setCrossFamilyScope] = useState<string | null>(null);
  const swarmAllowCrossFamily = crossFamilyScope === swarmScope;
  const assistant = useAssistantSession({
    enabled: assistantMode,
    preferred: assistantPreferred,
    setEnabled: overlays.setAssistantMode,
    auth,
    userId: user?.id,
    activeId,
    sessions,
    serverListSettled: sessionList.serverListSettled,
    selectSession,
    ensureSession: (id, agentId, title) => {
      sockRef.current?.ensureSession(id, agentId, title);
    },
    newSession: handleNew,
    ensureAllowed: !routeSessionIsNormal,
  });
  const composerSend = useComposerSend({
    swarmAllowCrossFamily, assistantMode, canSendInMode: assistant.canSend,
    activeExpertTeam, activeId, authorizeSwitch, agent, applyCollabDoc: modelCollab.applyCollabDoc, auth, authRef,
    boardOpen: boardOpen || sitesOpen || libraryOpen || expertsOpen || pluginsSkillsOpen || automationsOpen || memoryOpen || orgWorkspaceOpen || actionsOpen, collabAsDefault: modelCollab.collabAsDefault,
    collabEpochRef: modelCollab.collabEpochRef, collabUi: modelCollab.collabUi,
    promoteDraftCollab: modelCollab.promoteDraftCollab, contextTier, demo, draftProjectId,
    draftProjectRef, draftSessionId, modelId: catalog.modelId, models, newSessionInProject,
    preferenceEffort: catalog.preferenceEffort, persistCollab: modelCollab.persistCollab, projectHome, publicCfg: effectivePublicCfg,
    queueModelPatch: sessionList.queueModelPatch, selectedSessionIdRef, sendImplicitRatingRef,
    sendScrollRef, serviceTier, sessionEffort, sessions, setActiveId, setBoardOpen, setBusy,
    setChatError, setCollabSaveError: modelCollab.setCollabSaveError, setCollabUi: modelCollab.setCollabUi,
    setDraftProject, setImageAnnotationSource: overlays.setImageAnnotationSource, setMessages,
    setSessions, setStreamText, sockRef, stopPreparing, stopRef,
    getSwarmMode: () => swarmStateRef.current.swarmMode, toast, user,
  });

  const navActions = useAppNavigationActions({
    activeId, agent, auth, promoteDraftCollab: modelCollab.promoteDraftCollab, confirmDialog,
    contextTier, demo, draftSessionId, handleNew, image2Available: composerSend.image2Available,
    messages, modelId: catalog.modelId, refreshMe, send: composerSend.send, serviceTier, sessionEffort,
    setActiveId, setAuthMode, setBoardOpen, setCollapsed: overlays.setCollapsed,
    setComposerPrefill: overlays.setComposerPrefill, setInboxOpen: overlays.setInboxOpen,
    openMemory, openExperts, openPluginsSkills, openAutomations, openOrgWorkspace,
    setMobileNavOpen: overlays.setMobileNavOpen,
    setModelPrefs: catalog.setModelPrefs, setOrgOpen: overlays.setOrgOpen, setOrgSection: overlays.setOrgSection,
    setPreferenceEffort: catalog.setPreferenceEffort,
    setRepoModalOpen: overlays.setRepoModalOpen, setSessions, setSettingsOpen: overlays.setSettingsOpen,
    setSettingsSection: overlays.setSettingsSection,
    setSettingsMobileLanding: overlays.setSettingsMobileLanding,
    setSubscribeOpenSignal: overlays.setSubscribeOpenSignal,
    setFeatureHelpTopic: overlays.setFeatureHelpTopic,
    setTutorialCase: overlays.setTutorialCase, setTutorialCommunity: overlays.setTutorialCommunity,
    setTutorialOpen: overlays.setTutorialOpen, setTutorialStep: overlays.setTutorialStep,
    setTutorialTab: overlays.setTutorialTab, setTutorialTopic: overlays.setTutorialTopic,
    setTutorialWork: overlays.setTutorialWork, setView, sockRef, stopPreparing, toast, user, view,
  });

  const { inbox, refreshMyAgents, teamLeaderModelId } = useAppDeepLinks({
    auth, resolvedIdentity, setCatalogOwner: catalog.setCatalogOwner, authRef, authed, confirmDialog,
    demo, handleNew, inWorkspace: navActions.inWorkspace, publicCfgRetryNonce: shellPublicCfgRetryNonce,
    refreshMe, routingEnabled, setComposerPrefill: overlays.setComposerPrefill,
    setLockedModels: catalog.setLockedModels, openPluginsSkills, openOrgWorkspace: () => openOrgWorkspace("overview"),
    setManageAutoAuthorizePluginSlug: overlays.setManageAutoAuthorizePluginSlug,
    setModelPrefs: catalog.setModelPrefs, setModels: catalog.setModels,
    setModelsLoading: catalog.setModelsLoading, setMyAgents, setPreferenceEffort: catalog.setPreferenceEffort,
    setPublicCfg: setShellPublicCfg, setPublicCfgRetryNonce: setShellPublicCfgRetryNonce,
    syncThemeFromServer, toast, user, view,
  });

  const gate = useAgentGate(auth, navActions.inWorkspace && !demo);
  const chat = useChatSocket({
    execution: desktopExecEnv,
    auth, authorizeSwitch, ready: gate.ready, laneReady, enabled: navActions.inWorkspace && !demo,
    defaultAgentId: "main", refreshBalance: refreshMe, refreshInbox: inbox.refreshUnread,
    userId: demo ? null : (user?.id ?? null), onHydrated: sessionList.onHydrated,
    onRepoStatus: (f) => repoStatusHandlerRef.current(f),
    onRepoBindError: (f) => repoBindErrorHandlerRef.current(f),
    onMediaJob, queueModelPatch: sessionList.queueModelPatch,
  });
  sockRef.current = chat;
  const repo = useRepoBinding({
    auth, activeId, agentId: agent.id, enabled: navActions.inWorkspace && !demo,
    sendRepoBind: chat.sendRepoBind, sendRepoUnbind: chat.sendRepoUnbind, toast,
  });
  repoStatusHandlerRef.current = repo.onRepoStatus;
  repoBindErrorHandlerRef.current = repo.onRepoBindError;

  const activeSessAgentId = !demo && activeId ? chat.getSession(activeId)?.agentId : undefined;
  useActiveSessionAgentSync({
    demo,
    userId: demo ? null : (user?.id ?? null),
    activeId,
    activeSessAgentId,
    agent,
    myAgents,
    chat,
    setAgent,
  });

  const wsMessages = !demo && activeId ? chat.getMessages(activeId) : EMPTY_WS_MESSAGES;
  const swarmSupported = !demo && isAntigravityModelForUi(catalog.modelId, models);
  const swarmMode = !demo && swarmSupported && modelCollab.collabMode === "swarm";
  const setSwarmMode = useCallback(
    (next: boolean, opts?: { persistDefault?: boolean }) => {
      if (demo) return;
      void modelCollab.persistCollab(next ? "swarm" : "solo", {
        asDefault: opts?.persistDefault === true,
      });
    },
    [demo, modelCollab.persistCollab],
  );
  const toggleSwarmMode = useCallback(
    (opts?: { persistDefault?: boolean }) => {
      setSwarmMode(!swarmMode, opts);
    },
    [setSwarmMode, swarmMode],
  );
  const swarmUi = useSwarmBoard({ sessionKey: activeId ?? draftSessionId, wsMessages, messagesVersion: chat.version });
  const swarmRunning = Boolean(
    swarmUi.latestSwarm && (swarmUi.latestSwarm.phase === "starting" || swarmUi.latestSwarm.phase === "running"),
  );
  const exitSwarmMode = useCallback(() => setSwarmMode(false, { persistDefault: false }), [setSwarmMode]);
  swarmStateRef.current = { swarmMode, swarmRunning, disableSwarm: () => setSwarmMode(false, { persistDefault: false }) };

  useEffect(() => {
    void activeId;
    overlays.setShareOpen(false);
    overlays.setBannersExpanded(false);
  }, [activeId, overlays.setShareOpen, overlays.setBannersExpanded]);

  const wsSending = !demo && chat.isSending(activeId);
  const sending = demo ? busy : wsSending;
  pane.activeIdRef.current = activeId ?? null;
  const prevPluginsOpenRef = useRef(pluginsSkillsOpen);
  useEffect(() => {
    const wasOpen = prevPluginsOpenRef.current;
    prevPluginsOpenRef.current = pluginsSkillsOpen;
    if (wasOpen && !pluginsSkillsOpen) {
      overlays.setManageAutoAuthorizePluginSlug(null);
      if (!demo && auth) void refreshMyAgents().catch(() => {});
    }
  }, [pluginsSkillsOpen, demo, auth, refreshMyAgents, overlays.setManageAutoAuthorizePluginSlug]);

  const pluginsAlertCount = useMemo(() => {
    const slugs = new Set<string>();
    for (const item of myAgents) {
      for (const slug of item.needsAuthorization ?? []) {
        if (slug) slugs.add(slug);
      }
    }
    return slugs.size;
  }, [myAgents]);

  const [pendingLiveEditAutoSend, setPendingLiveEditAutoSend] = useState<{
    prompt: string;
    nonce: number;
  } | null>(null);
  const consumedLiveEditNonceRef = useRef<number | null>(null);
  const handleSendLiveEditPrompt = useCallback(
    (prompt: string, sessionId: string | null) => {
      if (sessionId) {
        void composerSend
          .send(prompt, undefined, undefined, undefined, undefined, { sessionId })
          .then((ok) => {
            if (!ok) {
              overlays.setComposerPrefill({ text: prompt, nonce: Date.now() });
            }
          })
          .catch(() => {
            overlays.setComposerPrefill({ text: prompt, nonce: Date.now() });
          });
        return;
      }
      setPendingLiveEditAutoSend({ prompt, nonce: Date.now() + Math.random() });
    },
    [composerSend.send, overlays.setComposerPrefill],
  );
  useEffect(() => {
    const pending = pendingLiveEditAutoSend;
    if (!pending || consumedLiveEditNonceRef.current === pending.nonce) return;
    if (sitesOpen || (!demo && activeId !== undefined)) return;
    consumedLiveEditNonceRef.current = pending.nonce;
    setPendingLiveEditAutoSend(null);
    void composerSend
      .send(pending.prompt)
      .then((ok) => {
        if (!ok) {
          overlays.setComposerPrefill({ text: pending.prompt, nonce: Date.now() });
        }
      })
      .catch(() => {
        overlays.setComposerPrefill({ text: pending.prompt, nonce: Date.now() });
      });
  }, [pendingLiveEditAutoSend, sitesOpen, demo, activeId, composerSend.send, overlays.setComposerPrefill]);

  const handleSummonExpert = useCallback(
    ({ agent: nextAgent, prompt, teamPreset }: SummonExpertPayload) => {
      setMyAgents((current) =>
        current.some((item) => item.id === nextAgent.id)
          ? current.map((item) => (item.id === nextAgent.id ? nextAgent : item))
          : [...current, nextAgent],
      );
      setAgent(nextAgent);
      setActiveExpertTeam(teamPreset ?? null);
      setChatError(null);
      setBoardOpen(false);
      const activeEntry = activeId ? sessions.find((s) => s.id === activeId) : undefined;
      const hasHistory = Boolean(activeEntry && activeEntry.messageCount > 0);
      if (hasHistory && (nextAgent.id !== agent.id || Boolean(teamPreset))) {
        setDraftProject(null);
        newSession();
      } else if (!demo && activeId && nextAgent.id !== agent.id) {
        chat.switchAgent(activeId, nextAgent.id);
      }
      if (prompt?.trim()) {
        overlays.setComposerPrefill({ text: prompt.trim(), nonce: Date.now() });
      }
    },
    [
      activeId, agent.id, chat, demo, newSession, overlays,
      sessions, setBoardOpen, setDraftProject,
    ],
  );

  const handleSelectExpertInPlace = useCallback(
    (nextAgent: Agent) => {
      setMyAgents((current) =>
        current.some((item) => item.id === nextAgent.id)
          ? current.map((item) => (item.id === nextAgent.id ? nextAgent : item))
          : [...current, nextAgent],
      );
      setActiveExpertTeam(null);
      setAgent(nextAgent);
      setChatError(null);
      setBoardOpen(false);
      if (!demo && activeId && nextAgent.id !== agent.id) {
        chat.switchAgent(activeId, nextAgent.id);
      }
    },
    [activeId, agent.id, chat, demo, setBoardOpen],
  );

  const handleSelectExpertTeamInPlace = useCallback(
    (team: ExpertTeamPreset, leadAgent?: Agent) => {
      const leadSlug = team.memberSlugs[0];
      const nextLead =
        leadAgent ??
        (leadSlug ? myAgents.find((item) => item.id === leadSlug) : undefined) ??
        DEFAULT_AGENT;
      if (leadAgent) {
        setMyAgents((current) =>
          current.some((item) => item.id === leadAgent.id)
            ? current.map((item) => (item.id === leadAgent.id ? leadAgent : item))
            : [...current, leadAgent],
        );
      }
      setActiveExpertTeam(team);
      setAgent(nextLead);
      setChatError(null);
      setBoardOpen(false);
      if (!demo && activeId && nextLead.id !== agent.id) {
        chat.switchAgent(activeId, nextLead.id);
      }
    },
    [activeId, agent.id, chat, demo, myAgents, setBoardOpen],
  );

  const handleOpenPluginAuthForAgent = useCallback(
    (targetAgent: Agent) => {
      const firstSlug = targetAgent.needsAuthorization?.[0] ?? null;
      overlays.setManageAutoAuthorizePluginSlug(firstSlug);
      openPluginsSkills("plugins");
    },
    [openPluginsSkills, overlays],
  );

  const openPluginsManage = useCallback(() => {
    openPluginsSkills("plugins");
  }, [openPluginsSkills]);

  const handleClearExpert = useCallback(() => {
    setActiveExpertTeam(null);
    if (agent.id !== DEFAULT_AGENT.id) {
      if (!demo && activeId) chat.switchAgent(activeId, DEFAULT_AGENT.id);
      setAgent(DEFAULT_AGENT);
    }
  }, [activeId, agent.id, chat, demo]);

  const [assistantPaneOpen, setAssistantPaneOpen] = useState(false);
  const authAccountScope = `${user?.id ?? ""}:${auth?.snapshot().epoch ?? ""}`;
  useEffect(() => {
    void authAccountScope;
    setAssistantPaneOpen(false);
    setAssistantArtifact(null);
    setAssistantBrowserTakeover(null);
  }, [authAccountScope]);
  useEffect(() => {
    if (!assistantMode) {
      setAssistantPaneOpen(false);
      setAssistantArtifact(null);
      setAssistantBrowserTakeover(null);
    }
  }, [assistantMode]);
  const openPaneFromChat = useCallback(
    (
      tab?: Parameters<typeof pane.openPane>[0],
      message?: Parameters<typeof pane.openPane>[1],
      liveBrowser?: Parameters<typeof pane.openPane>[2],
      targetSessionId?: Parameters<typeof pane.openPane>[3],
    ) => {
      if (
        assistantModeRef.current &&
        tab === "browser" &&
        (liveBrowser !== undefined || message == null)
      ) {
        setAssistantBrowserTakeover((prev) => ({
          handoffRequest: {
            ...(liveBrowser ?? {}),
            takeover: liveBrowser?.takeover ?? true,
            expand: false,
            nonce: Math.max(Date.now(), (prev?.handoffRequest.nonce ?? 0) + 1),
          },
          agentId: agent.id,
        }));
        return;
      }
      pane.openPane(tab, message, liveBrowser, targetSessionId);
      if (assistantMode) setAssistantPaneOpen(true);
    },
    [agent.id, assistantMode, pane.openPane],
  );
  const closeAssistantPaneSheet = useCallback(() => {
    setAssistantPaneOpen(false);
    pane.closePaneSheet();
  }, [pane.closePaneSheet]);

  const paneSync = useDetailPaneSync({
    activeId, boardOpen: boardOpen || actionsOpen, sitesOpen, libraryOpen, expertsOpen, pluginsSkillsOpen, automationsOpen, memoryOpen, orgOpen: orgWorkspaceOpen, projectHome, demo, auth, agentId: agent.id,
    wsMessageCount: wsMessages.length, viewportClass, isWideViewport,
    paneOpen: assistantMode ? assistantPaneOpen : pane.paneOpen,
    paneSheetOpen: assistantMode ? assistantPaneOpen : pane.paneSheetOpen,
    paneRequest: pane.paneRequest, setPaneRequest: pane.setPaneRequest,
    setPaneActive: pane.setPaneActive, setPaneSheetOpen: pane.setPaneSheetOpen,
    setPaneOpen: assistantMode ? setAssistantPaneOpen : pane.setPaneOpen,
    setCollapsed: overlays.setCollapsed,
    closePaneSheet: assistantMode ? closeAssistantPaneSheet : pane.closePaneSheet,
    openPane: openPaneFromChat,
    paneToggleRef: pane.paneToggleRef, resolveRequestForSession: paneRequestForSession,
  });

  const { summary: subscriptionSummary, refresh: refreshSubscription } = useSubscriptionSummary(demo ? null : auth);
  const refreshMeWithSub = useCallback(async () => { await refreshMe(); refreshSubscription(); }, [refreshMe, refreshSubscription]);
  const { delegateRefreshTrigger, bgTasksRefreshTrigger } = useBackgroundTaskTriggers({
    sessionId: activeId, wsSending, wsMessages, chatVersion: chat.version, mediaJobVersion,
  });
  const inflightDelegates = useInflightDelegates({
    sessionId: !demo && activeId ? activeId : null, messages: wsMessages, auth,
    refreshTrigger: delegateRefreshTrigger,
    enabled: !assistantMode && !demo && gate.access && !!activeId &&
      (publicFlags.delegateInflightSurface ?? effectivePublicCfg?.featureDelegateInflight) === true,
  });
  const bgTasks = useSessionBackgroundTasks({
    sessionId: !demo && activeId ? activeId : null, enabled: !assistantMode && !demo && gate.access && !!activeId,
    auth, liveMediaJobs, refreshTrigger: bgTasksRefreshTrigger,
  });
  const { liveTerminal } = useLiveTerminals({ demo, chat, sessions, applySessionTerminal: sessionList.applySessionTerminal });
  const swarmSessionIds = useTrackedSwarmSessionIds({
    demo, activeId, latestSwarm: swarmUi.latestSwarm, sessions,
    getMessages: chat.getMessages, isSending: chat.isSending, liveTerminal, version: chat.metaVersion ?? chat.version,
  });
  const sessionNeedsYou = useSessionNeedsYou({ demo, chat, sessions });
  const unreadSessions = useUnreadSessions({
    sessions, activeId: activeId ?? null, userId: user?.id ?? null, auth: demo ? null : auth,
    isSending: demo ? undefined : chat.isSending, liveTerminal: demo ? undefined : liveTerminal,
    sessionNeedsYou: demo ? undefined : sessionNeedsYou, metaVersion: chat.metaVersion ?? chat.version,
    onNotificationOpen: (id: string) => { setBoardOpen(false); selectSession(id); },
  });

  const handleToggleSidebarHotkey = useCallback(() => {
    if (isMdViewport) overlays.setCollapsed((v) => !v);
    else overlays.setMobileNavOpen((v) => !v);
  }, [isMdViewport, overlays.setCollapsed, overlays.setMobileNavOpen]);
  const handleCopyLinkHotkey = useCallback(() => {
    if (!activeId) return;
    const url = `${window.location.origin}/s/${activeId}`;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(url).then(
        () => toast("已复制当前会话链接", "success"),
        () => toast("复制链接失败，请手动复制地址栏", "error"),
      );
    } else {
      toast("当前环境不支持自动复制，请手动复制地址栏", "info");
    }
  }, [activeId, toast]);

  const handleOpenSettingsHotkey = useCallback(() => {
    navActions.openSettings("preferences");
  }, [navActions.openSettings]);

  useGlobalAppHotkeys({
    inWorkspace: navActions.inWorkspace && !assistantMode, demo, gateAccess: gate.access, wsMessageCount: wsMessages.length,
    paneToggleRef: pane.paneToggleRef, handleNew, setBoardOpen, setPaletteOpen: overlays.setPaletteOpen,
    setFindOpen: overlays.setFindOpen, setQuickAsk: overlays.setQuickAsk,
    hotkeyOverrides: catalog.modelPrefs.hotkeys,
    onToggleSidebar: handleToggleSidebarHotkey, onCopyLink: handleCopyLinkHotkey,
    onOpenSettings: handleOpenSettingsHotkey,
  });

  const activeSess = !demo && activeId ? chat.getSession(activeId) : undefined;
  const { setSessionGoal, transitionSessionGoal } = useSessionGoalController({
    demo, activeId, activeSessTitle: activeSess?.title, agentId: agent.id, goalUserId: user?.id,
    authRef, draftProjectRef, sockRef, sessions, ensureActiveSession: navActions.ensureActiveSession,
    send: composerSend.send,
  });

  const teamLeaderActive = !demo && modelCollab.teamMode;
  const { effortSupported, effortActive } = resolveEffortState({
    models, modelId: catalog.modelId, teamLeaderActive, teamLeaderModelId,
    sessionEffort, preferenceEffort: catalog.preferenceEffort,
    ultra: {
      enabled: effectivePublicCfg?.featureCodexUltraOnce === true && !demo && !assistantMode &&
        effectiveExecutionEnv === "cloud",
      mode: modelCollab.collabMode, serviceTier,
    },
  });

  const gated = !demo && !gate.access;
  const sessionPreheat = useSessionPreheat({
    auth: demo ? null : auth,
    userId: demo ? null : (user?.id ?? null),
    activeId,
    draftSessionId,
    agentId: agent.id,
    modelId: catalog.modelId,
    effortLevel: effortActive === "ultra" ? null : effortActive,
    sending,
    enabled: !demo && authed && laneReady && !gated && navActions.inWorkspace && chatOpen,
  });
  const { loadingHistory, historySurface, slowHistory } = useHistorySkeleton({
    demo, activeId, sessions, gated, wsMessageCount: countSubstantiveHistoryMessages(wsMessages),
    wsSending, demoMessageCount: messages.length, demoBusy: busy,
    serverListSettled: sessionList.serverListSettled, historyLoading: sessionList.historyLoading,
    historySettled: sessionList.historySettled, historyError: sessionList.historyError,
  });

  const openBlog = useCallback(
    (target: BlogOpenTarget) => overlays.openBlogTarget(target, navActions.openTutorial),
    [overlays.openBlogTarget, navActions.openTutorial],
  );
  const syncSessionsAfterSystemAction = useCallback(
    async (event: { operationId: string; sessionId?: string; projectId?: string }) => {
      if (demo) return;
      if (event.operationId === "sessions.delete" && event.sessionId) {
        const deletedId = event.sessionId;
        localStore.current.delete(deletedId);
        clearTeamModeForSession(deletedId);
        clearSessionEffort(deletedId);
        clearContextTierForSession(deletedId);
        writeSessionServiceTier(deletedId, null);
        clearSessionSwarmMode(deletedId);
        setSessions((cur) => cur.filter((s) => s.id !== deletedId));
        if (pane.activeIdRef.current === deletedId) {
          setActiveId(undefined);
          setMessages([]);
          setChatError(null);
          setActiveExpertTeam(null);
        }
        return;
      }
      const capturedAuth = authRef.current;
      const capturedEpoch = capturedAuth.snapshot().epoch;
      const capturedUserId = user?.id;
      if (!capturedUserId) return;
      const page = await api.listSessionsPage(capturedAuth, {
        includeArchived: event.operationId === "sessions.archive.update",
      });
      if (authRef.current !== capturedAuth || capturedAuth.snapshot().epoch !== capturedEpoch) {
        return;
      }
      setSessions((cur) => mergeSyncedSidebarSessions(cur, page.sessions, capturedUserId));
    },
    [demo, authRef, user?.id, setSessions, pane.activeIdRef, setActiveId],
  );
  const { systemActions, preferencesRevision, inboxRevision } = useSystemActionCardActions({
    authRef, userId: user?.id, identity: resolvedIdentity, demo,
    applyPreferences: navActions.applyConversationPreferences,
    applyInboxUnreadCount: inbox.applyUnreadCountSnapshot,
    applySessionMetadata: sessionList.applySessionMetadata,
    refreshSessions: syncSessionsAfterSystemAction,
    refreshProjects: () => chatProjects.reloadProjects(),
    notifyPluginsChanged: () => {
      void import("./hooks/useActivePluginsList").then((m) => m.notifyActivePluginsChanged());
    },
    setTheme, syncThemeFromServer,
    onSyncError: () => toast("操作已完成，页面显示暂未同步，请手动刷新。"),
  });
  const { contextHealthOpen, setContextHealthOpen, handleCompactSession } = useContextCompactAction({
    demo, activeId, wsSending, chat, toast,
  });
  const handleRoundtableHandoff = useCallback(
    (handoff: RoundtableHandoffPayload, targetMode: "swarm" | "solo") => {
      modelCollab.setCollabMode(targetMode);
      swarmUi.setBoardOpen(false);
      void import("./components/chat/roundtableUtils").then(
        ({ buildRoundtableHandoffDraftText, pickPreferredAntigravityModel, publicModelDisplayName }) => {
          if (targetMode === "swarm" && !isAntigravityModelForUi(catalog.modelId, models)) {
            const candidateModels =
              effectiveExecutionEnv === "desktop"
                ? filterModelsForExecutionEnv(models, "desktop")
                : models;
            const preferred = pickPreferredAntigravityModel(candidateModels);
            if (preferred) {
              modelCollab.selectModel(preferred.id);
              toast(`已切换至 ${publicModelDisplayName(preferred)} 以支持蜂群并行执行`, "info");
            } else {
              toast("当前暂无可用的 Antigravity 模型，请先配置后再执行蜂群", "info");
            }
          }
          overlays.setComposerPrefill({
            text: buildRoundtableHandoffDraftText(handoff),
            nonce: Date.now(),
            mode: "replace",
            roundtableHandoff: handoff,
          });
        },
      );
    },
    [modelCollab.setCollabMode, modelCollab.selectModel, catalog.modelId, models, effectiveExecutionEnv, swarmUi.setBoardOpen, overlays.setComposerPrefill, toast],
  );
  const handleSaveRoundtableTicket = useCallback(
    async (snapshot: SwarmSnapshot) => {
      if (demo || !auth) {
        toast("请先登录后再存为任务待办", "info");
        return;
      }
      try {
        const [{ taskboardApi }, { buildRoundtableTicketMarkdown }] = await Promise.all([
          import("./lib/taskboard"),
          import("./components/chat/roundtableUtils"),
        ]);
        let projectId = chipsBoardProjectId;
        if (!projectId) {
          const boardProjects = await taskboardApi.listProjects(auth);
          projectId = boardProjects[0]?.id ?? null;
        }
        if (!projectId) {
          toast("请先在任务面板创建项目后再存入待办", "info");
          return;
        }
        const { title, body } = buildRoundtableTicketMarkdown(snapshot);
        const created = await taskboardApi.createTicket(auth, {
          projectId,
          type: "feature",
          title,
          body,
          originSessionKey: activeId ?? null,
          status: "backlog",
        });
        toast(`已存为任务待办（${created.ticket.identifier}）`, "success");
      } catch (err: unknown) {
        toast(apiErrorMessage(err, "存为任务待办失败，请稍后重试"), "error");
      }
    },
    [demo, auth, chipsBoardProjectId, activeId, toast],
  );
  const cardActions = useChatCardActions({
    identity: resolvedIdentity, systemActions, activeId, agent, authRef, chat, chipsBoardProjectId,
    chipsProjectName, communityBlogEnabled: publicFlags.communityBlogEnabled, confirmDialog, demo,
    onCompactSession: demo || !activeId ? undefined : () => void handleCompactSession(),
    loadExactUserMessage: navActions.loadExactUserMessage,
    messageFeedbackTriggerRef: overlays.messageFeedbackTriggerRef, newSession, openBlog,
    openManage: navActions.openManage, openPane: openPaneFromChat, openSettings: navActions.openSettings,
    onOpenSwarmBoard: swarmUi.openBoard, swarmMode, swarmAllowCrossFamily, onExitSwarmMode: demo ? undefined : exitSwarmMode,
    onRoundtableHandoff: demo ? undefined : handleRoundtableHandoff,
    onSaveRoundtableTicket: demo ? undefined : handleSaveRoundtableTicket,
    regenerate: navActions.regenerate, send: composerSend.send,
    sendImplicitRatingRef, sending, setBoardOpen, setBoardTicketId, setBusy, setChatError,
    setCollapsed: overlays.setCollapsed, setComposerPrefill: overlays.setComposerPrefill,
    setMessageFeedback: overlays.setMessageFeedback, setMessageReplyTarget: overlays.setMessageReplyTarget,
    setModelPickerOpen: overlays.setModelPickerOpen, setSaveToProject: projectOverlays.setSaveToProject,
    setStreamText, setSubscribeOpenSignal: overlays.setSubscribeOpenSignal, sockRef, stopRef, stoppedTurnRef, toast,
  });
  const paneDeferredLoader = useMemo<DeferredPayloadLoader>(
    () => ({ peek: cardActions.cardCallbacks.onPeekTapeRecordPayload, fetch: cardActions.cardCallbacks.onFetchTapeRecordPayload }),
    [cardActions.cardCallbacks],
  );

  const lastUserText = findLastUserText(demo, messages, wsMessages);
  const inputPrediction = useSessionInputPrediction(demo, wsMessages);
  const derivedChat = useAppDerivedChatState({
    demo, activeId, activeSess, chat, gated, wsMessages, findOpen: overlays.findOpen,
    setFindOpen: overlays.setFindOpen, messageReplyTarget: overlays.messageReplyTarget,
    messages, busy, wsSending,
  });
  const backgroundTurn = useBackgroundTurn({
    chat, sess: activeSess, enabled: !demo && !gated,
    queuedCount: derivedChat.queuedOutgoing.length, compact: !isMdViewport, confirm: confirmDialog,
  });
  const { ratingCtx, sendImplicitRating } = useResponseRatings({
    demo, signedIn: !!user, activeId, modelId: catalog.modelId, sending, authRef, sockRef, stoppedTurnRef,
  });
  sendImplicitRatingRef.current = sendImplicitRating;

  const archiveScroll = useArchiveScrollPagination({
    activeId, activeSess, chat, demo, inWorkspace: navActions.inWorkspace, messages, sending, sockRef,
    streamText, wsSending, hasCachedWsMessages: wsMessages.length > 0,
    historyError: sessionList.historyError, historySettled: sessionList.historySettled,
    retryHistory: sessionList.retryHistory,
  });
  sendScrollRef.current = archiveScroll.scrollToBottomOnSend;

  const stopShortcutDialog = useStopShortcut({
    enabled: navActions.inWorkspace && sending,
    turnKey: `${activeId ?? "demo"}:${activeSess?._activeClientMessageId ?? "demo"}`,
    getStopAction: () => {
      if (demo) return cardActions.stopTurn;
      const clientMessageId = activeId ? chat.getSession(activeId)?._activeClientMessageId : undefined;
      return clientMessageId ? () => cardActions.stopTurnIfCurrent(clientMessageId) : null;
    },
  });

  useAppRouteSync({
    routingEnabled: routingEnabled && !actionsOpen, inWorkspace: navActions.inWorkspace, activeId, sessions,
    serverListSettled: sessionList.serverListSettled, pendingRouteSession, setPendingRouteSession,
    selectSession, onPopToRoot: () => { setActiveId(undefined); setMessages([]); setChatError(null); setActiveExpertTeam(null); },
    overlays, boardOpen, setBoardOpenState, sitesOpen, setSitesOpenState, activeSiteSlug,
    setActiveSiteSlug, openSites, libraryOpen, setLibraryOpenState,
    expertsOpen, setExpertsOpenState,
    pluginsSkillsOpen, setPluginsSkillsOpenState, pluginsSkillsTab, openPluginsSkills,
    automationsOpen, setAutomationsOpenState,
    memoryOpen, setMemoryOpenState,
    orgOpen: orgWorkspaceOpen, setOrgOpenState: setOrgWorkspaceOpenState,
    orgSection: orgWorkspaceSection, openOrg: openOrgWorkspace,
    projectHome, setProjectHome, pendingRouteProject,
    setPendingRouteProject, boardView, setBoardView, boardTicketId, setBoardTicketId,
    boardTicketType, setBoardTicketType, projects, projectsLoaded,
  });
  useActionsRoute({
    enabled: routingEnabled, inWorkspace: navActions.inWorkspace, actionsOpen, openActions,
    closeActions: () => setActionsOpenState(false),
    onPopToBoard: () => setBoardOpen(true), onPopToSites: openSites, onPopToLibrary: openLibrary,
    onPopToExperts: openExperts, onPopToPlugins: openPluginsSkills, onPopToOrg: openOrgWorkspace,
    onPopToSession: (id) => { if (sessions.some((s) => s.id === id)) selectSession(id); },
    onPopToRoot: () => { setActiveId(undefined); setMessages([]); setChatError(null); setActiveExpertTeam(null); },
  });

  const tutorialProps = {
    open: overlays.tutorialOpen, topic: overlays.tutorialTopic, caseId: overlays.tutorialCase,
    community: overlays.tutorialCommunity, tab: overlays.tutorialTab, work: overlays.tutorialWork,
    step: overlays.tutorialStep, blogEnabled: publicFlags.communityBlogEnabled,
    blogRequest: overlays.blogRequest, setOpen: overlays.setTutorialOpen,
    setTopic: overlays.setTutorialTopic, setCase: overlays.setTutorialCase,
    setCommunity: overlays.setTutorialCommunity, setTab: overlays.setTutorialTab,
    setWork: overlays.setTutorialWork, setStep: overlays.setTutorialStep,
    onRunCase: navActions.runTutorialCase, userId: user?.id ?? null, auth, activeId, activeSess,
    sessions, wsMessages, sending, setAuthMode, setView,
    tutorialActionContext: navActions.tutorialActionContext, runTutorialAction: navActions.runTutorialAction,
  };

  const preWorkspace = renderPreWorkspaceView({
    views: ROUTER_VIEWS, demo, booting, pendingAccount, accountSwitchReady, acceptAccountSwitch,
    retryBoot, view, authRecoveryAvailable, dismissAuthRecovery, desktopEnroll, studio, auth, user,
    authMode, setAuthMode, setView, setOrgOpen: (open) => {
      if (typeof open === "function" ? open(orgWorkspaceOpen) : open) openOrgWorkspace("overview");
      else setOrgWorkspaceOpenState(false);
    }, theme, cycle, login,
    register: async (input) => { const res = await register(input); siteAuth.markRegistered(); return res; },
    verifyEmail: async (email, code) => { siteAuth.markRegistered(); await verifyEmail(email, code); },
    resendVerification, requestReset, confirmReset, authLoading, authError,
    publicCfg: effectivePublicCfg, setPublicCfgRetryNonce: setShellPublicCfgRetryNonce,
    resetToken, tutorialProps,
  });
  if (preWorkspace) return preWorkspace;

  const sidebarProps = buildAppSidebarProps({
    openChatApps: effectivePublicCfg?.featureChatApps && user ? () => setChatAppsOwner(String(user.id)) : undefined,
    demo, user, activeId, homeProject, sitesOpen, boardOpen, libraryOpen, expertsOpen,
    pluginsSkillsOpen, pluginsSkillsTab, automationsOpen, memoryOpen, orgOpen: orgWorkspaceOpen,
    theme, setTheme, cycle, chat, inbox, pluginsAlertCount,
    mediaTasksAvailable: featureProbes.mediaTasksAvailable, studioAvailable: featureProbes.studioAvailable,
    serverFeatures: featureProbes.serverFeatures,
    changelog, liveTerminal, sessionNeedsYou, unreadSessions, swarmSessionIds, sidebarWidth,
    overlays, projectOverlays, navActions, sessionList, chatProjects,
    openProject, setDraftProject, setBoardOpen, setBoardTicketId, setBoardView,
    openSites, openLibrary, openExperts, openPluginsSkills,
    selectSession, handleNew, newSessionInProject, logout, openPane: pane.openPane,
  });

  const chatMain = (
    <AppChatViewport assistant={assistant} assistantEnabled={assistantModeEnabled} assistantRefreshTrigger={delegateRefreshTrigger}
      assistantArtifact={assistantArtifact} onPreviewAssistantArtifact={setAssistantArtifact}
      assistantBrowserTakeover={assistantBrowserTakeover} onOpenAssistantBrowserTakeover={setAssistantBrowserTakeover}
      views={CHAT_LAZY_VIEWS} demo={demo} auth={auth} authRef={authRef}
      authRecoveryAvailable={authRecoveryAvailable} retryBoot={retryBoot} user={user} agent={agent}
      myAgents={myAgents} activeExpertTeam={activeExpertTeam}
      onSelectExpert={demo ? undefined : handleSelectExpertInPlace}
      onSelectExpertTeam={demo ? undefined : handleSelectExpertTeamInPlace}
      onClearExpert={handleClearExpert}
      openPluginsManage={demo ? undefined : openPluginsManage}
      onOpenPluginAuth={demo ? undefined : handleOpenPluginAuthForAgent}
      sessions={sessions} activeId={activeId} activeSess={activeSess} projects={projects}
      draftProjectId={draftProjectId} setDraftProject={setDraftProject} openProject={openProject}
      models={models} lockedModels={lockedModels} modelId={catalog.modelId}
      modelsLoading={catalog.modelsLoading} modelSwitchPreparing={catalog.modelSwitchPreparing}
      selectModel={modelCollab.selectModel} handleLockedSelect={navActions.handleLockedSelect}
      cancelModelSwitch={modelCollab.cancelModelSwitch} teamMode={modelCollab.teamMode}
      setTeamMode={modelCollab.setTeamMode} teamLeaderActive={teamLeaderActive} teamLeaderModelId={teamLeaderModelId}
      collabMode={modelCollab.collabMode} collabUi={modelCollab.collabUi} setCollabMode={modelCollab.setCollabMode}
      collabAsDefault={modelCollab.collabAsDefault} setCollabAsDefault={modelCollab.setCollabAsDefault}
      collabSaveError={modelCollab.collabSaveError} persistCollab={modelCollab.persistCollab}
      effortSupported={effortSupported} effortActive={effortActive} setSessionEffort={setSessionEffort}
      contextTier={contextTier} setContextTier={setContextTier} serviceTier={serviceTier} setServiceTier={setServiceTier}
      swarmSupported={swarmSupported} swarmMode={swarmMode} swarmRunning={swarmRunning}
      setSwarmMode={setSwarmMode} toggleSwarmMode={toggleSwarmMode} swarmUi={swarmUi}
      collapsed={overlays.collapsed} setCollapsed={overlays.setCollapsed} handleNew={handleNew}
      setMobileNavOpen={overlays.setMobileNavOpen} openExperts={demo ? undefined : openExperts}
      setFindOpen={overlays.setFindOpen} setShareOpen={overlays.setShareOpen}
      quickAsk={overlays.quickAsk} setQuickAsk={overlays.setQuickAsk} quickAskSeedRef={overlays.quickAskSeedRef}
      paneAvailable={paneSync.paneAvailable} paneShown={paneSync.paneShown} togglePane={paneSync.togglePane}
      unreadCount={unreadSessions.unreadIds.size} subscriptionSummary={subscriptionSummary}
      openSettings={navActions.openSettings} setSubscribeOpenSignal={overlays.setSubscribeOpenSignal}
      repo={repo} openRepo={navActions.openRepo} gated={gated} gatePhase={gate.phase}
      onGateOpen={gate.open} onGateCheck={gate.check} loadingHistory={loadingHistory}
      historySurface={historySurface} slowHistory={slowHistory} historyError={sessionList.historyError}
      historyLoading={sessionList.historyLoading} retryHistory={sessionList.retryHistory}
      showEmpty={derivedChat.showEmpty} messages={messages} busy={busy} streamText={streamText}
      toolCards={toolCards} regenerate={navActions.regenerate} ratingCtx={ratingCtx}
      cachedHistoryBannerVisible={archiveScroll.cachedHistoryBannerVisible} wsMessages={wsMessages}
      wsSending={wsSending} sending={sending} timelineMessages={derivedChat.timelineMessages}
      queuedOutgoing={derivedChat.queuedOutgoing} hasToolTimelineMessage={derivedChat.hasToolTimelineMessage}
      transientNotice={derivedChat.transientNotice}
      messageListArchive={archiveScroll.messageListArchive} cardCallbacks={cardActions.cardCallbacks}
      onRespondPermission={cardActions.onRespondPermission} chat={chat}
      bindChatScroll={archiveScroll.bindChatScroll} chatScrollParent={archiveScroll.chatScrollParent}
      onChatScroll={archiveScroll.onChatScroll} markUserChatScroll={archiveScroll.markUserChatScroll}
      beginDirectUserChatScroll={archiveScroll.beginDirectUserChatScroll}
      endDirectUserChatScroll={archiveScroll.endDirectUserChatScroll}
      stickToBottomRef={archiveScroll.stickToBottomRef} messageListFind={derivedChat.messageListFind}
      inflightDelegates={inflightDelegates} bgTasks={bgTasks} stopTurn={cardActions.stopTurn}
      chatError={chatError} setChatError={setChatError} connBanner={derivedChat.connBanner}
      canRetryConnect={derivedChat.canRetryConnect} isMdViewport={isMdViewport}
      updateBannerVisible={updateBannerVisible} bannersExpanded={overlays.bannersExpanded}
      setBannersExpanded={overlays.setBannersExpanded}
      guardAndSend={(text, media, replyTo, target, roundtableHandoff) => {
        siteAuth.flushActiveReferral(authRef);
        return backgroundTurn.guardSend(text, media, () =>
          composerSend.send(text, media, undefined, undefined, replyTo, target, roundtableHandoff));
      }}
      retryErrorSend={(t) => {
        if (activeId) void composerSend.send(t, undefined, undefined, undefined, undefined, { sessionId: activeId });
      }}
      uploadMedia={composerSend.uploadMedia} composerPrefill={overlays.composerPrefill}
      setComposerPrefill={overlays.setComposerPrefill} lastUserText={lastUserText}
      inputPrediction={inputPrediction} composerReplyTo={derivedChat.composerReplyTo}
      setMessageReplyTarget={overlays.setMessageReplyTarget} setSessionGoal={setSessionGoal}
      transitionSessionGoal={transitionSessionGoal} composerPrefs={composerPrefs}
      goalIntentNonce={overlays.goalIntentNonce} requestGoalIntent={overlays.requestGoalIntent}
      consumeGoalIntent={overlays.consumeGoalIntent}
      handleCompactSession={handleCompactSession} setContextHealthOpen={setContextHealthOpen}
      modelPickerOpen={overlays.modelPickerOpen} setModelPickerOpen={overlays.setModelPickerOpen}
      onComposerFocus={sessionPreheat.onComposerFocus}
      onComposerInputStart={sessionPreheat.onComposerInputStart}
    />
  );

  return (
    <SwarmFamilyContext.Provider value={{
      allowed: swarmAllowCrossFamily,
      setAllowed: (enabled) => setCrossFamilyScope(enabled ? swarmScope : null),
    }}>
    <TooltipProvider>
    <MediaSignProvider sign={demo ? null : cardActions.signMedia} authKey={user?.id ?? "anon"}>
    <ToolCardActionsContext.Provider value={cardActions.toolActions}>
    <ChatInteractionContext.Provider value={cardActions.chatInteraction}>
    <ArtifactInspectContext.Provider value={cardActions.artifactInspect}>
    <ArtifactInspectActiveContext.Provider value={paneSync.paneShown ? pane.paneActive : null}>
    <ImageEditActionsContext.Provider value={composerSend.imageEditActions}>
    <ProjectScopeProvider auth={!demo && auth ? auth : null} chatProjects={projects} userId={user?.id}>
    <div className="flex h-full min-h-0 overflow-hidden bg-bg text-fg safe-px">
      {!demo && auth && user && chatAppsOwner === String(user.id) && effectivePublicCfg?.featureChatApps && (
        <LazyBoundary fallback={null}>
          <ChatAppsDialog key={chatAppsOwner + ":" + auth.snapshot().epoch} auth={auth} agents={myAgents} model={catalog.modelId}
            onClose={() => setChatAppsOwner(null)} />
        </LazyBoundary>
      )}
      {!assistantMode && !overlays.collapsed && (
        <div className="hidden md:contents">
          <Sidebar
            {...sidebarProps}
            layout={{
              ...sidebarProps.layout,
              width:
                viewportClass === "medium"
                  ? Math.min(sidebarProps.layout?.width ?? 232, 232)
                  : sidebarProps.layout?.width,
              onCollapse: () => overlays.setCollapsed(true),
            }}
          />
        </div>
      )}
      <Sheet open={!assistantMode && overlays.mobileNavOpen && !isMdViewport} onOpenChange={overlays.setMobileNavOpen} side="left" srTitle="会话导航" className="w-[268px] max-w-[82vw] md:hidden" overlayClassName="md:hidden">
        <Sidebar {...sidebarProps} layout={{ mobile: true, onCollapse: () => overlays.setMobileNavOpen(false), collapseLabel: "关闭导航" }} />
      </Sheet>
      <main className="@container flex min-h-0 min-w-0 flex-1 flex-col">
        {actionsOpen ? (
          <LazyBoundary fallback={<SplashFallback />}>
            <ActionsCenterPage
              auth={demo ? null : auth} wsConnected={!demo && chat.status.cls === "ok"}
              onBackToChat={() => setActionsOpenState(false)}
              onSelectSession={(sid) => { setActionsOpenState(false); selectSession(sid); }}
              onOpenBoard={demo ? undefined : (ref) => { if (ref) setBoardTicketId(ref); setBoardOpen(true); }}
              onOpenLiveBrowser={demo ? undefined : (opts) => { setActionsOpenState(false); sidebarProps.pendingDecisions?.onOpenLiveBrowser?.(opts); }}
              onOpenMobileNav={() => overlays.setMobileNavOpen(true)} sidebarCollapsed={overlays.collapsed}
              onExpandSidebar={() => overlays.setCollapsed(false)} sessionUnreadCount={unreadSessions.unreadIds.size}
              onRequireLogin={() => { setActionsOpenState(false); if (demo) { window.location.href = "/"; return; } setAuthMode("login"); setView("app"); }}
            />
          </LazyBoundary>
        ) : (
        <AppWorkspaceMainBranch
          views={ROUTER_VIEWS} demo={demo} auth={auth} authRef={authRef} boardOpen={boardOpen}
          boardView={boardView} boardTicketId={boardTicketId} boardTicketType={boardTicketType}
          setBoardView={setBoardView} setBoardTicketId={setBoardTicketId} setBoardTicketType={setBoardTicketType}
          setBoardOpen={setBoardOpen} sitesOpen={sitesOpen} activeSiteSlug={activeSiteSlug}
          setActiveSiteSlug={setActiveSiteSlug} openSites={openSites} openLibrary={openLibrary}
          libraryOpen={libraryOpen} expertsOpen={expertsOpen}
          currentAgent={agent} knownAgents={myAgents}
          onSummonExpert={handleSummonExpert}
          onAgentsChanged={() => {
            if (!demo && auth) void refreshMyAgents().catch(() => {});
          }}
          onOpenPluginAuth={(slug) => {
            overlays.setManageAutoAuthorizePluginSlug(slug);
            openPluginsSkills("plugins");
          }}
          pluginsSkillsOpen={pluginsSkillsOpen} pluginsSkillsTab={pluginsSkillsTab}
          automationsOpen={automationsOpen} memoryOpen={memoryOpen}
          orgOpen={orgWorkspaceOpen} orgSection={orgWorkspaceSection}
          onChangeOrgSection={setOrgWorkspaceSection}
          user={user} onRefreshMe={refreshMeWithSub}
          onOpenPluginsSkills={openPluginsSkills}
          agentId={agent.id} agents={myAgents}
          autoAuthorizePluginSlug={overlays.manageAutoAuthorizePluginSlug}
          onAutoAuthorizeConsumed={() => overlays.setManageAutoAuthorizePluginSlug(null)}
          onOpenHelp={(featureId) => navActions.openFeatureHelp(featureId)}
          onRequireLogin={() => {
            setBoardOpen(false);
            if (demo) {
              window.location.href = "/";
              return;
            }
            setAuthMode("login");
            setView("app");
          }}
          homeProject={homeProject} projectHome={projectHome}
          setProjectHome={setProjectHome} activeId={activeId} userId={user?.id ?? null}
          sessions={sessions} setSessions={setSessions} toast={toast}
          isSessionBusy={(sid) =>
            !demo && (chat.isSending(sid) || sessions.find((s) => s.id === sid)?.runState === "running")
          }
          onSendLiveEditPrompt={handleSendLiveEditPrompt}
          projects={projects}
          collapsed={overlays.collapsed} setCollapsed={overlays.setCollapsed}
          setMobileNavOpen={overlays.setMobileNavOpen} unreadCount={unreadSessions.unreadIds.size}
          selectSession={selectSession} handleNew={handleNew} newSessionInProject={newSessionInProject}
          startInProject={composerSend.startInProject} setDraftProject={setDraftProject}
          setComposerPrefill={overlays.setComposerPrefill}
          setUngroupedAssetsOpen={projectOverlays.setUngroupedAssetsOpen}
          setProjectSettings={projectOverlays.setProjectSettings}
          renameProjectPrompt={chatProjects.renameProjectPrompt}
          deleteProjectConfirm={chatProjects.deleteProjectConfirm}
          loadArchivedSessions={sessionList.loadArchivedSessions}
          loadingArchived={sessionList.loadingArchived} prepareProjectBoard={prepareProjectBoard}
          recipeSchedule={featureProbes.serverFeatures.recipeSchedule} serverFeatures={featureProbes.serverFeatures} openManage={navActions.openManage}
          chatMain={chatMain}
        />
        )}
      </main>
      {(!assistantMode || assistantPaneOpen || Boolean(overlays.containerPreviewUrl)) && <AppDetailInspectorPane
        views={ROUTER_VIEWS} activeId={activeId} activeSess={activeSess} demo={demo} auth={auth} agentId={agent.id}
        wsMessages={wsMessages} chatVersion={chat.version} wsSending={wsSending}
        paneRequestHere={paneSync.paneRequestHere} paneDeferredLoader={paneDeferredLoader}
        setPaneActive={pane.setPaneActive} stopTurn={cardActions.stopTurn}
        paneInline={paneSync.paneInline} paneAvailable={paneSync.paneAvailable}
        paneSheetOpen={assistantMode ? assistantPaneOpen : pane.paneSheetOpen} paneSheetFull={pane.paneSheetFull}
        setPaneSheetFull={pane.setPaneSheetFull} isWideViewport={isWideViewport}
        setPaneOpen={assistantMode ? setAssistantPaneOpen : pane.setPaneOpen}
        closePaneSheet={assistantMode ? closeAssistantPaneSheet : pane.closePaneSheet}
        paneWidth={pane.paneWidth} widthMin={DETAIL_PANE_WIDTH.min} widthMax={DETAIL_PANE_WIDTH.max}
        appendToComposer={overlays.appendToComposer}
        containerPreviewUrl={overlays.containerPreviewUrl}
        setContainerPreviewUrl={overlays.setContainerPreviewUrl}
      />}
      <AppDialogs
        account={{ demo, authed, auth, authRef, user, refreshMe: refreshMeWithSub, setAuthMode, setView }}
        ui={{ theme, setTheme, onToggleTheme: cycle, toast, preferencesRevision }}
        session={{
          activeId, activeSess, chatViewActiveId, chat, sessions, wsMessages, sending, agent, myAgents,
          setAgent, setChatError, modelId: catalog.modelId, models, selectSession, handleNew, newSession,
          newSessionInProject, liveTerminal, sessionNeedsYou, unreadIds: unreadSessions.unreadIds, swarmSessionIds,
          onMarkRead: unreadSessions.markRead, onClearExpertTeam: () => setActiveExpertTeam(null),
          contextHealthOpen, onContextHealthOpenChange: setContextHealthOpen,
        }}
        projects={{ projects, homeProject, draftProjectId, setDraftProject, setProjectHome, setPendingRouteProject, prepareProjectBoard }}
        workspace={{
          boardOpen, setBoardOpen, setBoardOpenState, sitesOpen, libraryOpen, expertsOpen, pluginsSkillsOpen, automationsOpen, memoryOpen, orgOpen: orgWorkspaceOpen,
          openLibrary: demo ? undefined : openLibrary, openSettings: navActions.openSettings,
          onTogglePane: paneSync.paneAvailable && !demo ? paneSync.togglePane : undefined,
          onFindInSession: demo || wsMessages.length === 0 ? undefined : () => { setBoardOpen(false); overlays.setFindOpen(true); },
        }}
        inbox={{ ...inbox, revision: inboxRevision }}
        repo={repo}
        liveMediaJob={liveMediaJob}
        overlays={overlays}
        projectOverlays={projectOverlays}
        modelCollab={modelCollab}
        chatProjects={chatProjects}
        sessionList={sessionList}
        navActions={navActions}
        palette={palette}
        changelog={changelog}
        gated={gated}
        openSites={openSites}
        openExperts={openExperts}
        swarmUi={swarmUi}
        swarmSupported={swarmSupported}
        swarmMode={swarmMode}
        toggleSwarmMode={() => toggleSwarmMode()}
        handleCompactSession={handleCompactSession}
      />
      <AppWorkspaceOverlays
        views={ROUTER_VIEWS} tutorialProps={tutorialProps} confirmDialogEl={confirmDialogEl}
        stopShortcutDialog={stopShortcutDialog} promptTextEl={promptTextEl}
        quickAsk={overlays.quickAsk} inWorkspace={navActions.inWorkspace && !assistantMode} gated={gated}
        closeQuickAsk={overlays.closeQuickAsk} onQuickAskSending={overlays.onQuickAskSending}
        appendToComposer={overlays.appendToComposer} sendKey={composerPrefs.sendKey}
        chat={chat} auth={auth} authRef={authRef} user={user} demo={demo} agent={agent} myAgents={myAgents}
        models={models} modelId={catalog.modelId} authorizeSwitch={authorizeSwitch}
        activeId={activeId} activeSess={activeSess} sessions={sessions} wsMessages={wsMessages}
        wsSending={wsSending} paneInline={paneSync.paneInline} paneWidthPx={pane.paneWidth.width}
        isMdViewport={isMdViewport} isWideViewport={isWideViewport} localStore={localStore} setMessages={setMessages}
        setSessions={setSessions} setActiveId={setActiveId} setBoardOpen={setBoardOpen}
        setProjectHome={setProjectHome} imageAnnotationSource={overlays.imageAnnotationSource}
        setImageAnnotationSource={overlays.setImageAnnotationSource}
        submitImageEdit={composerSend.submitImageEdit} swarmUi={swarmUi} swarmMode={swarmMode} onExitSwarmMode={demo ? undefined : exitSwarmMode}
        onRoundtableHandoff={demo ? undefined : handleRoundtableHandoff}
        onSaveRoundtableTicket={demo ? undefined : handleSaveRoundtableTicket}
        stopTurn={cardActions.stopTurn} containerPreviewUrl={overlays.containerPreviewUrl}
        setContainerPreviewUrl={overlays.setContainerPreviewUrl}
      />
    </div>
    </ProjectScopeProvider>
    </ImageEditActionsContext.Provider>
    </ArtifactInspectActiveContext.Provider>
    </ArtifactInspectContext.Provider>
    </ChatInteractionContext.Provider>
    </ToolCardActionsContext.Provider>
    </MediaSignProvider>
    </TooltipProvider>
    </SwarmFamilyContext.Provider>
  );
}
