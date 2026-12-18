/**
 * 会话持久层的存储记录契约（纯类型，零宿主依赖）。
 * 从 `sessionIdbStore.ts` 抽出（OCV5-1167），供 `SessionStorageAdapter` 的任意宿主实现共用。
 */
import type { DispatchClaimChannel } from "./dispatchClaimPolicy";
import type { InboundControlStop, InboundMessage, InboundPermissionResponse } from "./frames";
import type { ChatMessage, ChatRoutingSnapshot } from "./model";

export type SessionPutResult = {
  written: boolean;
  writeEpoch: number;
  newerRemote?: StoredSession;
};

/** A browser turn that has not yet received the server's durable-admission
 * acknowledgement. The exact wire payload is journaled without a count/byte
 * cap so reload/reconnect can replay the same idempotent logical turn. */
export type StoredPendingDispatch = {
  msgId: string;
  payload: InboundMessage;
  enqueuedAt: number;
  /** Insert-only intent, not a transport claim. Also fences reload when the session snapshot lagged. */
  _queueWait?: { activeId?: string; agentId?: string };
  /** Deterministic idempotency key persisted while a swarm steer outcome is in-flight or ambiguous (OCV5-945 B11). */
  _steerPendingKey?: string;
  _steerHasPriorAttempt?: boolean;
  /** Cross-tab exclusive transport claim recorded atomically inside the shared dispatch IDB transaction. */
  _dispatchChannel?: DispatchClaimChannel;
  _dispatchOwnerId?: string;
  _dispatchClaimToken?: string;
  _dispatchClaimedAt?: number;
};

export type StoredPendingDispatchRecord = StoredPendingDispatch & {
  sessId: string;
};

export type StoredPendingControl = {
  kind: "control";
  sessId: string;
  controlId: string;
  controlKind: "stop" | "permission";
  clientMessageId?: string;
  requestId?: string;
  behavior?: "allow" | "deny";
  agentId: string;
  payload:
    | (InboundControlStop & { controlId: string })
    | (InboundPermissionResponse & { controlId: string });
  enqueuedAt: number;
  attempt: number;
  status?: "queued" | "awaiting_receipt" | "persisted";
  /**
   * 仅作服务端围栏的 stop(「正在重试中」软状态下用户按停止):源轮在服务端已终态,这条控制只为
   * 让 master 取消已入队的自动恢复子轮。它**不**代表一个待收尾的在飞 turn:reload 不据此恢复
   * in-flight / 「正在停止…」,回执也不清当前(可能已是下一轮的)发送态。
   */
  fenceOnly?: true;
};

/**
 * 持久化的会话快照。**刻意只持久 reducer 产出的稳定数据 + 断点续传游标**，剥离流式
 * 指针 / Map 等运行期瞬态（注水后由 rebuildIndexes 重建，详见 socket.loadStored）。
 */
export type StoredSession = {
  id: string;
  agentId: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  lastAt: number;
  updatedAt?: number;
  /** OCV5-1150: 跨标签页 IDB 单调递增写纪元，防止双标签页 debounce 过期写覆盖更新快照。 */
  _writeEpoch?: number;
  _lastFrameSeqByKey?: Record<string, number>;
  _lastFrameSeq?: number;
  _frameSeqContainerId?: number;
  _sendingInFlight?: boolean;
  _activeClientMessageId?: string;
  _activeAgentId?: string;
  _dispatchPaused?: boolean;
  _cancelledAutomaticRecoveryIds?: Record<string, true>;
  /** Permission requestIds already settled in this browser; a stale re-sent
   *  `outbound.permission_request` for them must not open a new card. */
  _settledPermissionRequestIds?: Record<string, true>;
  _automaticRecoveryDecisions?: Record<string, true>;
  /** Client-only rejection feedback survives a placeholder preceding history hydration. */
  _recoveryRejectedNotices?: Record<string, { code: string; notice: string }>;
  /** 刷新后仍未裁决的源轮。历史失败 tape 不能把它当成终态否决。 */
  _deferredTerminalErrorClientMessageId?: string;
  _deferredTerminalErrorPaint?: {
    normalized: string;
    text: string;
    detail?: string;
    displayMessage?: string;
    clientMessageId?: string;
    traceId?: string;
  };
  _turnStartedAt?: number;
  _lastFrameAt?: number;
  _maxSeq?: number;
  /** History revision paired with `_maxSeq` for safe incremental reads. */
  _historyRevision?: number;
  /** 归档 `_orderSeq` 水位(字段名为滚动兼容保留)。*/
  _archivedThroughSeq?: number;
  /** 已归档消息条数(会话总数 = tail + 此值;UI"还有 N 条"与"从云端加载"按钮据此)。*/
  _archivedCount?: number;
  _trackerResetAt?: number;
  /** server 时钟域的 tracker reset 截止（见 chat/model.ts 字段注释）,随 reload 保留。*/
  _trackerResetServerTs?: number;
  _localTeardownAt?: number;
  _agentSwitchedAt?: number | null;
  /** 最近一次发送的路由字段快照(model/teamMode/effort);reload 后合成续写复用。 */
  _lastRouting?: ChatRoutingSnapshot;
  /** 会话级模型选择(per-session 持久化;同设备 reload 即时恢复,服务端 canonical 到达后 server-wins)。 */
  _selectedModelId?: string;
  _preparedModelSwitch?: { id: string; targetModel: string };
  _snapshotStream?: { streamKey: string; agentId: string };
  _pendingDispatches?: StoredPendingDispatch[];
  /** Hydration-only view of the exact durable control journal. It is stored in
   * the existing v1 dispatch DB, never inline in the best-effort session row. */
  _pendingControls?: StoredPendingControl[];
  /** Hydration-only view of settled dispatch msgIds from `settled_dispatches` so stale session
   * snapshots never resurrect already-committed steers. */
  _settledDispatchMsgIds?: string[];
};

/** `SessionStorageAdapter` 契约别名（方案 §1.2）。 */
export type StoredSessionRecord = StoredSession;
export type PutSessionResult = SessionPutResult;
