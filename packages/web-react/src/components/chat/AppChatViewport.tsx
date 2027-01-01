import { ClusterDirectNotice } from "./ClusterDirectNotice";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ComponentType } from "react";
import {
  APP_MODE_MARKER,
  isAssistantPrimarySessionId,
  type AssistantArtifactRef,
  type CursorContextTier,
  type MessageReplyQuote,
  type RoundtableHandoffPayload,
  type ServiceTier,
} from "@openclaude/protocol/browser";
import type { AgentGate } from "../AgentGate";
import type { IdentityRecoveryNotice } from "../AccountSwitchNotice";
import { useAssistantInflight, type AssistantInflightState } from "../../hooks/useAssistantInflight";
import { useAssistantPendingDecisions } from "../../hooks/useAssistantPendingDecisions";
import type { AssistantSession } from "../../hooks/useAssistantSession";
import { AssistantArtifactModal, type AssistantArtifactTarget } from "./AssistantArtifactModal";
import {
  AssistantBrowserTakeoverModal,
  type AssistantBrowserTakeoverTarget,
} from "./AssistantBrowserTakeoverModal";
import { AssistantEmptyState } from "./AssistantEmptyState";
import { ChatHeader } from "../ChatHeader";
import { LazyBoundary } from "../ChunkErrorBoundary";
import type { ChatError, ErrorBanner } from "../ErrorBanner";
import { prefetchMarkdownOnIdle } from "../Markdown";
import type { MessageList, MessageListArchive } from "../MessageRenderer";
import type { LockedSelectInfo } from "../ModelSelector";
import type { UpdateBanner } from "../UpdateBanner";
import type { RepoStatusBanner } from "../github/RepoStatusBanner";
import { Alert } from "../ui";
import { createRetryableLazy } from "../ui/retryableLazy";
import { AppChatComposerSection } from "./AppChatComposerSection";
import { AppModePreviewRail } from "../composer/AppModePreviewRail";
import {
  getAppDevicePreviewOpenState,
  subscribeAppDevicePreviewOpen,
  subscribeAppDevicePreviewState,
  toggleAppDevicePreview,
} from "../composer/appDeviceRequests";
import { accountDraftKey, NEW_COMPOSER_DRAFT_KEY } from "../../lib/composerDraft";
import {
  readSessionBuildMode,
  resolveSessionBuildMode,
  sessionHasDevicePreviewReceipt,
  subscribeSessionBuildMode,
} from "../../lib/sessionBuildMode";
import type { CardCallbacks } from "./cards";
import { MessageListSkeleton } from "./HistorySkeleton";
import type { PinnedHudStack } from "./PinnedHudStack";
import type { ResponseRatingProvider } from "./ResponseRating";
import type { ComposerPrefillState, QuickAskState } from "../../hooks/useCentersOverlayState";
import type { UseChatSocket } from "../../hooks/useChatSocket";
import type { useSessionInputPrediction } from "../../hooks/useContextGovernance";
import type { useInflightDelegates } from "../../hooks/useInflightDelegates";
import type { useLocalComposerPrefs } from "../../hooks/useLocalComposerPrefs";
import type { useRepoBinding } from "../../hooks/useRepoBinding";
import type { useSessionBackgroundTasks } from "../../hooks/useSessionBackgroundTasks";
import type { SubscriptionSummary } from "../../hooks/useSubscriptionSummary";
import type { useSwarmBoard } from "../../hooks/useSwarmUi";
import type { Agent } from "../../lib/agents";
import type { ExpertTeamPreset } from "../../lib/expertCatalog";
import type { MediaRef } from "../../lib/chat/frames";
import type { ChatMessage, ChatSession } from "../../lib/chat/model";
import type { ConnBanner } from "../../lib/chat/pure";
import type { CollabMode, CollabUiState } from "../../lib/collaborationConfig";
import type { GoalSaveResult, GoalSetInput } from "../../lib/goalPresentation";
import type { SessionEffort } from "../../lib/modelPreferences";
import type { SettingsDestinationSection } from "../../lib/productCapabilities";
import type {
  AuthSession,
  ChatProject,
  LockedPublicModel,
  Message,
  PublicModel,
  Session,
  ToolCard,
  User,
} from "../../lib/types";
import { cn } from "../../lib/utils";

const ReleaseNoticeCard = createRetryableLazy(() => import("./ReleaseNoticeCard"));
const AppChatLiveTimelineLazy = createRetryableLazy(() =>
  import("./AppChatLiveTimeline").then((m) => ({ default: m.AppChatLiveTimeline })),
);

const EmptyStateLazy = createRetryableLazy(() =>
  import("../EmptyState").then((m) => ({ default: m.EmptyState })),
);

const NewSessionStartersLazy = createRetryableLazy(() =>
  import("../EmptyState").then((m) => ({ default: m.NewSessionStarters })),
);

export function preloadChatLiveTimeline(): void {
  // Prime the actual lazy wrapper, not just the module cache: a warm first
  // render can then resolve synchronously rather than suspending a second time.
  void AppChatLiveTimelineLazy.preload().catch(() => {});
}

export type DemoMessageStreamProps = {
  messages: Message[];
  busy: boolean;
  streamText: string;
  toolCards: ToolCard[];
  onRegenerate: () => void;
};

export type AppChatLazyViews = {
  IdentityRecoveryNotice: ComponentType<ComponentProps<typeof IdentityRecoveryNotice>>;
  RepoStatusBanner: ComponentType<ComponentProps<typeof RepoStatusBanner>>;
  AgentGate: ComponentType<ComponentProps<typeof AgentGate>>;
  PinnedHudStack: ComponentType<ComponentProps<typeof PinnedHudStack>>;
  ErrorBanner: ComponentType<ComponentProps<typeof ErrorBanner>>;
  UpdateBanner: ComponentType<ComponentProps<typeof UpdateBanner>>;
  DemoMessageStream: ComponentType<DemoMessageStreamProps>;
};

export type AppChatViewportProps = {
  assistant: AssistantSession;
  assistantEnabled?: boolean;
  assistantRefreshTrigger?: number;
  assistantArtifact?: AssistantArtifactTarget | null;
  onPreviewAssistantArtifact?: (artifact: AssistantArtifactTarget | null) => void;
  assistantBrowserTakeover?: AssistantBrowserTakeoverTarget | null;
  onOpenAssistantBrowserTakeover?: (target: AssistantBrowserTakeoverTarget | null) => void;
  onOpenCluster?: () => void;
  views: AppChatLazyViews;
  demo: boolean;
  auth: AuthSession | null;
  authRef: React.RefObject<AuthSession>;
  authRecoveryAvailable: boolean;
  retryBoot: () => void;
  user: User | null;
  agent: Agent;
  myAgents?: readonly Agent[];
  activeExpertTeam?: ExpertTeamPreset | null;
  onSelectExpert?: (agent: Agent) => void;
  onSelectExpertTeam?: (team: ExpertTeamPreset, leadAgent?: Agent) => void;
  onClearExpert?: () => void;
  openPluginsManage?: () => void;
  onOpenPluginAuth?: (agent: Agent) => void;
  sessions: Session[];
  activeId: string | undefined;
  activeSess: ChatSession | undefined;
  projects: ChatProject[];
  draftProjectId: string | null;
  setDraftProject: (projectId: string | null) => void;
  openProject: (projectId: string) => void;
  models: PublicModel[];
  lockedModels: LockedPublicModel[];
  modelId: string | undefined;
  modelsLoading: boolean;
  modelSwitchPreparing: boolean;
  selectModel: (id: string) => void;
  handleLockedSelect: (info: LockedSelectInfo) => void;
  cancelModelSwitch: () => void;
  teamMode: boolean;
  setTeamMode: (enabled: boolean) => void;
  teamLeaderActive: boolean;
  teamLeaderModelId: string | undefined;
  collabMode: CollabMode;
  collabUi: CollabUiState;
  setCollabMode: (mode: CollabMode) => void;
  collabAsDefault: boolean;
  setCollabAsDefault: React.Dispatch<React.SetStateAction<boolean>>;
  collabSaveError: string | null;
  persistCollab: (
    mode: CollabMode,
    opts?: { advisorModel?: string | null; asDefault?: boolean },
  ) => Promise<void>;
  persistentEnabled?: boolean;
  effortSupported: SessionEffort[];
  effortActive: SessionEffort | null;
  setSessionEffort: (e: SessionEffort | null) => void;
  contextTier: CursorContextTier;
  setContextTier: (t: CursorContextTier) => void;
  serviceTier: ServiceTier | null;
  setServiceTier: (t: ServiceTier | null) => void;
  swarmSupported: boolean;
  swarmMode: boolean;
  swarmRunning: boolean;
  setSwarmMode: (next: boolean, opts?: { persistDefault?: boolean }) => void;
  toggleSwarmMode: (opts?: { persistDefault?: boolean }) => void;
  swarmUi: ReturnType<typeof useSwarmBoard>;
  collapsed: boolean;
  setCollapsed: React.Dispatch<React.SetStateAction<boolean>>;
  handleNew: () => void;
  setMobileNavOpen: React.Dispatch<React.SetStateAction<boolean>>;
  openExperts?: () => void;
  setFindOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setShareOpen: React.Dispatch<React.SetStateAction<boolean>>;
  quickAsk: QuickAskState;
  setQuickAsk: React.Dispatch<React.SetStateAction<QuickAskState>>;
  quickAskSeedRef: React.MutableRefObject<number>;
  paneAvailable: boolean;
  paneShown: boolean;
  togglePane: () => void;
  /** 打开应用预览等右侧副屏时自动收起工作区右栏，确保同一时刻最多展开 1 套副屏。 */
  onCloseInspectorPane?: () => void;
  unreadCount: number;
  subscriptionSummary: SubscriptionSummary | null;
  openSettings: (section?: SettingsDestinationSection) => void;
  setSubscribeOpenSignal: React.Dispatch<React.SetStateAction<number>>;
  repo: ReturnType<typeof useRepoBinding>;
  openRepo: () => void;
  gated: boolean;
  gatePhase: ComponentProps<typeof AgentGate>["phase"];
  onGateOpen: () => void;
  onGateCheck: () => void;
  awaitingOwner?: boolean;
  coldHistory?: boolean;
  loadingHistory: boolean;
  historySurface: "skeleton" | "error" | "empty" | "messages";
  slowHistory: boolean;
  historyError: { message: string; token: number } | null;
  historyLoading: boolean;
  retryHistory: (id: string) => void;
  showEmpty: boolean;
  messages: Message[];
  busy: boolean;
  streamText: string;
  toolCards: ToolCard[];
  regenerate: () => void;
  ratingCtx: ComponentProps<typeof ResponseRatingProvider>["value"];
  cachedHistoryBannerVisible: boolean;
  wsMessages: ChatMessage[];
  wsSending: boolean;
  sending: boolean;
  timelineMessages: ChatMessage[];
  queuedOutgoing: ChatMessage[];
  hasToolTimelineMessage: boolean;
  transientNotice: import("../../lib/chat/recoveryNotices").TransientNotice | null;
  messageListArchive: MessageListArchive | undefined;
  cardCallbacks: CardCallbacks;
  onRespondPermission: ComponentProps<typeof MessageList>["onRespondPermission"];
  chat: UseChatSocket;
  bindChatScroll: (node: HTMLDivElement | null) => void;
  chatScrollParent: HTMLDivElement | null;
  onChatScroll: () => void;
  markUserChatScroll: (event?: { type: string; key?: string }) => void;
  beginDirectUserChatScroll: () => void;
  endDirectUserChatScroll: () => void;
  stickToBottomRef: ComponentProps<typeof MessageList>["followBottomRef"];
  messageListFind: { onClose: () => void } | undefined;
  inflightDelegates: ReturnType<typeof useInflightDelegates>;
  bgTasks: ReturnType<typeof useSessionBackgroundTasks>;
  stopTurn: () => void;
  chatError: ChatError | null;
  setChatError: React.Dispatch<React.SetStateAction<ChatError | null>>;
  connBanner: ConnBanner | null;
  canRetryConnect: boolean;
  isMdViewport: boolean;
  updateBannerVisible: boolean;
  bannersExpanded: boolean;
  setBannersExpanded: React.Dispatch<React.SetStateAction<boolean>>;
  guardAndSend: (
    text: string,
    media?: MediaRef[],
    replyTo?: MessageReplyQuote,
    target?: { sessionId: string; projectId?: string | null },
    roundtableHandoff?: RoundtableHandoffPayload,
    persistentTurn?: boolean,
    receiptProposalId?: string,
  ) => unknown;
  retryErrorSend: (retryText: string) => void;
  uploadMedia: (file: File) => Promise<MediaRef>;
  composerPrefill: ComposerPrefillState | null;
  setComposerPrefill: React.Dispatch<React.SetStateAction<ComposerPrefillState | null>>;
  lastUserText: string | undefined;
  inputPrediction: ReturnType<typeof useSessionInputPrediction>;
  composerReplyTo: MessageReplyQuote | null;
  setMessageReplyTarget: React.Dispatch<React.SetStateAction<{ sessionId: string; quote: MessageReplyQuote } | null>>;
  sessionGoalsEnabled: boolean;
  setSessionGoal: (input: GoalSetInput) => Promise<GoalSaveResult | void>;
  transitionSessionGoal: (action: "pause" | "resume" | "complete" | "clear") => Promise<void>;
  composerPrefs: ReturnType<typeof useLocalComposerPrefs>;
  goalIntentNonce: number;
  requestGoalIntent: () => void;
  consumeGoalIntent: () => void;
  handleCompactSession: (instructions?: string) => Promise<void>;
  setContextHealthOpen: React.Dispatch<React.SetStateAction<boolean>>;
  modelPickerOpen: boolean;
  setModelPickerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  draftSessionId?: string;
  onComposerFocus?: () => void;
  onComposerInputStart?: () => void;
};

function AppChatTimeline(
  props: AppChatViewportProps & {
    onOpenTopUp: () => void;
    isCenteredEmpty: boolean;
    onPrefillStarter: (text: string) => void;
    assistantUnreadCompletedCount: number;
  },
) {
  const { views, gated, loadingHistory, historySurface, activeId, retryHistory, historyError } = props;
  if (gated) {
    return (
      <LazyBoundary fallback={<div className="flex flex-1 items-center justify-center p-8 text-meta text-faint">加载中…</div>}>
        <views.AgentGate phase={props.gatePhase} onOpen={props.onGateOpen} onRetry={props.onGateCheck} onTopUp={props.onOpenTopUp} />
      </LazyBoundary>
    );
  }
  if (props.assistant.enabled && (!activeId || !isAssistantPrimarySessionId(activeId))) {
    if (props.assistant.failed) {
      return <AssistantEmptyState disabled onSend={props.guardAndSend} />;
    }
    return <MessageListSkeleton slow={false} />;
  }
  if (loadingHistory || historySurface === "skeleton") {
    return <MessageListSkeleton slow={props.slowHistory} onRetry={activeId ? () => retryHistory(activeId) : undefined} />;
  }
  if (historySurface === "error") {
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-3 px-5 py-12" data-testid="session-history-error">
        <Alert
          tone="danger"
          title="会话加载失败"
          action={
            activeId ? (
              <button type="button" className="rounded-full bg-hover px-3 py-1.5 text-xs text-fg [@media(hover:none)]:min-h-11" onClick={() => retryHistory(activeId)}>
                重试
              </button>
            ) : undefined
          }
        >
          {historyError?.message || "历史记录暂时无法加载，请重试（已有内容已保留）。"}
        </Alert>
      </div>
    );
  }
  if (props.showEmpty || historySurface === "empty") {
    if (props.assistant.enabled) {
      const unreadCount = props.assistantUnreadCompletedCount;
      const contextHint =
        unreadCount > 0
          ? {
              title: `帮我汇总 ${unreadCount} 项后台更新`,
              detail: "让助理核对结果、文件和下一步",
              prompt: "请核实最近的后台回报，区分已完成、待处理和失败，列出可查看的文件和下一步。",
            }
          : null;
      return (
        <AssistantEmptyState
          disabled={!props.assistant.ready || props.sending || !!props.queuedOutgoing.length}
          onSend={props.guardAndSend}
          contextHint={contextHint}
        />
      );
    }
    return (
      <LazyBoundary fallback={<div className="min-h-[76px] sm:h-[68px] sm:min-h-[68px]" />}>
        <EmptyStateLazy
          agent={props.agent}
          user={props.demo ? null : props.user}
          onPrefill={props.onPrefillStarter}
          onOpenGoal={props.sessionGoalsEnabled ? props.requestGoalIntent : undefined}
          desktopHideStarters={props.isCenteredEmpty}
        />
      </LazyBoundary>
    );
  }
  if (props.demo) {
    return (
      <LazyBoundary fallback={null}>
        <views.DemoMessageStream
          messages={props.messages}
          busy={props.busy}
          streamText={props.streamText}
          toolCards={props.toolCards}
          onRegenerate={props.regenerate}
        />
      </LazyBoundary>
    );
  }
  return (
    <LazyBoundary fallback={<MessageListSkeleton slow={false} />}>
      <AppChatLiveTimelineLazy
        demo={props.demo}
        execution={props.assistant.enabled ? undefined : props.chat.execution}
        activeId={activeId}
        activeSess={props.activeSess}
        teamLeaderActive={props.teamLeaderActive}
        agentName={props.agent.name}
        chatVersion={props.chat.version}
        dispatchStatus={props.chat.dispatchStatus}
        transport={props.chat.status.cls}
        ratingCtx={props.ratingCtx}
        cachedHistoryBannerVisible={props.cachedHistoryBannerVisible}
        historyError={historyError}
        historyLoading={props.historyLoading}
        retryHistory={retryHistory}
        wsMessages={props.wsMessages}
        wsSending={props.wsSending}
        transientNotice={props.transientNotice}
        messageListArchive={props.messageListArchive}
        cardCallbacks={props.cardCallbacks}
        onRespondPermission={props.onRespondPermission}
        chatScrollParent={props.chatScrollParent}
        stickToBottomRef={props.stickToBottomRef}
        messageListFind={props.messageListFind}
      />
    </LazyBoundary>
  );
}

function AppChatHeaderBar(
  props: AppChatViewportProps & {
    onOpenTopUp: () => void;
    assistantInflight: AssistantInflightState;
    onPreviewArtifact: (artifact: AssistantArtifactRef) => void;
  },
) {
  const {
    demo,
    activeSess,
    assistantEnabled,
    assistant,
    auth,
    assistantRefreshTrigger, assistantInflight, onPreviewArtifact, onOpenCluster,
    setTeamMode, setCollabMode, setCollapsed, setMobileNavOpen, setFindOpen, setShareOpen, setQuickAsk, gated,
  } = props;

  const assistantHeaderProps = useMemo(
    () =>
      demo || !assistantEnabled
        ? undefined
        : {
            session: assistant, auth, refreshTrigger: assistantRefreshTrigger,
            inflight: assistantInflight, onPreviewArtifact, onOpenCluster,
          },
    [demo, assistantEnabled, assistant, auth, assistantRefreshTrigger, assistantInflight, onPreviewArtifact, onOpenCluster],
  );

  const onDisableTeamMode = useCallback(() => setTeamMode(false), [setTeamMode]);
  const onDisableAdvisorMode = useCallback(() => setCollabMode("solo"), [setCollabMode]);
  const onExpandSidebar = useCallback(() => setCollapsed(false), [setCollapsed]);
  const onOpenMobileNav = useCallback(() => setMobileNavOpen(true), [setMobileNavOpen]);
  const onOpenFindRaw = useCallback(() => setFindOpen(true), [setFindOpen]);
  const onShareRaw = useCallback(() => setShareOpen(true), [setShareOpen]);
  const onToggleQuickAskRaw = useCallback(
    () => setQuickAsk((s) => ({ ...s, open: !s.open, mounted: true })),
    [setQuickAsk],
  );
  const buildModeOwner = accountDraftKey(
    props.activeId ?? props.draftSessionId ?? NEW_COMPOSER_DRAFT_KEY,
    props.user?.id,
  );
  const storedBuildMode = useSyncExternalStore(
    subscribeSessionBuildMode,
    () => (demo || assistant.enabled ? undefined : readSessionBuildMode(buildModeOwner)),
    () => undefined,
  );
  const appPreviewOpen = useSyncExternalStore(
    subscribeAppDevicePreviewState,
    () => (demo || assistant.enabled ? false : getAppDevicePreviewOpenState(props.activeId)),
    () => false,
  );
  const showAppPreviewToggle = useMemo(() => {
    if (demo || assistant.enabled || gated) return false;
    if (appPreviewOpen) return true;
    void storedBuildMode;
    const mode = resolveSessionBuildMode(buildModeOwner, props.activeId ? props.wsMessages : undefined);
    return mode === "app" || (Boolean(props.activeId) && sessionHasDevicePreviewReceipt(props.wsMessages));
  }, [demo, assistant.enabled, gated, appPreviewOpen, storedBuildMode, buildModeOwner, props.activeId, props.wsMessages]);
  const onToggleAppPreview = useCallback(() => toggleAppDevicePreview(props.activeId), [props.activeId]);

  return (
    <>
      <h1 className="sr-only">{assistant.enabled ? "个人助理" : (activeSess?.title || "新对话")}</h1>
      <ChatHeader
        assistant={assistantHeaderProps}
        execution={demo ? undefined : props.chat.execution}
        sessionId={demo ? undefined : (props.activeId ?? null)}
        sessionTitle={activeSess?.title}
        teamModeActive={!demo && props.teamMode}
        onDisableTeamMode={onDisableTeamMode}
        advisorModeActive={!demo && props.collabMode === "advisor"}
        advisorModelLabel={props.collabMode === "advisor" ? props.collabUi.advisorModel : undefined}
        onDisableAdvisorMode={onDisableAdvisorMode}
        sidebarCollapsed={props.collapsed}
        onExpandSidebar={onExpandSidebar}
        onOpenMobileNav={onOpenMobileNav}
        onOpenFind={demo ? undefined : onOpenFindRaw}
        onShare={demo ? undefined : onShareRaw}
        onToggleQuickAsk={gated ? undefined : onToggleQuickAskRaw}
        quickAskOpen={props.quickAsk.open}
        quickAskSending={props.quickAsk.sending}
        onTogglePane={props.paneAvailable && !demo ? props.togglePane : undefined}
        paneOpen={props.paneShown}
        onToggleAppPreview={showAppPreviewToggle ? onToggleAppPreview : undefined}
        appPreviewOpen={appPreviewOpen}
        sessionUnreadCount={props.unreadCount}
        subscriptionSummary={demo ? null : props.subscriptionSummary}
        onOpenSubscription={demo ? undefined : props.onOpenTopUp}
      />
    </>
  );
}

export const AppChatViewport = memo(function AppChatViewport(props: AppChatViewportProps) {
  const { views, demo, auth, repo } = props;
  useEffect(() => prefetchMarkdownOnIdle(), []);
  const wsConnected = !demo && props.chat.status.cls === "connected";
  const assistantInflight = useAssistantInflight({
    enabled: !demo && props.assistant.enabled,
    auth: demo ? null : auth,
    refreshTrigger: props.assistantRefreshTrigger,
    wsConnected,
  });
  const assistantPendingDecisions = useAssistantPendingDecisions({
    enabled: !demo && props.assistant.enabled,
    auth: demo ? null : auth,
    refreshTrigger: props.assistantRefreshTrigger,
    wsConnected,
    onResolved: assistantInflight.refresh,
  });
  const [localArtifact, setLocalArtifact] = useState<AssistantArtifactTarget | null>(null);
  const activeArtifact = props.onPreviewAssistantArtifact
    ? (props.assistantArtifact ?? null)
    : localArtifact;
  const setActiveArtifact = props.onPreviewAssistantArtifact ?? setLocalArtifact;
  const [localBrowserTakeover, setLocalBrowserTakeover] =
    useState<AssistantBrowserTakeoverTarget | null>(null);
  const activeBrowserTakeover = props.onOpenAssistantBrowserTakeover
    ? (props.assistantBrowserTakeover ?? null)
    : localBrowserTakeover;
  const setActiveBrowserTakeover =
    props.onOpenAssistantBrowserTakeover ?? setLocalBrowserTakeover;
  const viewportAccountScope = `${props.user?.id ?? ""}:${auth?.snapshot().epoch ?? ""}`;
  useEffect(() => {
    void viewportAccountScope;
    setLocalArtifact(null);
    setLocalBrowserTakeover(null);
  }, [viewportAccountScope]);
  const handleOpenBrowserTakeover = (target: AssistantBrowserTakeoverTarget | null) => {
    if (!target || target.agentId) {
      setActiveBrowserTakeover(target);
      return;
    }
    const sid = target.sessionId ?? null;
    const resolvedAgent =
      (sid && props.sessions.find((s) => s.id === sid)?.agentId) ||
      (sid && assistantInflight.items.find((i) => i.sessionId === sid)?.agentId) ||
      undefined;
    setActiveBrowserTakeover(resolvedAgent ? { ...target, agentId: resolvedAgent } : target);
  };
  const onOpenTopUp = useCallback(() => {
    props.openSettings("account");
    props.setSubscribeOpenSignal((n) => n + 1);
  }, [props.openSettings, props.setSubscribeOpenSignal]);
  const onPreviewArtifact = useCallback(
    (artifact: AssistantArtifactRef) =>
      setActiveArtifact({ path: artifact.path, name: artifact.name, kind: artifact.kind }),
    [setActiveArtifact],
  );
  const isCenteredEmpty =
    !props.gated &&
    !props.loadingHistory &&
    props.historySurface !== "skeleton" &&
    props.historySurface !== "error" &&
    (props.showEmpty || props.historySurface === "empty");
  const onPrefillStarter = useCallback(
    (text: string) => {
      props.setComposerPrefill({ text, nonce: Date.now(), selectPlaceholder: true });
    },
    [props.setComposerPrefill],
  );
  const onOpenGoal = props.sessionGoalsEnabled ? props.requestGoalIntent : undefined;
  const appPreviewHostRef = useRef<HTMLDivElement>(null);
  const appPreviewWasOpenRef = useRef(false);
  const activeIdRef = useRef(props.activeId);
  activeIdRef.current = props.activeId;
  const onAppQuickSend = useCallback((brief: string) => {
    const trimmed = brief.trim();
    if (props.gated || !trimmed) return;
    void props.guardAndSend(trimmed.startsWith(APP_MODE_MARKER) ? trimmed : `${APP_MODE_MARKER}\n\n${trimmed}`);
  }, [props.gated, props.guardAndSend]);
  const onAppSendToAiFix = useCallback(async (payload: { text: string; screenshotFile?: File }) => {
    if (props.gated) return;
    const targetSessionId = activeIdRef.current;
    let media: MediaRef[] | undefined;
    if (payload.screenshotFile && props.uploadMedia) {
      try { media = [await props.uploadMedia(payload.screenshotFile)]; } catch { /* 上传失败时仍预填报错文案 */ }
    }
    if (activeIdRef.current !== targetSessionId) return;
    props.setComposerPrefill({ text: payload.text, nonce: Date.now(), appMode: true, ...(media ? { media } : {}) });
  }, [props.gated, props.uploadMedia, props.setComposerPrefill]);
  const onCloseInspectorPane = props.onCloseInspectorPane;
  useEffect(() => {
    if (!onCloseInspectorPane || props.assistant.enabled || demo) return;
    return subscribeAppDevicePreviewOpen((req) => {
      if (req.sessionId && props.activeId && req.sessionId !== props.activeId) return;
      onCloseInspectorPane();
    });
  }, [onCloseInspectorPane, props.assistant.enabled, demo, props.activeId]);
  const onRetryRepo = useCallback(() => {
    const sel = repo.selection;
    if (sel?.selected) void repo.confirm(sel.owner, sel.repo, sel.branch);
  }, [repo]);
  const onScrollPointerCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "touch") props.endDirectUserChatScroll();
    },
    [props.endDirectUserChatScroll],
  );
  const onScrollLostPointerCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "touch") props.endDirectUserChatScroll();
    },
    [props.endDirectUserChatScroll],
  );
  const onAppModeDraft = useCallback(
    (brief: string) => {
      props.setComposerPrefill({
        text: brief,
        nonce: Date.now(),
        mode: "append",
        appMode: true,
      });
    },
    [props.setComposerPrefill],
  );
  const onCloseArtifact = useCallback(() => setActiveArtifact(null), [setActiveArtifact]);
  const onContinueArtifact = useCallback(
    (draft: string) => props.setComposerPrefill({ text: draft, nonce: Date.now() }),
    [props.setComposerPrefill],
  );
  const onCloseBrowserTakeover = useCallback(
    () => setActiveBrowserTakeover(null),
    [setActiveBrowserTakeover],
  );
  const onHandbackCompleteBrowserTakeover = useCallback(
    (completed: { decisionId?: string }) => {
      if (completed.decisionId) {
        void assistantPendingDecisions.resolvePendingDecision(completed.decisionId, "approve");
      } else {
        assistantPendingDecisions.refresh();
      }
      assistantInflight.refresh();
    },
    [assistantPendingDecisions.resolvePendingDecision, assistantPendingDecisions.refresh, assistantInflight.refresh],
  );
  const onDismissBrowserTakeover = useCallback(() => {
    assistantInflight.refresh();
    assistantPendingDecisions.refresh();
  }, [assistantInflight.refresh, assistantPendingDecisions.refresh]);

  useEffect(() => {
    if (!onCloseInspectorPane || props.assistant.enabled || demo || props.wsMessages.length < 0) return;
    if (!props.paneShown && !appPreviewWasOpenRef.current) return;
    const isOpen = Boolean(
      appPreviewHostRef.current?.querySelector('[data-testid="composer-app-preview-rail"]'),
    );
    if (isOpen && !appPreviewWasOpenRef.current && props.paneShown) {
      onCloseInspectorPane();
    }
    appPreviewWasOpenRef.current = isOpen;
  }, [onCloseInspectorPane, props.assistant.enabled, demo, props.wsMessages.length, props.paneShown]);
  return (
    <>
      {!demo && auth && props.onOpenCluster && <ClusterDirectNotice key={props.user?.id} onOpen={props.onOpenCluster} />}
      <AppChatHeaderBar
        {...props}
        onOpenTopUp={onOpenTopUp}
        assistantInflight={assistantInflight}
        onPreviewArtifact={onPreviewArtifact}
      />
      {!props.assistant.enabled && !demo && auth && props.user?.role === "admin" && props.activeId && props.activeSess?.agentId && (
        <LazyBoundary fallback={null}>
          <ReleaseNoticeCard auth={auth} userId={props.user.id} session={props.activeId}
            agent={props.activeSess.agentId} project={props.sessions.find((s) => s.id === props.activeId)?.projectId ?? ""} />
        </LazyBoundary>
      )}
      {!demo && auth && props.authRecoveryAvailable && (
        <LazyBoundary fallback={null}>
          <views.IdentityRecoveryNotice onRetry={props.retryBoot} />
        </LazyBoundary>
      )}
      {!props.assistant.enabled && !demo && repo.showBanner && repo.selection?.selected && (
        <views.RepoStatusBanner
          selection={repo.selection}
          progressPct={repo.progressPct}
          onDismiss={repo.dismissBanner}
          onRetry={onRetryRepo}
        />
      )}
      <div className="flex min-h-0 min-w-0 flex-1">
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col",
            isCenteredEmpty && "sm:overflow-y-auto sm:overscroll-y-contain",
          )}
        >
          <div
            aria-hidden="true"
            className={
              isCenteredEmpty
                ? "hidden sm:block sm:min-h-6 sm:flex-1 [@media(max-height:740px)]:sm:min-h-3 [@media(max-height:740px)]:sm:flex-[0.85]"
                : "hidden"
            }
          />
          <div
            ref={props.bindChatScroll}
            onScroll={props.onChatScroll}
            onWheel={props.markUserChatScroll}
            onTouchStart={props.beginDirectUserChatScroll}
            onTouchMove={props.beginDirectUserChatScroll}
            onTouchEnd={props.endDirectUserChatScroll}
            onTouchCancel={props.endDirectUserChatScroll}
            onPointerDown={props.beginDirectUserChatScroll}
            onPointerUp={props.endDirectUserChatScroll}
            onPointerCancel={onScrollPointerCancel}
            onLostPointerCapture={onScrollLostPointerCapture}
            onKeyDown={props.markUserChatScroll}
            className={cn(
              "chat-scroll-area min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain",
              isCenteredEmpty && "sm:flex-none sm:overflow-visible",
            )}
            data-font-size={props.composerPrefs.fontSize}
          >
            <AppChatTimeline
              {...props}
              onOpenTopUp={onOpenTopUp}
              isCenteredEmpty={isCenteredEmpty}
              onPrefillStarter={onPrefillStarter}
              assistantUnreadCompletedCount={assistantInflight.unreadCompletedCount}
            />
          </div>
          <AppChatComposerSection
            {...props}
            onOpenTopUp={onOpenTopUp}
            assistantInflight={assistantInflight}
            assistantPendingDecisions={assistantPendingDecisions}
            onOpenBrowserTakeover={handleOpenBrowserTakeover}
          />
          {isCenteredEmpty && !props.assistant.enabled && (
            <div className="hidden shrink-0 sm:block">
              <LazyBoundary fallback={<div className="h-9 pt-1" />}>
                <NewSessionStartersLazy
                  layout="desktop"
                  agent={props.agent}
                  onPrefill={onPrefillStarter}
                  onOpenGoal={onOpenGoal}
                  className="pt-1"
                />
              </LazyBoundary>
            </div>
          )}
          <div
            aria-hidden="true"
            className={
              isCenteredEmpty
                ? "hidden sm:block sm:min-h-8 sm:flex-[1.05] lg:flex-[1.35] [@media(max-height:740px)]:sm:min-h-4 [@media(max-height:740px)]:sm:flex-[0.95] [@media(max-height:740px)]:lg:flex-[1.1]"
                : "hidden"
            }
          />
        </div>
        {!props.assistant.enabled && !demo && (
          <div ref={appPreviewHostRef} className="contents">
            <AppModePreviewRail
              paneShown={props.paneShown}
              onDraft={props.gated ? undefined : onAppModeDraft}
              onQuickSend={props.gated ? undefined : onAppQuickSend}
              onSendToAiFix={props.gated ? undefined : onAppSendToAiFix}
            />
          </div>
        )}
      </div>
      {props.assistant.enabled && !demo && activeArtifact && (
        <AssistantArtifactModal
          artifact={activeArtifact}
          auth={auth}
          onClose={onCloseArtifact}
          onContinueWithArtifact={onContinueArtifact}
        />
      )}
      {props.assistant.enabled && !demo && activeBrowserTakeover && (
        <AssistantBrowserTakeoverModal
          target={activeBrowserTakeover}
          auth={auth}
          defaultAgentId={props.agent.id}
          running={props.sending}
          onClose={onCloseBrowserTakeover}
          onHandBackToComposer={onContinueArtifact}
          onHandbackComplete={onHandbackCompleteBrowserTakeover}
          onDismiss={onDismissBrowserTakeover}
          onStopTurn={props.stopTurn}
        />
      )}
    </>
  );
});
