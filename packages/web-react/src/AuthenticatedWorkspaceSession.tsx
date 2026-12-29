import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isAssistantPrimarySessionId, type ModelSwitchCostRequest } from "@openclaude/protocol/browser";
import { clearAssistantReturnTarget } from "./lib/assistantMode";
import { appUpdate } from "./lib/appUpdate";
import { prefetchLazyCentersOnIdle } from "./appLazyViews";
import { resetComposerAttachmentCache } from "./components/Composer";
import { preloadChatLiveTimeline } from "./components/chat/AppChatViewport";
import type { AssistantArtifactTarget } from "./components/chat/AssistantArtifactModal";
import type { AssistantBrowserTakeoverTarget } from "./components/chat/AssistantBrowserTakeoverModal";
import { DETAIL_PANE_WIDTH, readDetailPaneOpen, writeDetailPaneOpen } from "./lib/chat/inspectorState";
import { useConfirm, usePrompt, useToast } from "./components/ui";
import type { ChatError } from "./components/ErrorBanner";
import { useAppDeepLinks } from "./hooks/useAppDeepLinks";
import { useAppNavigationActions } from "./hooks/useAppNavigationActions";
import {
  buildModelSwitchOptions, isDraftPreparationEnabled, resolveVisibleCatalog, useModelCatalogState,
  usePaletteRecentsAndSearch,
} from "./hooks/useAppSessionEffects";
import { useAppWorkspaceState } from "./hooks/useAppWorkspaceState";
import type { AuthenticatedWorkspaceProps } from "./AppShellGate";
import { useChangelog } from "./hooks/useChangelog";
import {
  useCentersOverlayState, useDetailPaneState, useProjectOverlayState,
} from "./hooks/useCentersOverlayState";
import { useChatProjects, useFolderProjectHandoff } from "./hooks/useChatProjects";
import type { UseChatSocket } from "./hooks/useChatSocket";
import { useComposerSend } from "./hooks/useComposerSend";
import { useDraftPreparation } from "./hooks/useDraftPreparation";
import { clearDesktopExecutionEnvStore } from "./hooks/useDesktopExecutionEnv";
import { useLocalComposerPrefs } from "./hooks/useLocalComposerPrefs";
import { useMdViewport, useViewportClass } from "./hooks/useMdViewport";
import { useModelSwitchCost } from "./hooks/useModelSwitchCost";
import {
  useFeatureCapabilityProbes,
  usePublicConfigFlags,
} from "./hooks/usePublicAndFeatureGates";
import type { ImplicitReason } from "./hooks/useResponseRatings";
import { useLiveMediaJobStore } from "./hooks/useSessionBackgroundTasks";
import { useAssistantSession } from "./hooks/useAssistantSession";
import { useSessionPickerOptions } from "./hooks/useSessionPickerOptions";
import { useSessionExecution } from "./hooks/useSessionExecution";
import { genWsSessionId, useSessionList } from "./hooks/useSessionList";
import { useSessionModelAndCollab } from "./hooks/useSessionModelAndCollab";
import { useSidebarWidth } from "./hooks/useSidebarWidth";
import { useWorkbenchBridge } from "./hooks/useWorkbenchBridge";
import { DEFAULT_AGENT, type Agent } from "./lib/agents";
import type { ExpertTeamPreset } from "./lib/expertCatalog";
import { apiErrorMessage } from "./lib/api";
import type { RepoBindErrorWire, RepoStatusWire } from "./lib/chat/frames";
import { imageByteCache } from "./lib/chat/imageBytes";
import type { ImplicitTarget } from "./lib/implicitFeedback";
import { effectiveEffortModelId, effortForModel, sessionServiceTierFor } from "./lib/modelPreferences";
import { projectChipsBoardId } from "./lib/projectChips";
import { clearContextTierForSession } from "./lib/sessionContextTier";
import { clearSessionEffort } from "./lib/sessionEffort";
import { writeSessionServiceTier } from "./lib/sessionServiceTier";
import { clearSessionSwarmMode, swarmFamilyKey, writeSwarmFamily } from "./lib/sessionSwarmMode";
import { isTaskboardEnabled } from "./lib/taskboardFeature";
import { clearTeamModeForSession } from "./lib/teamMode";
import type { ChatProject, Message, ToolCard } from "./lib/types";

function hasSecondaryWorkspaceOpen(ws: {
  boardOpen: boolean; sitesOpen: boolean; libraryOpen: boolean; expertsOpen: boolean;
  pluginsSkillsOpen: boolean; automationsOpen: boolean; memoryOpen: boolean;
  clusterOpen: boolean; orgWorkspaceOpen: boolean;
}): boolean {
  return (
    ws.boardOpen || ws.sitesOpen || ws.libraryOpen || ws.expertsOpen ||
    ws.pluginsSkillsOpen || ws.automationsOpen || ws.memoryOpen ||
    ws.clusterOpen || ws.orgWorkspaceOpen
  );
}

/** Account, route and session state shared by the live controllers and the view. */
export function useWorkspaceSession({
  authState,
  initialSessionList,
  themeState,
  view,
  setView,
  setAuthMode,
  publicCfg: shellPublicCfg,
  setPublicCfg: setShellPublicCfg,
  publicCfgRetryNonce: shellPublicCfgRetryNonce,
  setPublicCfgRetryNonce: setShellPublicCfgRetryNonce,
  initialOrgOpen,
  onConsumedInitialOrgOpen,
  authCallbacksRef,
  pendingImageCacheClearRef,
}: AuthenticatedWorkspaceProps) {
  const workspace = useAppWorkspaceState();
  const {
    urlRoute, demo, routingEnabled, initialSettingsMemory, initialNewChat,
    pendingRouteSession, setPendingRouteSession, boardOpen, setBoardOpen, setBoardOpenState,
    sitesOpen, setSitesOpenState, setActiveSiteSlug,
    libraryOpen, setLibraryOpenState,
    expertsOpen, setExpertsOpenState, openExperts,
    pluginsSkillsOpen, setPluginsSkillsOpenState, openPluginsSkills,
    automationsOpen, setAutomationsOpenState, openAutomations,
    memoryOpen, setMemoryOpenState, clusterOpen, setClusterOpenState,
    orgWorkspaceOpen, setOrgWorkspaceOpenState, openOrgWorkspace,
    projectHome, setProjectHome, setPendingRouteProject,
  } = workspace;
  const { syncThemeFromServer } = themeState;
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
  const sidebarWidth = useSidebarWidth();
  const pane = useDetailPaneState({
    isWideViewport,
    readInitialOpen: readDetailPaneOpen,
    writeOpen: writeDetailPaneOpen,
    widthConfig: DETAIL_PANE_WIDTH,
    sidebarWidth: overlays.collapsed ? 0 : sidebarWidth.width,
    sidebarCollapsed: overlays.collapsed,
  });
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
  const sendScrollRef = useRef<((messageId: string) => void) | null>(null);
  const stoppedTurnRef = useRef(false);
  const localStore = useRef<Map<string, Message[]>>(new Map());
  const sessionsResetRef = useRef<() => void>(() => {});

  const { auth, authRef, resolvedIdentity, authed, user, laneReady, refreshMe } = authState;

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

  const publicFlags = usePublicConfigFlags({ demo, authed, tutorialOpen: overlays.tutorialOpen });
  const effectivePublicCfg = publicFlags.publicCfg ?? shellPublicCfg;
  const sessionGoalsEnabled = !demo && effectivePublicCfg?.featureSessionGoals === true;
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
    open: overlays.changelogOpen,
  });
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
    initialSessionList,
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
      if (!demo) writeSwarmFamily(swarmFamilyKey(user?.id, id), false);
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
    setPendingRouteProject(null); setBoardOpenState(false); setSitesOpenState(false); setActiveSiteSlug(null);
    setLibraryOpenState(false); setExpertsOpenState(false); setPluginsSkillsOpenState(false);
    setAutomationsOpenState(false); setMemoryOpenState(false); setClusterOpenState(false); setOrgWorkspaceOpenState(false);
    setProjectHome({ projectId, tab: "overview" });
  }, [setPendingRouteProject, setBoardOpenState, setSitesOpenState, setActiveSiteSlug, setLibraryOpenState, setExpertsOpenState, setPluginsSkillsOpenState, setAutomationsOpenState, setMemoryOpenState, setClusterOpenState, setOrgWorkspaceOpenState, setProjectHome]);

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
      toast(apiErrorMessage(e, "项目看板暂时打不开，请稍后再试", "toast"), "error");
      return false;
    }
  }, [authRef, toast]);
  useEffect(() => {
    if (projectHome && projectsLoaded && !homeProject) setProjectHome(null);
  }, [projectHome, projectsLoaded, homeProject, setProjectHome]);

  const secondaryWorkspaceOpen = hasSecondaryWorkspaceOpen(workspace);
  const chatOpen = !secondaryWorkspaceOpen && !projectHome;
  const chatViewActiveId = chatOpen ? activeId : undefined;

  // Queue the list before the timeline's dependency fan-out, in the same commit.
  useEffect(() => {
    if (authed && !demo) preloadChatLiveTimeline();
  }, [authed, demo]);

  // Main-thread idle doesn't mean network idle. Let the selected history GET
  // through before speculative imports. Explicit opens bypass this entirely.
  const openingChat = !demo && chatOpen && (
    sessionList.historyLoading || sessionList.autoSelectPending ||
    (!activeId && !initialNewChat && (!sessionList.serverListSettled || pendingRouteSession !== null))
  );
  useEffect(() => {
    if ((!authed && !demo) || openingChat) return;
    return prefetchLazyCentersOnIdle();
  }, [authed, demo, openingChat]);
  const palette = usePaletteRecentsAndSearch({
    demo, auth, authRef, userId: user?.id, homeProjectId: homeProject?.id ?? null,
    chatViewActiveId, searchSessionMessages: sessionList.searchSessionMessages,
  });
  const authorizeSwitch = useModelSwitchCost({ authRef, confirmDialog, toast });
  const switchOptionsRef = useRef<Partial<Pick<ModelSwitchCostRequest, "teamMode" | "collabMode" | "advisorModel" | "contextTier" | "serviceTier">>>({});
  const getSwitchOptions = useCallback(() => switchOptionsRef.current, []);
  const draftSessionId = useMemo(() => {
    // Two blank drafts in different projects may be bound to different PCs.
    void activeId; void user?.id; void agent.id; void draftProjectId;
    return genWsSessionId();
  }, [activeId, user?.id, agent.id, draftProjectId]);
  const pickerModel = models.find(row => row.id === catalog.modelId);
  const { sessionEffort, setSessionEffort, contextTier, setContextTier, serviceTier: storedTier, setServiceTier,
    swarmFamily, mirrorServiceTier, beginOptionsRead } = useSessionPickerOptions({
    activeId, userId: demo ? undefined : user?.id, auth: demo ? null : auth, model: pickerModel,
    draftSessionId, agentId: agent.id, sockRef, toast,
  });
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
    setPaneSheetOpen: pane.setPaneSheetOpen, serviceTier: storedTier, setServiceTier: mirrorServiceTier,
  });

  const executionId = activeId ?? draftSessionId;
  const canChangeExecution = useCallback(
    () => sockRef.current?.execution?.sessionId === executionId &&
      Boolean(sockRef.current.canChangeExecution?.(executionId)), [executionId]);
  const desktopExecEnv = useSessionExecution(demo ? null : auth, user?.id, executionId, canChangeExecution, {
    draft: !activeId,
    projectId: activeId ? null : draftProjectId,
  });
  useFolderProjectHandoff({
    auth: demo ? null : auth, userId: user?.id, refresh: desktopExecEnv.refresh,
    reloadFolderProject: chatProjects.reloadFolderProject,
    hasOtherDevice: desktopExecEnv.devices.some(d => d.id !== desktopExecEnv.nativeLocal?.device_id),
    reloadProjects: chatProjects.reloadProjects,
    onOpen: (projectId) => {
      overlays.setMobileNavOpen(false);
      setPendingRouteSession(null);
      setPendingRouteProject({ projectId, tab: "overview" });
    },
  });
  const effectiveExecutionEnv = demo ? "cloud" : desktopExecEnv.executionEnv;
  const serviceTier = sessionServiceTierFor(pickerModel, storedTier, effectiveExecutionEnv);
  const swarmStateRef = useRef<{ swarmMode: boolean; swarmRunning: boolean; disableSwarm?: () => void }>({
    swarmMode: false, swarmRunning: false,
  });
  const modelCollab = useSessionModelAndCollab({
    activeId, authorizeSwitch, getSwitchOptions, beginOptionsRead, getSwarmState: () => swarmStateRef.current,
    agent, auth, confirmDialog, demo, handleNew, modelId: catalog.modelId, modelPrefs: catalog.modelPrefs,
    modelSwitchPreparing: catalog.modelSwitchPreparing, models, queueModelPatch: sessionList.queueModelPatch,
    resetSessionList: sessionList.reset, sessions, sessionsResetRef, serviceTier: storedTier, setServiceTier,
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
    enabled: !desktopExecEnv.awaitingConfirmation && !desktopExecEnv.deviceId && !assistantPreferred && isDraftPreparationEnabled({
      demo, laneReady, view, serverListSettled: sessionList.serverListSettled, activeId, draftProjectId,
      projectHome, boardOpen, sitesOpen, libraryOpen, expertsOpen, pluginsSkillsOpen, automationsOpen, memoryOpen, clusterOpen, orgOpen: orgWorkspaceOpen, collabMode: modelCollab.collabMode, modelId: catalog.modelId,
      serviceTier, models,
    }),
  });
  const selectedSessionIdRef = useRef(activeId);
  selectedSessionIdRef.current = activeId;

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
    swarmAllowCrossFamily: swarmFamily.allowed, promoteDraftSwarmFamily: swarmFamily.promoteDraft,
    assistantMode, canSendInMode: assistant.canSend,
    activeExpertTeam, activeId, authorizeSwitch, agent, applyCollabDoc: modelCollab.applyCollabDoc, auth, authRef,
    boardOpen: secondaryWorkspaceOpen, collabAsDefault: modelCollab.collabAsDefault,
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
    promoteDraftSwarmFamily: swarmFamily.promoteDraft,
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

  return {
    workspace, messages, setMessages, busy, setBusy, streamText, setStreamText, toolCards,
    composerPrefs, agent, setAgent, activeExpertTeam, setActiveExpertTeam, chatAppsOwner,
    setChatAppsOwner, myAgents, setMyAgents, chatError, setChatError, updateBannerVisible,
    isMdViewport, viewportClass, isWideViewport, overlays, pane, liveMediaJobs, liveMediaJob,
    mediaJobVersion, onMediaJob, catalog, stopRef, sockRef, toast, confirmDialog, confirmDialogEl,
    promptTextEl, repoStatusHandlerRef, repoBindErrorHandlerRef, sendImplicitRatingRef,
    sendScrollRef, stoppedTurnRef, localStore, models, lockedModels, publicFlags, effectivePublicCfg,
    sessionGoalsEnabled, assistantModeEnabled, changelog, featureProbes, sessionList, selectSession, draftProjectRef,
    draftProjectId, setDraftProject, handleNew, newSessionInProject, projectOverlays, openProject,
    chatProjects, homeProject, chipsBoardProjectId, chipsProjectName, prepareProjectBoard, chatOpen,
    chatViewActiveId, palette, sidebarWidth, authorizeSwitch, sessionEffort, setSessionEffort,
    contextTier, setContextTier, serviceTier, setServiceTier, assistantArtifact,
    setAssistantArtifact, assistantBrowserTakeover, setAssistantBrowserTakeover, assistantModeRef,
    draftSessionId, desktopExecEnv, effectiveExecutionEnv, swarmStateRef, modelCollab, assistantMode,
    swarmFamily, assistant, composerSend, navActions,
    inbox, refreshMyAgents, teamLeaderModelId,
  };
}

export type WorkspaceSession = ReturnType<typeof useWorkspaceSession>;
