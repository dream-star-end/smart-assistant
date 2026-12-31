import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { confirmationFollowup } from "./lib/systemActionReply";
import {
  AccountSwitchNotice, AgentGate, AppDialogs, AssistantClusterWorkspace, AuthGate, AutomationsWorkspaceView,
  ContainerWebPreview, DesktopEnrollPage, ErrorBanner, ExpertsWorkspaceView, IdentityRecoveryNotice,
  ImageAnnotationEditor, InspectorPanel, InspectorPanelContent, Landing, LibraryWorkspaceView,
  MemoryWorkspaceView, OrgWorkspaceView, PinnedHudStack, PluginsWorkspaceView, ProjectHome,
  QuickAskWindow, RepoStatusBanner, SitesWorkspaceView, SkillsWorkspaceView, SplashFallback,
  StudioApp, TaskboardView, TutorialCenter, UpdateBanner,
} from "./appLazyViews";
import { BootSplash } from "./components/BootSplash";
import { Sidebar } from "./components/Sidebar";
import { DesktopSidebar } from "./components/sidebar/DesktopSidebar";
import { AppChatViewport, type AppChatLazyViews } from "./components/chat/AppChatViewport";
import {
  AppDetailInspectorPane,
  AppWorkspaceMainBranch,
  AppWorkspaceOverlays,
  renderPreWorkspaceView,
  type AppRouterViews,
} from "./components/AppViewportRouter";
import { ImageEditActionsContext } from "./components/chat/imageEditActions";
import { DETAIL_PANE_WIDTH } from "./lib/chat/inspectorState";
import { MediaSignProvider } from "./components/chat/media";
import {
  ArtifactInspectActiveContext,
  ArtifactInspectContext,
  ChatInteractionContext,
  ToolCardActionsContext,
} from "./components/tool/context";
import { Sheet, TooltipProvider } from "./components/ui";
import { LazyBoundary } from "./components/ChunkErrorBoundary";
import { createRetryableLazy } from "./components/ui/retryableLazy";
import { ChatLiveContext, type ChatLiveContextValue } from "./hooks/chatLiveContext";
import { useAppSidebarProps } from "./hooks/useAppSidebarProps";
import type { AuthenticatedWorkspaceProps } from "./AppShellGate";
import { ProjectScopeProvider } from "./hooks/useProjectScope";
import { SwarmFamilyContext } from "./hooks/useSwarmUi";
import type { AuthSession, Message, ToolCard } from "./lib/types";
import type { WorkspaceSession } from "./AuthenticatedWorkspaceSession";
import type { WorkspaceInteractions } from "./AuthenticatedWorkspace";

const ChatDeliveryDialog = createRetryableLazy(() => import("./components/chat/ChatDeliveryDialog"));

// Preview clears the deep link; keep the mounted transfer owner until explicit
// dismissal or identity change, even if opening the workbench rewrites the URL.
function ChatDeliveryHost({ auth, id, previewSheet }: { auth: AuthSession; id: string | null; previewSheet?: boolean }) {
  const [retained, retain] = useState<string | null>(null);
  const current = id || retained;
  if (!current) return null;
  return (
    <LazyBoundary fallback={null}>
      <ChatDeliveryDialog key={current} auth={auth} id={current} previewSheet={previewSheet}
        onMinimize={() => retain(current)} onDismiss={() => retain(null)} />
    </LazyBoundary>
  );
}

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
  ErrorBanner, UpdateBanner, DemoMessageStream,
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
  AssistantClusterWorkspace,
  ProjectHome,
  InspectorPanel,
  InspectorPanelContent,
  QuickAskWindow,
  ImageAnnotationEditor,
  ContainerWebPreview,
};

function optionalWhenLive<T>(demo: boolean, fn: T): T | undefined {
  return demo ? undefined : fn;
}

/** Render inline so provider nesting, child identity and early returns stay unchanged. */
export function renderAuthenticatedWorkspace(
  props: AuthenticatedWorkspaceProps,
  session: WorkspaceSession,
  interactions: WorkspaceInteractions,
) {
  const { view, setView, authMode, setAuthMode, siteAuth, setPublicCfgRetryNonce: setShellPublicCfgRetryNonce } = props;
  const {
    auth, authRef, pendingAccount, accountSwitchReady, acceptAccountSwitch, authed, user,
    authLoading, authError, authRecoveryAvailable, retryBoot, dismissAuthRecovery, booting, login,
    register, verifyEmail, resendVerification, requestReset, confirmReset, logout,
  } = props.authState;
  const { theme, setTheme, cycle } = props.themeState;
  const {
    demo, resetToken, desktopEnroll, studio, boardOpen, setBoardOpen, setBoardOpenState, sitesOpen,
    activeSiteSlug, setActiveSiteSlug, openSites, libraryOpen, openLibrary, expertsOpen, openExperts,
    pluginsSkillsOpen, pluginsSkillsTab, openPluginsSkills, automationsOpen, memoryOpen, clusterOpen, openCluster,
    orgWorkspaceOpen, setOrgWorkspaceOpenState, orgWorkspaceSection, setOrgWorkspaceSection,
    openOrgWorkspace, projectHome, setProjectHome,
    setPendingRouteProject, boardView, setBoardView, boardTicketId, setBoardTicketId,
    boardTicketType, setBoardTicketType,
  } = session.workspace;
  const {
    messages, setMessages, busy, streamText, toolCards, composerPrefs, agent, setAgent,
    activeExpertTeam, setActiveExpertTeam, chatAppsOwner, setChatAppsOwner, myAgents, chatError,
    setChatError, updateBannerVisible, isMdViewport, viewportClass, isWideViewport, overlays, pane,
    liveMediaJob, catalog, toast, confirmDialogEl, promptTextEl, localStore, models, lockedModels,
    publicFlags, effectivePublicCfg, sessionGoalsEnabled, assistantModeEnabled, changelog, featureProbes, sessionList,
    selectSession, draftProjectId, setDraftProject, handleNew, newSessionInProject, projectOverlays,
    openProject, chatProjects, homeProject, prepareProjectBoard, chatViewActiveId, palette,
    sidebarWidth, authorizeSwitch, setSessionEffort, contextTier, setContextTier, serviceTier,
    setServiceTier, assistantArtifact, setAssistantArtifact, assistantBrowserTakeover,
    setAssistantBrowserTakeover, modelCollab, assistantMode, swarmFamily,
    assistant, composerSend, navActions, inbox, refreshMyAgents,
    teamLeaderModelId,
  } = session;
  const { sessions, setSessions, activeId, setActiveId, newSession } = sessionList;
  const { projects } = chatProjects;
  const {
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
  } = interactions;

  const tutorialProps = useMemo(
    () => ({
      open: overlays.tutorialOpen, topic: overlays.tutorialTopic, caseId: overlays.tutorialCase,
      community: overlays.tutorialCommunity, tab: overlays.tutorialTab, work: overlays.tutorialWork,
      step: overlays.tutorialStep, sessionGoalsEnabled, blogEnabled: publicFlags.communityBlogEnabled,
      blogRequest: overlays.blogRequest, setOpen: overlays.setTutorialOpen,
      setTopic: overlays.setTutorialTopic, setCase: overlays.setTutorialCase,
      setCommunity: overlays.setTutorialCommunity, setTab: overlays.setTutorialTab,
      setWork: overlays.setTutorialWork, setStep: overlays.setTutorialStep,
      onRunCase: navActions.runTutorialCase, userId: user?.id ?? null, auth, activeId, activeSess,
      sessions, wsMessages, sending, setAuthMode, setView,
      tutorialActionContext: navActions.tutorialActionContext, runTutorialAction: navActions.runTutorialAction,
    }),
    [
      overlays.tutorialOpen, overlays.tutorialTopic, overlays.tutorialCase,
      overlays.tutorialCommunity, overlays.tutorialTab, overlays.tutorialWork,
      overlays.tutorialStep, sessionGoalsEnabled, publicFlags.communityBlogEnabled,
      overlays.blogRequest, overlays.setTutorialOpen, overlays.setTutorialTopic,
      overlays.setTutorialCase, overlays.setTutorialCommunity, overlays.setTutorialTab,
      overlays.setTutorialWork, overlays.setTutorialStep, navActions.runTutorialCase,
      user?.id, auth, activeId, activeSess, sessions, wsMessages, sending, setAuthMode,
      setView, navActions.tutorialActionContext, navActions.runTutorialAction,
    ],
  );

  // Never send to the blank draft while a deep link is still being resolved.
  // Warm transcript refreshes, new chats and running turns keep their existing behavior.
  const awaitingOwner = !demo && !assistantMode && !activeId &&
    Boolean(session.workspace.pendingRouteSession || sessionList.autoSelectPending);
  const coldHistory = !demo && !assistantMode && Boolean(activeId) && !sending &&
    (loadingHistory || historySurface === "skeleton" || historySurface === "error");
  const guardAndSend = useCallback<ComponentProps<typeof AppChatViewport>["guardAndSend"]>(
    (text, media, replyTo, target, roundtableHandoff, persistentTurn, receiptProposalId) => {
      if (awaitingOwner || coldHistory) return false;
      siteAuth.flushActiveReferral(authRef);
      const prompt = receiptProposalId ? confirmationFollowup(text, receiptProposalId) : text;
      return backgroundTurn.guardSend(text, media, () =>
        composerSend.send(prompt, media, undefined, receiptProposalId ? text : undefined,
          replyTo, target, roundtableHandoff, persistentTurn),
      );
    },
    [awaitingOwner, coldHistory, siteAuth.flushActiveReferral, authRef, backgroundTurn.guardSend, composerSend.send],
  );

  const retryErrorSend = useCallback(
    (t: string) => {
      if (activeId) void composerSend.send(t, undefined, undefined, undefined, undefined, { sessionId: activeId });
    },
    [activeId, composerSend.send],
  );

  const openChatApps = useMemo(
    () =>
      effectivePublicCfg?.featureChatApps && user
        ? () => setChatAppsOwner(String(user.id))
        : undefined,
    [effectivePublicCfg?.featureChatApps, user, setChatAppsOwner],
  );
  const handleCollapseDesktopSidebar = useCallback(
    () => overlays.setCollapsed(true),
    [overlays.setCollapsed],
  );
  const handleCollapseMobileSidebar = useCallback(
    () => overlays.setMobileNavOpen(false),
    [overlays.setMobileNavOpen],
  );
  const sidebarProps = useAppSidebarProps({
    openChatApps,
    demo, user, activeId, homeProject, sitesOpen, boardOpen, libraryOpen, expertsOpen,
    pluginsSkillsOpen, pluginsSkillsTab, automationsOpen, memoryOpen, clusterOpen, orgOpen: orgWorkspaceOpen,
    theme, setTheme, cycle, chat, inbox, pluginsAlertCount,
    mediaTasksAvailable: featureProbes.mediaTasksAvailable, studioAvailable: featureProbes.studioAvailable,
    serverFeatures: featureProbes.serverFeatures,
    changelog, liveTerminal, sessionNeedsYou, unreadSessions, swarmSessionIds, sidebarWidth,
    overlays, projectOverlays, navActions, sessionList, chatProjects,
    openProject, setDraftProject, setBoardOpen, setBoardTicketId, setBoardView,
    openSites, openLibrary, openExperts, openPluginsSkills, openCluster,
    selectSession, handleNew, newSessionInProject, logout, openPane: pane.openPane,
    mediumViewport: viewportClass === "medium",
    onCollapseDesktop: handleCollapseDesktopSidebar,
    onCollapseMobile: handleCollapseMobileSidebar,
  });

  const chatLiveSource = useMemo(
    () => ({
      subscribeLive: chat.subscribeLive,
      getLiveVersion: chat.getLiveVersion,
      getMessages: chat.getMessages,
      getSession: chat.getSession,
      getTransientNotice: chat.getTransientNotice,
    }),
    [chat.subscribeLive, chat.getLiveVersion, chat.getMessages, chat.getSession, chat.getTransientNotice],
  );
  const liveScrollRafRef = useRef<number | null>(null);
  const scrollToChatBottom = archiveScroll.scrollToChatBottom;
  useEffect(
    () => () => {
      if (liveScrollRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(liveScrollRafRef.current);
        liveScrollRafRef.current = null;
      }
    },
    [activeId],
  );
  const onLiveTimelineCommit = useCallback(() => {
    // When ResizeObserver is present (all modern browsers), list height growth already pins
    // scrollTop pre-paint with clean layout; deferring the fallback commit snap onto rAF avoids
    // forcing a synchronous layout right inside useLayoutEffect on every streamed frame.
    if (typeof ResizeObserver === "function" && typeof requestAnimationFrame === "function") {
      if (liveScrollRafRef.current !== null) return;
      liveScrollRafRef.current = requestAnimationFrame(() => {
        liveScrollRafRef.current = null;
        scrollToChatBottom();
      });
      return;
    }
    scrollToChatBottom();
  }, [scrollToChatBottom]);

  const chatLiveValue = useMemo<ChatLiveContextValue>(
    () => ({
      source: chatLiveSource,
      activeId,
      demo,
      onLiveTimelineCommit,
    }),
    [chatLiveSource, activeId, demo, onLiveTimelineCommit],
  );

  const onClearExpertTeam = useCallback(() => setActiveExpertTeam(null), [setActiveExpertTeam]);
  const onToggleSwarmModeSimple = useCallback(() => toggleSwarmMode(), [toggleSwarmMode]);
  const onCloseRightPanels = useCallback(() => {
    pane.setPaneOpen(false);
    overlays.setContainerPreviewUrl(null);
  }, [pane.setPaneOpen, overlays.setContainerPreviewUrl]);
  // 同一时刻右侧最多展开 1 套副屏：打开容器网页预览时自动收起工作区右栏。
  useEffect(() => {
    if (overlays.containerPreviewUrl && paneSync.paneShown) {
      pane.setPaneOpen(false);
    }
  }, [overlays.containerPreviewUrl, paneSync.paneShown, pane.setPaneOpen]);
  const hasWsMessages = wsMessages.length > 0;
  const onFindInSession = useMemo(
    () =>
      demo || !hasWsMessages
        ? undefined
        : () => {
            setBoardOpen(false);
            overlays.setFindOpen(true);
          },
    [demo, hasWsMessages, setBoardOpen, overlays.setFindOpen],
  );

  const appDialogsAccount = useMemo(
    () => ({ demo, authed, auth, authRef, user, refreshMe: refreshMeWithSub, setAuthMode, setView }),
    [demo, authed, auth, authRef, user, refreshMeWithSub, setAuthMode, setView],
  );
  const appDialogsUi = useMemo(
    () => ({ theme, setTheme, onToggleTheme: cycle, toast, preferencesRevision }),
    [theme, setTheme, cycle, toast, preferencesRevision],
  );
  const appDialogsSession = useMemo(
    () => ({
      activeId, activeSess, chatViewActiveId, chat, sessions, wsMessages, sending, agent, myAgents,
      setAgent, setChatError, modelId: catalog.modelId, models, selectSession, handleNew, newSession,
      newSessionInProject, liveTerminal, sessionNeedsYou, unreadIds: unreadSessions.unreadIds, swarmSessionIds,
      onMarkRead: unreadSessions.markRead, onClearExpertTeam,
      contextHealthOpen, onContextHealthOpenChange: setContextHealthOpen,
    }),
    [
      activeId, activeSess, chatViewActiveId, chat, sessions, wsMessages, sending, agent, myAgents,
      setAgent, setChatError, catalog.modelId, models, selectSession, handleNew, newSession,
      newSessionInProject, liveTerminal, sessionNeedsYou, unreadSessions.unreadIds, swarmSessionIds,
      unreadSessions.markRead, onClearExpertTeam, contextHealthOpen, setContextHealthOpen,
    ],
  );
  const appDialogsProjects = useMemo(
    () => ({ projects, homeProject, draftProjectId, setDraftProject, setProjectHome, setPendingRouteProject, prepareProjectBoard }),
    [projects, homeProject, draftProjectId, setDraftProject, setProjectHome, setPendingRouteProject, prepareProjectBoard],
  );
  const appDialogsWorkspace = useMemo(
    () => ({
      boardOpen, setBoardOpen, setBoardOpenState, sitesOpen, libraryOpen, expertsOpen, pluginsSkillsOpen, automationsOpen, memoryOpen, clusterOpen, orgOpen: orgWorkspaceOpen,
      openLibrary: demo ? undefined : openLibrary, openCluster: demo ? undefined : openCluster, openSettings: navActions.openSettings,
      onTogglePane: paneSync.paneAvailable && !demo ? paneSync.togglePane : undefined,
      onFindInSession,
    }),
    [
      boardOpen, setBoardOpen, setBoardOpenState, sitesOpen, libraryOpen, expertsOpen, pluginsSkillsOpen, automationsOpen, memoryOpen, clusterOpen, orgWorkspaceOpen,
      demo, openLibrary, openCluster, navActions.openSettings, paneSync.paneAvailable, paneSync.togglePane, onFindInSession,
    ],
  );
  const appDialogsInbox = useMemo(() => ({ ...inbox, revision: inboxRevision }), [inbox, inboxRevision]);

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

  const chatMain = (
    <AppChatViewport assistant={assistant} assistantEnabled={assistantModeEnabled} assistantRefreshTrigger={delegateRefreshTrigger}
      assistantArtifact={assistantArtifact} onPreviewAssistantArtifact={setAssistantArtifact}
      assistantBrowserTakeover={assistantBrowserTakeover} onOpenAssistantBrowserTakeover={setAssistantBrowserTakeover} onOpenCluster={optionalWhenLive(demo, openCluster)}
      views={CHAT_LAZY_VIEWS} demo={demo} auth={auth} authRef={authRef}
      authRecoveryAvailable={authRecoveryAvailable} retryBoot={retryBoot} user={user} agent={agent}
      myAgents={myAgents} activeExpertTeam={activeExpertTeam}
      onSelectExpert={demo ? undefined : handleSelectExpertInPlace}
      onSelectExpertTeam={demo ? undefined : handleSelectExpertTeamInPlace}
      onClearExpert={handleClearExpert}
      openPluginsManage={demo ? undefined : openPluginsManage}
      onOpenPluginAuth={demo ? undefined : handleOpenPluginAuthForAgent}
      sessions={sessions} activeId={activeId} activeSess={activeSess} projects={projects}
      awaitingOwner={awaitingOwner} coldHistory={coldHistory}
      draftProjectId={draftProjectId} setDraftProject={setDraftProject} openProject={openProject}
      models={models} lockedModels={lockedModels} modelId={catalog.modelId}
      modelsLoading={catalog.modelsLoading} modelSwitchPreparing={catalog.modelSwitchPreparing}
      selectModel={modelCollab.selectModel} handleLockedSelect={navActions.handleLockedSelect}
      cancelModelSwitch={modelCollab.cancelModelSwitch} teamMode={modelCollab.teamMode}
      setTeamMode={modelCollab.setTeamMode} teamLeaderActive={teamLeaderActive} teamLeaderModelId={teamLeaderModelId}
      collabMode={modelCollab.collabMode} collabUi={modelCollab.collabUi} setCollabMode={modelCollab.setCollabMode}
      collabAsDefault={modelCollab.collabAsDefault} setCollabAsDefault={modelCollab.setCollabAsDefault}
      collabSaveError={modelCollab.collabSaveError} persistCollab={modelCollab.persistCollab}
      persistentEnabled={effectivePublicCfg?.featureCodexPersistent === true}
      effortSupported={effortSupported} effortActive={effortActive} setSessionEffort={setSessionEffort}
      contextTier={contextTier} setContextTier={setContextTier} serviceTier={serviceTier} setServiceTier={setServiceTier}
      swarmSupported={swarmSupported} swarmMode={swarmMode} swarmRunning={swarmRunning}
      setSwarmMode={setSwarmMode} toggleSwarmMode={toggleSwarmMode} swarmUi={swarmUi}
      collapsed={overlays.collapsed} setCollapsed={overlays.setCollapsed} handleNew={handleNew}
      setMobileNavOpen={overlays.setMobileNavOpen} openExperts={demo ? undefined : openExperts}
      setFindOpen={overlays.setFindOpen} setShareOpen={overlays.setShareOpen}
      quickAsk={overlays.quickAsk} setQuickAsk={overlays.setQuickAsk} quickAskSeedRef={overlays.quickAskSeedRef}
      paneAvailable={paneSync.paneAvailable} paneShown={paneSync.paneShown} togglePane={paneSync.togglePane}
      onCloseInspectorPane={onCloseRightPanels}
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
      guardAndSend={guardAndSend}
      retryErrorSend={retryErrorSend}
      uploadMedia={composerSend.uploadMedia} composerPrefill={overlays.composerPrefill}
      setComposerPrefill={overlays.setComposerPrefill} lastUserText={lastUserText}
      inputPrediction={inputPrediction} composerReplyTo={derivedChat.composerReplyTo}
      setMessageReplyTarget={overlays.setMessageReplyTarget} sessionGoalsEnabled={sessionGoalsEnabled}
      setSessionGoal={setSessionGoal}
      transitionSessionGoal={transitionSessionGoal} composerPrefs={composerPrefs}
      goalIntentNonce={overlays.goalIntentNonce} requestGoalIntent={overlays.requestGoalIntent}
      consumeGoalIntent={overlays.consumeGoalIntent}
      handleCompactSession={handleCompactSession} setContextHealthOpen={setContextHealthOpen}
      modelPickerOpen={overlays.modelPickerOpen} setModelPickerOpen={overlays.setModelPickerOpen}
      draftSessionId={session.draftSessionId}
      onComposerFocus={sessionPreheat.onComposerFocus}
      onComposerInputStart={sessionPreheat.onComposerInputStart}
    />
  );

  const delivery = typeof location !== "undefined" && location.search.includes("delivery=")
    ? new URLSearchParams(location.search).get("delivery") : null;
  return (
    <ChatLiveContext.Provider value={chatLiveValue}>
    <SwarmFamilyContext.Provider value={swarmFamily}>
    <TooltipProvider>
    <MediaSignProvider sign={demo ? null : cardActions.signMedia} authKey={user?.id ?? "anon"}>
    <ToolCardActionsContext.Provider value={cardActions.toolActions}>
    <ChatInteractionContext.Provider value={cardActions.chatInteraction}>
    <ArtifactInspectContext.Provider value={cardActions.artifactInspect}>
    <ArtifactInspectActiveContext.Provider value={paneSync.paneShown ? pane.paneActive : null}>
    <ImageEditActionsContext.Provider value={composerSend.imageEditActions}>
    <ProjectScopeProvider auth={!demo && auth ? auth : null} chatProjects={projects} userId={user?.id}>
    <div className="flex h-full min-h-0 overflow-hidden bg-bg text-fg safe-px">
      {!demo && auth && user && (
        <ChatDeliveryHost key={user.id + ":" + auth.snapshot().epoch} auth={auth}
          previewSheet={isWideViewport ? undefined : paneSync.paneAvailable && (assistantMode ? assistantPaneOpen : pane.paneSheetOpen)}
          id={delivery && /^[0-9a-f]{32}$/.test(delivery) ? delivery : null} />
      )}
      {!demo && auth && user && chatAppsOwner === String(user.id) && effectivePublicCfg?.featureChatApps && (
        <LazyBoundary fallback={null}>
          <ChatAppsDialog key={chatAppsOwner + ":" + auth.snapshot().epoch} auth={auth} agents={myAgents} model={catalog.modelId}
            onClose={() => setChatAppsOwner(null)} />
        </LazyBoundary>
      )}
      {!assistantMode && !overlays.collapsed && (
        <DesktopSidebar
          key={user?.id}
          visible={isMdViewport || viewportClass === "wide"}
          userId={user?.id}
        >
          <Sidebar
            sessionData={sidebarProps.sessionData}
            sessionActions={sidebarProps.sessionActions}
            liveStatus={sidebarProps.liveStatus}
            projectData={sidebarProps.projectData}
            projectActions={sidebarProps.projectActions}
            workspaceNav={sidebarProps.workspaceNav}
            account={sidebarProps.account}
            layout={sidebarProps.desktopLayout}
          />
        </DesktopSidebar>
      )}
      {!assistantMode && !isMdViewport && (
        <Sheet open={overlays.mobileNavOpen} onOpenChange={overlays.setMobileNavOpen} side="left" srTitle="会话导航" className="w-[268px] max-w-[82vw] md:hidden" overlayClassName="md:hidden">
          <Sidebar
            sessionData={sidebarProps.sessionData}
            sessionActions={sidebarProps.sessionActions}
            liveStatus={sidebarProps.liveStatus}
            projectData={sidebarProps.projectData}
            projectActions={sidebarProps.projectActions}
            workspaceNav={sidebarProps.workspaceNav}
            account={sidebarProps.account}
            layout={sidebarProps.mobileLayout}
          />
        </Sheet>
      )}
      <main className="@container flex min-h-0 min-w-0 flex-1 flex-col">
        <AppWorkspaceMainBranch
          views={ROUTER_VIEWS} demo={demo} auth={auth} authRef={authRef} boardOpen={boardOpen}
          boardView={boardView} boardTicketId={boardTicketId} boardTicketType={boardTicketType}
          setBoardView={setBoardView} setBoardTicketId={setBoardTicketId} setBoardTicketType={setBoardTicketType}
          setBoardOpen={setBoardOpen} sitesOpen={sitesOpen} activeSiteSlug={activeSiteSlug}
          setActiveSiteSlug={setActiveSiteSlug} openSites={openSites} openLibrary={openLibrary}
          libraryOpen={libraryOpen} expertsOpen={expertsOpen}
          chat={chat} agent={agent}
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
          automationsOpen={automationsOpen} memoryOpen={memoryOpen} clusterOpen={clusterOpen}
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
          models={models} lockedModels={lockedModels} modelId={catalog.modelId}
          modelsLoading={catalog.modelsLoading} selectModel={modelCollab.selectModel}
          handleLockedSelect={navActions.handleLockedSelect} uploadMedia={composerSend.uploadMedia}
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
      </main>
      {(!assistantMode || assistantPaneOpen || Boolean(overlays.containerPreviewUrl)) &&
        (paneSync.paneInline ||
          (paneSync.paneAvailable && (assistantMode ? assistantPaneOpen : pane.paneSheetOpen) && !isWideViewport) ||
          (isWideViewport && Boolean(overlays.containerPreviewUrl))) && <AppDetailInspectorPane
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
        sessionGoalsEnabled={sessionGoalsEnabled}
        account={appDialogsAccount}
        ui={appDialogsUi}
        session={appDialogsSession}
        projects={appDialogsProjects}
        workspace={appDialogsWorkspace}
        inbox={appDialogsInbox}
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
        toggleSwarmMode={onToggleSwarmModeSimple}
        handleCompactSession={handleCompactSession}
      />
      <AppWorkspaceOverlays
        sessionGoalsEnabled={sessionGoalsEnabled}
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
    </ChatLiveContext.Provider>
  );
}
