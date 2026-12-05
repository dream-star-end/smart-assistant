import type { ComponentProps, ComponentType, ReactNode } from "react";
import type { AccountSwitchNotice } from "../AccountSwitchNotice";
import type { AuthGate, AuthMode } from "../AuthGate";
import type { BootSplash } from "../BootSplash";
import type { ContainerWebPreview } from "../ContainerWebPreview";
import type { DesktopEnrollPage } from "../DesktopEnrollPage";
import type { ImageAnnotationEditor, ImageAnnotationSource } from "../ImageAnnotationEditor";
import type { InspectorPanel, InspectorPanelContent } from "../InspectorPanel";
import type { Landing } from "../Landing";
import type { LibraryWorkspaceView } from "../library/LibraryWorkspaceView";
import type { AutomationsWorkspaceView } from "../manage/AutomationsWorkspaceView";
import type { ExpertsWorkspaceView, SummonExpertPayload } from "../manage/ExpertsWorkspaceView";
import type { MemoryWorkspaceView } from "../manage/MemoryWorkspaceView";
import type { PluginsWorkspaceView } from "../manage/PluginsWorkspaceView";
import type { SkillsWorkspaceView } from "../manage/SkillsWorkspaceView";
import type { MarketplaceKind, MarketplaceTab, MarketplaceWorkspaceView } from "../MarketplaceCenter";
import type { ProjectHome } from "../project/ProjectHome";
import type { SitesWorkspaceView } from "../sites/SitesWorkspaceView";
import type { StudioApp } from "../studio/StudioApp";
import type { TaskboardView } from "../taskboard/TaskboardView";
import type { TutorialCenter } from "../TutorialCenter";
import type { BlogViewRequest } from "../tutorials/blog/CommunityBlog";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { DialogFallback } from "../DialogFallback";
import { Button, Sheet, Spinner } from "../ui";
import type { DeferredPayloadLoader, PaneRequest } from "./inspectorState";
import type { ImageEditSubmit } from "./imageEditActions";
import { SwarmBoardDrawer } from "./lazyTimelineCards";
import type { QuickAskWindow } from "./QuickAskWindow";
import type { ToolLike } from "../tool/format";
import type { ComposerPrefillState } from "../../hooks/useCentersOverlayState";
import type { BoardViewParam, PluginsSkillsRouteTab, ProjectRoute, TutorialTab, TutorialWorkId } from "../../hooks/useAppRoute";
import { resolveSiteEditTarget, type useAppWorkspaceState } from "../../hooks/useAppWorkspaceState";
import type { QuickAskState } from "../../hooks/useCentersOverlayState";
import type { UseChatSocket } from "../../hooks/useChatSocket";
import type { useModelSwitchCost } from "../../hooks/useModelSwitchCost";
import type { useResizableWidth } from "../../hooks/useResizableWidth";
import type { useSwarmBoard } from "../../hooks/useSwarmUi";
import type { Theme } from "../../hooks/useTheme";
import { DEFAULT_AGENT, type Agent } from "../../lib/agents";
import type { ChatMessage, ChatSession } from "../../lib/chat/model";
import type { ManageTab } from "../../lib/manageTabs";
import type { ProductCapability, ProductFeatureId } from "../../lib/productCapabilities";
import { TASKBOARD_ENABLED } from "../../lib/taskboardFeature";
import { resolveTutorialAction, type TutorialActionContext } from "../../lib/tutorialActions";
import type { TutorialCase, TutorialCaseId } from "../../lib/tutorialCaseCatalog";
import type { AuthSession, ChatProject, Message, PublicConfig, PublicModel, Session, User } from "../../lib/types";

export type AppRouterViews = {
  BootSplash: ComponentType<ComponentProps<typeof BootSplash>>;
  SplashFallback: ComponentType;
  AccountSwitchNotice: ComponentType<ComponentProps<typeof AccountSwitchNotice>>;
  Landing: ComponentType<ComponentProps<typeof Landing>>;
  AuthGate: ComponentType<ComponentProps<typeof AuthGate>>;
  DesktopEnrollPage: ComponentType<ComponentProps<typeof DesktopEnrollPage>>;
  StudioApp: ComponentType<ComponentProps<typeof StudioApp>>;
  TutorialCenter: ComponentType<ComponentProps<typeof TutorialCenter>>;
  TaskboardView: ComponentType<
    ComponentProps<typeof TaskboardView> & {
      onAskInChat?: (text: string) => void;
      onOpenHelp?: (featureId: ProductFeatureId) => void;
      onOpenPlugins?: () => void;
    }
  >;
  SitesWorkspaceView: ComponentType<ComponentProps<typeof SitesWorkspaceView>>;
  LibraryWorkspaceView: ComponentType<ComponentProps<typeof LibraryWorkspaceView>>;
  ExpertsWorkspaceView: ComponentType<ComponentProps<typeof ExpertsWorkspaceView>>;
  SkillsWorkspaceView: ComponentType<ComponentProps<typeof SkillsWorkspaceView>>;
  PluginsWorkspaceView: ComponentType<
    Omit<ComponentProps<typeof PluginsWorkspaceView>, "ConnectorsComponent">
  >;
  AutomationsWorkspaceView: ComponentType<ComponentProps<typeof AutomationsWorkspaceView>>;
  MemoryWorkspaceView: ComponentType<ComponentProps<typeof MemoryWorkspaceView>>;
  MarketplaceWorkspaceView: ComponentType<ComponentProps<typeof MarketplaceWorkspaceView>>;
  ProjectHome: ComponentType<ComponentProps<typeof ProjectHome>>;
  InspectorPanel: ComponentType<ComponentProps<typeof InspectorPanel>>;
  InspectorPanelContent: ComponentType<ComponentProps<typeof InspectorPanelContent>>;
  QuickAskWindow: ComponentType<ComponentProps<typeof QuickAskWindow>>;
  ImageAnnotationEditor: ComponentType<ComponentProps<typeof ImageAnnotationEditor>>;
  ContainerWebPreview: ComponentType<ComponentProps<typeof ContainerWebPreview>>;
};

export type AppTutorialStateProps = {
  TutorialCenter: AppRouterViews["TutorialCenter"];
  mode: "landing" | "workspace";
  open: boolean;
  topic: ProductFeatureId | null;
  caseId: TutorialCaseId | null;
  community: string | null;
  tab: TutorialTab | null;
  work: TutorialWorkId | null;
  step: number | null;
  blogEnabled: boolean;
  blogRequest: BlogViewRequest | null;
  setOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setTopic: React.Dispatch<React.SetStateAction<ProductFeatureId | null>>;
  setCase: React.Dispatch<React.SetStateAction<TutorialCaseId | null>>;
  setCommunity: React.Dispatch<React.SetStateAction<string | null>>;
  setTab: React.Dispatch<React.SetStateAction<TutorialTab | null>>;
  setWork: React.Dispatch<React.SetStateAction<TutorialWorkId | null>>;
  setStep: React.Dispatch<React.SetStateAction<number | null>>;
  onRunCase: (item: TutorialCase) => void;
  userId: string | null;
  auth: AuthSession | null;
  activeId: string | undefined;
  activeSess: ChatSession | undefined;
  sessions: Session[];
  wsMessages: ChatMessage[];
  sending: boolean;
  setAuthMode: React.Dispatch<React.SetStateAction<AuthMode>>;
  setView: React.Dispatch<React.SetStateAction<"home" | "app">>;
  tutorialActionContext: TutorialActionContext;
  runTutorialAction: (feature: ProductCapability) => void;
};

export function AppTutorialModal(props: AppTutorialStateProps) {
  if (!props.open) return null;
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

export type PreWorkspaceGateInput = {
  views: AppRouterViews;
  demo: boolean;
  booting: boolean;
  pendingAccount: { displayName: string } | null;
  accountSwitchReady: boolean;
  acceptAccountSwitch: () => void;
  retryBoot: () => void;
  view: "home" | "app";
  authRecoveryAvailable: boolean;
  dismissAuthRecovery: () => void;
  desktopEnroll: boolean;
  studio: boolean;
  auth: AuthSession | null;
  user: User | null;
  authMode: AuthMode;
  setAuthMode: React.Dispatch<React.SetStateAction<AuthMode>>;
  setView: React.Dispatch<React.SetStateAction<"home" | "app">>;
  setOrgOpen: React.Dispatch<React.SetStateAction<boolean>>;
  theme: Theme;
  cycle: () => void;
  login: ComponentProps<typeof AuthGate>["onLogin"];
  register: ComponentProps<typeof AuthGate>["onRegister"];
  verifyEmail: ComponentProps<typeof AuthGate>["onVerifyEmail"];
  resendVerification: ComponentProps<typeof AuthGate>["onResendVerification"];
  requestReset: ComponentProps<typeof AuthGate>["onRequestReset"];
  confirmReset: ComponentProps<typeof AuthGate>["onConfirmReset"];
  authLoading: boolean;
  authError: string | null;
  publicCfg: PublicConfig | null;
  setPublicCfgRetryNonce: React.Dispatch<React.SetStateAction<number>>;
  resetToken: string | undefined;
  tutorialProps: Omit<AppTutorialStateProps, "mode" | "TutorialCenter">;
};

function saveLandingStarterPrompt(prompt: string | undefined) {
  if (!prompt) return;
  try {
    sessionStorage.setItem("oc_v5_pending_case", JSON.stringify({ source: "landing", starterPrompt: prompt }));
  } catch (err) {
    void err;
  }
}

export function renderPreWorkspaceView(input: PreWorkspaceGateInput): ReactNode | null {
  const { views, demo } = input;
  if (!demo && input.booting) return <views.BootSplash slowHint="正在恢复登录…" />;
  if (!demo && input.pendingAccount) {
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.AccountSwitchNotice
          name={input.pendingAccount.displayName}
          ready={input.accountSwitchReady}
          onAccept={input.acceptAccountSwitch}
          onRetry={input.retryBoot}
        />
      </LazyBoundary>
    );
  }
  if (!demo && input.view === "home" && !input.authRecoveryAvailable && !input.desktopEnroll) {
    return (
      <>
        <LazyBoundary fallback={<views.SplashFallback />}>
          <views.Landing
            onStart={(prompt) => {
              saveLandingStarterPrompt(prompt);
              input.setAuthMode("register");
              input.setView("app");
            }}
            onLogin={() => {
              input.setAuthMode("login");
              input.setView("app");
            }}
            onCreateOrg={() => {
              input.setAuthMode("login");
              input.setOrgOpen(true);
              input.setView("app");
            }}
            theme={input.theme}
            onCycleTheme={input.cycle}
          />
        </LazyBoundary>
        <AppTutorialModal {...input.tutorialProps} TutorialCenter={views.TutorialCenter} mode="landing" />
      </>
    );
  }
  if (!demo && (!input.auth || !input.user)) {
    return (
      <div className="h-full animate-in">
        <LazyBoundary fallback={<views.SplashFallback />}>
          <views.AuthGate
            onLogin={input.login}
            onRegister={input.register}
            onVerifyEmail={input.verifyEmail}
            onResendVerification={input.resendVerification}
            onRequestReset={input.requestReset}
            onConfirmReset={input.confirmReset}
            loading={input.authLoading}
            error={input.authError}
            onRetrySession={input.authRecoveryAvailable ? input.retryBoot : undefined}
            onBack={() => {
              if (input.desktopEnroll) {
                window.location.assign("/");
                return;
              }
              if (input.authRecoveryAvailable) input.dismissAuthRecovery();
              input.setAuthMode("login");
              input.setView("home");
            }}
            theme={input.theme}
            onCycleTheme={input.cycle}
            turnstileBypass={input.publicCfg?.turnstileBypass}
            turnstileSiteKey={input.publicCfg?.turnstileSiteKey}
            onRetryPublicConfig={() => input.setPublicCfgRetryNonce((n) => n + 1)}
            allowRegistration={input.publicCfg?.allowRegistration ?? true}
            requireEmailVerified={input.publicCfg?.requireEmailVerified ?? false}
            initialMode={input.authMode}
            resetToken={input.resetToken}
          />
        </LazyBoundary>
      </div>
    );
  }
  if (input.desktopEnroll && input.auth) {
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.DesktopEnrollPage auth={input.auth} />
      </LazyBoundary>
    );
  }
  if (input.studio && input.auth) {
    return (
      <LazyBoundary fallback={<views.SplashFallback />}>
        <views.StudioApp auth={input.auth} theme={input.theme} onCycleTheme={input.cycle} />
      </LazyBoundary>
    );
  }
  return null;
}

export type AppWorkspaceMainBranchProps = {
  views: AppRouterViews;
  demo: boolean;
  auth: AuthSession | null;
  authRef: React.RefObject<AuthSession>;
  boardOpen: boolean;
  boardView: BoardViewParam;
  boardTicketId: string | null;
  boardTicketType: ReturnType<typeof useAppWorkspaceState>["boardTicketType"];
  setBoardView: React.Dispatch<React.SetStateAction<BoardViewParam>>;
  setBoardTicketId: React.Dispatch<React.SetStateAction<string | null>>;
  setBoardTicketType: ReturnType<typeof useAppWorkspaceState>["setBoardTicketType"];
  setBoardOpen: (open: boolean) => void;
  sitesOpen: boolean;
  activeSiteSlug: string | null;
  setActiveSiteSlug: React.Dispatch<React.SetStateAction<string | null>>;
  openSites?: (slug?: string | null) => void;
  openLibrary?: () => void;
  libraryOpen?: boolean;
  expertsOpen?: boolean;
  currentAgent?: Agent;
  knownAgents?: readonly Agent[];
  onSummonExpert?: (payload: SummonExpertPayload) => void;
  onAgentsChanged?: () => void;
  onOpenPluginAuth?: (pluginSlug: string) => void;
  onOpenPublish?: (kind: "agent" | "skill" | "connector") => void;
  pluginsSkillsOpen?: boolean;
  pluginsSkillsTab?: PluginsSkillsRouteTab;
  automationsOpen?: boolean;
  memoryOpen?: boolean;
  marketOpen?: boolean;
  marketTab?: MarketplaceTab;
  marketBrowseKind?: MarketplaceKind;
  isAdmin?: boolean;
  onMarketTabChange?: (tab: MarketplaceTab) => void;
  onMarketCreateInChat?: (kind: MarketplaceKind) => void;
  onMarketAskAiInChat?: (text: string) => void;
  onMarketOpenConnectors?: (pluginSlug?: string) => void;
  onOpenPluginsSkills?: (tab?: PluginsSkillsRouteTab) => void;
  agentId?: string;
  agents?: { id: string; name: string }[];
  autoAuthorizePluginSlug?: string | null;
  onAutoAuthorizeConsumed?: () => void;
  onOpenMarketplace?: (kind: "skill" | "connector") => void;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
  homeProject: ChatProject | undefined;
  projectHome: ProjectRoute | null;
  setProjectHome: React.Dispatch<React.SetStateAction<ProjectRoute | null>>;
  sessions: Session[];
  projects: ChatProject[];
  collapsed: boolean;
  setCollapsed: React.Dispatch<React.SetStateAction<boolean>>;
  setMobileNavOpen: React.Dispatch<React.SetStateAction<boolean>>;
  unreadCount: number;
  selectSession: (id: string) => void;
  handleNew: () => void;
  newSessionInProject: (projectId: string) => void;
  startInProject: (projectId: string, text: string) => void;
  setDraftProject: (projectId: string | null) => void;
  setComposerPrefill: React.Dispatch<React.SetStateAction<ComposerPrefillState | null>>;
  setUngroupedAssetsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setProjectSettings: React.Dispatch<React.SetStateAction<ChatProject | null>>;
  renameProjectPrompt: (project: ChatProject) => Promise<void>;
  deleteProjectConfirm: (project: ChatProject) => Promise<void>;
  loadArchivedSessions: () => Promise<void>;
  loadingArchived: boolean;
  prepareProjectBoard: (boardProjectId: string) => Promise<boolean>;
  recipeSchedule: boolean;
  openManage: (tab: ManageTab) => void;
  chatMain: ReactNode;
};

function AppProjectHomeBranch(props: AppWorkspaceMainBranchProps & { homeProject: ChatProject; projectHome: ProjectRoute }) {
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

export function AppWorkspaceMainBranch(props: AppWorkspaceMainBranchProps) {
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

export type AppDetailInspectorPaneProps = {
  views: AppRouterViews;
  activeId: string | undefined;
  demo: boolean;
  auth: AuthSession | null;
  agentId: string;
  wsMessages: ChatMessage[];
  chatVersion: number;
  wsSending: boolean;
  paneRequestHere: PaneRequest | null;
  paneDeferredLoader: DeferredPayloadLoader;
  setPaneActive: React.Dispatch<React.SetStateAction<ToolLike | null>>;
  stopTurn: () => void;
  paneInline: boolean;
  paneAvailable: boolean;
  paneSheetOpen: boolean;
  paneSheetFull: boolean;
  setPaneSheetFull: React.Dispatch<React.SetStateAction<boolean>>;
  isWideViewport: boolean;
  setPaneOpen: (open: boolean) => void;
  closePaneSheet: () => void;
  paneWidth: ReturnType<typeof useResizableWidth>;
  widthMin: number;
  widthMax: number;
  appendToComposer: (text: string) => void;
};

export function AppDetailInspectorPane(props: AppDetailInspectorPaneProps) {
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

export type AppWorkspaceOverlaysProps = {
  views: AppRouterViews;
  tutorialProps: Omit<AppTutorialStateProps, "mode" | "TutorialCenter">;
  confirmDialogEl: ReactNode;
  stopShortcutDialog: ReactNode;
  promptTextEl: ReactNode;
  quickAsk: QuickAskState;
  inWorkspace: boolean;
  gated: boolean;
  closeQuickAsk: () => void;
  onQuickAskSending: (v: boolean) => void;
  appendToComposer: (text: string) => void;
  sendKey: ReturnType<typeof import("../../hooks/useLocalComposerPrefs").useLocalComposerPrefs>["sendKey"];
  chat: UseChatSocket;
  auth: AuthSession | null;
  authRef: React.RefObject<AuthSession>;
  user: User | null;
  demo: boolean;
  agent: Agent;
  models: PublicModel[];
  modelId: string | undefined;
  authorizeSwitch: ReturnType<typeof useModelSwitchCost>;
  activeId: string | undefined;
  activeSess: ChatSession | undefined;
  sessions: Session[];
  wsMessages: ChatMessage[];
  wsSending: boolean;
  paneInline: boolean;
  paneWidthPx: number;
  isMdViewport: boolean;
  localStore: React.RefObject<Map<string, Message[]>>;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
  setActiveId: React.Dispatch<React.SetStateAction<string | undefined>>;
  setBoardOpen: (open: boolean) => void;
  setProjectHome: React.Dispatch<React.SetStateAction<ProjectRoute | null>>;
  imageAnnotationSource: ImageAnnotationSource | null;
  setImageAnnotationSource: React.Dispatch<React.SetStateAction<ImageAnnotationSource | null>>;
  submitImageEdit: (payload: ImageEditSubmit) => Promise<void>;
  swarmUi: ReturnType<typeof useSwarmBoard>;
  swarmMode?: boolean;
  onExitSwarmMode?: () => void;
  stopTurn: () => void;
  containerPreviewUrl: string | null;
  setContainerPreviewUrl: React.Dispatch<React.SetStateAction<string | null>>;
};

export function AppWorkspaceOverlays(props: AppWorkspaceOverlaysProps) {
  const { views, demo, activeId, activeSess, sessions, swarmUi } = props;
  const mainlineTitle = activeSess?.title ?? sessions.find((s) => s.id === activeId)?.title;
  return (
    <>
      <AppTutorialModal {...props.tutorialProps} TutorialCenter={views.TutorialCenter} mode="workspace" />
      {props.confirmDialogEl}
      {props.stopShortcutDialog}
      {props.promptTextEl}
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
