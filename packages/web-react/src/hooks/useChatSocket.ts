import type {AuthorizeSwitch,SwitchAuthorization} from './useModelSwitchCost';
import type { SessionExecution } from "./useSessionExecution";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CollaborationMode, ExpertTeamPayload, MessageReplyQuote, RoundtableHandoffPayload } from "@openclaude/protocol/browser";
import { ApiError, api } from "../lib/api";
import { reportClientFriction } from "../lib/clientFriction";
import type { ChatMessage, ChatSession } from "../lib/chat/model";
import { isLiveUnitsPage } from "../lib/chat/liveUnitsHydrate";
import { isPermanentJournalError } from "../lib/chat/pure";
import { type ReadingProbe, subscribeWhileReading } from "../lib/chat/readingSubscription";
import { ExecutionPool } from "../lib/chat/executionPool";
import { useToast } from "../components/ui/Toast";
import { createStudioDeliveryNotices } from "../lib/studio/push";
import { type ChatSnapshot, type DispatchStatus, type QueuedSteerClaimHandle } from "../lib/chat/socket";
import { latestSwarmCard } from "../lib/chat/swarmDetect";
import { DeferredPayloadQueue } from "../lib/chat/deferredPayloadQueue";
import type { TapePayloadExpectation } from "../lib/chat/tapePayload";
import type { InboundMessage, MediaJobWire, RepoBindErrorWire, RepoStatusWire } from "../lib/chat/frames";
import { type StoredSession } from "../lib/persist";
import type { SessionStorageAdapter } from "@openclaude/client-core/adapters";
import { nextWriteEpoch, shouldApplyRemoteEpoch } from "@openclaude/client-core/chat/sessionPersistencePolicy";
import {
  createWebSessionStorage,
  STARTUP_RECENT_HYDRATION_MAX,
  type WebSessionStorageAdapter,
} from "../lib/adapters/webSessionStorage";
import { createSessionTabSync, type SessionTabSync } from "../lib/chat/tabSync";
import { deriveSessionNeedsYou } from "../lib/sessionStatus";
import { EMPTY_SESSION_TITLE } from "../lib/sessionTitle";
import type { AuthSession, DurableLiveFrame, DurableLiveFramePage } from "../lib/types";
import { setPermissionFullInputFetcher } from "../lib/chat/permissionPopupCoordinator";

/** 流式期防 IDB 写抖：尾沿 debounce 后落盘一次（isFinal/resume_failed 走立即写，不等它）。*/
const PERSIST_DEBOUNCE_MS = 900;
/**
 * 内存中保留完整 `messages[]` 的纯历史会话 LRU 容量上限：超限时仅释放非活跃、非运行、
 * 无未决队列且已落盘的历史会话消息体，再次切入时自动从 IndexedDB / 服务端按需恢复。
 */
// limit-registered: web.chat_socket.session_memory_lru_max
export const SESSION_MEMORY_LRU_MAX = 20;

const URL_SESSION_PATH_RE = /^\/s\/([A-Za-z0-9_-]{8,50})(?:\/|$)/;

function readInitialUrlSessionId(): string | null {
  if (typeof window === "undefined") return null;
  const match = URL_SESSION_PATH_RE.exec(window.location.pathname);
  return match?.[1] ?? null;
}

/**
 * Pure LRU selector for idle historical session message eviction.
 * Protected sessions (active, draft, busy, pending controls/dispatches/needs-you, or unpersisted)
 * are never returned for eviction.
 */
export function selectIdleLruEvictionIds(input: {
  entries: Iterable<[string, ChatSession]>;
  lruOrder: ReadonlyMap<string, number>;
  isProtected: (sessId: string, session: ChatSession) => boolean;
  maxRetained?: number;
}): string[] {
  const maxRetained = Math.max(1, input.maxRetained ?? SESSION_MEMORY_LRU_MAX);
  let populatedCount = 0;
  const evictable: Array<{ id: string; rank: number }> = [];
  for (const [id, session] of input.entries) {
    if (!Array.isArray(session.messages) || session.messages.length === 0) continue;
    populatedCount += 1;
    if (input.isProtected(id, session)) continue;
    evictable.push({ id, rank: input.lruOrder.get(id) ?? 0 });
  }
  const excess = populatedCount - maxRetained;
  if (excess <= 0 || evictable.length === 0) return [];
  evictable.sort((a, b) => a.rank - b.rank);
  return evictable.slice(0, excess).map((item) => item.id);
}

export function isArchiveHistoryRevisionCompatible(
  currentRevision: number | undefined,
  pageRevision: number | undefined,
): boolean {
  const currentIsValid =
    typeof currentRevision === "number" && Number.isSafeInteger(currentRevision) && currentRevision >= 0;
  if (!currentIsValid) return true;
  return typeof pageRevision === "number" &&
    Number.isSafeInteger(pageRevision) &&
    pageRevision >= 0 &&
    pageRevision === currentRevision;
}

/** 会话写盘签名（debounce 去重，覆盖条数、末条多维状态、游标、时间戳与标题/选模/暂停态）。 */
function lastMessagePersistSig(last: ChatMessage | undefined): string {
  if (!last) return "";
  return `${last.text?.length ?? 0}/${last.output?.length ?? 0}/${last.partialJson?.length ?? 0}/${last._completed ? 1 : 0}/${last.status ?? ""}/${last._resolved ? 1 : 0}/${last._controlPending ? 1 : 0}/${last._behavior ?? ""}/${last._steerPendingKey ?? ""}`;
}
function persistSignature(s: StoredSession): string {
  const lastSig = lastMessagePersistSig(s.messages[s.messages.length - 1]);
  const inflightSig = s._sendingInFlight
    ? `1/${s._turnStartedAt ?? 0}/${s._lastFrameAt ?? 0}`
    : "0";
  const recoveryDecisionSig = Object.keys(s._automaticRecoveryDecisions ?? {}).sort().join(",");
  return `${s.messages.length}:${lastSig}:${s._lastFrameSeq ?? 0}:${s._maxSeq ?? 0}:${s.updatedAt ?? s.lastAt}:${s.title}:${s.agentId}:${s._selectedModelId ?? ""}:${inflightSig}:${s._dispatchPaused ? 1 : 0}:${s._trackerResetAt ?? 0}:${s._trackerResetServerTs ?? 0}:${s._localTeardownAt ?? 0}:${s._agentSwitchedAt ?? 0}:${recoveryDecisionSig}`;
}

/**
 * P4 —— 真实 WS 对话引擎的 React 绑定。
 *
 * 架构（spec §0）：ExecutionPool 是渲染树之外的单例 service，持有 ws + 全部高频可变
 * 状态；本 hook 只做三件事：
 *  1. 按 auth 身份**按运行环境创建并复用** ChatSocket（authRef 注入 token/续期回调）；
 *  2. 用 `useSyncExternalStore` 订阅 service 的缓存快照（不每帧 setState）；
 *  3. 把 `gate.ready`（容器 ready）作为 connect 的**硬前置**喂给 service。
 *
 * 卸载 / 登出时 stop() 解绑全部 window 事件 + 关闭 ws。
 */
export type UseChatSocket = {
  readingRef?: { current: ReadingProbe | null };
  execution?: SessionExecution;
  canChangeExecution?: (sid: string) => boolean;
  matchesExecution?: (sid: string) => boolean;
  localReady?: (id: string) => boolean;
  status: ChatSnapshot["status"];
  restoreBannerSessionIds?: ChatSnapshot["restoreBannerSessionIds"];
  transportPendingSessionIds?: ChatSnapshot["transportPendingSessionIds"];
  provisioning: boolean;
  browserOnline: boolean;
  /** 快照单调版本号（与切片浅拷贝不可变快照协同；`messages` 仅在变更时浅拷贝并克隆受影响行）。*/
  version: number;
  /** 低频壳层元数据版本号：仅在运行态/待拍板/终态/标题/模型/连接态变化时递增，普通文本流式 delta 不递增。 */
  metaVersion?: number;
  /** 订阅高频流式帧（含 readingRef 节流），供消息流子树 / 打开态 Inspector / 蜂群抽屉就近订阅，避免触发工作区根重渲。 */
  subscribeLive?: (listener: () => void) => () => void;
  /** 读取最新实时快照版本号（随每个流式帧递增）。 */
  getLiveVersion?: () => number;
  /** 取某会话当前不可变消息快照（切片浅拷贝，未变消息引用恒等；DEV/测试冻结防就地 mutate）。*/
  getMessages: (sessId: string | undefined) => ChatMessage[];
  getSession: (sessId: string | undefined) => ChatSession | undefined;
  isSending: (sessId: string | undefined) => boolean;
  /** OCV5-428: pre-admission phase of the session's next turn (null = admitted / idle). */
  dispatchStatus: (sessId: string | undefined) => DispatchStatus | null;
  ensureSession: (sessId: string, agentId: string, title?: string) => void;
  /** Confirm the server session row before an ownership-gated operation that
   * can occur before the first message (notably GoalState set). */
  ensureServerSession: (sessId: string, agentId: string, title?: string) => Promise<boolean>;
  removeSession: (sessId: string) => void;
  /** 重命名会话(WS service 内存 + IndexedDB;服务端 PATCH 由 App 层同步)。*/
  renameSession: (sessId: string, title: string) => void;
  /** 会话级模型选择(WS service 内存 + IndexedDB;服务端 PATCH 由 App 层同步,与 rename 同构)。*/
  setSessionModel: (sessId: string, modelId: string, modelSwitchId?: string) => void;
  prepareModelSwitch: (sessId: string, sourceModel: string, targetModel: string) => Promise<string>;
  cancelPendingModelSwitches: (sessId: string) => void;
  compactSession: (sessId: string, instructions?: string) => Promise<import("../lib/chat/frames").OutboundSessionCompactResultWire>;
  /** 切换会话 agent（§11 跨 agent 污染守卫的写入点）。*/
  switchAgent: (sessId: string, agentId: string) => void;
  send: (p: {
    /** UI only; not part of the request, routing snapshot or persisted dispatch. */
    onLocalUser?: (messageId: string) => void;
    draftChatProjectId?: string;
    switchAuthorization?:SwitchAuthorization;
    sessId: string;
    agentId: string;
    text: string;
    displayText?: string;
    media?: InboundMessage["content"]["media"];
    imageEdit?: InboundMessage["content"]["imageEdit"];
    replyTo?: MessageReplyQuote;
    model?: string;
    effortLevel?: InboundMessage["effortLevel"];
    teamMode?: boolean;
    swarmMode?: boolean;
    swarmAllowCrossFamily?: boolean;
    collabMode?: CollaborationMode;
    advisorModel?: string;
    collabConfigVersion?: string;
    expertTeam?: ExpertTeamPayload;
    roundtableHandoff?: RoundtableHandoffPayload;
    contextTier?: InboundMessage["contextTier"];
    serviceTier?: InboundMessage["serviceTier"];
  }) => unknown;
  stop: (sessId: string, expectedClientMessageId?: string) => void;
  /** 重试一条发送失败的用户消息（复用原 payload 走既有发送入口原地重发）。*/
  retryMessage: (p: {
    sessId: string;
    msgId: string;
    agentId: string;
    sourceOverride?: ChatMessage;
  }) => void;
  /** 在保留原有过程的前提下，为超时中断轮次追加一条幂等续接消息。*/
  continueInterruptedTurn: (p: {
    sessId: string;
    errorMessageId: string;
    agentId: string;
  }) => void;
  /** 排队中的消息收回输入框，并从发送队列拿掉。 */
  editQueuedMessage: (sessId: string, msgId: string) => string | undefined;
  /** 排队中的消息直接删掉，不发了。 */
  discardQueuedMessage: (sessId: string, msgId: string) => boolean;
  /** 原子认领排队消息用于蜂群看板转投，防止回合收尾发送泵双发。 */
  claimQueuedSteer: (sessId: string, msgId: string) => QueuedSteerClaimHandle | null;
  /** 停掉当前轮，马上发送这条已排队的消息。 */
  sendQueuedNow: (sessId: string, msgId: string) => void;
  /** 告知当前选中会话（S1 对账无条件优先拉它）。*/
  setActiveSession: (sessId: string | undefined) => void;
  /** Apply REST/WS platform goal snapshots to the live session model. */
  setGoalState: (sessId: string, goal: ChatSession["goalState"]) => void;
  /** 会话级 transient 软提示（"正在发送…"等，非持久，随 version 快照读回）。*/
  getTransientNotice: (sessId: string | undefined) => import("../lib/chat/recoveryNotices").TransientNotice | null;
  respondPermission: (p: {
    sessId: string;
    requestId: string;
    behavior: "allow" | "deny";
    message?: string;
    updatedInput?: Record<string, unknown>;
  }) => void;
  /** 历史加载：把 server canonical 消息合并进会话（server-wins / id 幂等）并落地。
   *  `archivedThroughSeq` 透传给 full 合并(热尾巴:本地 `_seq ≤ 水位`的旧行无条件保留)。*/
  mergeServerHistory: (p: {
    sessId: string;
    agentId: string;
    messages: ChatMessage[];
    full: boolean;
    maxSeq?: number;
    archivedThroughSeq?: number;
    archivedCount?: number;
    /** SessionDetail.updatedAt:full 缺席删除(同步权威传播 P1)的版本护栏证据。*/
    serverUpdatedAt?: number;
    /** SessionDetail.modelId(会话级模型选择):携带时 server-wins 镜像进会话态。*/
    modelId?: string;
    historyRevision?: number;
    timelineGeneration?: number;
    timelineCursor?: string | null;
    timelineHasMore?: boolean;
    timelineSnapshotMaxSeq?: number;
    invalidateHistoryCache?: boolean;
    automaticRecoveries?: import("@openclaude/protocol").AutomaticTurnRecoverySnapshot[];
    openDispatch?: {
      dispatchId: string;
      clientMessageId: string;
      status: string;
    };
    permissionPrompts?: import("../lib/types").PermissionPromptSnapshotPayload;
  }) => void;
  /** Replay an immutable page from the master-side live-frame journal. */
  applyDurableLiveFrames: (
    sessId: string,
    frames: DurableLiveFrame[],
    resetClientMessageIds?: string[],
  ) => void;
  /** Serialize one session's journal rebuild while stamped WS frames wait. */
  runDurableLiveFrameHydration: (
    sessId: string,
    hydrate: () => Promise<void>,
  ) => Promise<void>;
  /** One cold exact journal rebuild, then shared-cursor incremental hydration. */
  hydrateDurableLiveFrameJournal: (
    sessId: string,
    fetchPage: (after: string) => Promise<DurableLiveFramePage>,
    applyTapeProjection: () => Promise<void>,
    fetchUnits?: (query?: { before?: string | null }) => Promise<unknown>,
  ) => Promise<void>;
  /** server 增量游标（getSession 的 sinceSeq；无则 0=全量）。*/
  storedMaxSeq: (sessId: string | undefined) => number;
  /** History revision paired with storedMaxSeq; absent forces a full fallback. */
  storedHistoryRevision: (sessId: string | undefined) => number | undefined;
  /**
   * 显式点击加载：从统一真实时间线拉一页更早记录并常驻本页内存。
   */
  loadOlderHistory: (
    sessId: string | undefined,
  ) => Promise<{ ok: boolean; loaded: number; hasMore: boolean; error?: boolean }>;
  loadOlderLiveUnits: (
    sessId: string | undefined,
  ) => Promise<{ ok: boolean; loaded: number; hasMore: boolean; error?: boolean; inflight?: boolean }>;
  /** 按需读取、校验并在 worker 中解析一条超大 immutable record。 */
  fetchTapeRecordPayload: (
    sessId: string | undefined,
    tapeId: string,
    recordOrdinal: number,
    expected: TapePayloadExpectation,
    signal?: AbortSignal,
  ) => Promise<ChatMessage[] | null>;
  /** Page-resident immutable tape payload for a virtual-row remount's first paint. */
  peekTapeRecordPayload: (
    sessId: string | undefined,
    tapeId: string,
    recordOrdinal: number,
    expected: TapePayloadExpectation,
  ) => ChatMessage[] | null;
  /** 按需读取、校验并解析一条超长 user 消息。 */
  fetchUserMessagePayload: (
    sessId: string | undefined,
    messageId: string,
    expected: TapePayloadExpectation,
    signal?: AbortSignal,
  ) => Promise<ChatMessage[] | null>;
  /** Page-resident immutable user payload for a virtual-row remount's first paint. */
  peekUserMessagePayload: (
    sessId: string | undefined,
    messageId: string,
    expected: TapePayloadExpectation,
  ) => ChatMessage[] | null;
  /** 删除某会话的本地持久副本（与 removeSession 配套）。*/
  removePersisted: (sessId: string) => void;
  /** 按需从 IndexedDB 补水单个历史会话（用于冷启动分阶段注水或 LRU 淘汰后的恢复）。 */
  hydrateSessionFromStorage?: (sessId: string) => Promise<boolean>;
  /** 清空当前 user 命名空间（登出隐私收尾）。*/
  wipePersistence: () => Promise<void>;
  /** GitHub：发仓库绑定帧（PUT /github-selection 成功后）。peer/agentId/channel 由 socket 按 v3 形状构造。*/
  sendRepoBind: (sessId: string, agentId: string, version: number) => void;
  /** GitHub：发解绑帧（DELETE /github-selection 成功后）。*/
  sendRepoUnbind: (sessId: string, version: number) => void;
  /** 断线横幅「立即重连」：wrap ChatSocket.retryConnectNow。 */
  retryConnectNow: (label?: string) => boolean;
};

const EMPTY_MESSAGES: ChatMessage[] = [];

/**
 * Low-frequency shell signature for AuthenticatedWorkspace root subscription.
 * Excludes plain streaming text/thinking/tool-output deltas, token usage ticks,
 * and in-progress swarm board posts so the root shell (Sidebar / ChatHeader /
 * Composer / AppDialogs) stays quiescent during streaming while still reacting
 * immediately to structural, queue, banner, goal, pressure, or metaVersion changes.
 */
export function computeShellSnapshotSignature(
  socket: Pick<ExecutionPool, "read">,
  snap: ChatSnapshot,
  activeId: string | undefined,
): string {
  const restoreSig = snap.restoreBannerSessionIds?.size
    ? [...snap.restoreBannerSessionIds].sort().join(",")
    : "";
  const pendingSig = snap.transportPendingSessionIds.size
    ? [...snap.transportPendingSessionIds].sort().join(",")
    : "";
  const base = `${snap.metaVersion}|${snap.status.cls}|${snap.status.label}|${restoreSig}|${pendingSig}|${activeId ?? ""}`;
  if (!activeId) return base;
  const link = socket.read(activeId);
  const s = snap.sessions.get(activeId) ?? link.sessions.get(activeId);
  const notice = link.getTransientNotice(activeId);
  const dispatch = link.getDispatchStatus(activeId);
  const noticeSig = notice ? `${notice.reason ?? ""}:${notice.text}:${notice.ts}` : "";
  const dispatchSig = dispatch ? 1 : 0;
  if (!s) return `${base}|0|${noticeSig}|${dispatchSig}`;

  const msgs = s.messages;
  let queuedSig = "";
  let hasTool = 0;
  let delegateCount = 0;
  let completedDelegateCount = 0;
  let lastUserId = "";
  let pendingPromptSig = "";
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i]!;
    if (m.role === "user") {
      if (m.status === "queued") {
        queuedSig += `${m.id},`;
      } else {
        lastUserId = m.id;
      }
    } else if (m.role === "tool") {
      hasTool = 1;
    } else if (m.role === "agent-group" || m.role === "delegate-progress") {
      delegateCount += 1;
      if (m._completed) completedDelegateCount += 1;
    } else if (m.role === "permission" && !m._resolved) {
      pendingPromptSig += `${m.id}:${m._controlPending ? 1 : 0},`;
    }
  }
  const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
  const isPromptOrError = Boolean(
    last &&
      (last._errorCode ||
        last._userError ||
        last.role === "permission" ||
        last.role === "plan" ||
        last.role === "goal"),
  );
  const terminalOrPromptSig =
    last && (!s._sendingInFlight || isPromptOrError)
      ? `${last.id}:${last.role}:${typeof last._orderSeq === "number" ? last._orderSeq : ""}:${last._errorCode ?? ""}:${last._userError?.code ?? ""}:${last.status ?? ""}:${last._resolved ? 1 : 0}`
      : "";
  const swarm = latestSwarmCard(msgs);
  const swarmSig = swarm
    ? `${swarm.messageId}:${swarm.blockId ?? ""}:${swarm.snapshot.swarmId}:${swarm.snapshot.phase}`
    : "";
  const goalSig = s.goalState
    ? `${s.goalState.status}:${s.goalState.stateRevision ?? ""}:${s.goalState.objective ?? ""}`
    : "";
  const pressureSig = s._contextPressure ? s._contextPressure.level : "";
  const hasMessages = msgs.length > 0 ? 1 : 0;
  return `${base}|1|${hasMessages}|${s._sendingInFlight ? 1 : 0}|${s.agentId}|${queuedSig}|${hasTool}|${delegateCount}:${completedDelegateCount}|${lastUserId}|${pendingPromptSig}|${terminalOrPromptSig}|${swarmSig}|${s._dispatchPaused ? 1 : 0}|${s._compactingManual ? 1 : 0}|${s._turnCostReminderCredits ?? ""}|${pressureSig}|${goalSig}|${s._timelineHasMore ? 1 : 0}|${s._timelineGeneration ?? ""}|${s._liveUnitsHasMoreBefore ? 1 : 0}|${s._liveUnitsBeforeCursor ?? ""}|${s._swarmSyncStale ? 1 : 0}|${s._activeClientMessageId ?? ""}|${noticeSig}|${dispatchSig}`;
}

function tapePayloadCacheKey(
  userId: string | null | undefined,
  sessId: string,
  tapeId: string,
  recordOrdinal: number,
  expected: TapePayloadExpectation,
): string {
  return JSON.stringify([
    userId ?? "",
    sessId,
    "tape",
    tapeId,
    recordOrdinal,
    expected.recordId,
    expected.role,
    expected.contentSha256 ?? "",
  ]);
}

function userPayloadCacheKey(
  userId: string | null | undefined,
  sessId: string,
  messageId: string,
  expected: TapePayloadExpectation,
): string {
  return JSON.stringify([
    userId ?? "",
    sessId,
    "user",
    messageId,
    expected.recordId,
    expected.role,
    expected.contentSha256 ?? "",
  ]);
}

export function useChatSocket(opts: {
  sessionGoalsEnabled?: boolean;
  authorizeSwitch?:AuthorizeSwitch;
  auth: AuthSession | null;
  /** gate.ready：容器 running —— WS 连接硬前置。*/
  ready: boolean;
  /**
   * cohort lane 就绪（P3 RFC D1，来自 useAuth.laneReady）：与 ready 正交的 WS 连接前置。
   * lane 决策达成前不建 WS（防首连落错 slot）；3s 兜底放行防死锁（见 useLaneGate）。
   */
  laneReady: boolean;
  /** 进入工作区且非 demo。*/
  execution?: SessionExecution;
  enabled: boolean;
  defaultAgentId?: string;
  /** 商业版余额刷新（cost_charged / 4506 / insufficient_credits）。*/
  refreshBalance?: () => void;
  /** 自动免单、工坊交付等站内信提交后的未读角标刷新。 */
  refreshInbox?: () => void;
  /** 当前登录用户 id：IndexedDB 持久按它命名空间（隐私隔离）。null=不持久。*/
  userId?: string | null;
  /** The locally minted, unsent draft. A restored empty session is not a draft. */
  draftSessionId?: string;
  /** Currently viewed session id so shell snapshot filtering tracks structural changes on it without waiting for effects. */
  activeSessionId?: string;
  /** boot/登录从 IndexedDB 读回会话后回调（供侧栏装载本地会话）。*/
  onHydrated?: (stored: StoredSession[]) => void;
  /** GitHub 仓库绑定状态帧回调（容器→bridge→client）。交 useRepoBinding 消费。*/
  onRepoStatus?: (frame: RepoStatusWire) => void;
  /** GitHub 绑定校验失败帧回调。*/
  onRepoBindError?: (frame: RepoBindErrorWire) => void;
  onMediaJob?: (frame: MediaJobWire) => void;
  /** 会话模型服务端同步入口(= useSessionList.queueModelPatch,App 经 ref 注入)。
   *  首发建行确认后的收敛写**必须**走它进同一 per-session 串行器 —— 队列外直发 api 会与
   *  显式选择的 PATCH 形成跨写者乱序(后完成的旧值覆盖新选择,Codex 审 REJECT)。*/
  queueModelPatch?: (sessId: string, modelId: string) => void;
}): UseChatSocket {
  const { auth, ready, laneReady, enabled, defaultAgentId, refreshBalance, refreshInbox, userId, onHydrated } = opts;

  // authRef / refreshBalanceRef：让 service deps 永远读到最新闭包，无 stale。
  const goalsEnabledRef = useRef(opts.sessionGoalsEnabled);
  goalsEnabledRef.current = opts.sessionGoalsEnabled;
  const authRef = useRef(auth);
  authRef.current = auth;
  const refreshBalanceRef = useRef(refreshBalance);
  refreshBalanceRef.current = refreshBalance;
  const refreshInboxRef = useRef(refreshInbox);
  refreshInboxRef.current = refreshInbox;
  const toast = useToast();
  const deliveryRef = useRef<ReturnType<typeof createStudioDeliveryNotices> | null>(null);
  const epoch = auth?.snapshot().epoch;
  useLayoutEffect(() => {
    if (!enabled || !auth || !userId || epoch === undefined) return;
    const notices = createStudioDeliveryNotices(userId, auth, epoch, toast, () => refreshInboxRef.current?.());
    deliveryRef.current = notices;
    return () => {
      deliveryRef.current = null;
      notices.dispose();
    };
  }, [enabled, auth, userId, epoch, toast]);
  const defaultAgentRef = useRef(defaultAgentId);
  defaultAgentRef.current = defaultAgentId;
  const onHydratedRef = useRef(onHydrated);
  onHydratedRef.current = onHydrated;
  // 仓库绑定帧回调:经 ref 让单例 service 永远读到最新闭包(socket 只构造一次)。
  const onRepoStatusRef = useRef(opts.onRepoStatus);
  onRepoStatusRef.current = opts.onRepoStatus;
  const onRepoBindErrorRef = useRef(opts.onRepoBindError);
  onRepoBindErrorRef.current = opts.onRepoBindError;
  const onMediaJobRef = useRef(opts.onMediaJob);
  onMediaJobRef.current = opts.onMediaJob;
  const authorizeSwitchRef=useRef(opts.authorizeSwitch);
  authorizeSwitchRef.current=opts.authorizeSwitch;
  const queueModelPatchRef = useRef(opts.queueModelPatch);
  queueModelPatchRef.current = opts.queueModelPatch;
  const draftIdRef = useRef(opts.draftSessionId);
  draftIdRef.current = opts.draftSessionId;
  const activeSessionIdRef = useRef(opts.activeSessionId);
  activeSessionIdRef.current = opts.activeSessionId;
  const permissionLookupAtRef = useRef(new Map<string, number>());
  const permissionLookupFailRef = useRef(new Map<string, number>());
  const permissionLookupInflightRef = useRef(new Map<string, Promise<void>>());

  // 持久存储（按 user 命名空间）+ 跨标签页同步总线 + 立即落盘句柄 + 写盘签名（防无谓 IDB 写）。
  const storeRef = useRef<WebSessionStorageAdapter | null>(null);
  const tabSyncRef = useRef<SessionTabSync | null>(null);
  const persistRef = useRef<(sessId: string) => unknown>(() => {});
  const sigRef = useRef<Map<string, string>>(new Map());
  const sessionLruOrderRef = useRef<Map<string, number>>(new Map());
  const sessionLruTickRef = useRef(0);
  const idbHydratingRef = useRef<Map<string, Promise<boolean>>>(new Map());
  // IndexedDB 注水是否完成：持久启用时，connect 须等注水完成，否则首个 hello 不带恢复的
  // 断点续传游标（restored 会话无法 auto-resume，要等下次重连才补）。
  const [hydrationDone, setHydrationDone] = useState(false);

  // 单例 service：整个组件生命周期复用同一实例。
  const socketRef = useRef<ExecutionPool | null>(null);
  if (!socketRef.current) {
    socketRef.current = new ExecutionPool({
      authorizeSwitch:(input,opts)=>authorizeSwitchRef.current?authorizeSwitchRef.current(input,opts):Promise.resolve({requestId:input.requestId,choice:true}),
      getToken: () => authRef.current?.snapshot().token ?? "",
      getAuthEpoch: () => authRef.current?.snapshot().epoch ?? -1,
      silentRefresh: async (expectedEpoch) => {
        const session = authRef.current;
        if (!session) return { kind: "stale", epoch: expectedEpoch };
        return api.refresh(session, expectedEpoch, "ws_auth");
      },
      onAuthExpired: (expectedEpoch) => authRef.current?.expire(expectedEpoch),
      readSessionSnapshot: async (sessId, query) => {
        const a = authRef.current;
        if (!a) throw new Error("signed out");
        const { limit, ...snapshot } = query;
        return (await api.getSessionLiveFrames(a, sessId, "0", limit ?? 200, { snapshot })).snapshot;
      },
      readLiveUnits: (sessId) => {
        const a = authRef.current;
        return a ? api.getSessionLiveUnits(a, sessId, { n: 20 }) : Promise.reject(new Error("signed out"));
      },
      readLiveFramePayload: (sessId, ref) => {
        const a = authRef.current;
        return a ? api.getLiveFramePayload(a, sessId, ref) : Promise.reject(new Error("signed out"));
      },
      lookupPermissionPrompts: (sessId, requestIds) => {
        const now = Date.now();
        const last = permissionLookupAtRef.current.get(sessId) ?? 0;
        const fails = permissionLookupFailRef.current.get(sessId) ?? 0;
        const minMs = Math.min(60_000, 8_000 * 2 ** Math.min(fails, 3));
        if (permissionLookupInflightRef.current.has(sessId)) return;
        if (now - last < minMs) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        permissionLookupAtRef.current.set(sessId, now);
        const a = authRef.current;
        const sock = socketRef.current;
        if (!a || !sock || requestIds.length === 0) return;
        const authEpoch = a.snapshot().epoch;
        const pending = api.getSession(a, sessId, 0, undefined, requestIds).then((detail) => {
          if (authRef.current !== a || a.snapshot().epoch !== authEpoch || !sock.read(sessId).sessions.has(sessId)) return;
          const snap = detail.permissionPrompts;
          if (!snap || snap.completeness === "unavailable") {
            permissionLookupFailRef.current.set(sessId, fails + 1);
            return;
          }
          sock.read(sessId).applyPermissionPromptSnapshot(sessId, snap);
          const returned = new Set<string>();
          for (const item of [...(snap.items ?? []), ...(snap.lookups ?? [])]) {
            if (item.requestId) returned.add(item.requestId);
          }
          const missed = requestIds.some((id) => !returned.has(id));
          permissionLookupFailRef.current.set(sessId, missed ? fails + 1 : 0);
        }).catch(() => {
          if (authRef.current !== a || a.snapshot().epoch !== authEpoch) return;
          permissionLookupFailRef.current.set(sessId, fails + 1);
        }).finally(() => {
          permissionLookupInflightRef.current.delete(sessId);
        });
        permissionLookupInflightRef.current.set(sessId, pending);
      },
      refreshBalance: () => refreshBalanceRef.current?.(),
      refreshInbox: () => refreshInboxRef.current?.(),
      onStudioDelivery: (...args) => deliveryRef.current?.receive(...args),
      reportClientError: (p) => {
        reportClientFriction({
          surface: "chat",
          stage: p.type,
          code: p.code,
          traceId: p.traceId,
          sessionId: p.sessionId,
        }, authRef.current?.snapshot().token);
      },
      reportProblemCard: (p) => {
        // 刷新 / 重连 / 多标签页不重复报同一张卡(W3)。去重表按需加载(首屏预算);块取不到时照常上报。
        void import("../lib/chat/problemCardReportGuard").then(
          (guard) => guard.claimProblemCardReport(guard.problemCardReportKey(p)),
          () => true,
        ).then((claimed) => claimed && reportClientFriction({
          surface: "chat",
          stage: "problem_card",
          code: p.code,
          outcome: p.outcome,
          correlation: `${p.sessionId}:${p.rootCmid}`,
          presentation: p.presentation,
          path: p.path,
          reason: p.reason,
          attempts: p.attempts,
          traceId: p.traceId,
          sessionId: p.sessionId,
        }, authRef.current?.snapshot().token));
      },
      // resume_failed / 重连 reconcile：有游标走 REST 增量、无游标才全量；两者都以 server
      // 为最终权威源并走 applyServerMessages 收口（含 client-owned 行保留与团队卡归一化）。
      syncSession: async (sessId, context) => {
        const a = authRef.current;
        if (!a) return false;
        const socket = socketRef.current;
        if (!socket) return false;
        const initialLink = socket.read(sessId);
        const sess = initialLink.sessions.get(sessId);
        if (!sess) return false;
        const authEpoch = a.snapshot().epoch;
        const isCurrent = (): boolean =>
          authRef.current === a &&
          a.snapshot().epoch === authEpoch &&
          socketRef.current === socket &&
          socket.read(sessId) === initialLink && initialLink.sessions.get(sessId) === sess &&
          (context?.isCurrent?.() ?? true);
        if (!isCurrent()) return false;
        try {
          const sinceSeq = typeof sess._maxSeq === "number" && sess._maxSeq > 0 ? sess._maxSeq : 0;
          const detail = await api.getSession(a, sessId, sinceSeq, sess._historyRevision);
          if (!isCurrent()) return false;
          const serverMsgs = Array.isArray(detail.messages) ? (detail.messages as ChatMessage[]) : null;
          const revisionRepair =
            typeof detail.historyRevision === "number" &&
            Number.isSafeInteger(detail.historyRevision) &&
            detail.historyRevision >= 0 &&
            detail.historyRevision !== sess._historyRevision;
          const historyRepair = revisionRepair || detail._historyRevisionUnsupported === true;
          // 只在 server 返回非空 tape 时合并——绝不用空结果抹掉活转录。热尾巴:透传归档水位,
          // 本地 `_seq ≤ archivedThroughSeq`的旧行才不会被"server 不认识 = 丢弃"误杀。
          // 唯一例外是 history revision 改变：即使 full 为空也必须应用，才能传播删除/清掉
          // 过期归档水合缓存；活跃轮仍由 applyServerMessages 的 active-turn guard 保护。
          if (serverMsgs && (serverMsgs.length > 0 || detail.isPartial || historyRepair)) {
            initialLink.applyServerMessages(
              sessId,
              detail.agentId || sess.agentId,
              serverMsgs,
              !detail.isPartial,
              detail.maxSeq,
              {
                archivedThroughSeq: detail.archivedThroughSeq,
                archivedCount: detail.archivedCount,
                completedClientMessageId: context?.clientMessageId,
                serverUpdatedAt: detail.updatedAt,
                historyRevision: detail.historyRevision,
                timelineGeneration: detail.timelineGeneration,
                timelineCursor: detail.timelineCursor,
                timelineHasMore: detail.timelineHasMore,
                timelineSnapshotMaxSeq: detail.timelineSnapshotMaxSeq,
                invalidateHistoryCache: detail._historyRevisionUnsupported === true,
                openDispatch: detail.openDispatch,
                automaticRecoveries: detail.automaticRecoveries,
                permissionPrompts: detail.permissionPrompts,
              },
            );
          } else if (detail.permissionPrompts) {
            initialLink.applyPermissionPromptSnapshot(sessId, detail.permissionPrompts);
          }
          if (context?.tapeProjectionOnly === true) {
            if (!isCurrent()) return false;
            persistRef.current(sessId);
            return true;
          }
          // The shared ChatSocket checkpoint performs one cold exact rebuild, then
          // every history/reconcile caller appends only records after its cursor.
          await initialLink.hydrateDurableLiveFrameJournal(
            sessId,
            (after) => api.getSessionLiveFrames(a, sessId, after, 500),
            async () => {
              // Tape finalization and projection cutover are one PG transaction.
              // A full read after an observed live-owner cutover closes the
              // detail→journal race without substituting a summary or truncation.
              const tapeDetail = await api.getSession(a, sessId, 0);
              if (!isCurrent()) return;
              initialLink.applyServerMessages(
                sessId,
                tapeDetail.agentId || sess.agentId,
                Array.isArray(tapeDetail.messages) ? tapeDetail.messages as ChatMessage[] : [],
                !tapeDetail.isPartial,
                tapeDetail.maxSeq,
                {
                  archivedThroughSeq: tapeDetail.archivedThroughSeq,
                  archivedCount: tapeDetail.archivedCount,
                  completedClientMessageId: context?.clientMessageId,
                  serverUpdatedAt: tapeDetail.updatedAt,
                  historyRevision: tapeDetail.historyRevision,
                  timelineGeneration: tapeDetail.timelineGeneration,
                  timelineCursor: tapeDetail.timelineCursor,
                  timelineHasMore: tapeDetail.timelineHasMore,
                  timelineSnapshotMaxSeq: tapeDetail.timelineSnapshotMaxSeq,
                  invalidateHistoryCache: tapeDetail._historyRevisionUnsupported === true,
                  automaticRecoveries: tapeDetail.automaticRecoveries,
                  permissionPrompts: tapeDetail.permissionPrompts,
                },
              );
            },
            (query) => api.getSessionLiveUnits(a, sessId, { n: 20, ...query }),
          );
          if (!isCurrent()) return false;
          persistRef.current(sessId); // server-wins 合并后落地新 tape + 游标
          return true;
        } catch (err) {
          if (isPermanentJournalError(err)) context?.onPermanentError?.();
          /* sync 失败：保留现状，下次重连/前台再试 */
          return false;
        }
      },
      syncGoalState: async (sessId) => {
        if (!goalsEnabledRef.current) return;
        const a = authRef.current;
        if (!a) return;
        const authEpoch = a.snapshot().epoch;
        const goal = await api.getSessionGoal(a, sessId);
        if (!goalsEnabledRef.current) return;
        if (authRef.current !== a || a.snapshot().epoch !== authEpoch || !socketRef.current?.read(sessId).sessions.has(sessId)) return;
        socketRef.current.read(sessId).setGoalState(sessId, goal);
      },
      // 首次发消息前在主控建 client_sessions 行（见 socket.ts deps.ensureServerSession 注释）。
      // fire-and-forget：建行是快 REST，远早于容器跑完 turn 后的 authored POST；失败不阻塞发送
      // （容器 append 自带重试 + syncSession GET 兜底）。messages:[] + baseSyncedAt:0 → 已存在
      // 则 rejected_stale 空操作，绝不 clobber server-authored 历史。
      isLocalDraft: (sessId) => draftIdRef.current === sessId,
      ensureServerSession: async (sessId, agentId, title, modelId) => {
        const a = authRef.current;
        if (!a) return false; // 未登录:不标 ensured,登录后下次发送重试
        try {
          // 已有行返回 applied:false；受理路径也可能抢先建行。仅本机草稿允许补写。
          const result = await api.putSession(a, sessId, {
            agentId,
            // sidebar-B ST-01：空标题回退与侧栏/列表/搜索统一为「新对话」（lib/sessionTitle 单一权威）。
            title: title || EMPTY_SESSION_TITLE,
            messages: [],
            ...(modelId ? { modelId } : {}),
            _baseSyncedAt: 0,
          });
          return result.applied ? "created" as const : true;
        } catch (e) {
          // 409 = 行已存在(并发抢先 / 已建)→ 同样视为已确认,不必重试;其余(网络/5xx/401)→ 重试。
          return (e as { status?: number } | null)?.status === 409;
        }
      },
      // 会话级模型选择收敛补写(建行确认后由 socket 调)。**不直发 api**:进 useSessionList
      // 的 per-session 串行器(queueModelPatch),与显式选择共用同一写通道 —— 否则两写者
      // 并发,后完成的旧值会覆盖新选择(Codex 审:跨写者乱序 REJECT)。
      persistSessionModel: (sessId, modelId) => {
        queueModelPatchRef.current?.(sessId, modelId);
      },
      // resume_failed 游标推进 / isFinal turn 收尾：立即落 IndexedDB（防 reload 死循环 + 不丢轮）。
      persistSession: (sessId) => persistRef.current(sessId),
      persistPendingDispatch: async (sessId, item) => {
        const store = storeRef.current;
        if (!store) throw new Error("session store unavailable");
        await store.putPendingDispatch(sessId, item);
      },
      claimPendingDispatch: async (sessId, item, opts) => {
        const store = storeRef.current;
        if (!store) throw new Error("session store unavailable");
        return store.claimPendingDispatch(sessId, item, opts);
      },
      deletePendingDispatch: async (sessId, msgId, deleteOpts) => {
        const store = storeRef.current;
        if (!store) return;
        await store.deletePendingDispatch(sessId, msgId, deleteOpts);
      },
      persistPendingControl: async (item) => {
        const store = storeRef.current;
        if (!store) throw new Error("session store unavailable");
        await store.putPendingControl(item);
      },
      deletePendingControl: async (sessId, controlId) => {
        const store = storeRef.current;
        if (!store) return;
        await store.deletePendingControl(sessId, controlId);
      },
      // GitHub 仓库绑定状态/错误帧 → 透传给 useRepoBinding（经 ref，无 stale）。
      onRepoStatus: (frame) => onRepoStatusRef.current?.(frame),
      onRepoBindError: (frame) => onRepoBindErrorRef.current?.(frame),
      onMediaJob: (frame) => onMediaJobRef.current?.(frame),
      defaultAgentId: defaultAgentRef.current,
    });
  }
  const socket = socketRef.current;

  // 订阅 service 快照：壳层只响应低频 shellSignature 变更，普通流式文本/思考/工具输出 delta
  // 由消息流子树经 subscribeLive 直接消费，避免每帧击穿 AuthenticatedWorkspace 整棵树。
  const readingRef = useRef<ReadingProbe | null>(null);
  const subscribeLive = useCallback((notify: () => void) => subscribeWhileReading(socket, readingRef, notify), [socket]);
  const getLiveVersion = useCallback(() => socket.getSnapshot().version, [socket]);
  const shellCacheRef = useRef<{
    rawSnap: ChatSnapshot;
    activeId: string | undefined;
    sig: string;
    published: ChatSnapshot;
  } | null>(null);
  const getShellSnapshot = useCallback((): ChatSnapshot => {
    const raw = socket.getSnapshot();
    const activeId = activeSessionIdRef.current ?? socket.getActiveSessionId();
    const prev = shellCacheRef.current;
    if (prev && prev.rawSnap === raw && prev.activeId === activeId) {
      return prev.published;
    }
    const sig = computeShellSnapshotSignature(socket, raw, activeId);
    if (prev && prev.sig === sig && prev.activeId === activeId) {
      prev.rawSnap = raw;
      return prev.published;
    }
    shellCacheRef.current = { rawSnap: raw, activeId, sig, published: raw };
    return raw;
  }, [socket]);
  const subscribeShell = useCallback(
    (notify: () => void) =>
      socket.subscribe(() => {
        const raw = socket.getSnapshot();
        const activeId = activeSessionIdRef.current ?? socket.getActiveSessionId();
        const prev = shellCacheRef.current;
        if (prev && prev.rawSnap === raw && prev.activeId === activeId) return;
        const sig = computeShellSnapshotSignature(socket, raw, activeId);
        if (prev && prev.sig === sig && prev.activeId === activeId) {
          prev.rawSnap = raw;
          return;
        }
        shellCacheRef.current = { rawSnap: raw, activeId, sig, published: raw };
        notify();
      }),
    [socket],
  );
  const snap = useSyncExternalStore(subscribeShell, getShellSnapshot);
  const focusId = opts.execution?.sessionId;
  const device = enabled ? opts.execution?.deviceId ?? null : null;
  useLayoutEffect(() => {
    // Let the persistence effect flush the previous account before resetting
    // its sessions. Retry an external, busy-session change after settlement.
    void snap.metaVersion;
    if (enabled && userId) socket.select(userId, focusId, device);
  }, [socket, enabled, userId, focusId, device, snap.metaVersion]);

  // 立即落盘句柄（isFinal / resume_failed / syncSession 触发）：推进单调 _writeEpoch、写盘并广播其他标签页。
  const persistSessionSnapshot = useCallback(
    (store: SessionStorageAdapter, sessId: string, stored: StoredSession) => {
      const live = socket.read(sessId).sessions.get(sessId);
      const nextEpoch = nextWriteEpoch(live?._writeEpoch, stored._writeEpoch);
      if (live) live._writeEpoch = nextEpoch;
      const stamped: StoredSession = { ...stored, _writeEpoch: nextEpoch };
      sigRef.current.set(sessId, persistSignature(stamped));
      socket.read(sessId).markPersisted(sessId);
      return store.putSessionWithResult(stamped).then((res) => {
        if (storeRef.current !== store) return res;
        if (res.written) {
          tabSyncRef.current?.broadcastPersisted(
            sessId,
            res.writeEpoch,
            stamped.updatedAt ?? stamped.lastAt,
          );
        } else if (res.newerRemote) {
          socket.forSession(res.newerRemote.id).applyRemotePersistedSession(res.newerRemote);
          sigRef.current.set(sessId, persistSignature(res.newerRemote));
        }
        return res;
      });
    },
    [socket],
  );

  persistRef.current = (sessId: string) => {
    const store = storeRef.current;
    if (!store) return;
    const stored = socket.read(sessId).toStored(sessId);
    if (!stored) return;
    return persistSessionSnapshot(store, sessId, stored);
  };
  // 生命周期：enabled 时 start（绑事件）；卸载/禁用时 stop（解绑 + 关 ws）。
  useEffect(() => {
    if (!enabled || !auth) {
      socket.bumpAuthEpoch();
      socket.stop();
      return;
    }
    socket.start();
    return () => {
      socket.stop();
    };
  }, [enabled, auth, socket]);

  // gate.ready 作为 connect 硬前置喂给 service。持久启用（userId 在）时，须等 IndexedDB
  // 注水完成再放行连接，让首个 hello 带上恢复的 per-session 游标（boot auto-resume）。
  // 禁用（登出/换号）时显式把 gateReady 降为 false：单例 service 的 connect 闸是边沿触发
  // （ready && !was 才 connect），若登出不复位，再登录时 ready 仍 === was(true) → 永不重连。
  useEffect(() => {
    if (!enabled || !auth) {
      socket.setGateReady(false);
      return;
    }
    if (userId && !hydrationDone) return;
    socket.setGateReady(ready);
  }, [enabled, auth, ready, socket, userId, hydrationDone]);

  // cohort lane 就绪闸（P3 RFC D1）：与 gateReady 正交的第二连接前置，独立喂给 service。
  // 未登录/登出 → 复位 false（下次认证经 laneReady 重新上升沿放行）。两闸在 socket.connect
  // 里双真才建连，谁后到位谁触发 connect，故与 gate effect 的执行顺序无关、无竞态。
  useEffect(() => {
    socket.setLaneReady(!!(enabled && auth) && laneReady);
  }, [enabled, auth, laneReady, socket]);

  // 持久存储生命周期：登录(enabled+userId)→开 store + 从 IndexedDB 注水会话（reload 不丢）；
  // 卸载/登出→flush + close。pagehide / 切到后台时同步 flush，保 mid-stream reload 不丢。
  // 此 effect 必须声明在下方 debounce 落盘 effect 之前（同 commit 内先建 store 再消费）。
  useEffect(() => {
    if (!enabled || !userId) return;
    let cancelled = false;
    const store = createWebSessionStorage(userId, {
      onRemoteNewerSession: (newer) => {
        if (cancelled || storeRef.current !== store) return;
        if (socket.forSession(newer.id).applyRemotePersistedSession(newer)) {
          sigRef.current.set(newer.id, persistSignature(newer));
        }
      },
    });
    storeRef.current = store;
    const tabSync = createSessionTabSync(userId);
    tabSyncRef.current = tabSync;
    const pendingRemoteSyncOnIdle = new Map<string, number>();
    const applyRemotePersistedFromStore = (sessionId: string, expectedEpoch: number) => {
      const localEpoch = socket.read(sessionId).sessions.get(sessionId)?._writeEpoch ?? 0;
      if (!shouldApplyRemoteEpoch(localEpoch, expectedEpoch)) return;
      void store.getSession(sessionId).then((remote) => {
        if (cancelled || storeRef.current !== store || !remote) return;
        if (socket.forSession(remote.id).applyRemotePersistedSession(remote)) {
          sigRef.current.set(remote.id, persistSignature(remote));
        }
      });
    };
    const unsubTabSync = tabSync.subscribe((msg) => {
      if (cancelled || storeRef.current !== store) return;
      if (msg.type === "session_deleted") {
        pendingRemoteSyncOnIdle.delete(msg.sessionId);
        sigRef.current.delete(msg.sessionId);
        socket.read(msg.sessionId).removeSession(msg.sessionId);
        return;
      }
      const link = socket.read(msg.sessionId);
      const localEpoch = link.sessions.get(msg.sessionId)?._writeEpoch ?? 0;
      if (!shouldApplyRemoteEpoch(localEpoch, msg.writeEpoch)) return;
      // 双 Tab 同看一条流式回复时，本 Tab 主 WS 健康且正在流式接收则跳过途中 IDB 反读，
      // 记录目标 epoch 待本 Tab 流式结束或 WS 断线后再单次对齐，避免跨 Tab IDB 乒乓。
      if (link.relayReady && link.isSessionBusy(msg.sessionId)) {
        const prevPending = pendingRemoteSyncOnIdle.get(msg.sessionId) ?? 0;
        if (msg.writeEpoch > prevPending) {
          pendingRemoteSyncOnIdle.set(msg.sessionId, msg.writeEpoch);
        }
        return;
      }
      pendingRemoteSyncOnIdle.delete(msg.sessionId);
      applyRemotePersistedFromStore(msg.sessionId, msg.writeEpoch);
    });
    const unsubPendingRemoteSync = socket.subscribe(() => {
      if (cancelled || storeRef.current !== store || pendingRemoteSyncOnIdle.size === 0) return;
      for (const [sid, writeEpoch] of [...pendingRemoteSyncOnIdle]) {
        const link = socket.read(sid);
        if (link.relayReady && link.isSessionBusy(sid)) continue;
        pendingRemoteSyncOnIdle.delete(sid);
        applyRemotePersistedFromStore(sid, writeEpoch);
      }
    });
    sigRef.current = new Map();
    setHydrationDone(false);

    const flushAll = () => {
      const st = storeRef.current;
      if (!st) return;
      const ids = new Set(socket.consumeDirtyPersistIds());
      const activeSessId = socket.getActiveSessionId();
      if (activeSessId && socket.read(activeSessId).sessions.has(activeSessId)) ids.add(activeSessId);
      for (const id of ids) {
        const stored = socket.read(id).toStored(id);
        if (!stored) continue;
        const sig = persistSignature(stored);
        if (sigRef.current.get(id) === sig) continue;
        void persistSessionSnapshot(st, id, stored);
      }
    };

    // 注水是 best-effort：成功 / 失败(IndexedDB 隐私模式·配额·headless 不可用) / 超时
    // **都必须放行 gate**,否则 WS 连接被永久阻塞 → 整个聊天打不开(P6 回归根因:原
    // getAll().then 无 catch,IDB reject 即 hydrationDone 永 false)。失败仅降级"无持久"。
    let hydrationSettled = false;
    const releaseHydration = () => {
      if (cancelled || hydrationSettled) return;
      hydrationSettled = true;
      setHydrationDone(true);
    };
    const hydrationTimer = setTimeout(releaseHydration, 3000); // IDB 卡住兜底,不无限等
    const startupActiveId = activeSessionIdRef.current ?? readInitialUrlSessionId();
    const readStartup = store.getStartupHydration
      ? store
          .getStartupHydration({
            activeSessionId: startupActiveId,
            recentLimit: STARTUP_RECENT_HYDRATION_MAX,
          })
          .then((res) => res.sessions)
      : store.getAllForHydration();
    void readStartup
      .then((hydrated) => {
        if (cancelled) return;
        for (const stored of hydrated) {
          socket.loadStored(stored);
          sigRef.current.set(stored.id, persistSignature(stored));
          socket.read(stored.id).markPersisted(stored.id);
          sessionLruOrderRef.current.delete(stored.id);
          sessionLruOrderRef.current.set(stored.id, ++sessionLruTickRef.current);
        }
        onHydratedRef.current?.(hydrated);
      })
      .catch(() => {
        /* IndexedDB 不可用 → 降级无持久,聊天仍可用 */
      })
      .finally(() => {
        clearTimeout(hydrationTimer);
        releaseHydration();
      });

    const onHide = () => flushAll();
    const onVis = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") flushAll();
    };
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVis);
    setPermissionFullInputFetcher(async (requestId) => {
      const a = authRef.current;
      const sock = socketRef.current;
      const sessId = sock?.getActiveSessionId();
      if (!a || !sock || !sessId || !requestId) return null;
      const detail = await api.getSession(a, sessId, 0, undefined, [requestId]);
      const snap = detail.permissionPrompts;
      const hit = [...(snap?.lookups ?? []), ...(snap?.items ?? [])]
        .find((item) => item.requestId === requestId);
      if (!hit || hit.inputTruncated) return null;
      return hit.inputJson ?? null;
    });

    return () => {
      cancelled = true;
      clearTimeout(hydrationTimer);
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVis);
      setPermissionFullInputFetcher(null);
      // teardown 仅发生在登出/换号（enabled/userId 变）：先 final flush（wipe 后 dead→no-op），
      // 再清内存会话（隐私收尾，防换号后旧会话残留单例），最后关 tabSync 与 store。
      flushAll();
      pendingRemoteSyncOnIdle.clear();
      unsubPendingRemoteSync();
      unsubTabSync();
      tabSync.close();
      if (tabSyncRef.current === tabSync) tabSyncRef.current = null;
      socket.resetSessions();
      store.close();
      if (storeRef.current === store) storeRef.current = null;
      sigRef.current = new Map();
      sessionLruOrderRef.current.clear();
      idbHydratingRef.current.clear();
      setHydrationDone(false);
    };
  }, [enabled, userId, socket, persistSessionSnapshot]);

  // 流式期尾沿 debounce 增量落盘：直接挂在 socket.subscribe 上，不再因每个流式帧触发 React 重渲。
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedulePersist = () => {
      const store = storeRef.current;
      if (!store) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const activeStore = storeRef.current;
        if (!activeStore) return;
        const dirtyIds = socket.consumeDirtyPersistIds();
        for (const id of dirtyIds) {
          const stored = socket.read(id).toStored(id);
          if (!stored) continue;
          const sig = persistSignature(stored);
          if (sigRef.current.get(id) === sig) continue;
          void persistSessionSnapshot(activeStore, id, stored);
        }
      }, PERSIST_DEBOUNCE_MS);
    };
    schedulePersist();
    const unsub = socket.subscribe(schedulePersist);
    return () => {
      unsub();
      if (timer !== null) clearTimeout(timer);
    };
  }, [socket, persistSessionSnapshot, enabled, userId]);

  const getMessages = useCallback(
    (sessId: string | undefined) => {
      if (!sessId) return EMPTY_MESSAGES;
      return (socket.getSnapshot().sessions.get(sessId) ?? socket.read(sessId).sessions.get(sessId))?.messages ?? EMPTY_MESSAGES;
    },
    [socket],
  );
  const getSession = useCallback(
    (sessId: string | undefined) =>
      sessId ? (socket.getSnapshot().sessions.get(sessId) ?? socket.read(sessId).sessions.get(sessId)) : undefined,
    [socket],
  );
  const isSending = useCallback(
    (sessId: string | undefined) => !!(sessId && socket.read(sessId).isSessionBusy(sessId)),
    [socket],
  );

  const dispatchStatus = useCallback(
    (sessId: string | undefined) => (sessId ? socket.read(sessId).getDispatchStatus(sessId) : null),
    [socket],
  );

  const ensureSession = useCallback((sessId: string, agentId: string, title?: string) => {
    socket.forSession(sessId).ensureSession(sessId, agentId, title);
  }, [socket]);
  const ensureServerSession = useCallback<UseChatSocket["ensureServerSession"]>(
    (sessId, agentId, title) => socket.forSession(sessId).ensureServerSession(sessId, agentId, title),
    [socket],
  );
  const removeSession = useCallback((sessId: string) => {
    socket.read(sessId).removeSession(sessId);
  }, [socket]);
  const renameSession = useCallback(
    (sessId: string, title: string) => socket.read(sessId).renameSession(sessId, title),
    [socket],
  );
  const setSessionModel = useCallback(
    (sessId: string, modelId: string, modelSwitchId?: string) => socket.read(sessId).setSessionModel(sessId, modelId, modelSwitchId),
    [socket],
  );
  const prepareModelSwitch = useCallback(
    (sessId: string, sourceModel: string, targetModel: string) =>
      socket.read(sessId).prepareModelSwitch(sessId, sourceModel, targetModel),
    [socket],
  );
  const cancelPendingModelSwitches = useCallback(
    (sessId: string) => socket.read(sessId).cancelPendingModelSwitches(sessId),
    [socket],
  );
  const compactSession = useCallback(
    (sessId: string, instructions?: string) => socket.read(sessId).compactSession(sessId, instructions),
    [socket],
  );
  const switchAgent = useCallback((sessId: string, agentId: string) => socket.read(sessId).switchAgent(sessId, agentId), [socket]);
  const touchSessionLru = useCallback((sessId: string | undefined) => {
    if (!sessId) return;
    sessionLruOrderRef.current.delete(sessId);
    sessionLruOrderRef.current.set(sessId, ++sessionLruTickRef.current);
  }, []);
  const send = useCallback<UseChatSocket["send"]>(async ({ onLocalUser, ...p }) => {
    if (!socket.read(p.sessId).matchesExecution(p.sessId)) return false;
    const link = socket.forSession(p.sessId);
    const sent = await link.sendMessage(p);
    if (sent) touchSessionLru(p.sessId);
    // The accepted local echo precedes the next published React snapshot. An
    // image generation placeholder may follow it, so don't assume it is last.
    const rows = link.sessions.get(p.sessId)?.messages;
    if (sent && onLocalUser && rows) {
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (row?.role !== "user") continue;
        onLocalUser(row.id);
        break;
      }
    }
    return sent;
  }, [socket, touchSessionLru]);
  const stop = useCallback<UseChatSocket["stop"]>((sessId, expectedClientMessageId) => socket.read(sessId).stopTurn(sessId, expectedClientMessageId), [socket]);
  const retryMessage = useCallback<UseChatSocket["retryMessage"]>((p) => socket.read(p.sessId).retryMessage(p), [socket]);
  const continueInterruptedTurn = useCallback<UseChatSocket["continueInterruptedTurn"]>(
    (p) => socket.read(p.sessId).continueInterruptedTurn(p),
    [socket],
  );
  const editQueuedMessage = useCallback<UseChatSocket["editQueuedMessage"]>((sessId, msgId) => socket.read(sessId).editQueuedMessage(sessId, msgId), [socket]);
  const discardQueuedMessage = useCallback<UseChatSocket["discardQueuedMessage"]>((sessId, msgId) => socket.read(sessId).discardQueuedMessage(sessId, msgId), [socket]);
  const claimQueuedSteer = useCallback<UseChatSocket["claimQueuedSteer"]>((sessId, msgId) => socket.read(sessId).claimQueuedSteer(sessId, msgId), [socket]);
  const sendQueuedNow = useCallback<UseChatSocket["sendQueuedNow"]>((sessId, msgId) => socket.read(sessId).sendQueuedNow(sessId, msgId), [socket]);

  const evictIdleSessionsOverLruLimit = useCallback(() => {
    const activeId = activeSessionIdRef.current ?? socket.getActiveSessionId();
    const draftId = draftIdRef.current;
    const toEvict = selectIdleLruEvictionIds({
      entries: socket.entries(),
      lruOrder: sessionLruOrderRef.current,
      maxRetained: SESSION_MEMORY_LRU_MAX,
      isProtected: (id, session) => {
        if (id === activeId || id === draftId) return true;
        const link = socket.read(id);
        if (link.isSessionBusy(id) || !link.canChangeExecution(id)) return true;
        if (deriveSessionNeedsYou(session) !== null) return true;
        // 尚未落盘或存在本地脏变更的会话不淘汰，避免切出即丢未持久化消息。
        const persistedSig = sigRef.current.get(id);
        if (!persistedSig) return true;
        const stored = link.toStored(id);
        if (stored && persistSignature(stored) !== persistedSig) return true;
        return false;
      },
    });
    for (const id of toEvict) {
      socket.read(id).removeSession(id);
      sessionLruOrderRef.current.delete(id);
      sigRef.current.delete(id);
    }
  }, [socket]);

  const hydrateSessionFromStorage = useCallback(
    async (sessId: string): Promise<boolean> => {
      if (!sessId) return false;
      if (socket.read(sessId).sessions.has(sessId)) {
        touchSessionLru(sessId);
        return true;
      }
      const existing = idbHydratingRef.current.get(sessId);
      if (existing) return existing;
      const store = storeRef.current;
      if (!store) return false;
      const task = store
        .getSession(sessId)
        .then((stored) => {
          if (!stored || storeRef.current !== store) return false;
          if (!socket.read(sessId).sessions.has(sessId)) {
            socket.loadStored(stored);
            sigRef.current.set(stored.id, persistSignature(stored));
            socket.read(stored.id).markPersisted(stored.id);
          }
          touchSessionLru(sessId);
          evictIdleSessionsOverLruLimit();
          return true;
        })
        .catch(() => false)
        .finally(() => {
          if (idbHydratingRef.current.get(sessId) === task) {
            idbHydratingRef.current.delete(sessId);
          }
        });
      idbHydratingRef.current.set(sessId, task);
      return task;
    },
    [socket, touchSessionLru, evictIdleSessionsOverLruLimit],
  );

  const setActiveSession = useCallback(
    (sessId: string | undefined) => {
      socket.setActiveSession(sessId);
      if (sessId) {
        touchSessionLru(sessId);
        if (!socket.read(sessId).sessions.has(sessId)) {
          void hydrateSessionFromStorage(sessId);
        }
        evictIdleSessionsOverLruLimit();
      }
    },
    [socket, touchSessionLru, hydrateSessionFromStorage, evictIdleSessionsOverLruLimit],
  );
  const setGoalState = useCallback<UseChatSocket["setGoalState"]>(
    (sessId, goal) => socket.read(sessId).setGoalState(sessId, goal),
    [socket],
  );
  const getTransientNotice = useCallback(
    (sessId: string | undefined) => (sessId ? socket.read(sessId).getTransientNotice(sessId) : null),
    [socket],
  );
  const respondPermission = useCallback<UseChatSocket["respondPermission"]>(
    (p) => socket.read(p.sessId).respondPermission(p),
    [socket],
  );

  const mergeServerHistory = useCallback<UseChatSocket["mergeServerHistory"]>(
    (p) => {
      socket.forSession(p.sessId).applyServerMessages(p.sessId, p.agentId, p.messages, p.full, p.maxSeq, {
        archivedThroughSeq: p.archivedThroughSeq,
        archivedCount: p.archivedCount,
        serverUpdatedAt: p.serverUpdatedAt,
        modelId: p.modelId,
        historyRevision: p.historyRevision,
        timelineGeneration: p.timelineGeneration,
        timelineCursor: p.timelineCursor,
        timelineHasMore: p.timelineHasMore,
        timelineSnapshotMaxSeq: p.timelineSnapshotMaxSeq,
        invalidateHistoryCache: p.invalidateHistoryCache,
        openDispatch: p.openDispatch,
        automaticRecoveries: p.automaticRecoveries,
        permissionPrompts: p.permissionPrompts,
      });
      persistRef.current(p.sessId); // 合并后落地（含推进的 _maxSeq 游标 + 归档水位/计数）
      touchSessionLru(p.sessId);
      evictIdleSessionsOverLruLimit();
    },
    [socket, touchSessionLru, evictIdleSessionsOverLruLimit],
  );
  const applyDurableLiveFrames = useCallback<UseChatSocket["applyDurableLiveFrames"]>(
    (sessId, frames, resetClientMessageIds) => {
      socket.forSession(sessId).applyDurableLiveFrames(sessId, frames, resetClientMessageIds);
    },
    [socket],
  );
  const runDurableLiveFrameHydration = useCallback<UseChatSocket["runDurableLiveFrameHydration"]>(
    (sessId, hydrate) => socket.forSession(sessId).runDurableLiveFrameHydration(sessId, hydrate),
    [socket],
  );
  const hydrateDurableLiveFrameJournal = useCallback<UseChatSocket["hydrateDurableLiveFrameJournal"]>(
    (sessId, fetchPage, applyTapeProjection, fetchUnits) =>
      socket.forSession(sessId).hydrateDurableLiveFrameJournal(sessId, fetchPage, applyTapeProjection, fetchUnits),
    [socket],
  );
  // 统一时间线点击加载并发闸。同一页只能由显式按钮触发一次；滚动与重渲染
  // 都不会进入这里，成功页在刷新前一直驻留内存。
  const olderHistoryFetchingRef = useRef<Set<string>>(new Set());
  const liveUnitsFetchingRef = useRef<Set<string>>(new Set());
  const loadOlderHistory = useCallback<UseChatSocket["loadOlderHistory"]>(
    async (sessId) => {
      const a = authRef.current;
      if (!a || !sessId) return { ok: false, loaded: 0, hasMore: false };
      if (olderHistoryFetchingRef.current.has(sessId)) return { ok: false, loaded: 0, hasMore: false };
      const session = socket.read(sessId).sessions.get(sessId);
      const cursor = session?._timelineCursor;
      const generation = session?._timelineGeneration;
      if (!session || session._timelineHasMore === false || typeof cursor !== "string" || !cursor) {
        return { ok: true, loaded: 0, hasMore: false };
      }
      olderHistoryFetchingRef.current.add(sessId);
      try {
        const authEpoch = a.snapshot().epoch;
        const page = await api.getSessionTimelinePage(a, sessId, cursor, 100);
        const msgs = Array.isArray(page.messages) ? (page.messages as ChatMessage[]) : [];
        const current = socket.read(sessId).sessions.get(sessId);
        if (
          authRef.current !== a || a.snapshot().epoch !== authEpoch ||
          !current || current._timelineCursor !== cursor ||
          current._timelineGeneration !== generation ||
          page.timelineGeneration !== generation
        ) {
          return { ok: false, loaded: 0, hasMore: current?._timelineHasMore !== false };
        }
        if (!Number.isSafeInteger(page.timelineGeneration) || page.timelineGeneration < 1) {
          socket.read(sessId).syncHistoryNow(sessId);
          return { ok: false, loaded: 0, hasMore: true, error: true };
        }
        socket.read(sessId).prependTimelinePage(
          sessId,
          msgs.filter((message) => message._turnTapeProcess !== true),
          cursor,
          page.nextCursor,
          page.hasMore,
          page.timelineGeneration,
        );
        const visibleLoaded = msgs.filter((message) =>
          message._turnTapeProcess !== true &&
          message._timelineAuxiliary === undefined &&
          message.role !== "runtime-event"
        ).length;
        return { ok: true, loaded: visibleLoaded, hasMore: !!page.hasMore };
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) socket.read(sessId).syncHistoryNow(sessId);
        return { ok: false, loaded: 0, hasMore: true, error: true }; // 失败:保留"可重试",hasMore 不封死
      } finally {
        olderHistoryFetchingRef.current.delete(sessId);
      }
    },
    [socket],
  );
  const loadOlderLiveUnits = useCallback<UseChatSocket["loadOlderLiveUnits"]>(
    async (sessId) => {
      const a = authRef.current;
      if (!a || !sessId) return { ok: false, loaded: 0, hasMore: false };
      const session = socket.read(sessId).sessions.get(sessId);
      const before = session?._liveUnitsBeforeCursor;
      if (!session || session._liveUnitsHasMoreBefore !== true || !before) {
        return { ok: true, loaded: 0, hasMore: false };
      }
      const inflightKey = `${sessId}\0${before}`;
      if (liveUnitsFetchingRef.current.has(inflightKey)) {
        return { ok: true, loaded: 0, hasMore: true, inflight: true };
      }
      const authEpoch = a.snapshot().epoch;
      liveUnitsFetchingRef.current.add(inflightKey);
      try {
        const raw = await api.getSessionLiveUnits(a, sessId, { n: 20, before });
        const current = socket.read(sessId).sessions.get(sessId);
        if (
          authRef.current !== a || a.snapshot().epoch !== authEpoch ||
          !current || current._liveUnitsBeforeCursor !== before
        ) {
          return { ok: false, loaded: 0, hasMore: current?._liveUnitsHasMoreBefore === true };
        }
        if (!isLiveUnitsPage(raw) || raw.degraded === "fallback") {
          return { ok: false, loaded: 0, hasMore: true, error: true };
        }
        const beforeCount = current.messages.length;
        socket.read(sessId).prependLiveUnits(sessId, raw.units);
        const updated = socket.read(sessId).sessions.get(sessId);
        if (updated) {
          updated._liveUnitsHasMoreBefore = raw.hasMoreBefore;
          updated._liveUnitsBeforeCursor = raw.beforeCursor;
        }
        const loaded = Math.max(0, (socket.read(sessId).sessions.get(sessId)?.messages.length ?? beforeCount) - beforeCount);
        return { ok: true, loaded, hasMore: raw.hasMoreBefore };
      } catch {
        return { ok: false, loaded: 0, hasMore: true, error: true };
      } finally {
        liveUnitsFetchingRef.current.delete(inflightKey);
      }
    },
    [socket],
  );
  // Verified immutable payloads stay resident for the page lifetime; refresh/logout clears cache.
  const deferredPayloadQueueRef = useRef<DeferredPayloadQueue<ChatMessage[]> | null>(null);
  if (!deferredPayloadQueueRef.current) {
    deferredPayloadQueueRef.current = new DeferredPayloadQueue<ChatMessage[]>(2);
  }
  useEffect(() => {
    return () => {
      deferredPayloadQueueRef.current?.cancelAll();
    };
  }, [userId]);
  const fetchTapeRecordPayload = useCallback<UseChatSocket["fetchTapeRecordPayload"]>(
    async (sessId, tapeId, recordOrdinal, expected, signal) => {
      const a = authRef.current;
      if (
        signal?.aborted || !a || !sessId || !tapeId ||
        !Number.isInteger(recordOrdinal) || recordOrdinal < 0
      ) return null;
      const epoch = a.snapshot().epoch;
      const cacheKey = tapePayloadCacheKey(userId, sessId, tapeId, recordOrdinal, expected);
      return deferredPayloadQueueRef.current!.request(cacheKey, async (queueSignal) => {
        const payload = await api.getTapeRecordPayload(a, sessId, tapeId, recordOrdinal, queueSignal);
        const { parseTapeRecordPayload } = await import("../lib/chat/tapePayload");
        const records = await parseTapeRecordPayload(payload, expected, queueSignal);
        if (queueSignal.aborted || authRef.current !== a || a.snapshot().epoch !== epoch) {
          throw new DOMException("auth identity changed", "AbortError");
        }
        const hydrated: ChatMessage[] = records.map((record) => ({
          ...record,
          _source: "server",
          _turnTapeId: tapeId,
          _turnTapeOrdinal: recordOrdinal,
          _recordOrdinal: recordOrdinal,
          _turnTapeComplete: true,
          _payloadDeferred: undefined,
          _payloadBytes: undefined,
          _payloadSha256: undefined,
        }));
        return hydrated;
      }, signal);
    },
    [userId],
  );
  const auxiliaryHydrationRef = useRef<Set<string>>(new Set());
  const auxiliaryScanMarkRef = useRef<Map<string, { ref: ChatMessage[]; len: number }>>(new Map());
  useEffect(() => {
    auxiliaryScanMarkRef.current.clear();
  }, [userId]);
  useEffect(() => {
    const scanAuxiliary = () => {
      const marks = auxiliaryScanMarkRef.current;
      if (marks.size > socket.size) {
        for (const id of marks.keys()) {
          if (!socket.read(id).sessions.has(id)) marks.delete(id);
        }
      }
      for (const [sessId, session] of socket.entries()) {
        const prev = marks.get(sessId);
        if (prev && prev.ref === session.messages && prev.len === session.messages.length) {
          continue;
        }
        marks.set(sessId, { ref: session.messages, len: session.messages.length });
        for (const message of session.messages) {
          if (
            message._timelineAuxiliary !== "bash-tail" ||
            message._payloadDeferred !== true ||
            typeof message._timelineUnitKey !== "string" ||
            typeof message._turnTapeId !== "string" ||
            typeof message._recordOrdinal !== "number" ||
            !Number.isSafeInteger(message._recordOrdinal)
          ) continue;
          const requestKey = `${userId ?? ""}\0${sessId}\0${message._timelineUnitKey}`;
          if (auxiliaryHydrationRef.current.has(requestKey)) continue;
          auxiliaryHydrationRef.current.add(requestKey);
          void fetchTapeRecordPayload(
            sessId,
            message._turnTapeId,
            message._recordOrdinal,
            {
              recordId: message.id,
              role: message.role,
              ...(typeof message._payloadSha256 === "string"
                ? { contentSha256: message._payloadSha256 }
                : {}),
            },
          ).then((records) => {
            if (records) socket.read(sessId).resolveTimelineAuxiliary(sessId, message._timelineUnitKey!, records);
          }).catch(() => {
            // Clear scan mark so next history/sync can retry this deferred locator.
            marks.delete(sessId);
          }).finally(() => {
            auxiliaryHydrationRef.current.delete(requestKey);
          });
        }
      }
    };
    scanAuxiliary();
    return socket.subscribe(scanAuxiliary);
  }, [fetchTapeRecordPayload, socket, userId]);
  const peekTapeRecordPayload = useCallback<UseChatSocket["peekTapeRecordPayload"]>(
    (sessId, tapeId, recordOrdinal, expected) => {
      if (
        !authRef.current || !sessId || !tapeId ||
        !Number.isInteger(recordOrdinal) || recordOrdinal < 0
      ) return null;
      return deferredPayloadQueueRef.current!.peek(
        tapePayloadCacheKey(userId, sessId, tapeId, recordOrdinal, expected),
      );
    },
    [userId],
  );
  const fetchUserMessagePayload = useCallback<UseChatSocket["fetchUserMessagePayload"]>(
    async (sessId, messageId, expected, signal) => {
      const a = authRef.current;
      if (signal?.aborted || !a || !sessId || !messageId) return null;
      const epoch = a.snapshot().epoch;
      const cacheKey = userPayloadCacheKey(userId, sessId, messageId, expected);
      return deferredPayloadQueueRef.current!.request(cacheKey, async (queueSignal) => {
        const payload = await api.getUserMessagePayload(a, sessId, messageId, queueSignal);
        const { parseTapeRecordPayload } = await import("../lib/chat/tapePayload");
        const records = await parseTapeRecordPayload(payload, expected, queueSignal);
        if (queueSignal.aborted || authRef.current !== a || a.snapshot().epoch !== epoch) {
          throw new DOMException("auth identity changed", "AbortError");
        }
        const hydrated: ChatMessage[] = records.map((record) => ({
          ...record,
          _source: "server",
          _payloadDeferred: undefined,
          _userPayloadDeferred: undefined,
          _payloadBytes: undefined,
          _payloadSha256: undefined,
        }));
        return hydrated;
      }, signal);
    },
    [userId],
  );
  const peekUserMessagePayload = useCallback<UseChatSocket["peekUserMessagePayload"]>(
    (sessId, messageId, expected) => {
      if (!authRef.current || !sessId || !messageId) return null;
      return deferredPayloadQueueRef.current!.peek(
        userPayloadCacheKey(userId, sessId, messageId, expected),
      );
    },
    [userId],
  );
  const storedMaxSeq = useCallback(
    (sessId: string | undefined) => (sessId && socket.read(sessId).sessions.get(sessId)?._maxSeq) || 0,
    [socket],
  );
  const storedHistoryRevision = useCallback(
    (sessId: string | undefined) => {
      const value = sessId ? socket.read(sessId).sessions.get(sessId)?._historyRevision : undefined;
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    },
    [socket],
  );
  const removePersisted = useCallback((sessId: string) => {
    sigRef.current.delete(sessId);
    sessionLruOrderRef.current.delete(sessId);
    const st = storeRef.current;
    if (st) {
      void st.deleteSession(sessId).then(() => {
        tabSyncRef.current?.broadcastDeleted(sessId);
      });
    }
  }, []);
  const wipePersistence = useCallback(async () => {
    sigRef.current.clear();
    sessionLruOrderRef.current.clear();
    idbHydratingRef.current.clear();
    deferredPayloadQueueRef.current?.cancelAll();
    const st = storeRef.current;
    if (st) await st.wipe();
  }, []);
  const sendRepoBind = useCallback(
    (sessId: string, agentId: string, version: number) => socket.read(sessId).sendRepoBind(sessId, agentId, version),
    [socket],
  );
  const sendRepoUnbind = useCallback(
    (sessId: string, version: number) => socket.read(sessId).sendRepoUnbind(sessId, version),
    [socket],
  );
  const retryConnectNow = useCallback(
    (label?: string) => socket.current.retryConnectNow(label),
    [socket],
  );

  return useMemo(
    () => ({
      execution: opts.execution,
      localReady: (id: string) => socket.read(id).ws?.readyState === 1 && socket.read(id).relayReady,
      canChangeExecution: (id: string) => socket.read(id).canChangeExecution(id),
      matchesExecution: (id: string) => socket.read(id).matchesExecution(id),
      status: snap.status,
      restoreBannerSessionIds: snap.restoreBannerSessionIds,
      transportPendingSessionIds: snap.transportPendingSessionIds,
      provisioning: snap.provisioning,
      browserOnline: snap.browserOnline,
      version: snap.version,
      metaVersion: snap.metaVersion,
      subscribeLive,
      getLiveVersion,
      readingRef,
      getMessages,
      getSession,
      isSending,
      dispatchStatus,
      ensureSession,
      ensureServerSession,
      removeSession,
      renameSession,
      setSessionModel,
      prepareModelSwitch,
      cancelPendingModelSwitches,
      compactSession,
      switchAgent,
      send,
      stop,
      retryMessage,
      continueInterruptedTurn,
      editQueuedMessage, discardQueuedMessage, claimQueuedSteer, sendQueuedNow,
      setActiveSession,
      setGoalState,
      getTransientNotice,
      respondPermission,
      mergeServerHistory,
      applyDurableLiveFrames,
      runDurableLiveFrameHydration,
      hydrateDurableLiveFrameJournal,
      storedMaxSeq,
      storedHistoryRevision,
      loadOlderHistory,
      loadOlderLiveUnits,
      fetchTapeRecordPayload,
      peekTapeRecordPayload,
      fetchUserMessagePayload,
      peekUserMessagePayload,
      removePersisted,
      hydrateSessionFromStorage,
      wipePersistence,
      sendRepoBind,
      sendRepoUnbind,
      retryConnectNow,
    }),
    [
      snap, opts.execution,
      subscribeLive,
      getLiveVersion,
      getMessages,
      getSession,
      isSending,
      dispatchStatus,
      ensureSession,
      ensureServerSession,
      removeSession,
      renameSession,
      setSessionModel,
      prepareModelSwitch,
      cancelPendingModelSwitches,
      compactSession,
      switchAgent,
      send,
      stop,
      retryMessage,
      continueInterruptedTurn,
      editQueuedMessage, discardQueuedMessage, claimQueuedSteer, sendQueuedNow,
      setActiveSession,
      setGoalState,
      getTransientNotice,
      respondPermission,
      mergeServerHistory,
      applyDurableLiveFrames,
      runDurableLiveFrameHydration,
      hydrateDurableLiveFrameJournal,
      storedMaxSeq,
      storedHistoryRevision,
      loadOlderHistory,
      loadOlderLiveUnits,
      fetchTapeRecordPayload,
      peekTapeRecordPayload,
      fetchUserMessagePayload,
      peekUserMessagePayload,
      removePersisted,
      hydrateSessionFromStorage,
      wipePersistence,
      sendRepoBind,
      sendRepoUnbind,
      retryConnectNow,
    ],
  );
}
