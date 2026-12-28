import type { LegacyCardIo } from '../lib/legacyCardIo';
import { assertResolvedIdentity, identityIsCurrent, type ResolvedIdentity } from '../lib/resolvedIdentity';
/**
 * Chat turn and card actions: stop, media signing, permission response, feedback, tool actions, retry/continue and card callbacks
 *
 * Moved verbatim out of App() (App.tsx) — FINDINGS §10, OCV5-472. App calls this hook at the
 * exact position the statements had, so React hook order and every value are unchanged.
 */
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { triggerDesktopShellAction } from "../lib/desktopClientEnv";
import { findStopTarget } from "../lib/implicitFeedback";
import { api } from "../lib/api";
import type { FeedbackContext, CardCallbacks } from "../components/chat/cards";
import { appEditContent } from "../lib/sessionBuildMode";
import type { ConfirmChoice, ConfirmOpts } from "../components/ui/ConfirmDialog";
import { accountDraftKey, NEW_COMPOSER_DRAFT_KEY, readDraft } from "../lib/composerDraft";
import { composerAttachmentCache } from "../lib/composerAttachments";
import { isTaskboardEnabled } from "../lib/taskboardFeature";
import type { ToolCardActions, SystemActionCardActions, ChatInteraction, ArtifactInspectTarget } from "../lib/chat/tool/context";
import { isBrowserStepMessage } from "../lib/chat/tool/browserDetect";
import type { LiveBrowserHandoffRequest, PaneTab } from "../lib/chat/inspectorState";
import type { ToolLike } from "../lib/chat/tool/format";
import type { ChatMessage, ChatSession } from "../lib/chat/model";
import { preciseRetryEligible } from "../lib/chat/socket";
import { manualTaskContinuationSource } from "../lib/chat/manualTaskContinuation";
import { CONTINUE_PROMPT } from "../lib/chat/render";
import { reportClientFriction } from "../lib/clientFriction";
import { describeBlankFrictionContext } from "../lib/chat/timelineBlankProbe";
import { normalizeMessageReplyQuote } from "@openclaude/protocol/messageReplyTypes";
import type { Agent } from "../lib/agents";
import type { AuthSession } from "../lib/types";
import type { ComposerPrefillState } from "./useCentersOverlayState";
import type { UseChatSocket } from "./useChatSocket";
import type { ManageTab } from "../lib/manageTabs";
import type { SettingsDestinationSection } from "../lib/productCapabilities";
import type { ImplicitTarget } from "../lib/implicitFeedback";
import type { ImplicitReason } from "./useResponseRatings";
import type { ChatError } from "../components/ErrorBanner";
import type { SaveToProjectRequest } from "../components/project/SaveToProjectDialog";
import type { ToastFn } from "../components/ui/Toast";
import type { BlogDraft } from "../lib/blogLib";
import {
  retryModelSwitchConfirmationAction,
  type RetryModelSwitchConfirmationTarget,
} from "./retryModelSwitchConfirmationAction";
import { tutorialHref } from "./useAppRoute";

/** 对话里的经验分享卡要打开的地方（App 负责打开教程中心的经验分享页签）。 */

function replyQuoteText(message: ChatMessage): string {
  if (message.text.trim()) return message.text;
  const media = message._media ?? [];
  if (media.some((item) => item.kind === "image")) return media.length > 1 ? `[${media.length} 张图片]` : "[图片]";
  const first = media[0];
  if (first?.filename) return `[文件：${first.filename}]`;
  return media.length > 0 ? "[附件]" : "";
}

export type BlogOpenTarget =
  | { kind: "post"; id: string }
  | { kind: "mine" }
  | { kind: "editor"; seed: BlogDraft };

export type ChatCardActionsInput = {
  activeId: string | undefined;
  agent: Agent;
  authRef: React.RefObject<AuthSession>;
  chat: UseChatSocket;
  chipsBoardProjectId: string | null;
  chipsProjectName: string;
  confirmDialog?: (opts: ConfirmOpts) => Promise<ConfirmChoice>;
  demo: boolean;
  systemActions?: SystemActionCardActions;
  identity: ResolvedIdentity | null;
  loadExactUserMessage: (message: ChatMessage) => Promise<ChatMessage | null>;
  messageFeedbackTriggerRef: React.RefObject<HTMLElement | null>;
  newSession: () => void;
  onCompactSession?: () => void;
  openManage: (tab: ManageTab) => void;
  /** 经验分享开关（feature_community_blog）；关时对话卡只读。 */
  communityBlogEnabled: boolean;
  openBlog: (target: BlogOpenTarget) => void;
  openPane: (tab?: PaneTab | undefined, message?: ToolLike | null | undefined, liveBrowser?: LiveBrowserHandoffRequest | undefined) => void;
  openSettings: (section?: SettingsDestinationSection) => void;
  onOpenSwarmBoard?: ToolCardActions["onOpenSwarmBoard"];
  swarmMode?: boolean;
  swarmAllowCrossFamily?: boolean;
  onExitSwarmMode?: () => void;
  onRoundtableHandoff?: ToolCardActions["onRoundtableHandoff"];
  onSaveRoundtableTicket?: ToolCardActions["onSaveRoundtableTicket"];
  regenerate: () => Promise<void>;
  send: (text: string, media?: { url?: string | undefined; base64?: string | undefined; mimeType?: string | undefined; filename?: string | undefined; hidden?: boolean | undefined; localSrc?: string | undefined; kind: "image" | "audio" | "video" | "file"; }[] | undefined, imageEdit?: { mode?: "annotated" | "outpaint" | undefined; maskIndex?: number | undefined; targetAspect?: "16:9" | "4:3" | "9:16" | "3:4" | "1:1" | undefined; clientJobId: string; sourceIndex: number; guideIndex: number; width: number; height: number; } | undefined, displayText?: string | undefined, replyTo?: { text: string; messageId: string; role: "user" | "assistant"; } | undefined, target?: { sessionId: string; projectId?: string | null | undefined; } | undefined) => Promise<unknown>;
  sendImplicitRatingRef: React.RefObject<((target: ImplicitTarget, opts: { reason: ImplicitReason; }) => void) | null>;
  sending: boolean;
  setBoardOpen: (open: boolean) => void;
  setBoardTicketId?: (ticketId: string | null) => void;
  setBusy: React.Dispatch<React.SetStateAction<boolean>>;
  setChatError: React.Dispatch<React.SetStateAction<ChatError | null>>;
  setCollapsed: React.Dispatch<React.SetStateAction<boolean>>;
  setComposerPrefill: React.Dispatch<React.SetStateAction<ComposerPrefillState | null>>;
  setMessageFeedback: React.Dispatch<React.SetStateAction<FeedbackContext | null>>;
  setMessageReplyTarget: React.Dispatch<React.SetStateAction<{ sessionId: string; quote: { text: string; messageId: string; role: "user" | "assistant"; }; } | null>>;
  setModelPickerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setSaveToProject: React.Dispatch<React.SetStateAction<SaveToProjectRequest | null>>;
  setStreamText: React.Dispatch<React.SetStateAction<string>>;
  setSubscribeOpenSignal: React.Dispatch<React.SetStateAction<number>>;
  sockRef: React.RefObject<UseChatSocket | null>;
  stopRef: React.RefObject<boolean>;
  stoppedTurnRef: React.RefObject<boolean>;
  toast: ToastFn;
};

function reportFirstTextPaintFriction(
  input: Parameters<NonNullable<CardCallbacks["onFirstTextPaint"]>>[0],
  token: string | undefined,
): void {
  const wasHidden = input.wasHidden ?? input.backgroundAtFrame;
  reportClientFriction(
    {
      surface: "webchat",
      stage: "first_text_paint",
      code: wasHidden ? "FIRST_TEXT_PAINT_AFTER_BACKGROUND" : "FIRST_TEXT_PAINT",
      outcome: "succeeded",
      latencyMs: input.latencyMs,
      traceId: input.traceId,
      sessionId: input.sessionId,
      path: input.visibilityPath ?? (wasHidden ? "hidden_at_frame" : "visible"),
      reason: input.visibilityReason ?? (wasHidden ? "hidden_brief" : "hidden_0s"),
      ...(input.deviceClass ? { deviceClass: input.deviceClass } : {}),
    },
    token,
  );
}

function reportTimelineBlankFriction(
  payload: Parameters<NonNullable<CardCallbacks["onTimelineBlank"]>>[0],
  token: string | undefined,
  session: ChatSession | undefined,
): void {
  const { snapshot: snap, durationMs } = payload.report;
  // Only the live WS probe identifies both session and turn. Never borrow the
  // last reply's trace, including when a new turn began during confirmation.
  const probe = session?._streamingAssistant?._firstTextPaintProbe;
  const startedAt = session?._turnStartedAt;
  const traceId =
    session && probe && session.id === payload.sessionId && probe.sessionId === session.id &&
    session._activeClientMessageId && probe.clientMessageId === session._activeClientMessageId &&
    startedAt != null && startedAt <= snap.at - durationMs &&
    probe.frameAt != null && probe.frameAt >= startedAt && probe.frameAt <= snap.at
      ? probe.traceId
      : undefined;
  const outcome = payload.report.outcome ?? "failed";
  const { path, reason } = describeBlankFrictionContext(snap, payload.report.classification);
  reportClientFriction(
    {
      surface: "webchat",
      stage: "timeline_paint",
      code: `TIMELINE_BLANK_${payload.report.classification.toUpperCase()}`,
      outcome,
      latencyMs: durationMs,
      traceId,
      sessionId: payload.sessionId,
      path,
      reason,
    },
    token,
  );
  if (outcome !== "recovered" && typeof console !== "undefined") {
    console.warn("[oc-timeline] blank viewport detected", payload.report.classification, reason, snap);
  }
}

export function useChatCardActions({
  activeId,
  agent,
  authRef,
  chat,
  chipsBoardProjectId,
  chipsProjectName,
  confirmDialog,
  demo,
  systemActions,
  identity,
  loadExactUserMessage,
  messageFeedbackTriggerRef,
  newSession,
  onCompactSession,
  openManage,
  communityBlogEnabled,
  openBlog,
  openPane,
  openSettings,
  onOpenSwarmBoard,
  swarmMode,
  swarmAllowCrossFamily,
  onExitSwarmMode,
  onRoundtableHandoff,
  onSaveRoundtableTicket,
  regenerate,
  send,
  sendImplicitRatingRef,
  sending,
  setBoardOpen,
  setBoardTicketId,
  setBusy,
  setChatError,
  setCollapsed,
  setComposerPrefill,
  setMessageFeedback,
  setMessageReplyTarget,
  setModelPickerOpen,
  setSaveToProject,
  setStreamText,
  setSubscribeOpenSignal,
  sockRef,
  stopRef,
  stoppedTurnRef,
  toast,
}: ChatCardActionsInput) {
  const activeSessionRef = useRef(activeId);
  activeSessionRef.current = activeId;
  const crossFamilyRef = useRef(swarmAllowCrossFamily);
  crossFamilyRef.current = swarmAllowCrossFamily;
  const swarmModeRef = useRef(swarmMode);
  swarmModeRef.current = swarmMode;
  const onCompactSessionRef = useRef(onCompactSession);
  onCompactSessionRef.current = onCompactSession;
  const hasCompactSession = Boolean(onCompactSession);
  // 解构 useChatSocket 提供的稳定方法，避免依赖每帧随 snap.version 换新引用的 chat 对象。
  const {
    isSending: chatIsSending,
    getSession: chatGetSession,
    getMessages: chatGetMessages,
    stop: chatStop,
    fetchTapeRecordPayload,
    peekTapeRecordPayload,
    fetchUserMessagePayload,
    peekUserMessagePayload,
  } = chat;
  // Stop local input immediately on navigation, without cancelling unrelated
  // background work, a cloud turn, or another PC's session.
  const hereId = !demo && activeId && chat.execution?.sessionId === activeId &&
    chat.execution.deviceId && chat.execution.deviceId === chat.execution.nativeLocal?.device_id
    ? activeId : undefined;
  const runningHere = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (runningHere.current && runningHere.current !== activeId) triggerDesktopShellAction("computer-stop");
    runningHere.current = sending ? hereId : undefined;
  }, [activeId, hereId, sending]);
  // 停止当前轮：demo 本地停回放；非 demo 发 inbound.control.stop 并本地收尾。
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); sendImplicitRatingRef, setBusy, setChatError, setStreamText, stopRef, stoppedTurnRef are App useState setter/useRef passed in, stable
  const stopTurnTarget = useCallback((expectedClientMessageId?: string, humanAssistance = false) => {
    // A confirmation may outlive the rendered turn. Check the mutable socket
    // before feedback/local teardown, then carry the same identity to Stop.
    if (!demo && expectedClientMessageId !== undefined &&
      (!activeId || !chatIsSending(activeId) ||
        chatGetSession(activeId)?._activeClientMessageId !== expectedClientMessageId)) return;
    if (demo) {
      stopRef.current = true;
      setBusy(false);
      setStreamText("");
    } else if (activeId) {
      // 隐式负反馈（中途打断）：过秒停窗后 Stop → 对本轮末条 assistant 静默记 implicit down。
      // 现场取消息（走稳定 chatGetMessages），不捕获每帧刷新的 wsMessages / chat 对象。
      const stopTarget = humanAssistance ? null : findStopTarget(chatGetMessages(activeId), Date.now());
      if (stopTarget) sendImplicitRatingRef.current?.(stopTarget, { reason: "中途打断" });
      // 本轮由用户主动打断 → 不做完成脉冲高亮（nudge effect 消费该标记后清）。
      stoppedTurnRef.current = true;
      if (hereId && chatIsSending(activeId)) {
        runningHere.current = undefined;
        triggerDesktopShellAction("computer-stop");
      }
      chatStop(activeId, expectedClientMessageId);
    }
    setChatError(null);
  }, [demo, activeId, hereId, chatIsSending, chatGetSession, chatGetMessages, chatStop]);
  // Keep event-facing callbacks argument-free (React may supply a click event).
  const stopTurn = useCallback(() => stopTurnTarget(), [stopTurnTarget]);
  // Helping with a browser step is not a negative rating. Only stop the turn we observed.
  const assistBrowser = useCallback(() => {
    const id = activeId && chatGetSession(activeId)?._activeClientMessageId;
    if (id) stopTurnTarget(id, true);
    else if (activeId && chatIsSending(activeId)) stopTurnTarget(undefined, true);
  }, [activeId, chatGetSession, chatIsSending, stopTurnTarget]);
  const stopTurnIfCurrent = useCallback((clientMessageId: string) => stopTurnTarget(clientMessageId), [stopTurnTarget]);

  // ── P5 渲染层接线 ──────────────────────────────────────────────────────
  // 媒体签名单一权威：把 api.mediaSign 注入渲染树（demo 无网络 → null）。容器内路径
  // 经此换签名 URL，图片/视频/音频才不停在占位。
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); authRef is App useState setter/useRef passed in, stable
  const signMedia = useCallback(
    (paths: string[]) => api.mediaSign(authRef.current, paths).then((r) => r.urls),
    [],
  );
  // 权限审批回送：绑定当前会话，桥接 useChatSocket.respondPermission。
  // 走稳定 sockRef（非 chat），避免依赖每帧重建的 chat 引用 —— 否则该回调每个流式帧
  // 都换新引用，会击穿 MessageRenderer 的 memo（防闪失效，全列表逐帧重渲）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); sockRef is App useState setter/useRef passed in, stable
  const onRespondPermission = useCallback(
    (p: { requestId: string; behavior: "allow" | "deny"; message?: string; updatedInput?: Record<string, unknown> }) => {
      if (!activeId) return;
      sockRef.current?.respondPermission({ sessId: activeId, ...p });
    },
    [activeId],
  );

  // 逐条反馈：打开显式反馈弹窗。上下文发送白名单由 MessageFeedbackDialog 收口，
  // 不再把诊断串静默写入剪贴板。
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); messageFeedbackTriggerRef, setMessageFeedback are App useState setter/useRef passed in, stable
  const onFeedback = useCallback((ctx: FeedbackContext) => {
    messageFeedbackTriggerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMessageFeedback(ctx);
  }, []);
  const cardAuth = authRef.current;
  const toolActions = useMemo<ToolCardActions>(() => {
    if (demo) return {};
    const auth = cardAuth;
    const assertCurrent = () => {
      if (!identity) throw new Error("请等待登录状态核验完成");
      assertResolvedIdentity(identity, authRef.current);
    };
    const guard = { assertCurrent };
    let io: Promise<LegacyCardIo> | undefined;
    function defer<K extends keyof LegacyCardIo>(key: K): LegacyCardIo[K] {
      return (async (...args: unknown[]) => {
        assertCurrent();
        io ??= import('../lib/legacyCardIo').then(module => {
          assertCurrent();
          return module.createLegacyCardIo(auth, guard);
        }).catch(error => { io = undefined; throw error; });
        const client = await io;
        assertCurrent();
        return Reflect.apply(client[key], null, args);
      }) as LegacyCardIo[K];
    }
    const verified = identityIsCurrent(identity, auth);
    return {
      systemActions,
      onOpenMemory: () => openManage("memory"),
      onOpenSkills: () => openManage("skills"),
      onOpenTasks: () => openManage("cron"),
      onOpenSwarmBoard,
      swarmMode,
      onExitSwarmMode,
      onRoundtableHandoff,
      onSaveRoundtableTicket,
      downloadLiteratureArtifact: (id: string) => api.downloadLiteratureArtifact(authRef.current, id),
      literatureArtifactMeta: (id: string) => api.literatureArtifactMeta(authRef.current, id),
      ...(verified ? {
        connectorConfirm: {
          getDetail: defer('connectorDetail'),
          decide: defer('connectorDecide'),
        },
        studio: {
          getAuth: () => (identityIsCurrent(identity, authRef.current) ? authRef.current : null),
        },
      } : {}),
      ...(isTaskboardEnabled() ? {
        onOpenTaskboard: (identifier?: string) => {
          setCollapsed(false);
          const ref = typeof identifier === 'string' ? identifier.trim() : '';
          if (ref) setBoardTicketId?.(ref);
          setBoardOpen(true);
        },
        ...(verified ? {
          taskApproval: {
            getTicket: defer('taskGet'),
            approve: defer('taskApprove'),
            reject: defer('taskReject'),
          },
        } : {}),
      } : {}),
      ...(communityBlogEnabled && auth.snapshot().token ? {
        communityBlog: {
          ...(verified ? {
            precheck: (draft: BlogDraft) => defer('precheck')({ ...draft }),
            readContainerImage: defer('readContainerImage'),
            uploadImage: defer('uploadImage'),
            submit: (draft: BlogDraft) => defer('submit')({ ...draft }),
            getMine: defer('getMine'),
          } : {}),
          postUrl: (id: string) => `${window.location.origin}${tutorialHref(window.location, null, null, id, { tab: "blog" })}`,
          openPost: (id: string) => { if (authRef.current.snapshot().token) openBlog({ kind: "post", id }); },
          openMine: () => { if (authRef.current.snapshot().token) openBlog({ kind: "mine" }); },
          openEditor: (seed: BlogDraft) => { if (authRef.current.snapshot().token) openBlog({ kind: "editor", seed }); },
        },
      } : {}),
    };
  }, [demo, systemActions, identity, cardAuth, authRef, openManage, setCollapsed, setBoardOpen, setBoardTicketId, communityBlogEnabled, openBlog, onOpenSwarmBoard, swarmMode, onExitSwarmMode, onRoundtableHandoff, onSaveRoundtableTicket]);

  // 对话交互(```options 选择卡片等):点选即替用户发送。demo 不给发送能力(纯展示),
  // 但带上 reason 让交互块说清「演示模式仅供浏览」,而不是笼统的「此会话中不可交互」(misc-p3 D-08)。
  const chatInteraction = useMemo<ChatInteraction>(
    () => (demo ? { reason: "demo" } : { sendUserText: (t: string) => send(t), assistBrowser, busy: sending, sessionId: activeId ?? null }),
    [demo, send, sending, activeId, assistBrowser],
  );

  // 产物详情列 open 回调:引用稳定,不随面板开合变化,避免打穿 MessageList 的 sig-memo。
  const artifactInspect = useMemo(
    () => ({
      // 浏览器操作(OCV5-374)进「浏览器」页看截图和整轮操作记录;其余工具进步骤详情。
      open: (t: ArtifactInspectTarget) => openPane(isBrowserStepMessage(t.message) ? "browser" : "steps", t.message),
      openPane: (tab: PaneTab, message?: ToolLike | null) => openPane(tab, message),
      ...(demo ? {} : { openLiveBrowser: (opts?: LiveBrowserHandoffRequest) => openPane("browser", null, opts) }),
    }),
    [openPane, demo],
  );

  // 超长消息在会话里只有占位行(_userPayloadDeferred,text 为空):重试与「编辑 / 修改消息」都先
  // 取回完整原文;取不到就提示,调用方不再往下做(不发送、不覆盖输入框草稿)。
  const loadExactOrToast = useCallback(
    async (msg: ChatMessage) => {
      const exact = await loadExactUserMessage(msg).catch(() => null);
      if (!exact) toast("原始消息加载失败，请重试", "error");
      return exact;
    },
    [loadExactUserMessage, toast],
  );

  // 发送失败重试：复用原消息 payload（含附件引用）走 WS service 既有发送收口原地重发；
  // model/teamMode/effort 由 socket 复用失败首发的 routing 快照,不读取当前偏好。
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); sockRef is App useState setter/useRef passed in, stable
  const retrySend = useCallback(
    async (msg: ChatMessage) => {
      if (demo || !activeId) return;
      const exact = await loadExactOrToast(msg);
      if (!exact) return;
      // A deferred red-card CTA was admitted only when the sidecar recorded
      // complete routing/media evidence. Re-check the decoded row before
      // dispatch so a corrupt/mismatched payload can never degrade to text-only.
      if (msg._userPayloadDeferred === true && !preciseRetryEligible(exact)) {
        toast("原消息的完整重试信息不可用，请使用重新生成", "error");
        return;
      }
      sockRef.current?.retryMessage({
        sessId: activeId,
        msgId: msg.id,
        agentId: agent.id,
        sourceOverride: exact,
      });
    },
    [demo, activeId, agent.id, loadExactOrToast, toast],
  );


  const editResend = useCallback(
    async (msg: ChatMessage) => {
      const exact = await loadExactOrToast(msg);
      if (!exact || activeId !== activeSessionRef.current) return;
      const draftKey = accountDraftKey(activeId ?? NEW_COMPOSER_DRAFT_KEY, identity?.userId);
      const existingDraft = readDraft(draftKey).trim();
      const existingAttachments = composerAttachmentCache.get(draftKey) ?? [];
      const next = appEditContent(exact.text || "");
      if (
        confirmDialog &&
        ((existingDraft.length > 0 && existingDraft !== next.text.trim()) || existingAttachments.length > 0)
      ) {
        const ok = await confirmDialog({
          title: "覆盖当前草稿？",
          body: "输入框中已有未发送的内容，继续编辑重发将覆盖当前草稿。",
          confirmText: "覆盖草稿",
          cancelText: "保留草稿",
        });
        if (ok !== true || activeId !== activeSessionRef.current) return;
      }
      if (exact._replyTo && activeId) {
        setMessageReplyTarget?.({ sessionId: activeId, quote: exact._replyTo });
      }
      const preservedMedia = exact._media?.filter((m) => !m.hidden);
      setComposerPrefill({
        ...next,
        nonce: Date.now(),
        ...(preservedMedia && preservedMedia.length > 0 ? { media: preservedMedia } : {}),
        editingInfo: { messageId: exact.id },
      });
    },
    [activeId, confirmDialog, identity?.userId, loadExactOrToast, setComposerPrefill, setMessageReplyTarget],
  );

  // Editing resolves the exact failed user row. Error-card execution uses
  // Continue below and never falls back to replaying the latest request.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); sockRef is App useState setter/useRef passed in, stable
  const resolveRetryTarget = useCallback(
    (clientMessageId: string): ChatMessage | undefined => {
      if (demo || !activeId) return undefined;
      const msgs = sockRef.current?.getMessages(activeId) ?? [];
      const target = msgs.find(
        (m) => m.role === "user" && m.id === clientMessageId && m.status === "error",
      );
      return target && preciseRetryEligible(target) ? target : undefined;
    },
    [demo, activeId],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); sockRef is App useState setter/useRef passed in, stable
  const resolveInterruptedContinuation = useCallback(
    (error: ChatMessage): ChatMessage | undefined => {
      if (demo || !activeId) return undefined;
      const msgs = sockRef.current?.getMessages(activeId) ?? [];
      return manualTaskContinuationSource(msgs, error);
    },
    [demo, activeId],
  );

  const pendingContinuations = useRef(new Set<string>());
  const continueInterrupted = useCallback(
    async (error: ChatMessage) => {
      if (demo || !activeId || activeSessionRef.current !== activeId) return;
      if (!identity || !identityIsCurrent(identity, authRef.current)) return;
      let action: typeof import("./manualTaskContinuationAction");
      try {
        action = await import("./manualTaskContinuationAction");
      } catch {
        if (activeSessionRef.current === activeId && identityIsCurrent(identity, authRef.current)) {
          toast("继续功能加载失败，请稍后再试", "error");
        }
        return;
      }
      await action.continueManualTask({ activeId, demo, identity, authRef, sockRef, send,
        swarmMode: swarmModeRef.current, swarmAllowCrossFamily: crossFamilyRef.current, error,
        agentId: agent.id, activeSessionRef, pendingContinuations, loadExactOrToast });
    },
    [demo, activeId, agent.id, authRef, identity, loadExactOrToast, send, sockRef, toast],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: sockRef is App useRef passed in, stable
  const retryModelSwitchConfirmation = useCallback(
    async (target?: RetryModelSwitchConfirmationTarget) => {
      await retryModelSwitchConfirmationAction({
        activeId,
        demo,
        sockRef,
        send,
        agentId: agent.id,
        target,
        retrySend,
        continueInterrupted,
        loadExactOrToast,
      });
    },
    [activeId, agent.id, continueInterrupted, demo, loadExactOrToast, retrySend, send],
  );

  // 卡片回调集（稳定引用：作为 MessageRenderer memo 比较键之一，避免无谓重渲）。
  // True tape process paging + oversized-record loading. Hook methods are stable;
  // demo/readonly surfaces leave the cursor disabled rather than inventing content.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); authRef, setComposerPrefill, setMessageReplyTarget, setModelPickerOpen, setSaveToProject, setSubscribeOpenSignal, sockRef are App useState setter/useRef passed in, stable
  const cardCallbacks: CardCallbacks = useMemo(
    () => ({
      onRegenerate: regenerate,
      onContinue: () => send(CONTINUE_PROMPT),
      onTopUp: demo
        ? undefined
        : () => {
            openSettings("account");
            setSubscribeOpenSignal((n) => n + 1);
          },
      onStartNewSession: demo ? undefined : newSession,
      onCompactSession:
        demo || !hasCompactSession ? undefined : () => onCompactSessionRef.current?.(),
      onFeedback,
      onFirstTextPaint: demo
        ? undefined
        : (input) => reportFirstTextPaintFriction(input, authRef.current?.snapshot().token),
      onTimelineBlank: demo
        ? undefined
        : (payload) => {
            const id = payload.sessionId;
            if (!identityIsCurrent(identity, authRef.current) || (id && id !== activeSessionRef.current)) return;
            const socket = sockRef.current;
            const session =
              id && payload.report.snapshot.sending && socket?.isSending(id)
                ? socket.getSession(id)
                : undefined;
            reportTimelineBlankFriction(payload, authRef.current?.snapshot().token, session);
          },
      onRetrySend: demo ? undefined : retrySend,
      onRetryModelSwitchConfirmation: demo ? undefined : retryModelSwitchConfirmation,
      onEditResend: editResend,
      onEditQueued: (m) => {
        const text = activeId
          ? (sockRef.current?.editQueuedMessage(activeId, m.id) ?? m.text ?? "")
          : (m.text || "");
        setComposerPrefill({ ...appEditContent(text), nonce: Date.now() });
      },
      onDeleteQueued: (m) => {
        if (!activeId) return;
        sockRef.current?.discardQueuedMessage(activeId, m.id);
      },
      onSendQueuedNow: (m) => {
        if (!activeId) return;
        sockRef.current?.sendQueuedNow(activeId, m.id);
      },
      onOpenModelPicker: () => setModelPickerOpen(true),
      onContinueInterrupted: demo ? undefined : continueInterrupted,
      resolveInterruptedContinuation: demo ? undefined : resolveInterruptedContinuation,
      onQuote: demo || !activeId
        ? undefined
        : (message) => {
            if (message.role !== "user" && message.role !== "assistant") return;
            const text = replyQuoteText(message);
            if (!text) return;
            const quote = normalizeMessageReplyQuote({
              messageId: message.id,
              role: message.role,
              text,
            });
            if (!quote) return;
            setMessageReplyTarget({
              sessionId: activeId,
              quote,
            });
          },
      onFetchTapeRecordPayload: demo
        ? undefined
        : (tapeId, recordOrdinal, expected, signal) =>
            fetchTapeRecordPayload(activeId, tapeId, recordOrdinal, expected, signal),
      onPeekTapeRecordPayload: demo
        ? undefined
        : (tapeId, recordOrdinal, expected) =>
            peekTapeRecordPayload(activeId, tapeId, recordOrdinal, expected),
      onFetchUserMessagePayload: demo
        ? undefined
        : (messageId, expected, signal) =>
            fetchUserMessagePayload(activeId, messageId, expected, signal),
      onPeekUserMessagePayload: demo
        ? undefined
        : (messageId, expected) =>
            peekUserMessagePayload(activeId, messageId, expected),
      resolveRetryTarget: demo ? undefined : resolveRetryTarget,
      onSaveToProject:
        chipsBoardProjectId && activeId
          ? (message, kind) => {
              const text = (message.text ?? "").trim();
              if (!text) return;
              const a = authRef.current;
              setSaveToProject({
                kind,
                text,
                sessionId: activeId,
                boardProjectId: chipsBoardProjectId,
                projectName: chipsProjectName,
                auth: a,
                epoch: a.snapshot().epoch,
                nonce: Date.now(),
              });
            }
          : undefined,
    }),
    [
      regenerate,
      send,
      demo,
      identity,
      openSettings,
      newSession,
      hasCompactSession,
      onFeedback,
      retrySend,
      retryModelSwitchConfirmation,
      editResend,
      continueInterrupted,
      resolveInterruptedContinuation,
      activeId,
      fetchTapeRecordPayload,
      peekTapeRecordPayload,
      fetchUserMessagePayload,
      peekUserMessagePayload,
      resolveRetryTarget,
      chipsBoardProjectId,
      chipsProjectName,
    ],
  );

  return {
    artifactInspect,
    cardCallbacks,
    chatInteraction,
    onRespondPermission,
    signMedia,
    stopTurn,
    stopTurnIfCurrent,
    toolActions,
  };
}
