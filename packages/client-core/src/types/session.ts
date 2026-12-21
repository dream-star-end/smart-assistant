import type {
  AutomaticTurnRecoverySnapshot,
  SessionSnapshot,
} from '@openclaude/protocol/browser'
import type {
  SessionLastOutcomeContract,
  SessionMetaContract,
  SessionRunStateContract,
} from '@openclaude/protocol/httpContractsTypes'

/**
 * 会话。v5 的会话历史权威源是 WS user-chat-bridge（hello/peer + master 侧持久化），
 * REST 列表走 GET /api/sessions/list（SessionMeta → Session）。
 */
/** 会话最近一轮的运行态（listSessions 兜底；本 tab 发送中以 isSending 为准）。 */
export type SessionRunState = SessionRunStateContract;

/** 会话最近一轮终态。null = 从未跑过 turn，侧栏不显示状态点。 */
export type SessionLastOutcome = SessionLastOutcomeContract;


export type Session = {
  id: string;
  title: string;
  ownerUserId: string;
  /** 会话创建时刻（epoch ms）；侧栏整段用时的起点。 */
  createdAt?: number;
  updatedAt: string;
  messageCount: number;
  /** 会话级模型选择(per-session 持久化;缺省 = 未显式选择 → 选择器回落 default_model)。
   *  来源:本地选择写通 / IndexedDB 注水 / listSessions server-wins;App 切会话据此恢复选择器。 */
  modelId?: string;
  /** 置顶。listSessions.pinned；metaToSession 以前丢了，侧栏「置顶」分组依赖它。 */
  pinned?: boolean;
  agentId?: string;
  /** 归属的聊天项目；null/缺省 = 未分组。 */
  projectId?: string | null;
  runState?: SessionRunState;
  lastOutcome?: SessionLastOutcome | null;
  lastErrorCode?: string | null;
  /** 已归档。默认列表不展示；侧栏「已归档」分组展开后可见。 */
  archived?: boolean;
  /** 服务端派生：有终态未看。绿点是否画出仍由 resolveSidebarDot 决定。 */
  unread?: boolean;
  /** 最后一条消息纯文本前 80 字（listSessions 新字段；缺省则会话行不占摘要位）。 */
  lastMessagePreview?: string;
  /** 服务端 lastAt（epoch ms）。分页游标 `before=` 用它；缺省则回落 Date.parse(updatedAt)。 */
  lastAt?: number;
  /** 会话执行环境：null/缺省 = 云端；字符串 = 执行该会话的桌面设备 id（本机）。
   *  服务端持久化，listSessions 返回；本地缓存只作乐观值，以服务端为准。 */
  executionDeviceId?: string | null;
};

/** PATCH /api/sessions/:id 元数据（title / 归属 / 置顶 / 归档 / 执行环境）。后端若换成 /meta，只改 api.patchSessionMeta。 */
export type PatchSessionMetaInput = {
  title?: string;
  projectId?: string | null;
  pinned?: boolean;
  archived?: boolean;
  /** 执行环境：null = 切回云端；字符串 = 桌面设备 id（小写 UUID，否则服务端 400）。 */
  executionDeviceId?: string | null;
};

/** GET /api/sessions/list 可选分页。不传时后端行为与全量列表一致。 */
export type SessionListQuery = {
  limit?: number;
  /** 上一页最老一条的 lastAt（毫秒）。 */
  before?: number;
  includeArchived?: boolean;
};

/** GET /api/sessions/list 分页信封。无参请求也可能带 nextCursor（新后端）。 */
export type SessionListPage = {
  sessions: SessionMeta[];
  nextCursor?: number;
};

/** GET /api/sessions/search 单条命中。 */
export type SessionSearchHit = {
  sessionId: string;
  title: string;
  projectId?: string | null;
  snippet: string;
  matchedAt: number;
  kind: "title" | "message";
  unread?: boolean;
};

export type SessionSearchResponse = {
  results: SessionSearchHit[];
};

export type SessionBatchAction = "archive" | "unarchive" | "delete" | "move";

/** POST /api/sessions/batch */
export type SessionBatchInput = {
  ids: string[];
  action: SessionBatchAction;
  projectId?: string | null;
};

export type SessionBatchResult = {
  ok: true;
  updated: number;
};

export type Message = {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
  traceId?: string;
};

export type ToolCard = {
  id: string;
  title: string;
  status: string;
  evidence?: string[];
};

/**
 * 流式对话处理回调（P4 真实 WS 接入时消费）。本期对话传输未实现，保留类型供 P4/P5。
 */
export type StreamError = { code: string; message: string; requestId?: string };
export type StreamHandlers = {
  onDelta: (text: string) => void;
  onToolCard?: (card: ToolCard) => void;
  onError?: (err: StreamError) => void;
  onDone: (payload: { session: Session; messages: Message[] }) => void;
};

// ─── 会话历史（权威源 = gateway/src/server.ts，非 commercial router） ────────
//
// 注意：这一组端点的 wire 形态是 **camelCase**（gateway 直接序列化 storage 层的
// TS 对象 ClientSessionMeta / ClientSession），与 commercial REST 的 snake_case
// 截然不同 —— 故此处类型不做适配，按 wire 原样透传，供 P4/P5 装载真实会话。
// 鉴权：gateway checkHttpAuth 接受 commercial access JWT（按 `c:<sub>` 分区），
// 因此仍走 Bearer + callWithRefresh。messages 内层结构是 P4/P5 的渲染契约，这里宽松 unknown[]。

/** GET /api/sessions/list → { sessions: SessionMeta[] }。列表项，无 messages。 */
export type SessionMeta = SessionMetaContract;

/**
 * GET /api/sessions/:id（全量或增量）。
 * - 全量（无 since / since≤0）：isPartial=false，messages 为完整数组。
 * - 增量（?since=<seq>&since_history_revision=<rev>）：revision 匹配时 messages
 *   仅含 `_seq > since` 的增量；legacy 行或 revision 缺失/不匹配降级为
 *   isPartial=false + 全量 messages（后端无副作用回填）。
 * maxSeq 由 messages 实算（非 next_seq-1），客户端据此推进游标。
 *
 * 归档(热尾巴)扩展：行体积到顶前 server 会把最老的一截消息搬进归档 chunk，full/增量
 * 两分支的 `messages` 都可能**只含热尾巴**（`_orderSeq > archivedThroughSeq` 的那截）。
 * `archivedThroughSeq` = 已归档的最大 `_orderSeq`（字段名为滚动兼容保留，
 * 见 persist.mergeFullServerWins）；`archivedCount` = 已归档条数（会话总数 = tail + 归档）。
 * 两者可缺省（老后端/未归档会话）→ 按 0 处理。
 */
export type SessionDetail = {
  id: string;
  userId: string;
  agentId: string;
  title: string;
  pinned: boolean;
  createdAt: number;
  lastAt: number;
  messages: unknown[];
  updatedAt: number;
  /** History revision paired with `maxSeq`; absent only on rolling old backends. */
  historyRevision?: number;
  /** Cursor epoch for the one real browser timeline. */
  timelineGeneration?: number;
  /** Opaque exclusive cursor for the next older unified page. */
  timelineCursor?: string | null;
  timelineHasMore?: boolean;
  /** Highest actual durable `_seq` in the page read snapshot. */
  timelineSnapshotMaxSeq?: number;
  /** Client-local marker: incremental request hit a legacy backend and was retried full. */
  _historyRevisionUnsupported?: true;
  isPartial: boolean;
  totalMessageCount: number;
  maxSeq: number;
  /** 会话级模型选择(见 SessionMeta.modelId;detail 回带供 socket 会话镜像 → IndexedDB)。 */
  modelId?: string;
  /** 已归档条数（会话总数 = 返回的 tail 数 + 此值）。缺省=0（未归档/老后端）。*/
  archivedCount?: number;
  /** 已归档的最大 `_orderSeq` 水位；字段名为滚动兼容保留。缺省=0。*/
  archivedThroughSeq?: number;
  automaticRecoveries?: AutomaticTurnRecoverySnapshot[];
  openDispatch?: {
    dispatchId: string;
    clientMessageId: string;
    status: string;
    acceptedAt: number | null;
    lastFrameAt: number | null;
    model?: string;
  };
  /** Optional permission snapshot. Old backends omit it. `responded` = accepted,
   *  not executed. completeness=unavailable means absence is not "all answered". */
  permissionPrompts?: PermissionPromptSnapshotPayload;
};

export type PermissionPromptSnapshotStatus = "pending" | "responded" | "cancelled" | "expired";

export type PermissionPromptSnapshotItem = {
  requestId: string;
  clientMessageId: string | null;
  toolUseId: string | null;
  toolName: string;
  inputJson: Record<string, unknown>;
  inputTruncated?: boolean;
  status: PermissionPromptSnapshotStatus;
  behavior: "allow" | "deny" | null;
  reason: string | null;
  answers: Record<string, string> | null;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
};

export type PermissionPromptSnapshotPayload = {
  items: PermissionPromptSnapshotItem[];
  completeness: "complete" | "truncated" | "unavailable";
  source: "pg" | "runtime";
  lookups?: PermissionPromptSnapshotItem[];
};

export type DurableLiveFrame = {
  recordId: string;
  streamKey: string;
  source: "gateway" | "rollout_import";
  clientMessageId: string | null;
  payload: unknown;
};

export type DurableLiveFramePage = {
  frames: DurableLiveFrame[];
  nextCursor: string | null;
  hasMore: boolean;
  /** Earlier frames exist on the current open dispatch. Old backends omit this. */
  hasMoreBefore?: boolean;
  streamClientMessageIds: string[];
  hasTapeProjection: boolean;
  /** 服务端 tape 投影版本水位(tape 投影流计数,单调递增)。旧后端不带该字段
   * (undefined)时,客户端回退到 hasTapeProjection 一次性布尔自愈。 */
  tapeProjectionVersion?: number;
  /** Same `buildSessionSnapshot` object the WS hello sends (#1200); old backends omit it. */
  snapshot?: SessionSnapshot | null;
};

/** GET /api/sessions/:id/timeline — one exact chronological page containing
 * user, thinking, tool, agent-group and assistant records at equal rank. */
export type SessionTimelinePage = {
  messages: unknown[];
  nextCursor: string | null;
  hasMore: boolean;
  timelineGeneration: number;
  historyRevision: number;
  snapshotMaxSeq: number;
};

/**
 * GET /api/sessions/:id/archive?before=<seq>&limit=<n> → 归档分页（显式点击加载更早历史）。
 * `messages` = `_orderSeq < before` 的最近 `limit` 条归档消息（升序返回）；
 * `oldestSeq` = 本页最老 `_orderSeq`（字段名保留兼容）。
 */
export type SessionArchivePage = {
  messages: unknown[];
  hasMore: boolean;
  oldestSeq: number | null;
  /** History revision captured with this page (rolling old backend may omit). */
  historyRevision?: number;
};

/** 单条记录的真实、脱敏后不可变 JSON payload。 */
export type TapeRecordPayload = {
  bytes: ArrayBuffer;
  contentSha256: string;
  recordId: string;
  role: string;
};

/**
 * PUT /api/sessions/:id 请求体。`_baseSyncedAt` 是乐观并发基线（上次同步到的
 * updatedAt）：服务端若发现 existing.updated_at > _baseSyncedAt → 409 conflict。
 * wire body 上限 2MB（超出 413）；存储层 blob 上限 4MB（post-merge 超出也 413 oversized）。
 */
export type PutSessionInput = {
  agentId?: string;
  title?: string;
  pinned?: boolean;
  createdAt?: number;
  lastAt?: number;
  messages?: unknown[];
  /** 会话级模型选择:仅建行场景携带(服务端 COALESCE,未携带绝不清空既有值)。 */
  modelId?: string;
  _baseSyncedAt?: number;
};

/** PUT /api/sessions/:id 成功响应。 */
export type PutSessionResult =
  | { ok: true; applied: true; updatedAt: number }
  | { ok: true; applied: false; existed: true };
