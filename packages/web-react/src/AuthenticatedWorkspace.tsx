import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RoundtableHandoffPayload, SwarmSnapshot } from "@openclaude/protocol/browser";
import { mergeSyncedSidebarSessions } from "./lib/assistantMode";
import { type DeferredPayloadLoader, paneRequestForSession } from "./lib/chat/inspectorState";
import { useAgentGate } from "./hooks/useAgentGate";
import {
  resolveEffortState, useActiveSessionAgentSync, useAppDerivedChatState, useAppRouteSync,
  useGlobalAppHotkeys, useSessionGoalController, useSessionNeedsYou,
} from "./hooks/useAppSessionEffects";
import { useActionsRoute } from "./hooks/useAppRoute";
import { useArchiveScrollPagination } from "./hooks/useArchiveScrollPagination";
import type { AuthenticatedWorkspaceProps } from "./AppShellGate";
import { useBackgroundTurn } from "./hooks/useBackgroundTurn";
import { useDetailPaneSync } from "./hooks/useCentersOverlayState";
import { type BlogOpenTarget, useChatCardActions } from "./hooks/useChatCardActions";
import { useChatSocket } from "./hooks/useChatSocket";
import {
  findLastUserText,
  useContextCompactAction,
  useSessionInputPrediction,
} from "./hooks/useContextGovernance";
import { filterModelsForExecutionEnv } from "./lib/modelExecutionEnv";
import { countSubstantiveHistoryMessages, useHistorySkeleton } from "./hooks/useHistorySkeleton";
import { useInflightDelegates } from "./hooks/useInflightDelegates";
import { useRepoBinding } from "./hooks/useRepoBinding";
import { useResponseRatings } from "./hooks/useResponseRatings";
import {
  useBackgroundTaskTriggers, useSessionBackgroundTasks, useTrackedSwarmSessionIds,
} from "./hooks/useSessionBackgroundTasks";
import { useSessionPreheat } from "./hooks/useSessionPreheat";
import { useStopShortcut } from "./hooks/useStopShortcut";
import { useSubscriptionSummary } from "./hooks/useSubscriptionSummary";
import { useSwarmBoard } from "./hooks/useSwarmUi";
import { isAntigravityModelForUi } from "./lib/chat/swarmDetect";
import { registerUiToMarkdownLoader } from "./lib/iuiPlainText";
import { useSystemActionCardActions } from "./hooks/useSystemActionCardActions";
import { useUnreadSessions } from "./hooks/useUnreadSessions";
import { DEFAULT_AGENT, type Agent } from "./lib/agents";
import type { ExpertTeamPreset } from "./lib/expertCatalog";
import type { SummonExpertPayload } from "./components/manage/ExpertsWorkspaceView";
import { api, apiErrorMessage } from "./lib/api";
import type { ChatMessage } from "./lib/chat/model";
import { useLiveTerminals } from "./lib/liveTerminals";
import { clearContextTierForSession } from "./lib/sessionContextTier";
import { clearSessionEffort } from "./lib/sessionEffort";
import { writeSessionServiceTier } from "./lib/sessionServiceTier";
import { clearSessionSwarmMode, swarmFamilyKey, writeSwarmFamily } from "./lib/sessionSwarmMode";
import { clearTeamModeForSession } from "./lib/teamMode";
import { useWorkspaceSession, type WorkspaceSession } from "./AuthenticatedWorkspaceSession";
import { renderAuthenticatedWorkspace } from "./AuthenticatedWorkspaceViews";

export { prefetchLazyCentersOnIdle } from "./appLazyViews";

registerUiToMarkdownLoader(() =>
  import("./components/iui/toMarkdown").then((m) => (text) => m.uiFencesToMarkdown(text)),
);

const EMPTY_WS_MESSAGES: ChatMessage[] = [];

export function AuthenticatedWorkspace(props: AuthenticatedWorkspaceProps) {
  const session = useWorkspaceSession(props);
  const interactions = useWorkspaceInteractions(props, session);
  return renderAuthenticatedWorkspace(props, session, interactions);
}

export type WorkspaceInteractions = ReturnType<typeof useWorkspaceInteractions>;

function useWorkspaceInteractions(props: AuthenticatedWorkspaceProps, session: WorkspaceSession) {
  const { auth, authRef, resolvedIdentity, authed, user, laneReady, refreshMe } = props.authState;
  const { setTheme, syncThemeFromServer } = props.themeState;
  const {
    demo, routingEnabled, pendingRouteSession, setPendingRouteSession, boardOpen, setBoardOpen,
    setBoardOpenState, sitesOpen, setSitesOpenState, activeSiteSlug, setActiveSiteSlug, openSites,
    libraryOpen, setLibraryOpenState, openLibrary, expertsOpen, setExpertsOpenState, openExperts,
    pluginsSkillsOpen, setPluginsSkillsOpenState, pluginsSkillsTab, openPluginsSkills,
    automationsOpen, setAutomationsOpenState, memoryOpen, setMemoryOpenState, orgWorkspaceOpen,
    setOrgWorkspaceOpenState, orgWorkspaceSection, openOrgWorkspace, actionsOpen,
    setActionsOpenState, openActions, projectHome, setProjectHome, pendingRouteProject,
    setPendingRouteProject, boardView, setBoardView, boardTicketId, setBoardTicketId,
    boardTicketType, setBoardTicketType,
  } = session.workspace;
  const {
    messages, setMessages, busy, setBusy, streamText, setStreamText, agent, setAgent,
    setActiveExpertTeam, myAgents, setMyAgents, setChatError, isMdViewport, viewportClass,
    isWideViewport, overlays, pane, liveMediaJobs, mediaJobVersion, onMediaJob, catalog, stopRef,
    sockRef, toast, confirmDialog, repoStatusHandlerRef, repoBindErrorHandlerRef,
    sendImplicitRatingRef, sendScrollRef, stoppedTurnRef, localStore, models, publicFlags,
    effectivePublicCfg, sessionList, selectSession, draftProjectRef, setDraftProject, handleNew,
    projectOverlays, chatProjects, chipsBoardProjectId, chipsProjectName, chatOpen, authorizeSwitch,
    sessionEffort, serviceTier, setAssistantArtifact, setAssistantBrowserTakeover, assistantModeRef,
    draftSessionId, desktopExecEnv, effectiveExecutionEnv, swarmStateRef, modelCollab, assistantMode,
    swarmFamily, composerSend, navActions, inbox, refreshMyAgents, teamLeaderModelId,
  } = session;
  const { sessions, setSessions, activeId, setActiveId, newSession } = sessionList;
  const { projects, projectsLoaded } = chatProjects;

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
        writeSwarmFamily(swarmFamilyKey(user?.id, deletedId), false);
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
    onOpenSwarmBoard: swarmUi.openBoard, swarmMode, swarmAllowCrossFamily: swarmFamily.allowed, onExitSwarmMode: demo ? undefined : exitSwarmMode,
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

  return {
    gate, chat, repo, wsMessages, swarmSupported, swarmMode, setSwarmMode, toggleSwarmMode, swarmUi,
    swarmRunning, exitSwarmMode, wsSending, sending, pluginsAlertCount, handleSendLiveEditPrompt,
    handleSummonExpert, handleSelectExpertInPlace, handleSelectExpertTeamInPlace,
    handleOpenPluginAuthForAgent, openPluginsManage, handleClearExpert, assistantPaneOpen,
    setAssistantPaneOpen, closeAssistantPaneSheet, paneSync, subscriptionSummary, refreshMeWithSub,
    delegateRefreshTrigger, inflightDelegates, bgTasks, liveTerminal, swarmSessionIds,
    sessionNeedsYou, unreadSessions, activeSess, setSessionGoal, transitionSessionGoal,
    teamLeaderActive, effortSupported, effortActive, gated, sessionPreheat, loadingHistory,
    historySurface, slowHistory, preferencesRevision, inboxRevision, contextHealthOpen,
    setContextHealthOpen, handleCompactSession, handleRoundtableHandoff, handleSaveRoundtableTicket,
    cardActions, paneDeferredLoader, lastUserText, inputPrediction, derivedChat, backgroundTurn,
    ratingCtx, archiveScroll, stopShortcutDialog,
  };
}
