import { isAssistantPrimarySessionId } from "@openclaude/protocol/browser";
import type { SessionMetadataSnapshot } from "../lib/api/systemActionsApi";
import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "../components/ui";
import { ApiError, api, apiErrorMessage, retryTransientRead } from "../lib/api";
import type { ChatMessage } from "../lib/chat/model";
import type { SessionListHandoff } from "../lib/sessionListHandoff";
import type { StoredSession } from "../lib/persist";
import { isHiddenQuickAskSession } from "../lib/quickAskSession";
import { clearSessionServiceTier } from "../lib/sessionServiceTier";
import { reconcileSessionExecution } from "../lib/sessionExecution";
import { clearSessionSwarmMode } from "../lib/sessionSwarmMode";
import type {
  AuthSession,
  Session,
  SessionBatchAction,
  SessionLastOutcome,
  SessionMeta,
  SessionSearchHit,
  User,
} from "../lib/types";
import type { UseChatSocket } from "./useChatSocket";
import { applyHistoryModel, metaToSession, storedToSession } from "./sessionListRows";

/** 历史重拉冷却（S2）：同会话此窗口内只拉一次；过后允许增量重拉（sinceSeq + server-wins 幂等）。*/
const HISTORY_REFETCH_COOLDOWN_MS = 5000;
/** 侧栏列表刷新：对齐站内信，可见标签 60s 一轮。 */
const LIST_POLL_MS = 60_000;
/** 快速连续点击侧栏会话时的窗口与历史请求防抖时长：首次点击零延迟，连点期取消中间态请求。 */
export const RAPID_SESSION_SWITCH_WINDOW_MS = 300;
export const SESSION_HISTORY_SWITCH_DEBOUNCE_MS = 150;

/**
 * 判断 `GET /api/sessions/:id` 落定后是否仍需后台执行 `hydrateDurableLiveFrameJournal`
 * （拉取 `live-units` 及必要时二次 `getSession(0)`）。
 * 已结束的历史会话（`runState === "idle"`、无 `openDispatch`、无本地未决回合且已携带有效
 * `timelineGeneration`/消息）无需再打冷 `live-units` 瀑布；运行中或存在任何未决信号时一律照常拉取。
 */
export function shouldHydrateLiveJournalForHistory(input: {
  detail: {
    openDispatch?: unknown;
    isPartial?: boolean;
    _historyRevisionUnsupported?: boolean;
    timelineGeneration?: number;
    permissionPrompts?: { items?: ReadonlyArray<{ status?: string }> } | null;
    automaticRecoveries?: ReadonlyArray<unknown> | null;
    totalMessageCount?: number;
  };
  messagesLength: number;
  listEntry?: Pick<Session, "runState" | "messageCount"> | undefined;
  localSending?: boolean;
  localHasPendingTurn?: boolean;
  localMessageCount?: number;
}): boolean {
  const {
    detail,
    messagesLength,
    listEntry,
    localSending,
    localHasPendingTurn,
    localMessageCount,
  } = input;
  if (detail.openDispatch) return true;
  if (localSending || localHasPendingTurn) return true;
  if (listEntry?.runState !== "idle") return true;
  if (detail.isPartial === true || detail._historyRevisionUnsupported === true) return true;
  if (
    typeof detail.timelineGeneration !== "number" ||
    !Number.isSafeInteger(detail.timelineGeneration) ||
    detail.timelineGeneration < 1
  ) {
    return true;
  }
  if (detail.permissionPrompts?.items?.some((item) => item.status === "pending")) return true;
  if (Array.isArray(detail.automaticRecoveries) && detail.automaticRecoveries.length > 0) return true;
  const expectedCount = detail.totalMessageCount ?? listEntry.messageCount ?? 0;
  if (messagesLength === 0 && expectedCount > 0 && (localMessageCount ?? 0) === 0) return true;
  return false;
}

/** WS 会话 id（peer.id）：须匹配后端 `[A-Za-z0-9_-]{8,50}`。*/
export function genWsSessionId(): string {
  return `web${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function makeLocalSession(title: string, ownerUserId: string): Session {
  const now = Date.now();
  return {
    id: `local-${now}-${Math.random().toString(36).slice(2, 8)}`,
    title: title || "新对话",
    ownerUserId,
    createdAt: now,
    lastAt: now,
    updatedAt: new Date(now).toISOString(),
    messageCount: 0,
    pinned: false,
    projectId: null,
    runState: "idle",
    lastOutcome: null,
  };
}

/** 分页游标：优先服务端 lastAt，否则从 updatedAt 解析。 */
export function sessionCursorAt(s: Session): number {
  if (typeof s.lastAt === "number" && Number.isFinite(s.lastAt)) return s.lastAt;
  const n = Date.parse(s.updatedAt);
  return Number.isFinite(n) ? n : 0;
}

function isAbortError(e: unknown): boolean {
  return (
    (e instanceof DOMException && e.name === "AbortError") ||
    (e instanceof Error && e.name === "AbortError")
  );
}

function isHiddenSidebarSession(
  s: Pick<Session, "id" | "title">,
  keepId?: string,
): boolean {
  return isHiddenQuickAskSession(s, keepId) || isAssistantPrimarySessionId(s.id);
}

/**
 * 合并侧栏会话：union by id，按 updatedAt 倒序。`incomingWins` 决定重叠项谁覆盖元数据
 * （listSessions=server-wins=true；IndexedDB 注水=本地不覆盖既有=false）。
 */
function upsertSessions(
  cur: Session[],
  incoming: Session[],
  incomingWins: boolean,
  keepId?: string,
): Session[] {
  const map = new Map<string, Session>();
  for (const s of cur) {
    if (!isHiddenSidebarSession(s, keepId)) map.set(s.id, s);
  }
  for (const s of incoming) {
    const prev = map.get(s.id);
    const merged = prev ? (incomingWins ? { ...prev, ...s } : { ...s, ...prev }) : s;
    if (isHiddenSidebarSession(merged, keepId)) {
      map.delete(s.id);
      continue;
    }
    map.set(s.id, merged);
  }
  return [...map.values()].sort((a, b) =>
    a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
  );
}

export type UseSessionListOptions = {
  initialSessionList?: SessionListHandoff;
  demo: boolean;
  auth: AuthSession | null;
  /** AuthSession 稳定引用（= App authRef.current，整个生命周期同一对象）：异步/事件回调用。 */
  authSession: AuthSession;
  user: User | null;
  /** 当前选中 agent id（loadHistory 里 detail.agentId 缺省时的回落归属）。 */
  agentId: string;
  /** WS 引擎稳定句柄（App 在 useChatSocket 调用后回填；经 ref 读最新，避免依赖每帧重建的 chat）。 */
  sockRef: React.MutableRefObject<UseChatSocket | null>;
  /** Aurora 确认/输入对话框（Promise 式，App 的 useConfirm/usePrompt 注入 —— 数据层不持有 UI）。 */
  confirmDialog: (opts: {
    title: string;
    body?: React.ReactNode;
    confirmText?: string;
    altText?: string;
    danger?: boolean;
  }) => Promise<boolean | "alt">;
  promptText: (opts: { title: string; initial?: string }) => Promise<string | null>;
  /** 清除对话错误横幅（切换/新建会话时）。 */
  clearChatError: () => void;
  /** demo：切会话时换本地 fixture 消息。 */
  onDemoSelect?: (id: string) => void;
  /** 新建会话前的收尾：停 demo 流式回放 + 清空展示消息 + 清错误。 */
  onNewSessionReset: () => void;
  /** 删除会话时的 App 侧存储收尾（demo localStore）。 */
  onDeleteSession?: (id: string) => void;
  /** 删除的是当前活动会话：App 清展示消息 + 错误。 */
  onActiveSessionDeleted: () => void;
  /**
   * URL 会话深链恢复未决（P7 路由）：true 时暂停"自动选中上次会话"——URL 指定 > 最近会话。
   * 深链 resolve/放弃后置 false，自动选中恢复正常判定。
   */
  holdAutoSelect?: boolean;
};

export type UseSessionList = {
  sessions: Session[];
  setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
  activeId: string | undefined;
  setActiveId: React.Dispatch<React.SetStateAction<string | undefined>>;
  selectSession: (id: string) => void;
  newSession: () => void;
  /** 会话模型显式选择的服务端同步入口(App.selectModel 调):选择即挂 per-session
   *  pending 意图 + 单飞串行合并 PATCH。pending 存续期 + 已同步水位之下的 list/detail
   *  载荷,其 modelId 一律视为陈旧不应用 —— 同时拦「旧响应迟到盖回」与「连续快选
   *  PATCH 倒序落库」两类竞态(Codex 审 MAJOR ×2)。失败解除 pending(本地意图保留,
   *  服务端有旧值则 server-wins 盖回可重选)。*/
  queueModelPatch: (sessId: string, modelId: string) => void;
  /** IndexedDB 注水回调（喂给 useChatSocket.onHydrated）。 */
  onHydrated: (stored: StoredSession[]) => void;
  renameSessionPrompt: (s: Session) => Promise<void>;
  deleteSessionConfirm: (s: Session) => Promise<void>;
  togglePinSession: (s: Session) => Promise<void>;
  moveSessionToProject: (s: Session, projectId: string | null) => Promise<void>;
  toggleArchiveSession: (s: Session) => Promise<void>;
  /** 批量归档 / 取消归档 / 删除 / 移动。删除会二次确认并写明条数。 */
  batchUpdateSessions: (
    ids: string[],
    action: SessionBatchAction,
    projectId?: string | null,
  ) => Promise<void>;
  /** 滚到底部：`before=<最老一条 lastAt>` 追加去重。没有 nextCursor 则停。 */
  loadMoreSessions: () => Promise<void>;
  hasMoreSessions: boolean;
  loadingMoreSessions: boolean;
  /** 上一次 loadMoreSessions 失败（hasMore 保持 true 允许重试；侧栏据此显示「点击重试」）。 */
  loadMoreError: boolean;
  /** 展开「已归档」时用 includeArchived=1 拉取并合并。 */
  loadArchivedSessions: () => Promise<void>;
  loadingArchived: boolean;
  /** 服务端全文搜索（消息命中）。调用方负责防抖与 AbortController；`includeArchived` 跟随侧栏「已归档」展开态（S-10）。 */
  searchSessionMessages: (
    q: string,
    signal: AbortSignal,
    projectId?: string | null,
    includeArchived?: boolean,
  ) => Promise<SessionSearchHit[]>;
  applySessionMetadata: (metadata: SessionMetadataSnapshot) => void;
  applySessionTerminal: (
    sessId: string,
    terminal: { lastOutcome: SessionLastOutcome; lastErrorCode: string | null; endedAt?: number } | null,
  ) => void;
  /** 登出/登录时的整体重置：清列表与选中、清已拉历史标记、允许重新自动选中最近会话。 */
  reset: () => void;
  /** listSessions 已落定（成功或失败）：URL 深链恢复据此判定"会话确实不存在"。 */
  serverListSettled: boolean;
  initialListStatus: "loading" | "ready" | "error";
  retryInitialList: () => void;
  /** 当前活动会话的 canonical history 请求仍在途。用于避免慢响应期间误显空会话。 */
  historyLoading: boolean;
  /** The list has landed but this commit's auto-select effect hasn't started the GET yet. */
  autoSelectPending: boolean;
  /** 当前活动会话的 canonical history 请求已至少落定一次（成功或 404）。 */
  historySettled: boolean;
  /** GET 失败且按 sessionId+token 隔离。404 不算失败。 */
  historyError: { sessionId: string; token: number; message: string } | null;
  /** 直接重拉当前会话历史，不走 selectSession（同 activeId 会提前返回）。 */
  retryHistory: (id: string) => void;
  loadHistory: (id: string, opts?: { force?: boolean }) => Promise<void>;
};

/**
 * 侧栏会话列表域（从 App.tsx 整体收口，语义逐条保留）：
 * - 列表权威合并：IndexedDB 注水（本地不覆盖既有）+ listSessions（server-wins）；
 * - 按需拉取单会话 server 历史合并进 WS service（防并发 + 短时去重，冷却过后允许增量重拉）；
 * - 登录后自动选中"上次会话"仅做一次（autoSelectedRef）；
 * - rename/delete 一次收口三个持有方（App state + WS service/IndexedDB + 服务端）。
 * UI（确认/输入对话框）与 chat 展示态（demo messages/chatError）经回调注入，
 * 本 hook 不反向依赖渲染层。
 */
export function useSessionList(opts: UseSessionListOptions): UseSessionList {
  const { demo, auth, user, agentId, holdAutoSelect = false } = opts;
  const userId = user?.id ?? null;
  // 回调/句柄经 ref 镜像：App 每渲染可能传新闭包，这里始终读最新版本而不进 useCallback
  // 依赖（保持 selectSession/newSession 依赖面与拆分前一致；useChatSocket persistRef 同款）。
  const confirmedMetadata = useRef(new Map<string, SessionMetadataSnapshot>());
  /** 重命名 PATCH 未落地期间的本地标题：此前已发出的列表请求带回旧标题，不能盖掉它(#1240)。 */
  const pendingTitles = useRef(new Map<string, string>());
  const executionUploadsRef = useRef(new Set<string>());
  const cbRef = useRef(opts);
  cbRef.current = opts;
  const toast = useToast();

  // demo 模式按需动态加载 ../lib/demo，消除 Vite INEFFECTIVE_DYNAMIC_IMPORT 警告并瘦身首屏闭包。
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!demo) return;
    let cancelled = false;
    void import("../lib/demo").then(({ DEMO_SESSIONS }) => {
      if (cancelled) return;
      setSessions((cur) => (cur.length > 0 ? cur : DEMO_SESSIONS));
      setActiveId((cur) => cur ?? DEMO_SESSIONS[0]?.id);
    });
    return () => {
      cancelled = true;
    };
  }, [demo]);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  // 历史拉取守卫（S2）：语义从"整页生命周期只拉一次"改为"只防并发 + 短时重复"。
  //  - historyFetchingRef：正在拉取的会话（防并发重入）；
  //  - historyFetchedAtRef：上次拉取时刻，HISTORY_REFETCH_COOLDOWN_MS 内不重拉。
  // 冷却过后允许重拉：sinceSeq 增量 + server-wins 合并幂等、重拉无副作用，这样切回前台/
  // 重连后重新选中会话能增量补齐（旧的永久守卫会让锁屏后再选中的会话拿不到新内容）。
  const historyFetchingRef = useRef<Map<string, number>>(new Map());
  const historyAbortRef = useRef<Map<string, AbortController>>(new Map());
  const historyRequestTokenRef = useRef(0);
  const selectHistoryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastUserSwitchAtRef = useRef(0);
  const [historyLoadingTokens, setHistoryLoadingTokens] = useState<Map<string, number>>(
    () => new Map(),
  );
  const [historySettledIds, setHistorySettledIds] = useState<Set<string>>(() => new Set());
  const [historyErrorBySession, setHistoryErrorBySession] = useState<
    Map<string, { token: number; message: string }>
  >(() => new Map());
  const historyFetchedAtRef = useRef<Map<string, number>>(new Map());
  // 登录后是否已自动选中"上次会话"（仅做一次：避免覆盖用户随后的显式新建/切换/删除）。
  const autoSelectedRef = useRef(false);
  // 当前登录 user id 的实时镜像：异步历史请求 await 后比对，防登出/换号后 stale 响应
  // 把上一个用户的历史污染进单例 WS service / 写进新用户的 IndexedDB 命名空间（隐私）。
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = user?.id ?? null;
  // 会话模型显式选择的同步状态(sessId → {floor, pending, inflight}),见 queueModelPatch 注释:
  //  - floor:已确认落库的 PATCH 返回 updatedAt(取 max)。低于它的载荷 modelId 视为陈旧。
  //  - pending:最新未落库的显式选择。存续期内一切载荷 modelId 不应用(本地意图优先);
  //    也是"连选合并"的载体 —— 单飞循环每轮取最新 pending,旧值绝不出网,写天然串行无倒序。
  //  - inflight:单飞闸(同会话同时至多一个 PATCH 在途)。
  const terminalFillRef = useRef<Map<string, { endedAt: number; serverSettled: boolean }>>(
    new Map(),
  );
  const modelSyncRef = useRef<Map<string, { floor: number; pending?: string; inflight: boolean }>>(
    new Map(),
  );
  /** 载荷里的 modelId 是否应被应用(false=pending 存续或低于已确认水位 → 陈旧/被本地意图压制)。*/
  const modelPayloadFresh = useCallback((sessId: string, payloadUpdatedAt: number): boolean => {
    const st = modelSyncRef.current.get(sessId);
    if (!st) return true;
    if (st.pending !== undefined) return false;
    return payloadUpdatedAt >= st.floor;
  }, []);
  const queueModelPatch = useCallback((sessId: string, modelId: string) => {
    const owner = userIdRef.current;
    const authAtStart = cbRef.current.authSession;
    const epochAtStart = authAtStart.snapshot().epoch;
    let st = modelSyncRef.current.get(sessId);
    if (!st) {
      st = { floor: 0, inflight: false };
      modelSyncRef.current.set(sessId, st);
    }
    st.pending = modelId; // 选择即挂意图:从此刻起载荷 modelId 被压制,无窗口
    if (st.inflight) return; // 在途 PATCH 完成后单飞循环会取走最新 pending
    st.inflight = true;
    void (async () => {
      try {
        while (st.pending !== undefined) {
          if (
            userIdRef.current !== owner ||
            cbRef.current.authSession !== authAtStart ||
            authAtStart.snapshot().epoch !== epochAtStart
          ) {
            st.pending = undefined;
            break;
          }
          const v = st.pending;
          try {
            const r = await api.patchSessionModel(authAtStart, sessId, v);
            if (
              userIdRef.current !== owner ||
              cbRef.current.authSession !== authAtStart ||
              authAtStart.snapshot().epoch !== epochAtStart
            ) {
              st.pending = undefined;
              break;
            }
            if (r.updatedAt > st.floor) st.floor = r.updatedAt;
            if (st.pending === v) st.pending = undefined; // 期间无更新选择 → 收敛
          } catch (err) {
            // 失败(404 行未建/网络/5xx):
            //  - pending 仍是本值 → 解除并退出(本地意图仍在侧栏/socket/IndexedDB;服务端有
            //    旧值则下次 list server-wins 盖回可重选,行未建则由建行 PUT/收敛 PATCH 落地);
            //  - pending 已被更新(失败期间用户又选了新值)→ **继续循环把最新意图发出去**,
            //    绝不 break —— 否则新 pending 永不出网且永久压制服务端载荷(Codex 审 MAJOR)。
            if (st.pending === v) {
              st.pending = undefined;
              if (userIdRef.current === owner && cbRef.current.authSession === authAtStart &&
                  authAtStart.snapshot().epoch === epochAtStart && activeIdRef.current === sessId &&
                  !(err instanceof ApiError && err.status === 404)) {
                toast("模型选择未能同步，重新打开对话时可能恢复原模型。", "info");
              }
              break;
            }
          }
        }
      } finally {
        st.inflight = false;
      }
    })();
  }, [toast]);

  // IndexedDB 注水回调：把本地会话填进侧栏（本地优先；随后 listSessions server-wins 覆盖元数据）。
  const onHydrated = useCallback(
    (stored: StoredSession[]) => {
      if (!userId || stored.length === 0) return;
      const local = stored.map((s) => storedToSession(s, userId));
      setSessions((cur) => upsertSessions(cur, local, false, activeIdRef.current));
    },
    [userId],
  );

  // 按需拉取单会话 server canonical 历史并合并进 WS service（server-wins / id 幂等）。
  // 经稳定 sockRef 调用历史方法，避免依赖每帧重建的 chat 引用。
  const loadHistory = useCallback(
    async (id: string, opts?: { force?: boolean }) => {
      const owner = userIdRef.current;
      if (!auth || !owner) return;
      if (!opts?.force && historyFetchingRef.current.has(id)) return; // 并发中：不重入
      const lastAt = historyFetchedAtRef.current.get(id) ?? 0;
      if (!opts?.force && Date.now() - lastAt < HISTORY_REFETCH_COOLDOWN_MS) return; // 短时重复：不重拉
      if (opts?.force) {
        const prev = historyAbortRef.current.get(id);
        if (prev) {
          historyAbortRef.current.delete(id);
          prev.abort(new DOMException("superseded by forced history reload", "AbortError"));
        }
        setHistorySettledIds((current) => {
          if (!current.has(id)) return current;
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
      const requestToken = ++historyRequestTokenRef.current;
      historyFetchingRef.current.set(id, requestToken);
      const controller = new AbortController();
      historyAbortRef.current.set(id, controller);
      setHistoryLoadingTokens((current) => {
        const next = new Map(current);
        next.set(id, requestToken);
        return next;
      });
      try {
        const sockBeforeFetch = cbRef.current.sockRef.current;
        if (
          sockBeforeFetch &&
          !sockBeforeFetch.getSession?.(id) &&
          sockBeforeFetch.hydrateSessionFromStorage
        ) {
          await sockBeforeFetch.hydrateSessionFromStorage(id);
          if (userIdRef.current !== owner || historyFetchingRef.current.get(id) !== requestToken) {
            return;
          }
        }
        const sinceSeq = cbRef.current.sockRef.current?.storedMaxSeq(id) ?? 0;
        const sinceHistoryRevision = cbRef.current.sockRef.current?.storedHistoryRevision(id);
        // 弱网 / 网关抖动:先静默重试,仍失败才显示「会话加载失败」(OCV5-421)。
        const detail = await retryTransientRead(
          () =>
            api.getSession(
              cbRef.current.authSession,
              id,
              sinceSeq,
              sinceHistoryRevision,
              undefined,
              { signal: controller.signal },
            ),
          () => userIdRef.current === owner && historyFetchingRef.current.get(id) === requestToken,
        );
        // await 期间换号、reset 或删除会话 → 丢弃旧响应，绝不污染当前会话/IndexedDB。
        if (userIdRef.current !== owner || historyFetchingRef.current.get(id) !== requestToken)
          return;
        const msgs = Array.isArray(detail.messages) ? (detail.messages as ChatMessage[]) : [];
        // 会话模型陈旧载荷拦截:pending 意图存续/低于已确认写水位的 detail,其 modelId
        // 不应用(消息合并照常 —— socket 有自己的版本护栏)。
        const freshModelId =
          typeof detail.updatedAt === "number" && modelPayloadFresh(id, detail.updatedAt)
            ? detail.modelId
            : undefined;
        cbRef.current.sockRef.current?.mergeServerHistory({
          sessId: id,
          agentId: detail.agentId || agentId,
          messages: msgs,
          full: !detail.isPartial,
          maxSeq: detail.maxSeq,
          // 热尾巴:server 可能只回 `_seq > archivedThroughSeq` 的一截;透传水位/计数,
          // full 合并才不丢本地已归档旧行,并记录归档计数供 UI 展示。
          archivedThroughSeq: detail.archivedThroughSeq,
          archivedCount: detail.archivedCount,
          serverUpdatedAt: detail.updatedAt,
          modelId: freshModelId,
          historyRevision: detail.historyRevision,
          timelineGeneration: detail.timelineGeneration,
          timelineCursor: detail.timelineCursor,
          timelineHasMore: detail.timelineHasMore,
          timelineSnapshotMaxSeq: detail.timelineSnapshotMaxSeq,
          invalidateHistoryCache: detail._historyRevisionUnsupported === true,
          openDispatch: detail.openDispatch,
          automaticRecoveries: detail.automaticRecoveries,
          permissionPrompts: detail.permissionPrompts,
        });
        // Canonical GET is enough to dismiss the history skeleton. Journal
        // hydrate is a background fill — awaiting it used to pin
        // 「正在加载会话内容…」for as long as live-frames hung.
        if (historyFetchingRef.current.get(id) === requestToken) {
          setHistoryLoadingTokens((current) => {
            if (current.get(id) !== requestToken) return current;
            const next = new Map(current);
            next.delete(id);
            return next;
          });
        }
        const liveSocket = cbRef.current.sockRef.current;
        const localSess = liveSocket?.getSession?.(id);
        const listEntry = sessionsRef.current.find((s) => s.id === id);
        const needsLiveJournalHydrate = shouldHydrateLiveJournalForHistory({
          detail,
          messagesLength: msgs.length,
          listEntry,
          localSending: Boolean(liveSocket?.isSending?.(id)),
          localHasPendingTurn: Boolean(
            localSess?._sendingInFlight ||
              localSess?._activeClientMessageId ||
              liveSocket?.dispatchStatus?.(id),
          ),
          localMessageCount: localSess?.messages.length ?? 0,
        });
        if (liveSocket?.hydrateDurableLiveFrameJournal && needsLiveJournalHydrate) {
          const hydrateAuth = cbRef.current.authSession;
          const hydrateEpoch = hydrateAuth.snapshot().epoch;
          const hydrateOwnerCurrent = () =>
            userIdRef.current === owner &&
            cbRef.current.authSession === hydrateAuth &&
            hydrateAuth.snapshot().epoch === hydrateEpoch;
          void liveSocket
            .hydrateDurableLiveFrameJournal(
              id,
              (after) => api.getSessionLiveFrames(hydrateAuth, id, after, 500),
              async () => {
                if (!hydrateOwnerCurrent()) return;
                const tapeDetail = await api.getSession(hydrateAuth, id, 0);
                if (!hydrateOwnerCurrent()) return;
                const freshTapeModelId =
                  typeof tapeDetail.updatedAt === "number" && modelPayloadFresh(id, tapeDetail.updatedAt)
                    ? tapeDetail.modelId
                    : undefined;
                liveSocket.mergeServerHistory({
                  sessId: id,
                  agentId: tapeDetail.agentId || agentId,
                  messages: Array.isArray(tapeDetail.messages)
                    ? (tapeDetail.messages as ChatMessage[])
                    : [],
                  full: !tapeDetail.isPartial,
                  maxSeq: tapeDetail.maxSeq,
                  archivedThroughSeq: tapeDetail.archivedThroughSeq,
                  archivedCount: tapeDetail.archivedCount,
                  serverUpdatedAt: tapeDetail.updatedAt,
                  modelId: freshTapeModelId,
                  historyRevision: tapeDetail.historyRevision,
                  timelineGeneration: tapeDetail.timelineGeneration,
                  timelineCursor: tapeDetail.timelineCursor,
                  timelineHasMore: tapeDetail.timelineHasMore,
                  timelineSnapshotMaxSeq: tapeDetail.timelineSnapshotMaxSeq,
                  invalidateHistoryCache: tapeDetail._historyRevisionUnsupported === true,
                  automaticRecoveries: tapeDetail.automaticRecoveries,
                  permissionPrompts: tapeDetail.permissionPrompts,
                });
              },
              (query) =>
                api.getSessionLiveUnits(hydrateAuth, id, { n: 20, ...query }),
            )
            .catch(() => {
              /* hydrate degrades internally; a thrown first page must not resurrect the skeleton */
            });
        }
        // 会话级模型选择侧栏回填：server-wins，detail 无值不清本地。
        if (freshModelId) {
          setSessions((current) => applyHistoryModel(current, id, freshModelId));
        }
        historyFetchedAtRef.current.set(id, Date.now());
        setHistorySettledIds((current) => {
          if (current.has(id)) return current;
          const next = new Set(current);
          next.add(id);
          return next;
        });
        setHistoryErrorBySession((current) => {
          const existing = current.get(id);
          if (!existing || existing.token > requestToken) return current;
          const next = new Map(current);
          next.delete(id);
          return next;
        });
      } catch (e) {
        // 404 = 本地新建/未同步会话，打冷却戳避免每次重选空打 404；其他错误不打戳允许立即重试。
        if (
          e instanceof ApiError &&
          e.status === 404 &&
          historyFetchingRef.current.get(id) === requestToken
        ) {
          historyFetchedAtRef.current.set(id, Date.now());
          setHistorySettledIds((current) => {
            if (current.has(id)) return current;
            const next = new Set(current);
            next.add(id);
            return next;
          });
          setHistoryErrorBySession((current) => {
            const existing = current.get(id);
            if (!existing || existing.token > requestToken) return current;
            const next = new Map(current);
            next.delete(id);
            return next;
          });
        } else if (isAbortError(e)) {
          // 切会话或强制重拉主动取消的在途请求不记为 historyError。
        } else if (historyFetchingRef.current.get(id) === requestToken) {
          // 不外露英文/技术原文(如 "Failed to fetch"),统一走面向用户的中文文案。
          const message = apiErrorMessage(e, "会话加载失败，请重试");
          setHistoryErrorBySession((current) => {
            const next = new Map(current);
            next.set(id, { token: requestToken, message });
            return next;
          });
        }
      } finally {
        if (historyFetchingRef.current.get(id) === requestToken) {
          historyFetchingRef.current.delete(id);
        }
        if (historyAbortRef.current.get(id) === controller) {
          historyAbortRef.current.delete(id);
        }
        setHistoryLoadingTokens((current) => {
          if (current.get(id) !== requestToken) return current;
          const next = new Map(current);
          next.delete(id);
          return next;
        });
      }
    },
    // modelPayloadFresh 为稳定 useCallback([]),入 deps 仅为满足 lint,不改重建时机。
    [auth, agentId, modelPayloadFresh],
  );

  const retryHistory = useCallback(
    (id: string) => {
      historyFetchedAtRef.current.delete(id);
      void loadHistory(id, { force: true });
    },
    [loadHistory],
  );

  const clearPendingSelectHistoryTimer = useCallback(() => {
    if (selectHistoryTimerRef.current !== null) {
      clearTimeout(selectHistoryTimerRef.current);
      selectHistoryTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearPendingSelectHistoryTimer(), [clearPendingSelectHistoryTimer]);

  const abortInactiveHistoryFetches = useCallback((keepId?: string) => {
    const abortedIds: string[] = [];
    for (const [sid, controller] of historyAbortRef.current.entries()) {
      if (sid === keepId) continue;
      historyAbortRef.current.delete(sid);
      historyFetchingRef.current.delete(sid);
      abortedIds.push(sid);
      controller.abort(new DOMException("superseded by session switch", "AbortError"));
    }
    if (abortedIds.length > 0) {
      setHistoryLoadingTokens((current) => {
        let changed = false;
        const next = new Map(current);
        for (const sid of abortedIds) {
          if (next.delete(sid)) changed = true;
        }
        return changed ? next : current;
      });
    }
  }, []);

  const selectSessionInternal = useCallback(
    (id: string, opts?: { autoSelect?: boolean }) => {
      if (id === activeId) return;
      clearPendingSelectHistoryTimer();
      cbRef.current.clearChatError();
      setActiveId(id);
      if (demo) {
        cbRef.current.onDemoSelect?.(id);
        return;
      }
      abortInactiveHistoryFetches(id);
      if (opts?.autoSelect) {
        void loadHistory(id);
        return;
      }
      const now = Date.now();
      const isRapidSwitch =
        lastUserSwitchAtRef.current > 0 &&
        now - lastUserSwitchAtRef.current < RAPID_SESSION_SWITCH_WINDOW_MS;
      lastUserSwitchAtRef.current = now;
      if (!isRapidSwitch) {
        // 非 demo：消息来自 WS service 快照；首次单次选中零延迟拉 server 历史合并。
        void loadHistory(id);
        return;
      }
      // 快速连切侧栏时先按需从本地 IDB 秒补水，延后 150ms 再发 REST GET，避免喷发请求风暴。
      const sock = cbRef.current.sockRef.current;
      if (sock && !sock.getSession?.(id) && sock.hydrateSessionFromStorage) {
        void sock.hydrateSessionFromStorage(id);
      }
      selectHistoryTimerRef.current = setTimeout(() => {
        selectHistoryTimerRef.current = null;
        if (activeIdRef.current !== id) return;
        void loadHistory(id);
      }, SESSION_HISTORY_SWITCH_DEBOUNCE_MS);
    },
    [activeId, demo, loadHistory, clearPendingSelectHistoryTimer, abortInactiveHistoryFetches],
  );

  const selectSession = useCallback(
    (id: string) => selectSessionInternal(id),
    [selectSessionInternal],
  );

  const newSession = useCallback(() => {
    clearPendingSelectHistoryTimer();
    lastUserSwitchAtRef.current = 0;
    cbRef.current.onNewSessionReset();
    if (demo) {
      const s = makeLocalSession("新对话", "demo");
      setSessions((c) => [s, ...c]);
      setActiveId(s.id);
      return;
    }
    if (!userId) return;
    // 新建按钮只进入空白草稿态，首次发送再创建，先封住迟到 listSessions 自动选中。
    autoSelectedRef.current = true;
    setActiveId(undefined);
  }, [demo, userId, clearPendingSelectHistoryTimer]);

  // listSessions 是否已落定（成功或失败都算）：URL 深链恢复用它判定"等无可等"。
  const [serverListSettled, setServerListSettled] = useState(false);
  const [rawInitialListStatus, setInitialListStatus] = useState<"loading" | "ready" | "error">("loading");
  const [hasMoreSessions, setHasMoreSessions] = useState(true);
  const [loadingMoreSessions, setLoadingMoreSessions] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [loadingArchived, setLoadingArchived] = useState(false);
  const nextCursorRef = useRef<number | undefined>(undefined);
  const loadMoreInflightRef = useRef(false);
  const archivedFetchedRef = useRef(false);
  const listRefreshInflightRef = useRef<object | null>(null);
  const listGenerationRef = useRef(0);

  const mapListMetas = useCallback(
    (metas: SessionMeta[]): Session[] => {
      if (!userId) return [];
      // Server-recorded environments overwrite the routing cache; local-only
      // pins (older clients, a lost first-send PATCH) are uploaded once.
      const uploads = new Map(reconcileSessionExecution(userId, metas).map((u) => [u.id, u.deviceId]));
      for (const [id, deviceId] of uploads) {
        if (executionUploadsRef.current.has(id)) continue;
        executionUploadsRef.current.add(id);
        void api.patchSessionMeta(cbRef.current.authSession, id, { executionDeviceId: deviceId })
          .catch(() => executionUploadsRef.current.delete(id));
      }
      return metas.map((m) => {
        const payloadUpdatedAt = m.updatedAt;
        const confirmed = confirmedMetadata.current.get(m.id);
        if (confirmed && m.updatedAt < confirmed.updatedAt) m = { ...m, ...confirmed };
        else confirmedMetadata.current.set(m.id, { id: m.id, title: m.title, pinned: m.pinned === true, updatedAt: m.updatedAt });
        const pendingTitle = pendingTitles.current.get(m.id);
        if (pendingTitle !== undefined) m = { ...m, title: pendingTitle };
        const s = metaToSession(m, userId);
        const pinned = uploads.get(m.id);
        if (pinned) s.executionDeviceId = pinned;
        if (s.modelId !== undefined && !modelPayloadFresh(m.id, payloadUpdatedAt)) {
          const { modelId: _stale, ...rest } = s;
          return rest;
        }
        return s;
      });
    },
    [userId, modelPayloadFresh],
  );

  const refreshSessionList = useCallback(
    async (opts?: { initial?: boolean; cancelled?: () => boolean; handoff?: SessionListHandoff }) => {
      if (demo || !auth || !userId) return;
      if (listRefreshInflightRef.current && !opts?.initial) return;
      const request = {};
      const generation = listGenerationRef.current;
      const isCurrent = () => generation === listGenerationRef.current && !opts?.cancelled?.();
      listRefreshInflightRef.current = request;
      try {
        const session = cbRef.current.authSession;
        const handoff = opts?.handoff?.take(session, userId);
        const epoch = handoff ? session.snapshot().epoch : undefined;
        let metas = await (handoff?.request ?? api.listSessions(session));
        if (!isCurrent()) return false;
        if (handoff && !handoff.current()) {
          // A token refresh can supersede the early read without changing
          // accounts. Reissue normally; never adopt rows across identities.
          if (session !== cbRef.current.authSession || session.snapshot().epoch !== epoch ||
              userIdRef.current !== userId) return false;
          metas = await api.listSessions(session);
          if (!isCurrent() || session !== cbRef.current.authSession ||
              session.snapshot().epoch !== epoch || userIdRef.current !== userId) return false;
        }
        for (const m of metas) {
          if (m.runState !== "running") {
            const fill = terminalFillRef.current.get(m.id);
            if (fill) fill.serverSettled = true;
          }
        }
        const server = mapListMetas(metas);
        setSessions((cur) => upsertSessions(cur, server, true, activeIdRef.current));
        setInitialListStatus("ready");
        if (opts?.initial) {
          nextCursorRef.current = undefined;
          setHasMoreSessions(server.length > 0);
        }
      } catch {
        // 首次拉取失败记 error（供无缓存侧栏展示重试），既有缓存会话照常保留。
        if (isCurrent() && opts?.initial) {
          setInitialListStatus((cur) => (cur === "ready" ? "ready" : "error"));
        }
      } finally {
        if (listRefreshInflightRef.current === request) listRefreshInflightRef.current = null;
      }
      return isCurrent();
    },
    [demo, auth, userId, mapListMetas],
  );

  const retryInitialList = useCallback(() => {
    if (demo || !auth || !userId) return;
    setInitialListStatus("loading");
    void refreshSessionList({ initial: true }).then((settled) => {
      if (settled) setServerListSettled(true);
    });
  }, [demo, auth, userId, refreshSessionList]);

  // 登录后用 listSessions 填侧栏（server-wins），仅依赖 userId 避免每轮扣费 refreshMe() 重拉。
  useEffect(() => {
    if (demo || !auth || !userId) return;
    let cancelled = false;
    refreshSessionList({ initial: true, cancelled: () => cancelled, handoff: cbRef.current.initialSessionList }).then(settled => {
      if (settled && !cancelled) setServerListSettled(true);
    });
    return () => {
      cancelled = true;
    };
  }, [demo, auth, userId, refreshSessionList]);

  // 可见标签 60s 轮询 + 切回前台/窗口 focus 立即重拉。hidden 不打；未登录/demo 不拉。
  // upsertSessions union 保住已 loadMore 的行，不重置分页游标。
  useEffect(() => {
    if (demo || !auth || !userId) return;
    let cancelled = false;
    const refresh = () => refreshSessionList({ cancelled: () => cancelled });
    const tick = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const timer = window.setInterval(tick, LIST_POLL_MS);
    const onVis = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const onFocus = () => {
      void refresh();
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onFocus);
    };
  }, [demo, auth, userId, refreshSessionList]);

  // 登录后自动恢复上次会话（[0]=最近），仅执行一次（autoSelectedRef），不覆盖后续新建/切换/删除。
  useEffect(() => {
    if (demo || !auth || holdAutoSelect || autoSelectedRef.current) return;
    if (activeId !== undefined) {
      autoSelectedRef.current = true;
      return;
    }
    if (sessions.length === 0) return;
    autoSelectedRef.current = true;
    selectSessionInternal(sessions[0].id, { autoSelect: true });
  }, [demo, auth, holdAutoSelect, activeId, sessions, selectSessionInternal]);

  const applySessionMetadata = useCallback((metadata: SessionMetadataSnapshot) => {
    if (!cbRef.current.user || cbRef.current.demo) return;
    const previous = confirmedMetadata.current.get(metadata.id);
    if (previous && previous.updatedAt > metadata.updatedAt) return;
    confirmedMetadata.current.set(metadata.id, metadata);
    setSessions(current => current.map(session => session.id === metadata.id
      ? { ...session, title: metadata.title, pinned: metadata.pinned, updatedAt: new Date(metadata.updatedAt).toISOString() } : session));
    cbRef.current.sockRef.current?.renameSession(metadata.id, metadata.title);
  }, []);

  // rename 一次收口三个持有方:App state(侧栏)+ WS service/IndexedDB + 服务端 canonical。
  // 此前只改 App state → listSessions server-wins 下次直接盖回旧标题(纯本地幻觉)。
  const renameSessionPrompt = async (s: Session) => {
    const owner = userIdRef.current;
    const authAtStart = cbRef.current.authSession;
    const epochAtStart = authAtStart.snapshot().epoch;
    const isOwnerCurrent = () =>
      userIdRef.current === owner &&
      cbRef.current.authSession === authAtStart &&
      authAtStart.snapshot().epoch === epochAtStart;
    const t = (await cbRef.current.promptText({ title: "重命名会话", initial: s.title }))?.trim();
    if (!isOwnerCurrent()) return;
    if (!t || t === s.title) return;
    setSessions((c) => c.map((x) => (x.id === s.id ? { ...x, title: t } : x)));
    if (!demo) {
      cbRef.current.sockRef.current?.renameSession(s.id, t);
      // PATCH 落地前用 pendingTitles 钉住乐观标题，落地后按服务端 updatedAt 记入 confirmedMetadata（#1240）。
      pendingTitles.current.set(s.id, t);
      try {
        const res = await api.patchSessionTitle(authAtStart, s.id, t);
        if (!isOwnerCurrent()) return;
        const prev = confirmedMetadata.current.get(s.id);
        if (typeof res?.updatedAt === "number" && (!prev || prev.updatedAt <= res.updatedAt)) {
          // 标题 PATCH 只为标题背书：置顶沿用最近一次已确认的值，没有才用本地值。
          confirmedMetadata.current.set(s.id, { id: s.id, title: t, pinned: prev ? prev.pinned : s.pinned === true, updatedAt: res.updatedAt });
        }
        if (pendingTitles.current.get(s.id) === t) pendingTitles.current.delete(s.id);
      } catch (e) {
        if (!isOwnerCurrent()) return;
        if (pendingTitles.current.get(s.id) === t) pendingTitles.current.delete(s.id);
        // 服务端失败立即回滚三个持有方并告知用户可重试（USL-01）。
        setSessions((c) => c.map((x) => (x.id === s.id ? { ...x, title: s.title } : x)));
        cbRef.current.sockRef.current?.renameSession(s.id, s.title);
        console.warn("patchSessionTitle failed", e);
        toast("重命名失败，已恢复原标题", "error");
      }
    }
  };

  const deleteSessionConfirm = async (s: Session) => {
    const owner = userIdRef.current;
    const authAtStart = cbRef.current.authSession;
    const epochAtStart = authAtStart.snapshot().epoch;
    const isOwnerCurrent = () =>
      userIdRef.current === owner &&
      cbRef.current.authSession === authAtStart &&
      authAtStart.snapshot().epoch === epochAtStart;
    const title = s.title || "新对话";
    const ok = await cbRef.current.confirmDialog({
      title: "删除该会话？",
      body: `「${title}」的本地与云端记录都将删除，不可恢复。`,
      confirmText: "删除",
      danger: true,
    });
    if (!ok || !isOwnerCurrent()) return;
    cbRef.current.onDeleteSession?.(s.id);
    clearSessionServiceTier(s.id);
    clearSessionSwarmMode(s.id);
    historyFetchedAtRef.current.delete(s.id);
    historyFetchingRef.current.delete(s.id);
    setHistoryLoadingTokens((current) => {
      if (!current.has(s.id)) return current;
      const next = new Map(current);
      next.delete(s.id);
      return next;
    });
    setHistorySettledIds((current) => {
      if (!current.has(s.id)) return current;
      const next = new Set(current);
      next.delete(s.id);
      return next;
    });
    modelSyncRef.current.delete(s.id);
    setSessions((c) => c.filter((x) => x.id !== s.id));
    if (s.id === activeId) {
      setActiveId(undefined);
      cbRef.current.onActiveSessionDeleted();
    }
    if (!demo) {
      cbRef.current.sockRef.current?.removeSession(s.id);
      cbRef.current.sockRef.current?.removePersisted(s.id); // 清 IndexedDB 本地副本
      // 服务端删除失败立即重拉列表并提示，避免刷新后诡异复活（USL-02）。
      try {
        await api.deleteSession(authAtStart, s.id);
        if (!isOwnerCurrent()) return;
      } catch (e) {
        if (!isOwnerCurrent()) return;
        console.warn("deleteSession failed", e);
        toast("删除失败，该会话仍保留在云端，已刷新列表", "error");
        void refreshSessionList();
        return;
      }
    }
    // 删除成功要有回执(UI-SPEC §6 #22):行从侧栏消失不等于删掉了,云端失败时上面另有错误提示。
    toast(`已删除「${title}」`, "success");
  };

  const patchSessionMetaOptimistic = async (
    s: Session,
    patch: { pinned?: boolean; projectId?: string | null; archived?: boolean },
    next: Session,
  ) => {
    const owner = userIdRef.current;
    const authAtStart = cbRef.current.authSession;
    const epochAtStart = authAtStart.snapshot().epoch;
    setSessions((c) => c.map((x) => (x.id === s.id ? next : x)));
    if (demo) return;
    try {
      await api.patchSessionMeta(authAtStart, s.id, patch);
    } catch (e) {
      if (
        userIdRef.current !== owner ||
        cbRef.current.authSession !== authAtStart ||
        authAtStart.snapshot().epoch !== epochAtStart
      ) {
        return;
      }
      setSessions((c) => c.map((x) => (x.id === s.id ? s : x)));
      console.warn("patchSessionMeta failed", e);
      toast("操作失败，已恢复", "error");
    }
  };

  const togglePinSession = async (s: Session) => {
    const pinned = !s.pinned;
    await patchSessionMetaOptimistic(s, { pinned }, { ...s, pinned });
  };

  const moveSessionToProject = async (s: Session, projectId: string | null) => {
    if ((s.projectId ?? null) === projectId) return;
    await patchSessionMetaOptimistic(s, { projectId }, { ...s, projectId });
  };

  const toggleArchiveSession = async (s: Session) => {
    const archived = !s.archived;
    await patchSessionMetaOptimistic(s, { archived }, { ...s, archived });
  };

  const forgetSessionLocal = (id: string) => {
    clearSessionServiceTier(id);
    clearSessionSwarmMode(id);
    historyFetchedAtRef.current.delete(id);
    historyFetchingRef.current.delete(id);
    const pendingAbort = historyAbortRef.current.get(id);
    if (pendingAbort) {
      historyAbortRef.current.delete(id);
      pendingAbort.abort(new DOMException("session deleted", "AbortError"));
    }
    setHistoryLoadingTokens((current) => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
    setHistorySettledIds((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
    modelSyncRef.current.delete(id);
    cbRef.current.onDeleteSession?.(id);
    if (!demo) {
      cbRef.current.sockRef.current?.removeSession(id);
      cbRef.current.sockRef.current?.removePersisted(id);
    }
  };

  const batchUpdateSessions = async (
    ids: string[],
    action: SessionBatchAction,
    projectId?: string | null,
  ) => {
    const unique = [...new Set(ids)].filter(Boolean);
    if (unique.length === 0) return;
    if (action === "delete") {
      const ok = await cbRef.current.confirmDialog({
        title: `删除 ${unique.length} 条会话？`,
        body: `将删除 ${unique.length} 条会话的本地与云端记录，不可恢复。`,
        confirmText: "删除",
        danger: true,
      });
      if (!ok) return;
    }
    const snapshot = sessions.filter((s) => unique.includes(s.id));
    if (snapshot.length === 0) return;
    const idSet = new Set(unique);
    const deletedActive = action === "delete" && Boolean(activeId && idSet.has(activeId));
    setSessions((c) => {
      if (action === "delete") return c.filter((s) => !idSet.has(s.id));
      return c.map((s) => {
        if (!idSet.has(s.id)) return s;
        if (action === "archive") return { ...s, archived: true };
        if (action === "unarchive") return { ...s, archived: false };
        if (action === "move") return { ...s, projectId: projectId ?? null };
        return s;
      });
    });
    if (deletedActive) {
      setActiveId(undefined);
      cbRef.current.onActiveSessionDeleted();
    }
    if (demo) {
      if (action === "delete") {
        for (const id of unique) forgetSessionLocal(id);
        toast(`已删除 ${unique.length} 条会话`, "success");
      }
      return;
    }
    try {
      await api.batchSessions(cbRef.current.authSession, {
        ids: unique,
        action,
        ...(action === "move" ? { projectId: projectId ?? null } : {}),
      });
      if (action === "delete") {
        for (const id of unique) forgetSessionLocal(id);
        toast(`已删除 ${unique.length} 条会话`, "success");
      }
    } catch (e) {
      setSessions((c) => {
        const map = new Map(c.map((s) => [s.id, s]));
        for (const s of snapshot) map.set(s.id, s);
        return [...map.values()].sort((a, b) =>
          a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
        );
      });
      console.warn("batchSessions failed", e);
      toast("操作失败，已恢复", "error");
    }
  };

  const loadMoreSessions = async () => {
    if (demo || !auth || !userId || loadMoreInflightRef.current || !hasMoreSessions) return;
    const live = sessions.filter((s) => !s.archived);
    const oldest = live.length ? Math.min(...live.map(sessionCursorAt)) : nextCursorRef.current;
    if (oldest == null || oldest <= 0) {
      setHasMoreSessions(false);
      return;
    }
    const generation = listGenerationRef.current;
    loadMoreInflightRef.current = true;
    setLoadingMoreSessions(true);
    try {
      const page = await api.listSessionsPage(cbRef.current.authSession, {
        limit: 50,
        before: nextCursorRef.current ?? oldest,
      });
      if (generation !== listGenerationRef.current) return;
      const incoming = mapListMetas(page.sessions);
      setSessions((cur) => upsertSessions(cur, incoming, true, activeIdRef.current));
      nextCursorRef.current = page.nextCursor;
      setHasMoreSessions(page.nextCursor != null && incoming.length > 0);
      setLoadMoreError(false);
    } catch (e) {
      if (generation !== listGenerationRef.current) return;
      // 失败不再把 hasMore 直接置 false（那会让更早的会话永远拉不到、用户以为「就这么多」，S-08）：
      // 保留 hasMore 允许重试，并暴露 loadMoreError 让侧栏给出「点击重试」。
      console.warn("listSessionsPage failed", e);
      setLoadMoreError(true);
    } finally {
      if (generation === listGenerationRef.current) {
        loadMoreInflightRef.current = false;
        setLoadingMoreSessions(false);
      }
    }
  };

  const loadArchivedSessions = async () => {
    if (demo || !auth || !userId || archivedFetchedRef.current) return;
    const generation = listGenerationRef.current;
    archivedFetchedRef.current = true;
    setLoadingArchived(true);
    try {
      const page = await api.listSessionsPage(cbRef.current.authSession, {
        includeArchived: true,
      });
      if (generation !== listGenerationRef.current) return;
      const incoming = mapListMetas(page.sessions);
      setSessions((cur) => upsertSessions(cur, incoming, true, activeIdRef.current));
    } catch (e) {
      if (generation !== listGenerationRef.current) return;
      archivedFetchedRef.current = false;
      console.warn("loadArchivedSessions failed", e);
      toast("无法加载已归档会话", "error");
    } finally {
      if (generation === listGenerationRef.current) setLoadingArchived(false);
    }
  };

  const searchSessionMessages = async (
    q: string,
    signal: AbortSignal,
    projectId?: string | null,
    includeArchived = false,
  ): Promise<SessionSearchHit[]> => {
    if (demo || !auth || !q.trim()) return [];
    try {
      const res = await api.searchSessions(cbRef.current.authSession, q.trim(), {
        limit: 30,
        includeArchived,
        signal,
        ...(projectId !== undefined ? { projectId } : {}),
      });
      return res.results.filter(
        (hit) => !isHiddenSidebarSession({ id: hit.sessionId, title: hit.title }, activeIdRef.current),
      );
    } catch (e) {
      if (isAbortError(e) || signal.aborted) return [];
      throw e;
    }
  };

  const applySessionTerminal = useCallback(
    (
      sessId: string,
      terminal: { lastOutcome: SessionLastOutcome; lastErrorCode: string | null; endedAt?: number } | null,
    ) => {
      let allowEndedAtFill = false;
      if (terminal?.endedAt != null) {
        const prev = terminalFillRef.current.get(sessId);
        if (!prev || terminal.endedAt > prev.endedAt) {
          terminalFillRef.current.set(sessId, { endedAt: terminal.endedAt, serverSettled: false });
          allowEndedAtFill = true;
        } else {
          allowEndedAtFill = !prev.serverSettled;
        }
      }
      setSessions((c) => {
        let changed = false;
        const next = c.map((x) => {
          if (x.id !== sessId) return x;
          const nextOutcome = terminal ? terminal.lastOutcome : x.lastOutcome;
          const nextCode = terminal ? terminal.lastErrorCode : x.lastErrorCode;
          // 侧栏用时 = createdAt → lastAt。本 tab 刚跑完的回合，列表里的 lastAt 可能还停在回合开始前，
          // 临时补齐防回跳；一旦服务端权威 idle 列表到达校正（serverSettled），重放不再覆盖权威 lastAt。
          const ended =
            allowEndedAtFill && terminal?.endedAt != null && terminal.endedAt > (x.lastAt ?? 0)
              ? { lastAt: terminal.endedAt }
              : null;
          if (
            x.runState === "idle" &&
            x.lastOutcome === nextOutcome &&
            x.lastErrorCode === nextCode
          ) {
            if (!ended) return x;
            changed = true;
            return { ...x, ...ended };
          }
          changed = true;
          return {
            ...x,
            ...ended,
            runState: "idle" as const,
            ...(terminal
              ? {
                  lastOutcome: terminal.lastOutcome,
                  lastErrorCode: terminal.lastErrorCode,
                  unread: true,
                }
              : {}),
          };
        });
        return changed ? next : c;
      });
    },
    [],
  );

  // 登出/登录时的整体重置（App 的 useAuth onClearAuth/onLoginSuccess 经 ref 回填调用）。
  const reset = useCallback(() => {
    clearPendingSelectHistoryTimer();
    lastUserSwitchAtRef.current = 0;
    listGenerationRef.current += 1;
    listRefreshInflightRef.current = null;
    loadMoreInflightRef.current = false;
    confirmedMetadata.current.clear();
    pendingTitles.current.clear();
    historyFetchedAtRef.current.clear();
    historyFetchingRef.current.clear();
    for (const controller of historyAbortRef.current.values()) {
      controller.abort(new DOMException("session store reset", "AbortError"));
    }
    historyAbortRef.current.clear();
    setHistoryLoadingTokens(new Map());
    setHistorySettledIds(new Set());
    setHistoryErrorBySession(new Map());
    terminalFillRef.current.clear();
    modelSyncRef.current.clear();
    autoSelectedRef.current = false; // 下次登录重新自动选中最近会话
    nextCursorRef.current = undefined;
    archivedFetchedRef.current = false;
    setHasMoreSessions(true);
    setLoadingMoreSessions(false);
    setLoadMoreError(false);
    setLoadingArchived(false);
    setSessions([]);
    setActiveId(undefined);
    setServerListSettled(false);
    setInitialListStatus("loading");
  }, [clearPendingSelectHistoryTimer]);

  return {
    sessions,
    setSessions,
    activeId,
    setActiveId,
    selectSession,
    newSession,
    queueModelPatch,
    onHydrated,
    renameSessionPrompt,
    deleteSessionConfirm,
    togglePinSession,
    moveSessionToProject,
    toggleArchiveSession,
    batchUpdateSessions,
    loadMoreSessions,
    hasMoreSessions,
    loadingMoreSessions,
    loadMoreError,
    loadArchivedSessions,
    loadingArchived,
    searchSessionMessages,
    applySessionMetadata,
    applySessionTerminal,
    reset,
    serverListSettled,
    initialListStatus: demo ? ("ready" as const) : rawInitialListStatus,
    retryInitialList,
    historyLoading: activeId !== undefined && historyLoadingTokens.has(activeId),
    autoSelectPending: !demo && !!auth && !holdAutoSelect && !autoSelectedRef.current &&
      activeId === undefined && sessions.length > 0,
    historySettled: activeId !== undefined && historySettledIds.has(activeId),
    historyError: activeId
      ? (() => {
          const row = historyErrorBySession.get(activeId);
          if (!row) return null;
          const loadingToken = historyLoadingTokens.get(activeId);
          if (loadingToken !== undefined && loadingToken > row.token) return null;
          return { sessionId: activeId, token: row.token, message: row.message };
        })()
      : null,
    retryHistory,
    loadHistory,
  };
}
