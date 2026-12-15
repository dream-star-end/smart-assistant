import { AlertCircle } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { UltraPickerContext } from "../../lib/codexUltraTurn";
import { UltraAvailabilityContext, useUltraConsent } from "../../lib/useUltraConsent";
import { apiErrorMessage } from "../../lib/api";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { Composer } from "../Composer";
import { ExecutionEnvSwitch, ExecutionMenuContext } from "../ExecutionEnvSwitch";
import { ModelSelector } from "../ModelSelector";
import type { ActivePluginSummary } from "../../hooks/useActivePluginsList";
import type { AssistantInflightState } from "../../hooks/useAssistantInflight";
import type { AssistantPendingDecisionsState } from "../../hooks/useAssistantPendingDecisions";
import { useDesktopExecutionEnv } from "../../hooks/useDesktopExecutionEnv";
import { useModelSwitchQuoting } from "../../hooks/sessionModelSwitchHelpers";
import type { ExecutionEnv } from "../../lib/modelExecutionEnv";
import { Button, useToast } from "../ui";
import { createRetryableLazy } from "../ui/retryableLazy";
const ActivePluginsBridge = createRetryableLazy(() => import("./ActivePluginsBridge"));
import type { AssistantBrowserTakeoverTarget } from "./AssistantBrowserTakeoverModal";
import { AssistantConfirmationBanner } from "./AssistantConfirmationBanner";
import { ConnectionStatusBanner } from "./ConnectionStatusBanner";
import { QueuedSendListLazy } from "./lazyTimelineCards";
import { buildAppChatTrayItems, resolveAdvisorModelLabel } from "./composerTrayProviders";
import type { AppChatViewportProps } from "./AppChatViewport";
import { type BannerKind, collapsedBannersLabel, resolveBanners } from "../../lib/bannerStack";
import {
  canSteerQueuedMessageToSwarm,
  isDefiniteSteerRejectionError,
} from "../../lib/chat/socket/pureHelpers";
import { accountDraftKey, NEW_COMPOSER_DRAFT_KEY } from "../../lib/composerDraft";

function computeBannerKinds(props: AppChatViewportProps): BannerKind[] {
  const kinds: BannerKind[] = [];
  if (props.chatError) kinds.push("error");
  if (!props.gated && props.connBanner && props.isMdViewport) kinds.push("connection");
  if (props.assistant.enabled) return kinds;
  if (!props.demo && props.updateBannerVisible) kinds.push("update");
  if (!props.demo && !props.gated && props.activeSess?._turnCostReminderCredits) kinds.push("cost");
  return kinds;
}

function AppChatSecondaryBanners(props: {
  demo: boolean;
  gated: boolean;
  activeId: string | undefined;
  authRef: AppChatViewportProps["authRef"];
  swarmRunning: boolean;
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
                        ? `已转投讨论板（#${res.seq}），待成员下次读板可见`
                        : `已投递至当前蜂群（#${res.seq}）`,
                      "success",
                    );
                  } catch (err) {
                    const restored = claim.release({
                      definitelyNotDelivered: isDefiniteSteerRejectionError(err),
                    });
                    const base = err instanceof Error && err.message ? err.message : "投递至蜂群失败";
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
    onSwitchToCloud?: () => void;
    switchingToCloud?: boolean;
  },
) {
  const { views, demo, gated, chatError, connBanner, bannersExpanded, setBannersExpanded, user } = props;
  const activeBannerKinds = computeBannerKinds(props);
  const bannerCanCollapse = activeBannerKinds.length > 2;
  const bannerStack = resolveBanners(activeBannerKinds, bannersExpanded && bannerCanCollapse);
  const showBanner = (kind: BannerKind) => bannerStack.visible.includes(kind);
  const creditsDepleted =
    !demo && !gated && user?.credits != null && Number.isFinite(Number(user.credits)) && Number(user.credits) <= 0;
  const costReminder = props.activeSess?._turnCostReminderCredits;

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
            auth={demo ? null : props.auth}
            canRetryConnect={props.canRetryConnect}
            onRetryConnect={() => props.chat.retryConnectNow()}
            onSwitchToCloud={props.onSwitchToCloud}
            switchingToCloud={props.switchingToCloud}
          />
        </div>
      )}
      {showBanner("update") && <views.UpdateBanner />}
      {showBanner("cost") && costReminder && (
        <div className="mx-auto mb-2 max-w-3xl px-4">
          <views.TurnCostReminder credits={costReminder} />
        </div>
      )}
      <AppChatSecondaryBanners
        demo={demo}
        gated={gated}
        activeId={props.activeId}
        authRef={props.authRef}
        swarmRunning={props.swarmRunning}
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
      <div id="pending-approval-bar-slot" className="mx-auto mb-2 max-w-3xl px-4 empty:mb-0 empty:hidden" />
    </>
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
  return (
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
  );
}

function buildMobileConnBanner(
  props: AppChatViewportProps,
  cloudFallback?: { onSwitchToCloud?: () => void; switchingToCloud?: boolean },
): ReactNode {
  if (props.gated || !props.connBanner || props.isMdViewport) return undefined;
  return (
    <div className="mb-2">
      <ConnectionStatusBanner
        banner={props.connBanner}
        auth={props.demo ? null : props.auth}
        canRetryConnect={props.canRetryConnect}
        onRetryConnect={() => props.chat.retryConnectNow()}
        onSwitchToCloud={cloudFallback?.onSwitchToCloud}
        switchingToCloud={cloudFallback?.switchingToCloud}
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
    onSetGoal: demo || props.assistant.enabled ? undefined : props.setSessionGoal,
    onGoalAction: demo || props.assistant.enabled ? undefined : props.transitionSessionGoal,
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
  const fallbackEnv = useDesktopExecutionEnv(demo || chat.execution ? null : props.auth);
  const desktopExecEnv = chat.execution ?? fallbackEnv;
  const effectiveExecutionEnv: ExecutionEnv = demo ? "cloud" : desktopExecEnv.executionEnv;
  const switchingToCloud = desktopExecEnv.switching;
  const handleSwitchExecutionEnv = useCallback(
    async (next: ExecutionEnv, opts?: { offlineBanner?: boolean }) => {
      if (demo || !props.auth || desktopExecEnv.switching) return;
      try {
        const switched = await desktopExecEnv.switchExecutionEnv(next);
        if (!switched) return;
        if (switched.mode === desktopExecEnv.executionEnv) props.chat.retryConnectNow();
        if (next === "cloud") {
          toast(
            opts?.offlineBanner
              ? "已切回云端容器，正在重连，稍候即可继续对话"
              : "已切回云端容器，全部模型已解锁",
            "success",
          );
        }
      } catch (err) {
        toast(apiErrorMessage(err, "切换执行环境失败，请稍后重试"), "error");
      }
    },
    [demo, props.auth, desktopExecEnv, props.chat, toast],
  );
  const onSwitchToCloud =
    !demo && props.auth
      ? () => void handleSwitchExecutionEnv("cloud", { offlineBanner: true })
      : undefined;
  const onSwitchExecutionEnv =
    !demo && props.auth
      ? (next: ExecutionEnv) => void handleSwitchExecutionEnv(next)
      : undefined;
  const activeModel = demo ? null : (props.models.find((m) => m.id === props.modelId) ?? null);
  const ultra = useUltraConsent({
    pickerOpen: props.modelPickerOpen, session: activeId ?? "", auth: props.auth, agentId: props.agent.id,
    model: props.modelId ?? "", engine: activeModel?.engine ?? "", mode: props.collabMode,
    effort: props.effortActive, standardSpeed: !props.serviceTier,
    enabled: !demo && !gated && !assistantMode && !!activeSess && chat.status.cls === "connected" &&
      effectiveExecutionEnv === "cloud" && !desktopExecEnv.switching && !props.modelSwitchPreparing,
  });

  return (
    <div className="shrink-0 composer-safe-b">
      {!assistantMode && !demo && !gated && (
        <LazyBoundary fallback={null}>
          <ActivePluginsBridge enabled={!demo && !gated} auth={props.auth} onChange={setActivePlugins} />
        </LazyBoundary>
      )}
      {!assistantMode && <AppChatPinnedHud {...props} />}
      <AppChatBannerStack
        {...props}
        onSwitchToCloud={onSwitchToCloud}
        switchingToCloud={switchingToCloud}
      />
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
          resolvePendingDecision={props.assistantPendingDecisions?.resolvePendingDecision}
          onOpenBrowserTakeover={props.onOpenBrowserTakeover}
        />
      )}
      <ExecutionMenuContext.Provider value={!assistantMode && !demo && chat.execution ? {
        route: chat.execution,
        disabled: gated || !props.assistant.ready || props.sending,
        manage: () => props.openSettings("devices"),
      } : null}>
      {!assistantMode && !demo && chat.execution && chat.matchesExecution?.(chat.execution.sessionId) === false && (
        <div role="status" className="mx-auto mb-1 max-w-3xl px-4 text-caption text-muted">
          此会话的运行环境已在其他窗口更改，当前任务结束后才能切换。
        </div>
      )}
      {!assistantMode && !demo && chat.execution?.awaitingConfirmation && (
        <div role="status" className="mx-auto mb-1 max-w-3xl px-4 text-caption text-warning-fg">
          本机连接尚未确认，消息不会转到云端。请检查连接或手动切换环境。
        </div>
      )}
      {(ultra.notice || ultra.picker?.active) && (
        <div role={ultra.notice ? "alert" : "status"} className="flex items-center gap-2 px-2 text-caption text-muted">
          <span>{ultra.notice || "Ultra · 仅本次发送"}</span>
          <Button type="button" size="sm" variant="ghost" onClick={ultra.reset}>退出 Ultra</Button>
        </div>
      )}
      <UltraAvailabilityContext.Provider value={ultra.availability}>
      <UltraPickerContext.Provider value={ultra.picker}>
      <Composer
        assistantMode={assistantMode}
        auth={demo ? null : props.auth}
        activePlugins={activePlugins}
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
        onSend={(...args: Parameters<typeof props.guardAndSend>) => ultra.send(
          args[0], !args[1]?.length && !args[2] && !args[3] && !args[4], () => props.guardAndSend(...args),
        )}
        busy={props.sending}
        stopping={activeSess?._recoveryStatus?.kind === "stopping"}
        onStop={props.stopTurn}
        disabled={gated || !props.assistant.ready}
        environmentPreparing={!assistantMode && environmentPreparing}
        banner={buildMobileConnBanner(props, { onSwitchToCloud, switchingToCloud })}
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
        draftKey={accountDraftKey(
          assistantMode
            ? (props.assistant.primarySessionId ?? "assistant-primary")
            : (activeId ?? NEW_COMPOSER_DRAFT_KEY),
          props.user?.id,
        )}
        replyTo={props.composerReplyTo}
        onCancelReply={() => props.setMessageReplyTarget(null)}
        repoSelection={demo ? null : props.repo.selection}
        goal={activeSess?.goalState}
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
        executionEnvSlot={!assistantMode && !demo && chat.execution
          ? <ExecutionEnvSwitch key={chat.execution.sessionId} /> : undefined}
        modelSlot={
          assistantMode ? undefined : (
            <AppChatModelSelectorSlot
              {...props}
              executionEnv={effectiveExecutionEnv}
              onSwitchExecutionEnv={onSwitchExecutionEnv}
              switchingExecutionEnv={desktopExecEnv.switching}
            />
          )
        }
      />
      </UltraPickerContext.Provider>
      </UltraAvailabilityContext.Provider>
      </ExecutionMenuContext.Provider>
    </div>
  );
}
