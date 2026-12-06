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
import { createRetryableLazy } from "../ui/retryableLazy";
import type { DeferredPayloadLoader, PaneRequest } from "./inspectorState";
import type { ImageEditSubmit } from "./imageEditActions";
import type { QuickAskWindow } from "./QuickAskWindow";
import type { ToolLike } from "../tool/format";
import type { ComposerPrefillState } from "../../hooks/useCentersOverlayState";
import type { BoardViewParam, PluginsSkillsRouteTab, ProjectRoute, TutorialTab, TutorialWorkId } from "../../hooks/useAppRoute";
import type { ToastFn } from "../ui/Toast";
import type { resolveSiteEditTarget, useAppWorkspaceState } from "../../hooks/useAppWorkspaceState";
import type { QuickAskState } from "../../hooks/useCentersOverlayState";
import type { UseChatSocket } from "../../hooks/useChatSocket";
import type { useModelSwitchCost } from "../../hooks/useModelSwitchCost";
import type { useResizableWidth } from "../../hooks/useResizableWidth";
import type { useSwarmBoard } from "../../hooks/useSwarmUi";
import type { Theme } from "../../hooks/useTheme";
import type { Agent } from "../../lib/agents";
import type { ChatMessage, ChatSession } from "../../lib/chat/model";
import type { ManageTab } from "../../lib/manageTabs";
import type { ProductCapability, ProductFeatureId } from "../../lib/productCapabilities";
import { TASKBOARD_ENABLED } from "../../lib/taskboardFeature";
import type { TutorialActionContext } from "../../lib/tutorialActions";
import type { TutorialCase, TutorialCaseId } from "../../lib/tutorialCaseCatalog";
import type { AuthSession, ChatProject, Message, PublicConfig, PublicModel, Session, User } from "../../lib/types";

const AppTutorialModalContentLazy = createRetryableLazy(() =>
  import("./AppSecondaryRoutes").then((m) => ({ default: m.AppTutorialModalContent })),
);
const AppNonChatWorkspaceBranchLazy = createRetryableLazy(() =>
  import("./AppSecondaryRoutes").then((m) => ({ default: m.AppNonChatWorkspaceBranch })),
);
const AppDetailInspectorPaneContentLazy = createRetryableLazy(() =>
  import("./AppSecondaryRoutes").then((m) => ({ default: m.AppDetailInspectorPaneContent })),
);
const AppDynamicOverlaysContentLazy = createRetryableLazy(() =>
  import("./AppSecondaryRoutes").then((m) => ({ default: m.AppDynamicOverlaysContent })),
);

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
  SitesWorkspaceView: ComponentType<
    Omit<ComponentProps<typeof SitesWorkspaceView>, "onApplyLiveEdit"> & {
      onApplyLiveEdit?: (
        site: Parameters<typeof resolveSiteEditTarget>[0],
        livePrompt: string,
        opts?: { autoSend?: boolean },
      ) => void;
    }
  >;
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
  return (
    <LazyBoundary fallback={<DialogFallback />}>
      <AppTutorialModalContentLazy {...props} />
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
  activeId?: string;
  userId?: string | null;
  sessions: Session[];
  setSessions?: React.Dispatch<React.SetStateAction<Session[]>>;
  toast?: ToastFn;
  isSessionBusy?: (sessionId: string) => boolean;
  onSendLiveEditPrompt?: (prompt: string, sessionId: string | null) => void;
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

export function AppWorkspaceMainBranch(props: AppWorkspaceMainBranchProps) {
  const { views, demo, auth, homeProject, projectHome } = props;
  const hasSecondaryView =
    (TASKBOARD_ENABLED && props.boardOpen && !demo && Boolean(auth)) ||
    (props.sitesOpen && !demo && Boolean(auth)) ||
    (Boolean(props.libraryOpen) && !demo && Boolean(auth)) ||
    (Boolean(props.expertsOpen) && !demo) ||
    (Boolean(props.pluginsSkillsOpen) && !demo) ||
    (Boolean(props.automationsOpen) && !demo && Boolean(auth)) ||
    (Boolean(props.memoryOpen) && !demo && Boolean(auth)) ||
    (Boolean(props.marketOpen) && !demo) ||
    Boolean(homeProject && projectHome);

  if (!hasSecondaryView) {
    return <>{props.chatMain}</>;
  }
  return (
    <LazyBoundary fallback={<views.SplashFallback />}>
      <AppNonChatWorkspaceBranchLazy {...props} />
    </LazyBoundary>
  );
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
  containerPreviewUrl?: string | null;
  setContainerPreviewUrl?: React.Dispatch<React.SetStateAction<string | null>>;
};

export function AppDetailInspectorPane(props: AppDetailInspectorPaneProps) {
  const showSheet = props.paneAvailable && props.paneSheetOpen && !props.isWideViewport;
  const showDockedPreview = props.isWideViewport && Boolean(props.containerPreviewUrl);
  if (!props.paneInline && !showSheet && !showDockedPreview) return null;
  return (
    <LazyBoundary fallback={null}>
      <AppDetailInspectorPaneContentLazy {...props} />
    </LazyBoundary>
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
  isWideViewport?: boolean;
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
  const { views, swarmUi } = props;
  const hasDynamicOverlay =
    (props.quickAsk.mounted && props.inWorkspace && !props.gated) ||
    Boolean(props.imageAnnotationSource) ||
    Boolean(swarmUi.boardOpen && swarmUi.activeDrawerSwarm) ||
    (!props.isWideViewport && Boolean(props.containerPreviewUrl));
  return (
    <>
      <AppTutorialModal {...props.tutorialProps} TutorialCenter={views.TutorialCenter} mode="workspace" />
      {props.confirmDialogEl}
      {props.stopShortcutDialog}
      {props.promptTextEl}
      {hasDynamicOverlay && (
        <LazyBoundary fallback={null}>
          <AppDynamicOverlaysContentLazy {...props} />
        </LazyBoundary>
      )}
    </>
  );
}
