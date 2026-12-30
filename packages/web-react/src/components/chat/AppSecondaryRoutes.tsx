import { useMemo, type ReactNode } from "react";
import { Plug } from "lucide-react";
import { ModelSelector } from "../ModelSelector";
import { resolveSiteEditTarget } from "../../hooks/useAppWorkspaceState";
import { useChatLiveActiveMessages, useChatLiveContext, useChatLiveVersion } from "../../hooks/chatLiveContext";
import { findSwarmCardByIdentity, latestSwarmCard } from "../../lib/chat/swarmDetect";
import { DEFAULT_AGENT } from "../../lib/agents";
import {
  isConnectorsFeatureEnabled,
  isOrgFeatureEnabled,
  isSitesFeatureEnabled,
  isTaskboardEnabled,
} from "../../lib/taskboardFeature";
import { resolveTutorialAction } from "../../lib/tutorialActions";
import type { ChatProject, Message, Session } from "../../lib/types";
import type { ProjectRoute } from "../../hooks/useAppRoute";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { DialogFallback } from "../DialogFallback";
import { ActiveCronOriginSessionContext } from "../../hooks/useCronOriginSessionContext";
import { Button, Sheet, Spinner } from "../ui";
import { WorkspaceBackToChatContext, WorkspacePageShell } from "../ui/WorkspacePageShell";
import { SwarmBoardDrawer } from "./lazyTimelineCards";
import type {
  AppDetailInspectorPaneProps,
  AppTutorialStateProps,
  AppWorkspaceMainBranchProps,
  AppWorkspaceOverlaysProps,
} from "../AppViewportRouter";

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
        sessionGoalsEnabled={props.sessionGoalsEnabled}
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
        ModelSelector={ModelSelector}
        project={homeProject}
        tab={projectHome.tab}
        onTabChange={(tab) => props.setProjectHome({ projectId: homeProject.id, tab })}
        sessions={sessions}
        demo={demo}
        auth={auth}
        authSession={props.authRef.current}
        onStart={(text, media) => props.startInProject(homeProject.id, text, media)}
        models={props.models}
        lockedModels={props.lockedModels}
        selectedModelId={props.modelId}
        modelsLoading={props.modelsLoading}
        onSelectModel={props.selectModel}
        onLockedSelectModel={props.handleLockedSelect}
        onUploadMedia={props.uploadMedia}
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
          demo || !isTaskboardEnabled(props.serverFeatures) || !homeProject.boardProjectId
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

async function openSecondarySessionWithFallback(
  props: AppWorkspaceMainBranchProps,
  id: string,
): Promise<void> {
  if (!id || id.includes(":")) return;
  if (props.sessions.some((s) => s.id === id)) {
    props.setDraftProject(null);
    props.setBoardOpen(false);
    props.selectSession(id);
    return;
  }
  if (props.demo || !props.auth) {
    props.toast?.("原会话已归档或不存在", "info");
    return;
  }
  try {
    await props.loadArchivedSessions().catch(() => {});
    const { api } = await import("../../lib/api");
    const detail = await api.getSession(props.authRef.current, id);
    if (detail?.id) {
      props.setSessions?.((cur) => {
        if (cur.some((s) => s.id === detail.id)) return cur;
        const hydrated: Session = {
          id: detail.id,
          title: detail.title || "新对话",
          ownerUserId: detail.userId || props.userId || "",
          createdAt: detail.createdAt,
          lastAt: detail.lastAt,
          updatedAt: new Date(detail.updatedAt ?? detail.lastAt ?? Date.now()).toISOString(),
          messageCount: detail.totalMessageCount ?? detail.messages?.length ?? 0,
          pinned: detail.pinned === true,
          projectId: null,
          ...(detail.modelId ? { modelId: detail.modelId } : {}),
          ...(detail.agentId ? { agentId: detail.agentId } : {}),
        };
        return [hydrated, ...cur];
      });
      props.setDraftProject(null);
      props.setBoardOpen(false);
      props.selectSession(detail.id);
      return;
    }
  } catch (err) {
    // 404 或不可访问时走下方明确中文提示
    void err;
  }
  props.toast?.("原会话已归档或不存在", "info");
}

function openSitesLiveEditTarget(
  props: AppWorkspaceMainBranchProps,
  site: Parameters<typeof resolveSiteEditTarget>[0],
  livePrompt?: string,
  opts?: { autoSend?: boolean },
) {
  const { sessionId, prompt } = resolveSiteEditTarget(site, props.sessions, livePrompt);
  props.setBoardOpen(false);
  if (opts?.autoSend && props.onSendLiveEditPrompt) {
    if (sessionId) {
      props.selectSession(sessionId);
      if (props.isSessionBusy?.(sessionId)) {
        props.setComposerPrefill({ text: prompt, nonce: Date.now() });
        props.toast?.("目标会话正在运行中，已为你填入输入框", "info");
        return;
      }
      props.onSendLiveEditPrompt(prompt, sessionId);
      return;
    }
    props.handleNew();
    props.onSendLiveEditPrompt(prompt, null);
    return;
  }
  if (sessionId) props.selectSession(sessionId);
  else props.handleNew();
  props.setComposerPrefill({ text: prompt, nonce: Date.now() });
}

function renderTaskboardOrSitesBranch(
  props: AppWorkspaceMainBranchProps,
  withBackToChat: (node: ReactNode) => ReactNode,
): ReactNode | null {
  const { views, demo, auth, sessions, projects, serverFeatures } = props;
  if (isTaskboardEnabled(serverFeatures) && props.boardOpen && !demo && auth) {
    return withBackToChat(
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
          onOpenSession={(id) => void openSecondarySessionWithFallback(props, id)}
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
            props.onOpenPluginsSkills ? () => props.onOpenPluginsSkills?.("plugins") : undefined
          }
        />
      </LazyBoundary>,
    );
  }
  if (isSitesFeatureEnabled(serverFeatures) && props.sitesOpen && !demo && auth) {
    return withBackToChat(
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
          onEditSite={(site) => openSitesLiveEditTarget(props, site)}
          onApplyLiveEdit={(site, livePrompt, opts) =>
            openSitesLiveEditTarget(props, site, livePrompt, opts)
          }
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
        />
      </LazyBoundary>,
    );
  }
  return null;
}

function renderCatalogWorkspacesBranch(
  props: AppWorkspaceMainBranchProps,
  withBackToChat: (node: ReactNode) => ReactNode,
): ReactNode | null {
  const { views, demo, auth, sessions, projects } = props;
  const askInChat = (text: string) => {
    props.setBoardOpen(false);
    props.handleNew();
    props.setComposerPrefill({ text, nonce: Date.now() });
  };
  if (props.libraryOpen && !demo && auth) {
    return withBackToChat(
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
          onOpenSession={(id) => openSecondarySessionWithFallback(props, id)}
          onStartChatWithPrompt={askInChat}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
        />
      </LazyBoundary>,
    );
  }
  if (props.expertsOpen && !demo) {
    return withBackToChat(
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.ExpertsWorkspaceView
          auth={auth}
          currentAgent={props.currentAgent ?? DEFAULT_AGENT}
          knownAgents={props.knownAgents}
          onSummonExpert={(payload) => props.onSummonExpert?.(payload)}
          onAgentsChanged={props.onAgentsChanged}
          onOpenPluginAuth={props.onOpenPluginAuth}
          onAskInChat={askInChat}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
          onOpenHelp={props.onOpenHelp}
          onRequireLogin={props.onRequireLogin}
        />
      </LazyBoundary>,
    );
  }
  if (props.pluginsSkillsOpen && !demo) {
    if (props.pluginsSkillsTab === "skills") {
      return withBackToChat(
        <LazyBoundary fallback={<views.SplashFallback />}>
          <views.SkillsWorkspaceView
            auth={auth}
            onAskInChat={askInChat}
            onOpenMobileNav={() => props.setMobileNavOpen(true)}
            sidebarCollapsed={props.collapsed}
            onExpandSidebar={() => props.setCollapsed(false)}
            sessionUnreadCount={props.unreadCount}
            onOpenHelp={props.onOpenHelp}
            onRequireLogin={props.onRequireLogin}
          />
        </LazyBoundary>,
      );
    }
    if (!isConnectorsFeatureEnabled(props.serverFeatures)) {
      return withBackToChat(
        <WorkspacePageShell
          title="插件"
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
        >
          <div
            data-testid="plugins-connectors-disabled"
            className="mx-auto flex max-w-md flex-col items-center justify-center px-6 py-20 text-center"
          >
            <div
              aria-hidden
              className="oc-icon-badge mb-4 flex size-12 items-center justify-center rounded-2xl text-muted"
            >
              <Plug size={22} strokeWidth={1.65} />
            </div>
            <h2 className="text-section font-semibold text-fg">插件连接器功能暂未开启</h2>
            <p className="mt-2 text-body leading-relaxed text-muted">
              当前工作区未启用外部插件连接器。你仍可前往「技能」中心管理内置技能，或返回对话继续使用。
            </p>
            <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
              {props.onOpenPluginsSkills && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => props.onOpenPluginsSkills?.("skills")}
                >
                  前往技能中心
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => props.setBoardOpen(false)}
              >
                返回对话
              </Button>
            </div>
          </div>
        </WorkspacePageShell>,
      );
    }
    return withBackToChat(
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.PluginsWorkspaceView
          auth={auth}
          autoAuthorizePluginSlug={props.autoAuthorizePluginSlug}
          onAutoAuthorizeConsumed={props.onAutoAuthorizeConsumed}
          onAskInChat={askInChat}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
          onOpenHelp={props.onOpenHelp}
          onRequireLogin={props.onRequireLogin}
        />
      </LazyBoundary>,
    );
  }
  return null;
}

function renderClusterOrMemoryBranch(
  props: AppWorkspaceMainBranchProps,
  withBackToChat: (node: ReactNode) => ReactNode,
): ReactNode | null {
  const { views, demo, auth } = props;
  if (props.clusterOpen && !demo && auth && views.AssistantClusterWorkspace) {
    const ClusterView = views.AssistantClusterWorkspace;
    return withBackToChat(
      <div className="flex h-full min-h-0 flex-1 flex-col">
        <LazyBoundary fallback={<views.SplashFallback />}>
          <ClusterView
            auth={auth}
            onBack={() => props.setBoardOpen(false)}
            chat={props.chat}
            models={props.models}
            modelId={props.modelId}
            user={props.user}
            agent={props.agent ?? props.currentAgent}
          />
        </LazyBoundary>
      </div>,
    );
  }
  if (props.memoryOpen && !demo && auth) {
    return withBackToChat(
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.MemoryWorkspaceView
          auth={auth}
          memorySession={{
            canOpen: (id) => Boolean(id) && !id.includes(":"),
            open: (id) => void openSecondarySessionWithFallback(props, id),
          }}
          agentId={props.agentId ?? "main"}
          agents={props.agents ?? []}
          onOpenMobileNav={() => props.setMobileNavOpen(true)}
          sidebarCollapsed={props.collapsed}
          onExpandSidebar={() => props.setCollapsed(false)}
          sessionUnreadCount={props.unreadCount}
          onOpenHelp={props.onOpenHelp}
          onRequireLogin={props.onRequireLogin}
        />
      </LazyBoundary>,
    );
  }
  return null;
}

export function AppNonChatWorkspaceBranch(props: AppWorkspaceMainBranchProps) {
  const { views, demo, auth, homeProject, projectHome } = props;
  const activeSessionRow = props.activeId ? props.sessions.find((s) => s.id === props.activeId) : undefined;
  const activeAgentId = (activeSessionRow?.agentId || props.agentId || "main").trim() || "main";
  const activeWebchatSessionKey =
    !demo && props.activeId ? `agent:${activeAgentId}:webchat:dm:${props.activeId}` : null;
  const backToChatValue = {
    onBackToChat: () => props.setBoardOpen(false),
    hasActiveSession: Boolean(props.activeId),
  };
  const withBackToChat = (node: ReactNode) => (
    <WorkspaceBackToChatContext.Provider value={backToChatValue}>
      <ActiveCronOriginSessionContext.Provider value={activeWebchatSessionKey}>
        {node}
      </ActiveCronOriginSessionContext.Provider>
    </WorkspaceBackToChatContext.Provider>
  );

  const primary = renderTaskboardOrSitesBranch(props, withBackToChat);
  if (primary) return primary;
  const catalog = renderCatalogWorkspacesBranch(props, withBackToChat);
  if (catalog) return catalog;

  if (isOrgFeatureEnabled(props.serverFeatures) && props.orgOpen && !demo && views.OrgWorkspaceView) {
    const OrgView = views.OrgWorkspaceView;
    return withBackToChat(
      <LazyBoundary fallback={<views.SplashFallback />}>
        <OrgView
          auth={auth}
          user={props.user ?? null}
          section={props.orgSection ?? "overview"}
          onSectionChange={(sec) => props.onChangeOrgSection?.(sec)}
          onRefreshMe={props.onRefreshMe}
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
      </LazyBoundary>,
    );
  }

  if (props.automationsOpen && !demo && auth) {
    return withBackToChat(
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.AutomationsWorkspaceView
          auth={auth}
          currentSessionKey={activeWebchatSessionKey}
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
      </LazyBoundary>,
    );
  }
  const clusterOrMemory = renderClusterOrMemoryBranch(props, withBackToChat);
  if (clusterOrMemory) return clusterOrMemory;
  if (homeProject && projectHome) {
    return <AppProjectHomeBranch {...props} homeProject={homeProject} projectHome={projectHome} />;
  }
  return <>{props.chatMain}</>;
}

function DockedContainerPreviewPane(props: AppDetailInspectorPaneProps) {
  const { views, paneWidth } = props;
  if (!props.isWideViewport || !props.containerPreviewUrl || !props.setContainerPreviewUrl) return null;
  return (
    <LazyBoundary
      fallback={
        <aside className="flex shrink-0 flex-col items-center gap-3 border-l border-border p-4" style={{ width: paneWidth.width }}>
          <output className="flex items-center gap-2 text-muted"><Spinner />正在加载容器网页预览…</output>
          <Button variant="ghost" onClick={() => props.setContainerPreviewUrl?.(null)}>关闭预览</Button>
        </aside>
      }
    >
      <views.ContainerWebPreview
        key={props.containerPreviewUrl}
        open
        docked
        sourceUrl={props.containerPreviewUrl}
        auth={props.auth}
        width={paneWidth.width}
        resizing={paneWidth.resizing}
        widthMin={paneWidth.min ?? props.widthMin}
        widthMax={paneWidth.max ?? props.widthMax}
        onResizeStart={paneWidth.onResizeStart}
        onResizeKeyDown={paneWidth.onResizeKeyDown}
        onClose={() => props.setContainerPreviewUrl?.(null)}
        onUseComments={(text) => props.appendToComposer(text)}
      />
    </LazyBoundary>
  );
}

export function AppDetailInspectorPaneContent(props: AppDetailInspectorPaneProps) {
  const { views, activeId, wsSending, paneWidth } = props;
  const live = useChatLiveActiveMessages(
    props.wsMessages,
    props.activeSess,
    props.chatVersion,
    null,
    !props.demo,
  );
  const dockedPreviewOpen = Boolean(
    props.isWideViewport && props.containerPreviewUrl && props.setContainerPreviewUrl,
  );
  const sharedPaneProps = {
    messages: live.messages,
    session: live.session,
    version: live.version,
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
        <div className={dockedPreviewOpen ? "hidden" : "contents"}>
          <LazyBoundary
            key={activeId ?? "demo"}
            fallback={
              <aside className="flex shrink-0 flex-col items-center gap-3 border-l border-border p-4" style={{ width: paneWidth.width }}>
                <output className="flex items-center gap-2 text-muted"><Spinner />正在加载会话工作区…</output>
                <Button variant="ghost" onClick={() => props.setPaneOpen(false)}>关闭会话工作区</Button>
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
              sidebarWidth={paneWidth.sidebarWidth}
              onResizeStart={paneWidth.onResizeStart}
              onResizeKeyDown={paneWidth.onResizeKeyDown}
              onAnnotateToComposer={props.appendToComposer}
            />
          </LazyBoundary>
        </div>
      )}
      <DockedContainerPreviewPane {...props} />
      <Sheet
        open={props.paneAvailable && props.paneSheetOpen && !props.isWideViewport}
        onOpenChange={(o) => {
          if (!o) props.closePaneSheet();
        }}
        side="bottom"
        srTitle="会话工作区"
        swipeToDismiss={!props.paneSheetFull}
        hideHandle={props.paneSheetFull}
        className={
          props.paneSheetFull
            ? "h-[min(100dvh,var(--oc-visual-height,100dvh))] max-h-[min(100dvh,var(--oc-visual-height,100dvh))] overflow-hidden rounded-none"
            : "h-[min(92dvh,calc(var(--oc-visual-height,100dvh)-0.5rem))] max-h-[min(92dvh,calc(var(--oc-visual-height,100dvh)-0.5rem))] overflow-hidden"
        }
      >
        {props.paneSheetOpen && (
          <div className="flex min-h-0 flex-1 flex-col">
            <LazyBoundary
              key={activeId ?? "demo"}
              fallback={
                <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4">
                  <output className="flex items-center gap-2 text-muted"><Spinner />正在加载会话工作区…</output>
                  <Button variant="ghost" onClick={props.closePaneSheet}>关闭会话工作区</Button>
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

function LiveSwarmBoardDrawerOverlay(props: AppWorkspaceOverlaysProps) {
  const { activeId, activeSess, swarmUi } = props;
  const liveCtx = useChatLiveContext();
  const canLive = Boolean(liveCtx && !liveCtx.demo && liveCtx.activeId && liveCtx.source.subscribeLive);
  const liveVersion = useChatLiveVersion(liveCtx?.source, canLive);
  const snapshot = useMemo(() => {
    void liveVersion;
    if (!canLive || !liveCtx?.activeId) return swarmUi.activeDrawerSwarm;
    const msgs = liveCtx.source.getMessages(liveCtx.activeId);
    const { cardId, blockId, followLatest } = swarmUi.boardFocus;
    if (cardId || blockId) {
      const matched = findSwarmCardByIdentity(msgs, cardId, blockId);
      if (matched) return matched.snapshot;
    }
    const latest = latestSwarmCard(msgs)?.snapshot ?? null;
    if (followLatest && latest) return latest;
    return swarmUi.activeDrawerSwarm ?? latest;
  }, [canLive, liveCtx, liveVersion, swarmUi.activeDrawerSwarm, swarmUi.boardFocus]);

  if (!snapshot) return null;
  const liveSess = canLive && liveCtx?.activeId ? liveCtx.source.getSession(liveCtx.activeId) : activeSess;
  return (
    <SwarmBoardDrawer
      open={swarmUi.boardOpen}
      onOpenChange={swarmUi.setBoardOpen}
      snapshot={snapshot}
      sessionId={activeId}
      auth={props.auth}
      initialFocusMember={swarmUi.boardFocus.member}
      initialFocusChannel={swarmUi.boardFocus.channel}
      initialFocusSeq={swarmUi.boardFocus.seq}
      syncStale={Boolean(liveSess?._swarmSyncStale)}
      swarmMode={props.swarmMode}
      onExitSwarmMode={props.onExitSwarmMode}
      onStopSwarm={props.wsSending ? props.stopTurn : undefined}
      onQuoteToComposer={props.appendToComposer}
      myAgents={props.myAgents}
      models={props.models}
      onRoundtableHandoff={props.onRoundtableHandoff}
      onSaveRoundtableTicket={props.onSaveRoundtableTicket}
    />
  );
}

export function AppDynamicOverlaysContent(props: AppWorkspaceOverlaysProps) {
  const { views, demo, activeId, activeSess, sessions, swarmUi } = props;
  const mainlineTitle = activeSess?.title ?? sessions.find((s) => s.id === activeId)?.title;
  const rightDockedOpen = props.paneInline || Boolean(props.isWideViewport && props.containerPreviewUrl);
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
            mainlineGoalObjective={props.sessionGoalsEnabled ? activeSess?.goalState?.objective : undefined}
            mainlineMessages={props.wsMessages}
            rightOffsetPx={rightDockedOpen ? props.paneWidthPx + 16 : 16}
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
        <LiveSwarmBoardDrawerOverlay {...props} />
      )}
      {!props.isWideViewport && props.containerPreviewUrl && (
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
