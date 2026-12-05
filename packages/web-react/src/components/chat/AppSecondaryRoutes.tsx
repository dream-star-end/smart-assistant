import { resolveSiteEditTarget } from "../../hooks/useAppWorkspaceState";
import { DEFAULT_AGENT } from "../../lib/agents";
import { TASKBOARD_ENABLED } from "../../lib/taskboardFeature";
import { resolveTutorialAction } from "../../lib/tutorialActions";
import type { ChatProject, Message } from "../../lib/types";
import type { ProjectRoute } from "../../hooks/useAppRoute";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { DialogFallback } from "../DialogFallback";
import { Button, Sheet, Spinner } from "../ui";
import { SwarmBoardDrawer } from "./lazyTimelineCards";
import type {
  AppDetailInspectorPaneProps,
  AppTutorialStateProps,
  AppWorkspaceMainBranchProps,
  AppWorkspaceOverlaysProps,
} from "./AppViewportRouter";

export function AppTutorialModalContent(props: AppTutorialStateProps) {
  const isLanding = props.mode === "landing";
  const activeSessionMeta = props.sessions.find((s) => s.id === props.activeId);
  const clearSelection = () => {
    props.setTopic(null);
    props.setCase(null);
    props.setCommunity(null);
    props.setStep(null);
  };
  return (
    <LazyBoundary fallback={<DialogFallback />}>
      <props.TutorialCenter
        open={props.open}
        topicId={props.topic}
        caseId={props.caseId}
        communityId={props.community}
        browseView={props.tab ?? "showcase"}
        blogEnabled={props.blogEnabled}
        blogRequest={props.blogRequest}
        onBrowseViewChange={(next) => props.setTab(next === "showcase" ? null : next)}
        signatureWorkId={props.work}
        onSignatureWorkChange={props.setWork}
        stepIndex={props.step}
        onTopicChange={(id) => {
          if (id !== props.topic) props.setStep(null);
          props.setTopic(id);
          props.setCase(null);
          props.setCommunity(null);
        }}
        onCaseChange={(id) => {
          props.setCase(id);
          props.setTopic(null);
          props.setCommunity(null);
          props.setStep(null);
        }}
        onShowCaseGallery={clearSelection}
        onCommunityChange={(id) => {
          props.setCommunity(id);
          if (id) {
            props.setTopic(null);
            props.setCase(null);
            props.setStep(null);
          }
        }}
        caseActionLabel={isLanding ? "登录后试用" : "带着指令去对话"}
        onRunCase={props.onRunCase}
        userId={props.userId}
        auth={props.auth}
        onRequireLogin={
          isLanding
            ? () => {
                props.setOpen(false);
                props.setCommunity(null);
                props.setAuthMode("login");
                props.setView("app");
              }
            : () => props.setAuthMode("login")
        }
        activeSessionId={props.activeId ?? null}
        sessionMessages={props.wsMessages}
        sending={props.sending}
        sessionTitle={props.activeSess?.title ?? activeSessionMeta?.title ?? ""}
        sessionProjectId={activeSessionMeta?.projectId ?? null}
        onClose={() => {
          props.setOpen(false);
          if (!isLanding) props.setTopic(null);
          if (!isLanding) props.setCase(null);
          props.setCommunity(null);
          props.setTab(null);
          props.setWork(null);
          props.setStep(null);
        }}
        actionState={
          isLanding
            ? () => ({ enabled: true, label: "登录后试用" })
            : (feature) => resolveTutorialAction(feature, props.tutorialActionContext)
        }
        onRunAction={
          isLanding
            ? () => {
                props.setOpen(false);
                props.setAuthMode("login");
                props.setView("app");
              }
            : props.runTutorialAction
        }
      />
    </LazyBoundary>
  );
}

function AppProjectHomeBranch(
  props: AppWorkspaceMainBranchProps & { homeProject: ChatProject; projectHome: ProjectRoute },
) {
  const { views, demo, auth, sessions, homeProject, projectHome } = props;
  return (
    <LazyBoundary fallback={<views.SplashFallback />}>
      <views.ProjectHome
        project={homeProject}
        tab={projectHome.tab}
        onTabChange={(tab) => props.setProjectHome({ projectId: homeProject.id, tab })}
        sessions={sessions}
        demo={demo}
        auth={auth}
        authSession={props.authRef.current}
        onStart={(text) => props.startInProject(homeProject.id, text)}
        onNewSession={() => {
          props.setBoardOpen(false);
          props.newSessionInProject(homeProject.id);
        }}
        onOpenSession={(id) => {
          if (!sessions.some((s) => s.id === id)) return;
          props.setDraftProject(null);
          props.setBoardOpen(false);
          props.selectSession(id);
        }}
        onOpenSettings={() => {
          props.setUngroupedAssetsOpen(false);
          props.setProjectSettings(homeProject);
        }}
        onRename={() => void props.renameProjectPrompt(homeProject)}
        onDelete={() => void props.deleteProjectConfirm(homeProject)}
        onOpenMobileNav={() => props.setMobileNavOpen(true)}
        onLoadArchived={() => void props.loadArchivedSessions()}
        onPrepareBoard={
          demo || !TASKBOARD_ENABLED || !homeProject.boardProjectId
            ? undefined
            : () => props.prepareProjectBoard(homeProject.boardProjectId as string)
        }
        recipeSchedule={props.recipeSchedule}
        onShowSurface={(surface) => {
          props.setProjectHome(null);
          if (surface === "board") props.setBoardOpen(true);
          else props.openManage(surface);
        }}
        loadingArchived={props.loadingArchived}
        sidebarCollapsed={props.collapsed}
        onExpandSidebar={() => props.setCollapsed(false)}
        sessionUnreadCount={props.unreadCount}
      />
    </LazyBoundary>
  );
}

export function AppNonChatWorkspaceBranch(props: AppWorkspaceMainBranchProps) {
  const { views, demo, auth, sessions, projects, homeProject, projectHome } = props;
  if (TASKBOARD_ENABLED && props.boardOpen && !demo && auth) {
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.TaskboardView
          auth={auth}
          view={props.boardView}
          ticketId={props.boardTicketId}
          ticketType={props.boardTicketType}
          onViewChange={props.setBoardView}
          onOpenTicket={props.setBoardTicketId}
          onTicketTypeChange={props.setBoardTicketType}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
          sessionIds={sessions.map((s) => s.id)}
          onOpenSession={(id) => {
            if (!id || id.includes(":") || !sessions.some((s) => s.id === id)) return;
            props.setBoardOpen(false);
            props.selectSession(id);
          }}
          onOpenProjectSettings={(projectId) => {
            const p = projects.find((x) => x.id === projectId);
            if (!p) return;
            props.setUngroupedAssetsOpen(false);
            props.setProjectSettings(p);
          }}
          onAskInChat={(text) => {
            props.setBoardOpen(false);
            props.handleNew();
            props.setComposerPrefill({ text, nonce: Date.now() });
          }}
          onOpenHelp={props.onOpenHelp}
          onOpenPlugins={
            props.onOpenPluginsSkills
              ? () => props.onOpenPluginsSkills?.("plugins")
              : undefined
          }
        />
      </LazyBoundary>
    );
  }
  if (props.sitesOpen && !demo && auth) {
    const openSiteEdit = (site: Parameters<typeof resolveSiteEditTarget>[0], livePrompt?: string) => {
      const { sessionId, prompt } = resolveSiteEditTarget(site, sessions, livePrompt);
      props.setBoardOpen(false);
      if (sessionId) props.selectSession(sessionId);
      else props.handleNew();
      props.setComposerPrefill({ text: prompt, nonce: Date.now() });
    };
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.SitesWorkspaceView
          auth={auth}
          activeSlug={props.activeSiteSlug}
          onSelectSlug={props.setActiveSiteSlug}
          onCreateInChat={(prompt) => {
            props.setBoardOpen(false);
            props.handleNew();
            props.setComposerPrefill({ text: prompt, nonce: Date.now() });
          }}
          onSendToCurrentChat={(prompt) => {
            props.setBoardOpen(false);
            props.setComposerPrefill({ text: prompt, nonce: Date.now() });
          }}
          onEditSite={(site) => openSiteEdit(site)}
          onApplyLiveEdit={(site, livePrompt) => openSiteEdit(site, livePrompt)}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
        />
      </LazyBoundary>
    );
  }
  if (props.libraryOpen && !demo && auth) {
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.LibraryWorkspaceView
          auth={auth}
          projects={projects}
          sessions={sessions}
          onAttachAssetToChat={(file, opts) => {
            props.setBoardOpen(false);
            if (opts?.target === "new") props.handleNew();
            props.setComposerPrefill({ text: "", nonce: Date.now(), mode: "append", libraryFiles: [file] });
          }}
          onOpenSession={(id) => {
            if (!id || !sessions.some((s) => s.id === id)) return;
            props.setDraftProject(null);
            props.setBoardOpen(false);
            props.selectSession(id);
          }}
          onStartChatWithPrompt={(prompt) => {
            props.setBoardOpen(false);
            props.handleNew();
            props.setComposerPrefill({ text: prompt, nonce: Date.now() });
          }}
          onBackToChat={() => props.setBoardOpen(false)}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
        />
      </LazyBoundary>
    );
  }
  if (props.expertsOpen && !demo && auth) {
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.ExpertsWorkspaceView
          auth={auth}
          currentAgent={props.currentAgent ?? DEFAULT_AGENT}
          knownAgents={props.knownAgents}
          onSummonExpert={(payload) => props.onSummonExpert?.(payload)}
          onAgentsChanged={props.onAgentsChanged}
          onOpenPluginAuth={props.onOpenPluginAuth}
          onOpenPublish={(kind) => props.onOpenPublish?.(kind)}
          onAskInChat={(text) => {
            props.setBoardOpen(false);
            props.handleNew();
            props.setComposerPrefill({ text, nonce: Date.now() });
          }}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
          onOpenHelp={props.onOpenHelp}
          onRequireLogin={props.onRequireLogin}
        />
      </LazyBoundary>
    );
  }
  if (props.pluginsSkillsOpen && !demo && auth) {
    const askInChat = (text: string) => {
      props.setBoardOpen(false);
      props.handleNew();
      props.setComposerPrefill({ text, nonce: Date.now() });
    };
    if (props.pluginsSkillsTab === "skills") {
      return (
        <LazyBoundary fallback={<views.SplashFallback />}>
          <views.SkillsWorkspaceView
            auth={auth}
            onAskInChat={askInChat}
            onOpenPublish={(kind) => props.onOpenPublish?.(kind)}
            onOpenMobileNav={() => props.setMobileNavOpen(true)}
            sidebarCollapsed={props.collapsed}
            onExpandSidebar={() => props.setCollapsed(false)}
            sessionUnreadCount={props.unreadCount}
            onOpenHelp={props.onOpenHelp}
            onRequireLogin={props.onRequireLogin}
          />
        </LazyBoundary>
      );
    }
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.PluginsWorkspaceView
          auth={auth}
          autoAuthorizePluginSlug={props.autoAuthorizePluginSlug}
          onAutoAuthorizeConsumed={props.onAutoAuthorizeConsumed}
          onAskInChat={askInChat}
          onOpenPublish={(kind) => props.onOpenPublish?.(kind)}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
          onOpenHelp={props.onOpenHelp}
          onRequireLogin={props.onRequireLogin}
        />
      </LazyBoundary>
    );
  }
  if (props.automationsOpen && !demo && auth) {
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.AutomationsWorkspaceView
          auth={auth}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
          onAskInChat={(text) => {
            props.setBoardOpen(false);
            props.handleNew();
            props.setComposerPrefill({ text, nonce: Date.now() });
          }}
          onOpenHelp={props.onOpenHelp}
          onRequireLogin={props.onRequireLogin}
        />
      </LazyBoundary>
    );
  }
  if (props.memoryOpen && !demo && auth) {
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.MemoryWorkspaceView
          auth={auth}
          agentId={props.agentId ?? "main"}
          agents={props.agents ?? []}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
          onOpenHelp={props.onOpenHelp}
          onRequireLogin={props.onRequireLogin}
        />
      </LazyBoundary>
    );
  }
  if (props.marketOpen && !demo) {
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.MarketplaceWorkspaceView
          tab={props.marketTab ?? "browse"}
          auth={auth}
          isAdmin={Boolean(props.isAdmin)}
          initialBrowseKind={props.marketBrowseKind}
          onTabChange={(next) => props.onMarketTabChange?.(next)}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
          onCreateInChat={props.onMarketCreateInChat}
          onAskAiInChat={props.onMarketAskAiInChat}
          onOpenConnectors={props.onMarketOpenConnectors}
          onOpenPluginsSkills={props.onOpenPluginsSkills}
          onRequireLogin={props.onRequireLogin}
        />
      </LazyBoundary>
    );
  }
  if (homeProject && projectHome) {
    return <AppProjectHomeBranch {...props} homeProject={homeProject} projectHome={projectHome} />;
  }
  return <>{props.chatMain}</>;
}

export function AppDetailInspectorPaneContent(props: AppDetailInspectorPaneProps) {
  const { views, activeId, wsSending, paneWidth } = props;
  const sharedPaneProps = {
    messages: props.wsMessages,
    version: props.chatVersion,
    running: wsSending,
    request: props.paneRequestHere,
    deferredLoader: props.paneDeferredLoader,
    onActiveChange: props.setPaneActive,
    onStopTurn: wsSending ? props.stopTurn : undefined,
    liveBrowserAgentId: props.demo ? undefined : props.agentId,
    liveBrowserAuth: props.auth,
  };
  return (
    <>
      {props.paneInline && (
        <LazyBoundary
          key={activeId ?? "demo"}
          fallback={
            <aside className="flex shrink-0 flex-col items-center gap-3 border-l border-border p-4" style={{ width: paneWidth.width }}>
              <output className="flex items-center gap-2 text-muted"><Spinner />正在加载详情面板…</output>
              <Button variant="ghost" onClick={() => props.setPaneOpen(false)}>关闭详情面板</Button>
            </aside>
          }
        >
          <views.InspectorPanel
            key={activeId ?? "demo"}
            {...sharedPaneProps}
            focusNonce={props.paneRequestHere?.nonce}
            onClose={() => props.setPaneOpen(false)}
            width={paneWidth.width}
            resizing={paneWidth.resizing}
            widthMin={paneWidth.min ?? props.widthMin}
            widthMax={paneWidth.max ?? props.widthMax}
            onResizeStart={paneWidth.onResizeStart}
            onResizeKeyDown={paneWidth.onResizeKeyDown}
            onAnnotateToComposer={props.appendToComposer}
          />
        </LazyBoundary>
      )}
      <Sheet
        open={props.paneAvailable && props.paneSheetOpen && !props.isWideViewport}
        onOpenChange={(o) => {
          if (!o) props.closePaneSheet();
        }}
        side="bottom"
        srTitle="详情面板"
        swipeToDismiss={!props.paneSheetFull}
        hideHandle={props.paneSheetFull}
        className={
          props.paneSheetFull
            ? "h-[100dvh] max-h-[100dvh] overflow-hidden rounded-none"
            : "h-[92dvh] max-h-[92dvh] overflow-hidden"
        }
      >
        {props.paneSheetOpen && (
          <div className="flex min-h-0 flex-1 flex-col">
            <LazyBoundary
              key={activeId ?? "demo"}
              fallback={
                <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4">
                  <output className="flex items-center gap-2 text-muted"><Spinner />正在加载详情面板…</output>
                  <Button variant="ghost" onClick={props.closePaneSheet}>关闭详情面板</Button>
                </div>
              }
            >
              <views.InspectorPanelContent
                key={activeId ?? "demo"}
                {...sharedPaneProps}
                sheet
                fullscreen={props.paneSheetFull}
                onToggleFullscreen={() => props.setPaneSheetFull((v) => !v)}
                onClose={props.closePaneSheet}
                onAnnotateToComposer={(text) => {
                  props.appendToComposer(text);
                  props.closePaneSheet();
                }}
              />
            </LazyBoundary>
          </div>
        )}
      </Sheet>
    </>
  );
}

export function AppDynamicOverlaysContent(props: AppWorkspaceOverlaysProps) {
  const { views, demo, activeId, activeSess, sessions, swarmUi } = props;
  const mainlineTitle = activeSess?.title ?? sessions.find((s) => s.id === activeId)?.title;
  return (
    <>
      {props.quickAsk.mounted && props.inWorkspace && !props.gated && (
        <LazyBoundary key={props.user?.id ?? "anon"} fallback={null}>
          <views.QuickAskWindow
            open={props.quickAsk.open}
            onClose={props.closeQuickAsk}
            onSendingChange={props.onQuickAskSending}
            seed={props.quickAsk.seed}
            onQuoteToComposer={props.appendToComposer}
            sendKey={props.sendKey}
            chat={props.chat}
            authRef={props.authRef}
            user={props.user}
            demo={demo}
            agent={props.agent}
            models={props.models}
            mainlineModelId={props.modelId}
            authorizeSwitch={demo ? undefined : props.authorizeSwitch}
            mainlineSessionId={activeId}
            mainlineTitle={mainlineTitle}
            mainlineGoalObjective={activeSess?.goalState?.objective}
            mainlineMessages={props.wsMessages}
            rightOffsetPx={props.paneInline ? props.paneWidthPx + 16 : 16}
            isMdViewport={props.isMdViewport}
            onPromoteSession={(sess, demoMsgs) => {
              if (demo && demoMsgs) {
                const mapped: Message[] = demoMsgs.map((m) => ({
                  id: m.id,
                  role: m.role === "user" ? "user" : "assistant",
                  content: m.text,
                  createdAt: new Date(m.ts).toISOString(),
                }));
                props.localStore.current.set(sess.id, mapped);
                props.setMessages(mapped);
              }
              props.setSessions((cur) => [sess, ...cur.filter((x) => x.id !== sess.id)]);
              props.setActiveId(sess.id);
              props.setBoardOpen(false);
              props.setProjectHome(null);
              props.closeQuickAsk();
            }}
          />
        </LazyBoundary>
      )}
      {props.imageAnnotationSource && (
        <LazyBoundary fallback={<DialogFallback />}>
          <views.ImageAnnotationEditor
            source={props.imageAnnotationSource}
            open
            onOpenChange={(next) => !next && props.setImageAnnotationSource(null)}
            onSubmit={props.submitImageEdit}
          />
        </LazyBoundary>
      )}
      {swarmUi.boardOpen && swarmUi.activeDrawerSwarm && (
        <SwarmBoardDrawer
          open={swarmUi.boardOpen}
          onOpenChange={swarmUi.setBoardOpen}
          snapshot={swarmUi.activeDrawerSwarm}
          sessionId={activeId}
          initialFocusMember={swarmUi.boardFocus.member}
          initialFocusChannel={swarmUi.boardFocus.channel}
          initialFocusSeq={swarmUi.boardFocus.seq}
          syncStale={Boolean(activeSess?._swarmSyncStale)}
          swarmMode={props.swarmMode}
          onExitSwarmMode={props.onExitSwarmMode}
          onStopSwarm={props.wsSending ? props.stopTurn : undefined}
          onQuoteToComposer={props.appendToComposer}
        />
      )}
      {props.containerPreviewUrl && (
        <LazyBoundary fallback={<DialogFallback />}>
          <views.ContainerWebPreview
            key={props.containerPreviewUrl}
            open
            sourceUrl={props.containerPreviewUrl}
            auth={props.auth}
            onClose={() => props.setContainerPreviewUrl(null)}
            onUseComments={(text) => {
              props.appendToComposer(text);
              props.setContainerPreviewUrl(null);
            }}
          />
        </LazyBoundary>
      )}
    </>
  );
}
