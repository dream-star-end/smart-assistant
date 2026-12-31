import { userFacingError } from "../../lib/userErrorView";
import { canRunPersistent } from "../../lib/persistentTurn";
import { AlertCircle } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { Composer } from "../Composer";
import { ExecutionMenuContext, ExecutionStatusBar } from "../ExecutionEnvSwitch";
import { ModelSelector } from "../ModelSelector";
import type { ActivePluginSummary } from "../../hooks/useActivePluginsList";
import type { AssistantInflightState } from "../../hooks/useAssistantInflight";
import type { AssistantPendingDecisionsState } from "../../hooks/useAssistantPendingDecisions";
import { useModelSwitchQuoting } from "../../hooks/sessionModelSwitchHelpers";
import { type ExecutionEnv, isModelIdRemotePool, isRemotePoolModel } from "../../lib/modelExecutionEnv";
import { desktopDeviceName, queueExecutionHandoff } from "../../lib/sessionExecution";
import { Button, Spinner, useToast } from "../ui";
import { createRetryableLazy } from "../ui/retryableLazy";
const ActivePluginsBridge = createRetryableLazy(() => import("./ActivePluginsBridge"));
import type { AssistantBrowserTakeoverTarget } from "./AssistantBrowserTakeoverModal";
import { AssistantConfirmationBanner } from "./AssistantConfirmationBanner";
import { ConnectionStatusBanner, isDesktopOfflineBanner } from "./ConnectionStatusBanner";
import { QueuedSendListLazy } from "./lazyTimelineCards";
import { buildAppChatTrayItems, resolveAdvisorModelLabel } from "./composerTrayProviders";
import type { AppChatViewportProps } from "./AppChatViewport";
import {
  type BannerKind,
  MAX_VISIBLE_BANNERS,
  collapsedBannersLabel,
  resolveBanners,
} from "../../lib/bannerStack";
import {
  canSteerQueuedMessageToSwarm,
  isDefiniteSteerRejectionError,
} from "../../lib/chat/socket/pureHelpers";
import { accountDraftKey, NEW_COMPOSER_DRAFT_KEY } from "../../lib/composerDraft";
import { migrateSessionBuildMode, resolveSessionBuildMode } from "../../lib/sessionBuildMode";

function computeBannerKinds(props: AppChatViewportProps): BannerKind[] {
  const kinds: BannerKind[] = [];
  if (props.chatError) kinds.push("error");
  if (!props.gated && props.connBanner && props.isMdViewport) kinds.push("connection");
  if (props.assistant.enabled) return kinds;
  if (!props.demo && props.updateBannerVisible) kinds.push("update");
  return kinds;
}

function AppChatSecondaryBanners(props: {
  demo: boolean;
  gated: boolean;
  activeId: string | undefined;
  authRef: AppChatViewportProps["authRef"];
  swarmRunning: boolean;
  queuePaused: boolean;
  creditsDepleted: boolean;
  bannersExpanded: boolean;
  bannerCanCollapse: boolean;
  hiddenCount: number;
  totalCount: number;
  setBannersExpanded: React.Dispatch<React.SetStateAction<boolean>>;
  onOpenTopUp: () => void;
  queuedOutgoing: AppChatViewportProps["queuedOutgoing"];
  cardCallbacks: AppChatViewportProps["cardCallbacks"];
  chat: AppChatViewportProps["chat"];
}) {
  const toast = useToast();
  const showCollapseToggle = props.hiddenCount > 0 || (props.bannersExpanded && props.bannerCanCollapse);
  return (
    <>
      {showCollapseToggle && (
        <div className="mx-auto mb-2 max-w-3xl px-4">
          <div
            data-testid={props.bannersExpanded ? "banner-stack-expanded" : "banner-stack-collapsed"}
            className="oc-status-banner oc-status-banner-neutral flex items-center justify-between gap-3 rounded-2xl px-3.5 py-1.5 text-meta text-muted animate-in"
          >
            <span>{props.bannersExpanded ? `已展开全部 ${props.totalCount} 条提示` : collapsedBannersLabel(props.hiddenCount)}</span>
            <Button
              size="sm"
              shape="pill"
              variant="ghost"
              className="-my-1 -mr-1 shrink-0 px-3 text-meta text-fg"
              aria-expanded={props.bannersExpanded}
              onClick={() => props.setBannersExpanded((v) => !v)}
            >
              {props.bannersExpanded ? "收起" : "展开"}
            </Button>
          </div>
        </div>
      )}
      {props.creditsDepleted && (
        <div className="mx-auto mb-2 max-w-3xl px-4">
          <div
            role="alert"
            aria-live="assertive"
            data-testid="credits-depleted-banner"
            className="oc-status-banner oc-status-banner-danger flex items-center justify-between gap-3 rounded-2xl px-3.5 py-2 animate-in"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span aria-hidden="true" className="oc-icon-badge oc-icon-badge-danger size-7 rounded-full">
                <AlertCircle size={13.5} strokeWidth={1.9} />
              </span>
              <span className="min-w-0 text-body font-medium leading-snug text-fg">
                积分余额已耗尽，充值后可继续对话。
              </span>
            </div>
            <Button
              size="sm"
              shape="pill"
              variant="secondary"
              className="shrink-0 px-3.5 text-meta font-medium text-danger"
              onClick={props.onOpenTopUp}
            >
              去充值
            </Button>
          </div>
        </div>
      )}
      {!props.demo && !props.gated && props.queuedOutgoing.length > 0 && (
        <QueuedSendListLazy
          messages={props.queuedOutgoing}
          paused={props.queuePaused}
          swarmActive={props.swarmRunning}
          onEdit={(message) => props.cardCallbacks.onEditQueued?.(message)}
          onDelete={(message) => props.cardCallbacks.onDeleteQueued?.(message)}
          onSendNow={(message) => props.cardCallbacks.onSendQueuedNow?.(message)}
          onSteerToSwarm={
            props.activeId
              ? async (message) => {
                  const sid = props.activeId;
                  if (!sid || !canSteerQueuedMessageToSwarm(message)) return;
                  const claim = props.chat.claimQueuedSteer(sid, message.id);
                  if (!claim) {
                    toast("该排队消息已进入发送流程或状态已变更，未重复转投", "info");
                    return;
                  }
                  if (!(await claim.ensureDurable())) {
                    toast("本地队列状态保存失败，未发起转投（原消息已保留）", "error");
                    return;
                  }
                  try {
                    const { sendSwarmSteer } = await import("../../lib/api/wave4Api");
                    const res = await sendSwarmSteer(props.authRef.current, sid, {
                      target: "coordinator",
                      message: claim.text,
                      idempotencyKey: claim.idempotencyKey,
                    });
                    claim.commit();
                    toast(
                      res.wakeDelivery === "board_only_unwoken"
                        ? "已发给协作团队，成员稍后将看到补充要求"
                        : "已发给协作团队",
                      "success",
                    );
                  } catch (err) {
                    const restored = claim.release({
                      definitelyNotDelivered: isDefiniteSteerRejectionError(err),
                    });
                    const base = userFacingError(err, restored ? "未能发给协作团队" : "暂时无法确认协作团队是否收到消息");
                    toast(restored ? `${base}（已保留在待发送队列）` : base, "error");
                  }
                }
              : undefined
          }
        />
      )}
    </>
  );
}

function AppChatBannerStack(
  props: AppChatViewportProps & {
    onOpenTopUp: () => void;
  },
) {
  const { views, demo, gated, chatError, connBanner, bannersExpanded, setBannersExpanded, user } = props;
  const activeBannerKinds = computeBannerKinds(props);
  const bannerCanCollapse = activeBannerKinds.length > MAX_VISIBLE_BANNERS;
  const bannerStack = resolveBanners(activeBannerKinds, bannersExpanded && bannerCanCollapse);
  const showBanner = (kind: BannerKind) => bannerStack.visible.includes(kind);
  const creditsDepleted =
    !demo && !gated && user?.credits != null && Number.isFinite(Number(user.credits)) && Number(user.credits) <= 0;

  return (
    <>
      {showBanner("error") && chatError && (
        <views.ErrorBanner
          error={chatError}
          onRetry={() => {
            if (!props.activeId) return;
            const t = chatError.retryText;
            props.setChatError(null);
            if (t.trim()) props.retryErrorSend(t);
          }}
          onDismiss={() => props.setChatError(null)}
          onSwitchModel={demo || props.assistant.enabled ? undefined : () => props.setModelPickerOpen(true)}
        />
      )}
      {showBanner("connection") && connBanner && (
        <div className="mx-auto mb-2 max-w-3xl px-4">
          <ConnectionStatusBanner
            banner={connBanner}
            canRetryConnect={props.canRetryConnect}
            onRetryConnect={() => props.chat.retryConnectNow()}
          />
        </div>
      )}
      {showBanner("update") && <views.UpdateBanner />}
      <AppChatSecondaryBanners
        demo={demo}
        gated={gated}
        activeId={props.activeId}
        authRef={props.authRef}
        swarmRunning={props.swarmRunning}
        queuePaused={props.activeSess?._dispatchPaused === true}
        creditsDepleted={creditsDepleted}
        bannersExpanded={bannersExpanded}
        bannerCanCollapse={bannerCanCollapse}
        hiddenCount={bannerStack.hidden.length}
        totalCount={activeBannerKinds.length}
        setBannersExpanded={setBannersExpanded}
        onOpenTopUp={props.onOpenTopUp}
        queuedOutgoing={props.queuedOutgoing}
        cardCallbacks={props.cardCallbacks}
        chat={props.chat}
      />
    </>
  );
}

function AppChatPinnedHud(props: AppChatViewportProps) {
  const { views, demo, gated, activeId, activeSess, chat, wsSending, inflightDelegates, bgTasks, swarmUi } = props;
  if (demo || gated) return null;
  const showHud =
    wsSending ||
    inflightDelegates.items.length > 0 ||
    bgTasks.hasAny ||
    Boolean(swarmUi.latestSwarm) ||
    props.hasToolTimelineMessage;
  return (
    <>
      {showHud && (
        <views.PinnedHudStack
          key={activeId ?? "none"}
          timelineMessages={props.timelineMessages}
          chatVersion={chat.version}
          wsSending={wsSending}
          tokenUsage={activeSess?._liveTurnUsage?.usage}
          delegateItems={inflightDelegates.items}
          onDismissDelegate={inflightDelegates.dismiss}
          onCancelDelegate={inflightDelegates.cancel}
          onStopTurn={wsSending ? props.stopTurn : undefined}
          latestSwarm={swarmUi.latestSwarm}
          latestSwarmCardId={swarmUi.latestCard?.messageId}
          latestSwarmBlockId={swarmUi.latestCard?.blockId}
          latestSwarmKey={swarmUi.latestSwarmKey}
          chatScrollParent={props.chatScrollParent}
          onOpenSwarmBoard={swarmUi.openBoard}
          museJobs={bgTasks.museJobs}
          mediaJobs={bgTasks.mediaJobs}
          bgCommands={bgTasks.bgCommands}
          sessionCrons={bgTasks.sessionCrons}
          onCancelMuseJob={bgTasks.cancelMuseJob}
          onDismissMuseJob={bgTasks.dismissMuseJob}
          onCancelMediaJob={bgTasks.cancelMediaJob}
          onCancelBgCommand={bgTasks.cancelBgCommand}
          onToggleSessionCron={bgTasks.toggleSessionCron}
          onDeleteSessionCron={bgTasks.deleteSessionCron}
        />
      )}
      <div id="pending-approval-bar-slot" data-session-id={activeId} className="mx-auto mb-2 max-w-3xl px-4 empty:mb-0 empty:hidden" />
    </>
  );
}

function ComposerCloudOnlyHint() {
  const [expanded, setExpanded] = useState(false);
  return (
    <output
      data-testid="composer-model-cloud-only"
      className="relative inline-flex shrink-0 items-center"
    >
      <button
        type="button"
        title="该模型仅在云端可用"
        aria-expanded={expanded}
        aria-label="该模型仅在云端可用"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex min-h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-warning-soft/70 px-2 py-0.5 text-caption font-medium text-warning transition-colors hover:bg-warning-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 sm:min-h-0 sm:bg-transparent sm:px-0 sm:py-0 sm:font-normal sm:hover:bg-transparent"
      >
        <AlertCircle size={13} aria-hidden className="shrink-0" />
        <span className="sm:hidden">{expanded ? "该模型仅在云端可用" : "仅云端可用"}</span>
        <span className="hidden sm:inline">该模型仅在云端可用</span>
      </button>
    </output>
  );
}

function AppChatModelSelectorSlot(
  props: AppChatViewportProps & {
    modelSwitchQuoting?: boolean;
    executionEnv?: ExecutionEnv;
    onSwitchExecutionEnv?: (next: ExecutionEnv) => void;
    switchingExecutionEnv?: boolean;
  },
) {
  const { demo } = props;
  const storeQuoting = useModelSwitchQuoting(props.activeId);
  const quoting = !demo && (props.modelSwitchQuoting ?? storeQuoting);
  // Tell the user as soon as the computer cannot run the selected model,
  // not when Send is pressed.
  const cloudOnly = !demo && props.executionEnv === "desktop" && Boolean(props.modelId) &&
    props.models.length > 0 && !isModelIdRemotePool(props.modelId, props.models);
  return (
    <>
    {cloudOnly && <ComposerCloudOnlyHint />}
    <ModelSelector
      placement="composer"
      executionEnv={demo ? "cloud" : (props.executionEnv ?? "cloud")}
      onSwitchExecutionEnv={demo ? undefined : props.onSwitchExecutionEnv}
      switchingExecutionEnv={props.switchingExecutionEnv}
      models={props.models}
      lockedModels={props.lockedModels}
      selectedId={props.modelId}
      onSelect={props.selectModel}
      onLockedSelect={demo ? undefined : props.handleLockedSelect}
      loading={(props.modelsLoading && props.models.length === 0) || props.modelSwitchPreparing || quoting}
      onCancelSwitch={props.modelSwitchPreparing ? props.cancelModelSwitch : undefined}
      effortSupported={props.effortSupported}
      effortActive={props.effortActive}
      onSelectEffort={demo ? undefined : props.setSessionEffort}
      contextTier={props.contextTier}
      onSelectContextTier={demo ? undefined : props.setContextTier}
      serviceTier={props.serviceTier}
      onSelectServiceTier={demo ? undefined : props.setServiceTier}
      collabMode={demo ? "solo" : props.collabMode}
      onSelectCollabMode={demo ? undefined : props.setCollabMode}
      advisorModels={props.collabUi.advisorModels}
      advisorModel={props.collabUi.advisorModel}
      advisorUnavailableReason={props.collabUi.advisorUnavailableReason}
      advisorConsultParents={props.collabUi.advisorConsultParents}
      advisorConsultParentReason={props.collabUi.advisorConsultParentReason}
      advisorConsultAllowed={props.collabUi.advisorConsultAllowed}
      parentEngine={
        props.models.find((row) => row.id === props.modelId)?.engine ?? props.collabUi.parentEngine
      }
      onSelectAdvisorModel={
        demo
          ? undefined
          : (id) => {
              void props.persistCollab("advisor", {
                advisorModel: id,
                asDefault: props.collabAsDefault,
              });
            }
      }
      collabAsDefault={props.collabAsDefault}
      onCollabAsDefaultChange={demo ? undefined : props.setCollabAsDefault}
      collabSaveError={props.collabSaveError}
      swarmSupported={props.swarmSupported}
      swarmMode={props.swarmMode}
      swarmRunning={props.swarmRunning}
      onSelectSwarmMode={demo ? undefined : props.setSwarmMode}
      open={props.modelPickerOpen}
      onOpenChange={props.setModelPickerOpen}
    />
    </>
  );
}

function buildMobileConnBanner(props: AppChatViewportProps): ReactNode {
  if (props.gated || !props.connBanner || props.isMdViewport) return undefined;
  return (
    <div className="mb-2">
      <ConnectionStatusBanner
        banner={props.connBanner}
        canRetryConnect={props.canRetryConnect}
        onRetryConnect={() => props.chat.retryConnectNow()}
      />
    </div>
  );
}

function buildComposerHandlers(props: AppChatViewportProps) {
  const { demo, gated, activeId } = props;
  const hasRealSession = !demo && !gated && !props.assistant.enabled && Boolean(activeId);
  return {
    onUpload: demo ? undefined : props.uploadMedia,
    getVoiceToken: demo ? undefined : () => props.authRef.current.snapshot().token,
    onOpenRepo: demo || props.assistant.enabled ? undefined : props.openRepo,
    onSetGoal: props.sessionGoalsEnabled && !props.assistant.enabled ? props.setSessionGoal : undefined,
    onGoalAction: props.sessionGoalsEnabled && !props.assistant.enabled ? props.transitionSessionGoal : undefined,
    onQuickAskCommand: gated || props.assistant.enabled
      ? undefined
      : (q: string) =>
          props.setQuickAsk((s) => ({
            ...s,
            open: true,
            mounted: true,
            seed: { text: q, nonce: ++props.quickAskSeedRef.current },
          })),
    onCompactCommand: hasRealSession ? (ins?: string) => void props.handleCompactSession(ins) : undefined,
    onOpenContextHealth: hasRealSession ? () => props.setContextHealthOpen(true) : undefined,
    onStartNewSession: demo || props.assistant.enabled ? undefined : props.handleNew,
  };
}

export function AppChatComposerSection(
  props: AppChatViewportProps & {
    onOpenTopUp: () => void;
    assistantInflight?: AssistantInflightState;
    assistantPendingDecisions?: AssistantPendingDecisionsState;
    onOpenBrowserTakeover?: (target: AssistantBrowserTakeoverTarget) => void;
  },
) {
  const { demo, gated, activeId, activeSess, chat, setSwarmMode, setCollabMode } = props;
  const { latestSwarm, latestCard, openBoard } = props.swarmUi;
  const [activePlugins, setActivePlugins] = useState<ActivePluginSummary[]>([]);
  const assistantMode = props.assistant.enabled;
  // Only the account-scoped text field can open during an initial runtime check.
  // Uploads, commands, dispatch, subscription and permission gates stay in force.
  const checking = gated && !demo && !assistantMode && props.assistant.ready && Boolean(activeId && props.user?.id) &&
    (props.gatePhase.kind === "idle" || props.gatePhase.kind === "checking");
  const syncing = (props.coldHistory && props.historySurface !== "error") ||
    (checking && props.historyLoading);
  const handlers = buildComposerHandlers(props);
  const environmentPreparing = !demo && chat.provisioning;
  const recentSessions = useMemo(
    () =>
      props.sessions
        .filter((s) => !s.archived)
        .slice(0, 8)
        .map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt })),
    [props.sessions],
  );
  const contextCompactBusy = Boolean(activeSess?._compactingManual || activeSess?._turnStatus === "compacting");
  const advisorModelLabel = resolveAdvisorModelLabel(props.collabUi.advisorModel, props.collabUi.advisorModels);
  const latestSwarmCardId = latestCard?.messageId;
  const latestSwarmBlockId = latestCard?.blockId;
  const trayItems = useMemo(
    () =>
      buildAppChatTrayItems({
        demo,
        sending: props.sending,
        swarmSupported: props.swarmSupported,
        swarmMode: props.swarmMode,
        latestSwarm,
        onOpenSwarmBoard: latestSwarm
          ? () =>
              openBoard({
                snapshot: latestSwarm,
                cardId: latestSwarmCardId,
                blockId: latestSwarmBlockId,
              })
          : undefined,
        onExitSwarmMode: () => setSwarmMode(false, { persistDefault: false }),
        collabMode: props.collabMode,
        advisorModelLabel,
        onExitCollabMode: () => setCollabMode("solo"),
        contextCompactBusy,
        onOpenContextHealth: handlers.onOpenContextHealth,
      }),
    [
      demo,
      props.sending,
      props.swarmSupported,
      props.swarmMode,
      latestSwarm,
      latestSwarmCardId,
      latestSwarmBlockId,
      openBoard,
      setSwarmMode,
      props.collabMode,
      advisorModelLabel,
      setCollabMode,
      contextCompactBusy,
      handlers.onOpenContextHealth,
    ],
  );

  // OCV5-1040: 非默认全能助手或召唤了专家团时在输入卡左上方呈现圆润专家药丸（参考图 6）。
  const activeExpertPill = useMemo(() => {
    if (props.activeExpertTeam) {
      return {
        slug: props.activeExpertTeam.id,
        name: props.activeExpertTeam.name,
        avatarUrl: props.activeExpertTeam.avatarUrl,
        avatarEmoji: null,
        isTeam: true,
      };
    }
    if (props.agent.id !== "main") {
      return {
        slug: props.agent.id,
        name: props.agent.name,
        avatarUrl: props.agent.avatarUrl ?? null,
        avatarEmoji: props.agent.avatarEmoji ?? null,
        isTeam: false,
      };
    }
    return null;
  }, [props.activeExpertTeam, props.agent]);

  const toast = useToast();
  const execution = !assistantMode && !demo ? chat.execution : undefined;
  const effectiveExecutionEnv: ExecutionEnv = execution?.executionEnv ?? "cloud";
  const userId = props.user?.id;
  const authEpoch = props.auth?.snapshot().epoch;
  const buildModeOwner = accountDraftKey(
    activeId ?? props.draftSessionId ?? NEW_COMPOSER_DRAFT_KEY,
    userId,
  );
  const prevBuildOwnerRef = useRef<{
    activeId: string | undefined;
    userId: string | undefined;
    agentId: string;
    owner: string;
  } | null>(null);
  useLayoutEffect(() => {
    const prev = prevBuildOwnerRef.current;
    if (
      prev &&
      !activeId &&
      !prev.activeId &&
      prev.userId === userId &&
      prev.agentId !== props.agent.id &&
      prev.owner !== buildModeOwner
    ) {
      migrateSessionBuildMode(prev.owner, buildModeOwner);
    }
    prevBuildOwnerRef.current = {
      activeId,
      userId,
      agentId: props.agent.id,
      owner: buildModeOwner,
    };
  }, [activeId, userId, props.agent.id, buildModeOwner]);
  const { handleNew, setComposerPrefill, sessions } = props;
  // An existing conversation keeps its environment. Continue in a new one,
  // started in the requested place, with a link back to the original.
  const handoff = useCallback((deviceId: string | null) => {
    if (!userId || !execution) return;
    const from = execution.sessionId;
    const title = sessions.find((s) => s.id === from)?.title?.trim() || "上一个对话";
    const inheritedMode = resolveSessionBuildMode(
      accountDraftKey(from, userId),
      props.wsMessages,
    );
    queueExecutionHandoff(userId, deviceId);
    handleNew();
    setComposerPrefill({
      text: `接着「${title}」继续：\n`,
      nonce: Date.now(),
      mode: "append",
      ...(from ? { mountedTasks: [{ id: from, title }] } : {}),
      ...(inheritedMode === "app"
        ? { appMode: true }
        : inheritedMode === "website"
          ? { websiteMode: true }
          : {}),
    });
    toast(deviceId ? "已在本机新建对话，原对话已保留" : "已在云端新建对话，原对话已保留", "success");
  }, [userId, execution, sessions, props.wsMessages, handleNew, setComposerPrefill, toast]);
  const onSwitchExecutionEnv = execution
    ? (next: ExecutionEnv) => {
        if (!execution.draft) {
          if (next === "cloud") handoff(null);
          return;
        }
        void execution.switchExecutionEnv(next).then((switched) => {
          if (switched && next === "cloud") toast("已改用云端，全部模型可用", "success");
        }).catch(() => toast("无法保存运行位置，未切换。", "error"));
      }
    : undefined;
  // One authoritative notice for a computer that cannot take this conversation:
  // the bridge's "桌面端未在线" connection banner folds into it.
  const desktopOffline = Boolean(execution?.deviceId && isDesktopOfflineBanner(props.connBanner));
  const offlineDevice = execution?.devices.find((d) => d.id === execution.deviceId);
  const executionMessage = execution?.localMessage ?? (!desktopOffline ? undefined
    : execution?.deviceId === execution?.nativeLocal?.device_id || !offlineDevice
      ? "本机暂未连接，消息不会自动发往云端。"
      : `「${desktopDeviceName(offlineDevice)}」当前离线，消息不会自动发往云端。`);
  const bannerProps = desktopOffline ? { ...props, connBanner: null } : props;
  const activeModel = demo ? null : (props.models.find((m) => m.id === props.modelId) ?? null);

  return (
    <div className="shrink-0 composer-safe-b">
      {!assistantMode && !demo && !gated && (
        <LazyBoundary fallback={null}>
          <ActivePluginsBridge enabled={!demo && !gated} auth={props.auth} onChange={setActivePlugins} />
        </LazyBoundary>
      )}
      {!assistantMode && <AppChatPinnedHud {...props} />}
      <AppChatBannerStack {...bannerProps} />
      {assistantMode && props.assistant.failed && (
        <div className="mx-auto flex max-w-3xl items-center justify-center gap-2 px-4 text-meta text-muted">
          <output>暂时连不上助理</output>
          <button type="button" data-product-control className="min-h-11 rounded-lg px-2 text-accent hover:bg-hover" onClick={props.assistant.retry}>重试</button>
        </div>
      )}
      {assistantMode && props.assistantInflight && (
        <AssistantConfirmationBanner
          items={props.assistantInflight.items}
          resolveConfirmation={props.assistantInflight.resolveConfirmation}
          pendingDecisions={props.assistantPendingDecisions?.items}
          retrySync={props.assistantPendingDecisions?.retrySync}
          decisionQueueAvailable={Boolean(!demo && props.assistantEnabled && props.auth)}
          resolvePendingDecision={props.assistantPendingDecisions?.resolvePendingDecision}
          onOpenBrowserTakeover={props.onOpenBrowserTakeover}
        />
      )}
      <ExecutionMenuContext.Provider value={execution ? {
        route: execution,
        disabled: gated || !props.assistant.ready || props.sending,
        manage: () => props.openSettings("devices"),
        handoff,
      } : null}>
      {execution && chat.matchesExecution?.(execution.sessionId) === false && (
        <output className="mx-auto block mb-1 max-w-3xl px-4 text-caption text-muted">
          此对话的运行位置已在其他窗口更改，当前任务结束后生效。
        </output>
      )}
      {execution && executionMessage && (
        <div className="mx-auto mb-2 max-w-3xl px-4">
          <ExecutionStatusBar
            message={executionMessage}
            onRetry={() => {
              void execution.refresh({ silent: true });
              props.chat.retryConnectNow();
            }}
          />
        </div>
      )}
      {syncing && (
        <output
          data-testid="history-sync-status"
          className="mx-auto mb-2 flex max-w-3xl items-center gap-1.5 px-4 text-meta text-muted sm:px-5"
          aria-live="polite"
        >
          <Spinner size={14} className="motion-reduce:animate-none" />
          正在同步历史消息
        </output>
      )}
      <Composer
        computerInput={execution && userId && props.auth && props.agent.id === "main" &&
          !props.activeExpertTeam && !props.loadingHistory && !props.modelSwitchPreparing &&
          execution.sessionId === (activeId ?? props.draftSessionId) ? {
            userId, auth: props.auth, route: execution, chat,
            current: () => props.authRef.current === props.auth && props.auth?.snapshot().epoch === authEpoch,
            inProject: Boolean(props.draftProjectId), newChat: props.handleNew,
          } : null}
        assistantMode={assistantMode}
        auth={demo ? null : props.auth}
        activePlugins={activePlugins}
        studioEligible={!demo && !gated && !assistantMode && props.agent.id === "main" &&
          !props.activeExpertTeam && !props.swarmMode && props.collabMode === "solo" &&
          effectiveExecutionEnv === "cloud" && activeModel?.engine === "codex" && !isRemotePoolModel(activeModel)}
        onOpenPluginsManage={demo ? undefined : props.openPluginsManage}
        knownAgents={demo ? undefined : props.myAgents}
        currentAgentId={demo ? undefined : props.agent.id}
        activeExpertTeamId={demo ? undefined : (props.activeExpertTeam?.id ?? null)}
        onSelectExpert={demo ? undefined : props.onSelectExpert}
        onSelectExpertTeam={demo ? undefined : props.onSelectExpertTeam}
        onOpenExperts={demo ? undefined : props.openExperts}
        onOpenPluginAuth={demo ? undefined : props.onOpenPluginAuth}
        onInputFocus={demo ? undefined : props.onComposerFocus}
        onInputFirstChar={demo ? undefined : props.onComposerInputStart}
        recentSessions={recentSessions}
        activeExpert={assistantMode ? null : activeExpertPill}
        onClickExpertPill={props.openExperts}
        onClearExpert={props.onClearExpert}
        persistentAvailable={!!props.persistentEnabled && !assistantMode && !demo && !props.activeExpertTeam &&
          effectiveExecutionEnv === "cloud" && canRunPersistent(activeModel, props.collabMode, props.serviceTier)}
        onSend={props.guardAndSend}
        busy={props.sending}
        stopping={activeSess?._recoveryStatus?.kind === "stopping"}
        onStop={props.stopTurn}
        disabled={gated || !props.assistant.ready || props.awaitingOwner}
        draftOnly={checking || props.coldHistory}
        environmentPreparing={!assistantMode && environmentPreparing}
        banner={buildMobileConnBanner(bannerProps)}
        placeholder={
          assistantMode ? (props.assistant.ready || props.assistant.failed ? "告诉我需要处理的事…" : "正在连接助理…") : props.activeExpertTeam
            ? props.activeExpertTeam.collabMode === "swarm" && props.swarmSupported
              ? `向「${props.activeExpertTeam.name}」布置蜂群协作任务…`
              : `向「${props.activeExpertTeam.name}」发起圆桌讨论…`
            : props.swarmMode
              ? undefined
              : `和「${props.agent.name}」对话…`
        }
        swarmSupported={!assistantMode && props.swarmSupported}
        swarmMode={!assistantMode && props.swarmMode}
        onToggleSwarmMode={() => props.toggleSwarmMode({ persistDefault: false })}
        prefill={props.composerPrefill}
        lastUserText={props.lastUserText}
        prediction={props.inputPrediction}
        buildModeKey={buildModeOwner}
        sessionMessages={demo || assistantMode || !activeId ? undefined : props.wsMessages}
        systemActionSessionId={demo || assistantMode || gated ? undefined : activeId}
        draftKey={accountDraftKey(
          assistantMode
            ? (props.assistant.primarySessionId ?? "assistant-primary")
            : (activeId ?? NEW_COMPOSER_DRAFT_KEY),
          props.user?.id,
        )}
        replyTo={props.composerReplyTo}
        onCancelReply={() => props.setMessageReplyTarget(null)}
        repoSelection={demo ? null : props.repo.selection}
        goal={handlers.onSetGoal ? activeSess?.goalState : undefined}
        sendKey={props.composerPrefs.sendKey}
        fontSize={props.composerPrefs.fontSize}
        goalIntentRequest={props.goalIntentNonce}
        onConsumeGoalIntent={props.consumeGoalIntent}
        trayItems={assistantMode ? undefined : trayItems}
        contextPressure={demo ? null : (activeSess?._contextPressure ?? null)}
        contextCompactBusy={contextCompactBusy}
        hasActiveSession={Boolean(activeId && !demo)}
        activeModel={activeModel}
        activeModelId={demo ? null : (props.modelId ?? null)}
        onOpenModelPicker={demo || assistantMode ? undefined : () => props.setModelPickerOpen(true)}
        {...handlers}
        modelSlot={
          assistantMode ? undefined : (
            <AppChatModelSelectorSlot
              {...props}
              executionEnv={effectiveExecutionEnv}
              onSwitchExecutionEnv={onSwitchExecutionEnv}
              switchingExecutionEnv={execution?.switching}
            />
          )
        }
      />
      </ExecutionMenuContext.Provider>
    </div>
  );
}
