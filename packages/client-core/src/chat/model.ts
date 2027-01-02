/**
 * v5 对话**数据模型**——ChatSession / ChatMessage 的就地可变结构，以及最薄的
 * mutation 原语（addMessage / updateMessage）。
 *
 * 这是 reducer 产出、P5 渲染层消费的**消息对象契约**。形态严格对齐现网 vanilla
 * 的 message 行字段（addMessage extra 字段 + handleOutbound 各 block 分支写入的字段），
 * 这样 P5 的九类卡片渲染器能直接按 role 分派，无需二次适配。
 *
 * 重要：reducer 对 `session.messages` **就地 mutation**（push / 改字段），不每帧
 * 重建数组（streaming delta 频率极高）。订阅侧靠 `version` 单调递增触发重渲。
 */
import { mintMsgId } from "../msgId";
import type {
  AutomaticRetryStatus,
  CollaborationMode,
  CursorContextTier,
  ExpertTeamPayload,
  MessageReplyQuote,
  RoundtableHandoffPayload,
  ServiceTier,
  SwarmSnapshot,
  UserError,
} from "@openclaude/protocol/browser";
import type {
  CallTokenUsageSnapshot,
  TurnTokenUsageSnapshot,
} from "@openclaude/protocol/frames";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import type { MessageUsageDelegate, ReviewVerdict } from "@openclaude/protocol/teamCards";
import type { InboundMessage, MediaRef } from "./frames";
import type { TurnLifecyclePhase } from "./turnLifecycle";
import { isQuickAskSessionId, QUICK_ASK_TITLE_PREFIX } from "../quickAskSession";

/** 用户消息状态机（派生展示，不持久化 'replied'，§9）。*/
export type UserMsgStatus = "sending" | "sent" | "queued" | "read" | "replied" | "error";

/**
 * 本轮非流式阶段状态（会话级软提示的单一权威判别联合，镜像 protocol OutboundTurnStatus）。
 *  - `'compacting'`：CCB 压缩上下文中（数十秒~数分钟无 stream），沿用字符串态不改。
 *  - `{ kind:'retrying' }`：自动重试等待中（模型繁忙/瞬态失败），`retryAt` = 下次尝试的
 *    绝对 epoch ms（断线重连后前端按它重算剩余倒计时，不从完整 delayMs 重头显示）。
 *  `null` = 回到普通流式 / 空闲态。**只驱动软提示 UX，不作业务完成信号**（业务完成走
 *  outbound.message isFinal）。retry 元数据只在 retrying 分支存在，不在其它态漂移。
 */
export type TurnStatusState =
  | "compacting"
  | "waiting_for_user"
  // 引擎冷启动阶段(gateway 权威发射,INC-20260824-FIRST-TEXT-LATENCY):
  // 进程 spawn 中 / 带历史恢复中。首个内容块或后继阶段态到达即被清除。
  | "engine_starting"
  | "engine_resuming"
  | RetryingTurnStatus;

/** `max` 是兼容常量,不是这一轮的实际上限,不拿来显示。`retryStatus` 是服务端给的真实进度,
 *  只在渲染时由 retryStatus.activeTurnStatus 附上。 */
export type RetryingTurnStatus = {
  kind: "retrying";
  attempt: number;
  max: number;
  retryAt: number;
  retryStatus?: AutomaticRetryStatus;
};

/** 判别 `_turnStatus` 是否处于「引擎冷启动」阶段(内容帧兜底消解 + 渲染层消费)。 */
export function isEngineStartupTurnStatus(
  s: TurnStatusState | null | undefined,
): s is "engine_starting" | "engine_resuming" {
  return s === "engine_starting" || s === "engine_resuming";
}

/** 判别 `_turnStatus` 是否处于「自动重试中」态（供 reducer 内容帧自动消解 + 渲染层消费）。 */
export function isRetryingTurnStatus(
  s: TurnStatusState | null | undefined,
): s is RetryingTurnStatus {
  return typeof s === "object" && s !== null && s.kind === "retrying";
}

/** A user turn's immutable model/team/reasoning selection, reused by retry. */
export type ChatRoutingSnapshot = {
  model?: string;
  modelSwitchId?: string;
  modelSwitchConsent?: string;
  teamMode?: boolean;
  swarmMode?: boolean;
  swarmAllowCrossFamily?: boolean;
  collabMode?: CollaborationMode;
  advisorModel?: string;
  collabConfigVersion?: string;
  expertTeam?: ExpertTeamPayload;
  roundtableHandoff?: RoundtableHandoffPayload;
  effortLevel?: string | null;
  /** Cursor Opus/Fable 上下文档位(300k / 1m);非分档模型不带。重试/合成续写原样复用。 */
  contextTier?: CursorContextTier;
  /** OCV5-434 GPT Fast(仅支持的模型带);重试原样复用,不进服务端合成续写。 */
  serviceTier?: ServiceTier;
};

export type RecoveryStatusState = {
  kind:
    | "waiting-service"
    | "retrying"
    | "resumed"
    | "needs-confirmation"
    | "stopping"
    | "completed";
  attempt?: number;
  errorCode?: string;
  masterPersisted?: boolean;
};

/** Plan 卡步骤（frames.ts plan.steps）。*/
export type PlanStep = { step: string; status: "pending" | "inProgress" | "completed" };

/** delegate-progress 兜底卡的轻量进度条目（旧 gateway 降级帧）。*/
export type DelegateEntry = {
  phase: string;
  text: string;
  toolName?: string;
  isError?: boolean;
  ts: number;
};

/** turn 计费/用量（formatMeta 渲染源）。大数字段为字符串，勿数值化。*/
export type MsgUsage = {
  cost?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Engine-authoritative total; includes token categories not represented by
   * the component counters (for example Codex reasoning output). */
  totalTokens?: number;
  totalCost?: number;
  turn?: number;
  stopReason?: string;
  /** 响应底部 “请求ID” live 源（= master per-turn canonical traceId）。*/
  traceId?: string;
  /** 真实扣费积分（字符串大数）。*/
  costCredits?: string;
  /** 本轮已免单（idle-timeout 无响应退款,cost_waived 帧置位）。*/
  waived?: boolean;
  /**
   * 债D per-delegate 成本明细(纯展示投影)。master 排空委派 pending 时按 agentId 分组
   * 求和,写进队长**助手行**;前端团队卡/委派卡按 `_delegateAgentId` 匹配显示「· N 积分」。
   * costCredits 为十进制大数字符串,与 `costCredits` 同单位/精度(禁 Number 化)。
   */
  delegates?: MessageUsageDelegate[];
};

/** Browser-only live display shape. `estimated` is never persisted or used
 * for billing; durable/final usage remains the exact protocol snapshot. */
export type LiveTurnTokenUsageSnapshot = TurnTokenUsageSnapshot & {
  estimated?: boolean;
};

/** Bash 实时 tail 快照（单调守卫：totalBytes 不回退）。*/
export type BashTail = { tail: string; totalBytes: number; truncatedHead: boolean };

/** Durable ordering evidence for a reconciled historical Bash tail. Equal
 * byte counts are resolved by the real timeline axes, never page arrival. */
export type TimelineBashTailEvidence = {
  orderSeq: number;
  tapeId: string;
  ordinal: number;
};

/**
 * 生成占位卡的本地状态（需求 C）。imageEdit（编辑/评论/调整大小）提交时由
 * socket.sendMessage 注入一条**本地专属**行承载它：turn 生成期间在对话流内占位
 * （粒子特效框），结果图作为 assistant 消息自然渲染后由 reducer 按 `jobId` 消解，
 * turn error 时转 `failed`。**绝不持久化**（toStored 显式剥离），故重开会话不留孤儿卡。
 *  - `jobId` === 提交帧 imageEdit.clientJobId（消解/失败的关联键，单一权威）。
 *  - `aspect` = 目标宽高比：数字比值（编辑/评论用源图 width/height）或比例枚举字符串
 *    （调整大小用 targetAspect，如 "16:9"）；渲染据此定占位框比例。
 *  - `reason` = 失败友好文案（可选，契约外附加项，供 danger 卡展示原因）。
 *  - `afterUserMsgId` = 触发本占位的乐观 user 行 id（兜底消解锚点：REST 对账发现锚点行被
 *    server echo 且存在更晚 `_seq` 的 server-authored assistant 行 → 该轮已在服务端收尾,
 *    live 终帧丢失也能清占位。见 reducer.expireGenPlaceholdersAgainstServerRows）。
 */
export type GenPlaceholder = {
  jobId: string;
  aspect: number | string;
  status: "running" | "failed";
  startedAt: number;
  reason?: string;
  afterUserMsgId?: string;
};

/**
 * 子 agent 块（agent-group 卡 childBlocks 项）。扁平化最多两层展示。
 * 形态对齐现网 _appendSubagentBlock 写入。
 */
export type ChildBlock = {
  kind:
    | "text"
    | "thinking"
    | "tool_use"
    | "tool_result"
    | "tool_output_tail"
    | "plan"
    | "goal"
    | "error"
    | "final";
  blockId?: string;
  text?: string;
  toolName?: string;
  toolUseBlockId?: string;
  inputPreview?: string;
  inputJson?: unknown;
  /** Browser-only revision for structured tool input snapshots. */
  _inputRevision?: number;
  partialJson?: string;
  preview?: string;
  isError?: boolean;
  _partial?: boolean;
  _completed?: boolean;
  output?: string;
  outputJson?: unknown;
  error?: boolean;
  bashTail?: BashTail;
  _runtimeBashTailEvidence?: TimelineBashTailEvidence;
  childBlocks?: ChildBlock[];
  payloadRef?: unknown;
  tail?: string;
  totalBytes?: number;
  truncatedHead?: boolean;
  explanation?: string;
  steps?: Array<{ step: string; status: string }>;
  objective?: string;
  status?: string;
  meta?: unknown;
};

/**
 * 会话内一行消息。role 决定 P5 渲染分派；字段按 role 选填。
 * 这是一个**宽松联合**（与现网松散 message 对象对齐），P5 渲染器按 role narrow。
 */
export type ChatMessage = {
  id: string;
  role:
    | "user"
    | "assistant"
    | "thinking"
    | "tool"
    | "agent-group"
    | "plan"
    | "goal"
    | "permission"
    | "delegate-progress"
    | "runtime-event"
    | "system";
  /** 文本内容（user 输入 / assistant 文本 / thinking 文本 / tool 名 / goal objective / plan 摘要…）。*/
  text: string;
  /** 创建时间（client mint）。*/
  ts: number;
  /** turn 结束/最后内容到达时刻。tool 行 = 结果到达浏览器的时刻(OCV5-367 步骤耗时)。*/
  completedAt?: number;
  /** tool 行:工具执行时长(ms),turn tape 持久化(ts=arrivedAt,ts+durationMs≈结果时刻)。*/
  durationMs?: number | null;
  /** Browser-only first-text commit probe. Created only by the live WS path,
   * consumed after the corresponding assistant DOM has committed, and never persisted. */
  _firstTextPaintProbe?: {
    traceId: string;
    sessionId: string;
    clientMessageId: string;
    startedAt: number;
    backgroundAtFrame: boolean;
    /** Timestamp when the first text WS frame arrived (ms since epoch). */
    frameAt?: number;
    /** Whether document.visibilityState was hidden at any point during [startedAt, frameAt]. */
    hiddenBeforeFrame?: boolean;
    /** Turn-start client device class captured when `inbound.message` was built (OCV5-1154). */
    deviceClass?: "desktop" | "tablet" | "mobile";
  };
  /**
   * 行的产出来源。`'server'` = 后端 server-authored 行(getSession/listSessions 带回的
   * durable 快照,id 形如 `srv-*`);缺省/`'local'` = 本设备 reducer 就地产出的行。
   * 团队卡去重按此区分:server-authored agent-group 是跨设备团队结构+终态骨架(无 childBlocks
   * 过程树),本地富卡(m-*)同 runId 存在时 local-wins。判定统一走 isServerAuthoredRow()。
   */
  _source?: "server" | "local";
  /** Applied from GET view=units; prepend-dedupe key is `id`. */
  _liveUnit?: boolean;
  /** Bounds of a folded text unit, NOT proof that it contains every intervening delta. */
  _liveTextSpan?: { first: number; last: number };
  _payloadRef?: { recordId: string; streamKey: string; frameSeq: number; sha256?: string };
  preview?: string;
  /**
   * server 权威内容版本游标。内容 patch 会换号；仅用于 getSession `_seq > since` 增量同步，
   * 不参与展示顺序。
   */
  _seq?: number;
  /** 首次持久化即冻结的历史顺序轴。展示、turn 分组、spill/归档分页均以它为权威；
   * 本地乐观行在 server echo 前缺省，由排序器锚到最近的耐久行。 */
  _orderSeq?: number;
  /** Exact persisted user row that owns this turn. Server-authored rows get
   * this from the immutable lossless tape; local fallback m-* output rows are
   * tagged while streaming so final sync can replace only the right turn. */
  _clientMessageId?: string;
  /**
   * Browser-owned process-card turn identity. Unlike `_clientMessageId`
   * (generated/server turn output), this field is only for local
   * agent-group/delegate-progress/permission rows so history repair can keep
   * them before the exact turn terminal after reload/reconciliation.
   */
  _turnOwnerId?: string;
  /** Master-authored exact logical turn key used for targeted billing updates. */
  _turnKey?: string;
  /** A post-terminal continuation tape owns records from this earlier turn. */
  _continuationOfTurnKey?: string;
  // ── user ──
  status?: UserMsgStatus;
  /** Exact local first-send intent; not a session-wide routing default. */
  _draftChatProjectId?: string;
  /** Turn-start client viewport device class paired with `inbound.message.clientDeviceClass` (OCV5-1154). */
  _clientDeviceClass?: "desktop" | "tablet" | "mobile";
  /** Browser-only lock (`_steerClaimed`) & persisted idempotency key (`_steerPendingKey`, OCV5-945 B11). */
  _steerClaimed?: boolean;
  /** A visible draft with no matching exact intent. Never replay from display text alone. */
  _queueRestoreOnly?: boolean;
  _steerPendingKey?: string;
  /** Admission is master queueing; accepted is confirmed container delivery. */
  _deliveryState?: "admitted" | "accepted";
  /** 用户自己点停止取消的待发消息(OCV5-421):仍可重发,但显示中性「发送已取消」而不是红色「发送失败」。 */
  _sendCancelled?: boolean;
  _media?: MediaRef[];
  /** Full local retry payload; hidden source/mask never enter cloud user-message persistence. */
  _retryMedia?: MediaRef[];
  _imageEdit?: NonNullable<InboundMessage["content"]>["imageEdit"];
  /** 含附件的完整模型可见文本（regen 用）。*/
  _modelText?: string;
  /** 用户发送时冻结的精确引用快照；渲染与重试都复用同一份。 */
  _replyTo?: MessageReplyQuote;
  /** 首发时的路由快照；重试旧消息时不能被后续 turn 的选择覆盖。*/
  _routing?: ChatRoutingSnapshot;
  /** Stable logical-send attempt; only an explicit user click on Retry increments it. */
  _sendAttempt?: number;
  _isAutoRetry?: boolean;
  /** auto-continue 的确定性 idempotencyKey（dedup ack 对账）。*/
  _idem?: string;
  /** The interrupted user turn this deterministic continuation resumes. */
  _continuationOfClientMessageId?: string;
  /** Master-validated durable recovery lineage. Unlike `_isAutoRetry`, these
   * fields survive reload and participate in the one-automatic-hop fence. */
  _recoveryOfClientMessageId?: string;
  _recoveryMode?: "checkpoint" | "replay";
  _automaticRecovery?: boolean;
  /** Immutable retry lineage persisted by the master for automatic children. */
  _automaticRecoveryRootClientMessageId?: string;
  _automaticRecoveryAttempt?: number;
  _automaticRecoveryMax?: number;
  /** Client-local one-shot fence preventing duplicate automatic recovery on full sync. */
  _automaticRecoveryAttempted?: boolean;

  // ── assistant / 通用 ──
  usage?: MsgUsage;
  /** Exact model call that produced this card/message (display-only; billing uses `usage`). */
  _callUsage?: CallTokenUsageSnapshot;
  /** OCV5-840: structured detail for a `sys.context_compacted` receipt row. */
  _contextCompaction?: SessionContextCompactionDetail;
  /** max_tokens / pause_turn 截断标记（渲染 “继续” 按钮）。*/
  _truncated?: string;
  /** error 红卡：归一化 code + 折叠区原始 detail。*/
  _errorCode?: string;
  _errorDetail?: string;
  /** 服务端给的人话错误(错误帧 / 终态卡上的 userError)。正文只用它,错误码只进技术详情。 */
  _userError?: UserError;
  /** View-only (projected by timelineProjection): underlying failure diagnostics merged
   * from a suppressed automatic-recovery attempt into the terminal give-up card. */
  _mergedFailureCause?: {
    errorCode?: string;
    requestId?: string;
    attemptClientMessageId?: string;
    detail?: string;
    waived?: boolean;
    resolvedTone?: "failed" | "attention";
  };
  /**
   * 错误卡第一次提交时写死的展示。之后错误码、免单、历史同步都不得改颜色、标题或正文。
   * `silent` = 这一轮不出现错误卡（点停 / 计划内重启 / 容器回收）。
   */
  _errorCardSnapshot?:
    | { disposition: "silent" }
    | {
        disposition: "card";
        tone: "red" | "yellow";
        title: string;
        message: string;
        detail?: string;
        /** W3:提交时错误帧带的 userError;卡片正文用它。旧快照没有。 */
        userError?: UserError;
        /** W3:没有 userError 时冻结的目录码,卡片按它查错误目录(之后错误码变了也不重算)。 */
        catalogCode?: string;
      };
  /** 恢复裁决还没到。历史里的源错误行先不展示，避免抢先画卡。 */
  _errorHeldForRecovery?: true;
  /** Browser-only: last recovery skip copy & reason, attached to the source error card. */
  _recoverySkippedNotice?: string;
  _recoverySkippedReason?: string;
  /** Highest gateway-local retry consumed before this terminal error. */
  _automaticRetryRootClientMessageId?: string;
  _automaticRetryAttempt?: number;
  _automaticRetryMax?: number;
  /**
   * durable turn dispatch server 侧持久化标记:该行证明其 _clientMessageId 的
   * dispatch 已终态失败。`_turnStatusRecord` 表示它是状态记录、不是 Agent 输出。
   */
  _dispatchLost?: boolean;
  _dispatchTerminal?: boolean;
  _turnStatusRecord?: boolean;
  /** Server-injected callback turn (lease callback / async delegate callback / origin-session cron). */
  _systemCallback?: boolean;

  // ── lossless turn tape 水合标记（v2 tape;server-authored 行携带，前端只读）──
  /** 该行所属的 lossless turn tape id（tape 是一个原子同步单元）。 */
  _turnTapeId?: string;
  /**
   * Live text/thinking frameSeqs already appended onto this row.
   * Survives session-level cursor reset so journal/WS replay cannot
   * concatenate the same incremental chunks twice. Runtime-only.
   */
  _appliedFrameSeqs?: Record<number, true>;
  /** Older applied frameSeqs folded into sorted, disjoint, inclusive ranges (same fence, compact). */
  _appliedFrameSeqRanges?: Array<[number, number]>;
  /** hydration 的 complete-anchor 分支盖章：该 tape 已完整原子落库（同步权威传播的作证前提）。 */
  _turnTapeComplete?: boolean;
  /** Visible tape head precedes the atomic materialization/recovery decision. */
  _automaticRecoveryDecisionPending?: boolean;
  /** 该行在同一 lossless turn tape 内的持久 record ordinal。多个展开行共享 `_orderSeq`，
   *  其内部顺序必须以本字段为准，不能依赖会回拨/碰撞的 wall-clock `ts`。 */
  _turnTapeOrdinal?: number;
  /** tape 内容 sha256。§9 折叠行展开的三元组定位键之一（(_turnTapeId, _turnTapeSha256, anchor id)）。 */
  _turnTapeSha256?: string;
  /** Exact runtime envelope persisted by the gateway. */
  _runtimeEvent?: unknown;
  _runtimeSource?: string;
  _ocEventOrdinal?: number;
  /** Exact ordered structured events folded into a single readable plan/goal card. */
  _eventHistory?: unknown[];

  // ── 真实 turn tape 的惰性过程入口（server 铸控制标记，前端只读）──
  /**
   * 过程控制行只负责记录页游标。最终 assistant 正文始终来自 immutable tape 并立即显示；
   * 思考、工具与运行事件由用户展开后按物理 ordinal 分页读取。
   */
  _turnTapeProcess?: boolean;
  /** 该轮不可变记录总字节数，仅作辅助信息，不替代任何正文。 */
  _turnTapeTotalBytes?: number;
  /** 该轮待惰性读取的真实过程记录数。 */
  _turnTapeProcessCount?: number;
  /** 折叠行：dispatch 终态（completed|interrupted|crashed|executed_error|not_accepted）。终态存在证据判据。 */
  _dispatchOutcome?: string;
  /** 记录在 immutable tape 内的物理 ordinal。 */
  _recordOrdinal?: number;

  /** 超大物理记录尚未取 payload；这是加载状态，不是内容替身。 */
  _payloadDeferred?: boolean;
  /** 超长 user 行正文存于精确 sidecar；与 Agent tape 使用不同的鉴权读取路径。 */
  _userPayloadDeferred?: boolean;
  /** Immutable sidecar key for a deferred user payload. Dispatch-terminal
   * retry may mint a fresh `id`, but the old exact bytes remain addressable
   * through this small locator until the fresh server row is durable. */
  _userPayloadId?: string;
  /** 精确 sidecar 在落库时已具备原样重试所需的路由与附件传输证据。
   * 仅是能力元数据；正文与附件仍只存在惰性 sidecar。 */
  _deferredRetryEligible?: boolean;
  _payloadBytes?: number;
  _payloadSha256?: string;

  // ── one real historical timeline (server-authored; browser memory only) ──
  /** Exact durable record from the unified chronological history stream. */
  _timelineRecord?: boolean;
  /** Hidden exact evidence used to reconcile a real visible record. It never
   * enters virtualization or consumes a logical history slot. */
  _timelineAuxiliary?: "bash-tail" | "terminal";
  /** Stable server identity for one logical visible record. */
  _timelineUnitKey?: string;
  /** OCV5-459: view-only, set by splitStoppedNarration on a user-stop row: the text the copy button
   * copies (the turn's last text before the Stop). Never persisted. */
  _stopCopyText?: string;
  /** View-only, non-enumerable ID minted by splitStoppedNarration. The ID alone
   * grants no continuation: its in-memory canonical-source proof must match. */
  _continuationSourceId?: string;
  /** Exact logical order inside one immutable physical tape record. */
  _timelineLogicalOrdinal?: number;
  /** Server-authored lifecycle stamp (OCV5-21). Absent on legacy rows. */
  _lifecycle?:
    | "optimistic_local"
    | "live_open"
    | "live_closed"
    | "phase_a"
    | "exact_deferred"
    | "exact_displayable"
    | "retired";
  /** Packed packEpoch() safe-int. Independent of reducerEpoch. */
  _lifecycleEpoch?: number;
  /** `${owner}\\0${role}\\0${processKey}` */
  _timelineIdentity?: string;
  /** Stable per-role process identity. Empty only for the narrative assistant slot. */
  _timelineProcessKey?: string;
  /** Live stream generation for packEpoch streamGen. */
  _timelineStreamGen?: number;
  /** Client page identity used only by virtualization/scroll anchoring. */
  _historyPageKey?: string;
  /** Opaque cursor that produced this older in-memory page. */
  _historyPageLoadedFrom?: string;
  /** Per-tape display degrade (visible_head/anchor fallback). */
  _displayDegraded?: boolean;
  _displayDegradeReason?: string;
  /** Phase-A fallback is still waiting for exact tape records to materialize. */
  _recordsPending?: boolean;
  /** Final assistant segment text carried by a Phase-A fallback row so clients
   *  that missed the final segment can render only the missing answer without
   *  repeating earlier live fragments. */
  _visibleHeadFinalSegmentText?: string;
  /** Phase-A unpublished fallback kept as pending-exact authority but not
   *  rendered: live assistant fragments already occupy the visible text slots.
   *  INC-20260831-TURNEND-ORDER-COLLAPSE */
  _hideUnpublishedFallback?: boolean;
  /** Phase-A fallback shares its id with the last live assistant segment
   *  (`visible_head.messageId` = `…-tN-sK`). Server-wins keeps the fallback
   *  row, but the segment text streamed into that id must survive so the
   *  final answer does not vanish until Phase-B exact rows arrive.
   *  INC-20260903-TURNEND-LAST-SEGMENT-FLASH */
  _unpublishedFallbackLiveText?: string;
  /** Internal: raw server Phase-A fallback text preserved across incremental
   *  merges after visible `text` has been trimmed to the missing final tail. */
  _unpublishedFallbackServerText?: string;
  /** Sanitizer placeholder for a structurally invalid history/socket row. */
  _corruptPlaceholder?: boolean;
  _corruptReason?: "missing-id" | "malformed";

  // ── 过程控制的本地展开态（仅会话内存，不写回 server）──
  /** 已开始显示真实 Agent 过程。 */
  _turnTapeProcessExpanded?: boolean;
  /** 已加载记录所属的过程控制键。 */
  _turnTapeProcessLoadedFrom?: string;
  /** 一次 immutable cursor 请求的轻量客户端渲染页身份（仅用于虚拟化切块，非服务端投影）。 */
  _turnTapeProcessPageKey?: string;
  /** 下一页物理 ordinal；null=已读完。 */
  _turnTapeProcessCursor?: number | null;
  /** 历史 Bash tail 并入 agent-group 子工具后的纯展示修订号；不持久化、不替代 tape。 */
  _runtimeBashTailRevision?: number;
  /** Exact durable ordering proof for the currently applied Bash tail. */
  _runtimeBashTailEvidence?: TimelineBashTailEvidence;

  /** 空轮 notice 标记。*/
  _emptyTurn?: boolean;
  _emptyTurnSoft?: boolean;
  _emptyTurnStopReason?: string | null;
  _emptyTurnTimeout?: boolean;
  _emptyTurnTargetMsgId?: string | null;
  /** cron/task 推送标记。*/
  cronPush?: boolean;
  cronLabel?: string;

  // ── 生成占位卡（需求 C，本地专属行；toStored 剥离、不进 server 历史）──
  /**
   * imageEdit 提交后的生成占位状态。携带此字段的行由 socket.sendMessage 注入（role
   * 取 'system' 客户端域），MessageList 拦截渲染 GeneratingPlaceholderCard；reducer 在
   * 该会话 turn final 时按 jobId 消解、turn error 时转 failed。见 GenPlaceholder。
   */
  _genPlaceholder?: GenPlaceholder;

  // ── tool / agent-group 共用 ──
  blockId?: string;
  toolName?: string;
  inputPreview?: string;
  inputJson?: unknown;
  /** Browser-only revision for structured tool input snapshots. */
  _inputRevision?: number;
  /** 流式累加 partial JSON（final 后必 delete）。*/
  partialJson?: string;
  _partial?: boolean;
  _partialRafPending?: boolean;
  _completed?: boolean;
  output?: string | null;
  /** Exact structured tool result before any text-oriented rendering. */
  outputJson?: unknown;
  error?: boolean;
  /** 本轮被停止 / 中断时还没拿到结果的工具:中性「已取消」,不是「完成」也不再转圈(OCV5-421)。 */
  cancelled?: boolean;
  bashTail?: BashTail;
  /** Antigravity native swarm live/durable snapshot (OCV5-809). */
  _swarmSnapshot?: SwarmSnapshot;

  // ── agent-group ──
  startTime?: number;
  childBlocks?: ChildBlock[];
  _delegate?: boolean;
  _delegateAgentId?: string;
  _delegateGoal?: string;
  /** Exact send_to_agent async job handle; preferred over ambiguous goal matching. */
  _delegateJobId?: string;
  /** send_to_agent 真后台：父 turn 收尾后组卡仍保持运行中，直到子 agent 终态进度帧。 */
  _background?: boolean;
  _agentGroupOrigin?: string;
  _teamFallback?: boolean;
  /** agent-group ↔ delegate-progress run 绑定键（双向 adopt，§7）。*/
  _delegateRunId?: string;
  /** Browser-only absolute snapshots keyed by the exact nested delegate run. */
  _delegateUsageByRun?: Record<string, TurnTokenUsageSnapshot>;
  _duration?: number;
  _resultPreview?: string;
  _isError?: boolean;
  /**
   * 终态三态(server-authored 行权威):'ok' 完成 / 'failed' 失败 / 'timeout' 超时。
   * 本地富卡只有 _isError 两态,server 骨架行额外区分超时。渲染徽记 & 团队面板计数按此。
   * 缺省时回退 _isError('failed' 语义)。
   */
  _delegateStatus?: "ok" | "failed" | "timeout";
  /**
   * 债C — 隐藏审查员委派行的结构化审查裁决(PASS / NEEDS_FIX)。仅
   * `_delegateAgentId === 'hidden-reviewer'` 的行携带;普通成员委派行缺省。
   * 与 `_delegateStatus`(执行态)**正交**:一次成功执行的审查照样可裁决 NEEDS_FIX,
   * 故 PASS/未通过必须读本字段,禁止从执行态反推。渲染裁决徽记(reviewVerdictBadge)按此。
   */
  _reviewVerdict?: ReviewVerdict;

  // ── delegate-progress（委派进度兜底卡）──
  runId?: string;
  agentId?: string;
  /** start 帧原始 goal（供 agent-group 后绑 adopt）。*/
  goal?: string;
  /** 旧 gateway 降级帧的进度条目。*/
  entries?: DelegateEntry[];
  /** done/error 帧的结果摘要。*/
  summary?: string;
  /** 已被某 agent-group adopt（待移除）。*/
  _adoptedInto?: string;
  /** 已从时间线摘掉的父工具 blockId（如 oc-memory delegate-wait），其 tool_result 不得再新建卡。*/
  _swallowedToolBlockIds?: string[];

  // ── plan ──
  explanation?: string;
  steps?: PlanStep[];

  // ── goal ──
  goalStatus?: string;
  tokenBudget?: number | null;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  updatedAt?: number;
  cleared?: boolean;
  platformGoalId?: string;
  platformStateRevision?: number;

  // ── permission ──
  requestId?: string;
  /** Engine tool_use id when the prompt is bound to a tool card. */
  toolUseId?: string;
  _resolved?: boolean;
  _behavior?: "allow" | "deny";
  /** Snapshot/hello omitted the full answerable input (UTF-8 > 8KiB). */
  _inputTruncated?: boolean;
  _settledReason?: string | null;
  _answers?: Record<string, string>;
  /** Durable permission response exists but Master has not yet reported an
   * applied/terminal outcome. The card stays non-resolved during this phase. */
  _controlPending?: boolean;
  /** Detached Cursor ask_user card: 24h TTL, answerable after tab/device switch. */
  _detachedAskUser?: boolean;
  /** Absolute expiry ms carried on the permission_request frame when present. */
  _askUserExpiresAt?: number;
};

/**
 * 一个对话会话的完整运行期状态。下划线字段是消费侧不变量的私有状态
 * （游标 / 流式指针 / 守卫时间戳），随 session 序列化进 IndexedDB（断点续传）。
 */
export type SessionContextPressureBreakdown = {
  systemBytes?: number;
  memoryBytes?: number;
  skillsBytes?: number;
  projectBytes?: number;
  historyBytes?: number;
  toolsBytes?: number;
};

/** OCV5-840: latest context window occupancy / pressure sample (browser-only runtime state). */
export type SessionContextPressureState = {
  engine: string;
  scope: "launch_prompt" | "native_context";
  dimension: "transport_bytes" | "tokens";
  level: "warning" | "critical";
  usedRatio: number;
  usedTokens?: number;
  windowTokens?: number;
  breakdown?: SessionContextPressureBreakdown;
  updatedAt: number;
};

/** OCV5-840: structured detail persisted on a `sys.context_compacted` timeline row. */
export type SessionContextCompactionDetail = {
  engine: string;
  scope?: string;
  strategy?: string;
  beforeBytes?: number;
  afterBytes?: number;
  droppedEntries?: number;
  beforeTokens?: number;
  afterTokens?: number;
  summaryPreview?: string;
};

export type ChatSession = {
  id: string;
  agentId: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  lastAt: number;
  updatedAt?: number;
  /** Server-authoritative session goal. Kept out of IndexedDB; active-session
   * REST/WS snapshots repopulate it after every load. */
  goalState?: GoalStateSnapshot | null;

  /** 最近一次用户发送的路由字段快照(model/teamMode/effortLevel)。合成续写
   *  (服务重启自动续写/空轮续写)必须复用——否则桥按默认模型分类,不做 codex
   *  改写(无 server requestId/无 preCheck),暖 codex 会话续写被计费闸 fail-closed
   *  拒绝(2026-07-07 boss 团队模式"一直无响应"事故:CODEX_BILLING_GUARD)。 */
  _lastRouting?: ChatRoutingSnapshot;
  /** 会话级模型选择(用户在该会话显式选择/首发时定格的模型;per-session 持久化,
   *  IndexedDB + 服务端 client_sessions.model_id 双落点)。**与 _lastRouting 分责**:
   *  _lastRouting 是"最近实际发送"的路由快照(合成续写/计费分类复用,只在发送时写),
   *  本字段是"用户选择"(切会话恢复选择器用,选择即写,未发送也生效)。恢复时须经
   *  resolveSessionModel 校验仍可见且健康,否则回落 default_model。 */
  _selectedModelId?: string;
  /** Only the creator of this draft may finish initializing its model after the
   *  first PUT. Never hydrate this write intent from history or local storage. */
  _pendingDraftModelId?: string;
  // ── frameSeq 去重游标（§3）──
  _lastFrameSeqByKey?: Record<string, number>;
  _lastFrameSeq?: number;
  _frameSeqContainerId?: number;
  /** Settled frames that arrived before their permission_request. Applied
   *  when the matching card is created; keyed by requestId. */
  _pendingPermissionSettlements?: Record<string, {
    behavior: "allow" | "deny";
    reason?: string | null;
    answers?: Record<string, string>;
  }>;
  /** requestIds this browser has already seen settled (settled frame, own
   *  durable response, resolved card). A later `outbound.permission_request`
   *  for one of these — e.g. Master hello catch-up replaying a stale durable
   *  row after the card was dropped by full-sync — must never open a fresh
   *  "waiting" card. Persisted with StoredSession; bounded FIFO. */
  _settledPermissionRequestIds?: Record<string, true>;
  /** server canonical 增量游标（历史加载 getSession 的 sinceSeq；随 StoredSession 落地）。*/
  _maxSeq?: number;
  /** Server history revision paired with `_maxSeq`; persisted across reload. */
  _historyRevision?: number;
  /** 已应用 full 载荷的 SessionDetail.updatedAt 水位:同步权威传播(P1 缺席删除)的版本护栏,
   *  只允许 updatedAt ≥ 此值的 full 执行缺席删除。仅进程内存,不随 StoredSession 落地
   *  (重开会话从 0 起,首个 full 天然可授权;护栏防的是同进程内两条 REST 的乱序竞态)。*/
  _lastServerSyncUpdatedAt?: number;
  /** 归档 `_orderSeq` 水位(字段名保留兼容);full 合并与归档分页共用。*/
  _archivedThroughSeq?: number;
  /** 已归档消息条数(会话总数 = tail + 此值)。UI"还有 N 条"与"从云端加载更早历史"按钮据此。*/
  _archivedCount?: number;
  /** Opaque exclusive cursor for the next explicit "查看更早历史记录" click. */
  _timelineCursor?: string | null;
  _timelineHasMore?: boolean;
  _timelineGeneration?: number;
  _timelineSnapshotMaxSeq?: number;
  /** Monotonic in-memory page number; never persisted or reused across loads. */
  _historyPageSerial?: number;

  // ── turn 流式指针（就地 mutation 目标）──
  _streamingAssistant?: ChatMessage | null;
  _streamingThinking?: ChatMessage | null;
  _blockIdToMsgId?: Map<string, string>;
  _agentGroups?: Map<string, string>;
  /** delegate run → agent-group msg id（运行期，不持久化；refresh 后从 _delegateRunId 自愈）。*/
  _delegateRunGroups?: Map<string, string>;

  // ── turn 状态 ──
  /** 显式回合生命周期状态机（OCV5-1150 单一权威）；`_sendingInFlight` 与之保持同源收敛。 */
  _turnPhase?: TurnLifecyclePhase;
  /** 跨标签页 IDB 单调写纪元（OCV5-1150 BroadcastChannel + writeEpoch 守卫）。 */
  _writeEpoch?: number;
  _sendingInFlight?: boolean;
  _replyingToMsgId?: string | null;
  _currentTurnAnswerCount?: number;
  _trackerResetAt?: number;
  /**
   * server 时钟域的 tracker reset 截止戳 = reset 时刻已见过的最大 frame.ts。stale 判定
   * 优先用它与 frame.ts **同域比较**（frame.ts ≤ 此值 → 帧发出不晚于 reset 前所见 → stale），
   * 消掉「客户端时钟快于 server → 整轮新帧被 _trackerResetAt 跨域比较误杀」一类风险；
   * _trackerResetAt（客户端钟）仅在从未见过 server ts 时作回退。
   */
  _trackerResetServerTs?: number;
  /** 迄今所见最大 server frame.ts（运行期跟踪 + 持久化,供 reset 时定格 server 域截止）。*/
  _lastServerTs?: number;
  /** 本地 stop/timeout/switch/error 后的非 final 截止戳；防 late frame 在 reload 后复活发送态。*/
  _localTeardownAt?: number;
  _agentSwitchedAt?: number | null;
  _turnStartedAt?: number | null;
  _lastFrameAt?: number;
  _lastAcceptedFrameSeqAt?: number;
  _lastAcceptedFrameSeqOrderByKey?: Record<string, number>;
  _turnStatus?: TurnStatusState | null;
  /** OCV5-704: when the current `compacting` phase began (local clock). The
   * 「正在压缩上下文 (Ns)」 seconds count from here, not from turn start. */
  _turnStatusSince?: number;
  /** OCV5-840: latest context window occupancy / pressure observation (memory-only). */
  _contextPressure?: SessionContextPressureState;
  /** OCV5-840: manual `/compact` request in-flight for this session (memory-only). */
  _compactingManual?: boolean;
  /** True when a delta SwarmSnapshot hit `missing_base` and triggered a resync (memory-only). */
  _swarmSyncStale?: boolean;
  /** Last epoch ms when a swarm delta gap triggered `forceSync` (throttle guard, memory-only). */
  _swarmResyncLastAt?: number;
  /** Bridge hello snapshot (meta.detached) arrival time; stale once a newer frame lands. */
  _turnDetachedAt?: number;
  /** Stream of the last applied session snapshot. Hello / HTTP report it with the
   * matching sessionKey cursor so the server returns only frames after it. */
  _snapshotStream?: { streamKey: string; agentId: string };
  /** Actual-debit projection for one client message; retain its settled value after final. */
  _turnCredits?: { clientMessageId: string; settled: string; requests: number; asOf: number; receivedAt: number };
  /** Live one-line progress from outbound.turn_status status=working. Session
   *  memory only — not a message row, not written to persist snapshots. */
  _turnProgressHint?: string;
  /** User-row id of the turn currently streaming in this browser. */
  _activeClientMessageId?: string;
  /** A late journal read can race a terminal stop receipt. The durable fence is the control journal. */
  _lastSettledStopControlId?: string;
  /** Cross-tab dedupe marker for one-shot history sync when a live frame arrives without its user row (OCV5-868). */
  _missingUserSyncCmid?: string;
  /**
   * Browser-only stop settlement fence. A successful online Stop stays busy
   * until this exact turn reaches a terminal frame and the authoritative REST
   * hydration succeeds, so late full-session sync cannot visibly append after
   * the composer has already returned to idle.
   */
  _stopSettlement?: {
    clientMessageId?: string;
    controlId?: string;
    phase: "persisting" | "awaiting_receipt" | "persisted" | "terminal" | "sync";
  };
  /** Agent frozen when the active turn was dispatched.  `agentId` is the
   * current selector and may change before the old turn is stopped. */
  _activeAgentId?: string;
  /** Current browser turn's live token display. Exact engine snapshots win;
   * observable-content estimates are explicitly marked and never persisted. */
  _liveTurnUsage?: {
    clientMessageId: string;
    usage: LiveTurnTokenUsageSnapshot;
    /** Last exact engine snapshot while an observable-content estimate is on
     * screen. Browser-only; final/stop/error clears the whole state. */
    _exactUsage?: TurnTokenUsageSnapshot;
    /** UTF-8 units observed after `_exactUsage` (or from turn start when the
     * engine has not emitted a live exact snapshot yet). */
    _estimatedUtf8Bytes?: number;
    /** Stable block identity → largest observed cumulative payload size.
     * Prevents plan/tool snapshots from being counted again on each update. */
    _observedBytes?: Record<string, number>;
    /** Stable tool-input identity → accepted partial JSON buffer. Mirrors the
     * protocol offset guard so replay overlap never inflates the estimate. */
    _partialJsonByBlock?: Record<string, string>;
  };
  /** User Stop preserves queued prompts until explicit send/retry; `_dispatchPauseEpoch` fences late steer callbacks. */
  _dispatchPaused?: boolean;
  _dispatchPauseEpoch?: number;
  /** Persistent fence for automatic continuation/recovery lineages stopped by
   * the user.  Server history sync must not erase this browser-owned intent. */
  _cancelledAutomaticRecoveryIds?: Record<string, true>;
  /** One durable decision per recovery source/lineage.  Unlike a field on the
   * user row, server-wins history replacement cannot erase this fence. */
  _automaticRecoveryDecisions?: Record<string, true>;
  /** Client-only rejection feedback survives a placeholder preceding history hydration. */
  _recoveryRejectedNotices?: Record<string, { code: string; notice: string }>;
  _isFirstTurnAfterReady?: boolean;
  /** Single low-cognition user-visible recovery/control state. */
  _recoveryStatus?: RecoveryStatusState;
  /** master 自动重试的真实进度,按根消息归并(lib/chat/retryStatus.ts)。只用于展示。 */
  _automaticRetryStatus?: {
    rootClientMessageId: string;
    sourceClientMessageId?: string;
    clientMessageId?: string;
    status: AutomaticRetryStatus;
    ts: number;
  };
  /** Background live-journal hydrate hit a page/time cap or request timeout.
   * Not persisted; cleared automatically on recovery, live WS frames, or turn completion. */
  _liveJournalDegraded?: boolean;
  /** First view=units pack applied; recovery chrome can drop without waiting for WS. */
  _liveUnitsPackApplied?: boolean;
  _liveUnitsHasMoreBefore?: boolean;
  _liveUnitsBeforeCursor?: string | null;

  // ── 双帧 error 抑制（§11）──
  _suppressErrorBubbleAtSeq?: number;
  /**
   * Master 拥有自动恢复时被延后的终态错误所属 cmid。存在期间本轮保持
   * `_sendingInFlight` + retrying 软状态,历史失败 tape 不得把它收成错误卡。
   * 随会话快照持久化,刷新后继续等真正的 declined / skipped / adopted / stop。
   */
  _deferredTerminalErrorClientMessageId?: string;

  // ── 计费归因（§7 isFinal drain）──
  _pendingCostCredits?: string;
  _lastFinaledAssistantId?: string | null;
  _lastFinaledAt?: number;
  /** Browser-only actual debit accumulated during the active root turn. */
  _turnCostCredits?: string;
  _admittedClientMessageId?: string;
  /** Stable request ids already folded into `_turnCostCredits`. */
  _turnCostSeenRequestIds?: Set<string>;
  /** Session-wide replay fence for cost badges, retained across turn boundaries. */
  _costChargedSeenRequestIds?: Set<string>;
  /** Set once the advisory 500-credit line is reached; UI keeps it live until turn cleanup. */
  _turnCostReminderCredits?: string;
  _tokenUsage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };

  /** Prepared native handoff generation, consumed by the first target-model turn. */
  _preparedModelSwitch?: { id: string; targetModel: string };

  // ── 节流渲染 rAF 标记（render 层用）──
  _streamRafPending?: boolean;
  _thinkRafPending?: boolean;

  // ── 首帧 thinking / text 直通上屏标记（纯内存，不持久化）──
  _firstThinkingFlushedTurnKey?: string;
  _firstTextFlushedTurnKey?: string;
};

/** 本地 mint message id（无 server canonical id 时的 fallback，§9）。*/
export { mintMsgId };

export function createSession(input: {
  id: string;
  agentId: string;
  title?: string;
  createdAt?: number;
}): ChatSession {
  const now = Date.now();
  return {
    id: input.id,
    agentId: input.agentId,
    title: input.title || "新对话",
    messages: [],
    createdAt: input.createdAt ?? now,
    lastAt: now,
    _lastFrameSeqByKey: {},
    _blockIdToMsgId: new Map(),
    _agentGroups: new Map(),
    _streamingAssistant: null,
    _streamingThinking: null,
    _pendingCostCredits: "0",
    _turnCostCredits: "0",
    _turnCostSeenRequestIds: new Set(),
    _turnPhase: { kind: "idle" },
  };
}

function shouldFreezeMessagesInDev(): boolean {
  const metaEnv = (import.meta as { env?: { DEV?: boolean; MODE?: string } }).env;
  if (metaEnv?.DEV || metaEnv?.MODE === "test") return true;
  const host = globalThis as { process?: { env?: { NODE_ENV?: string } } };
  return host.process?.env?.NODE_ENV === "test";
}

/**
 * DEV / 测试环境冻结已发布会话的 `messages` 数组，捕获任何残留的就地 `.push`/`.splice` 修改。
 * 生产构建直接返回原数组（零开销）。
 */
export function freezeMessagesInDev(messages: ChatMessage[]): ChatMessage[] {
  if (!shouldFreezeMessagesInDev()) return messages;
  return Object.isFrozen(messages) ? messages : (Object.freeze(messages) as ChatMessage[]);
}

/** 不可变切片追加：浅拷贝 `messages` 数组并附加新行，所有既有消息引用恒等。 */
export function appendMessageSlice(sess: ChatSession, msg: ChatMessage): ChatMessage[] {
  const next = [...sess.messages, msg];
  sess.messages = next;
  return next;
}

/** 不可变切片删除：浅拷贝 `messages` 数组并摘除指定下标，其余消息引用恒等。 */
export function removeMessageAtSlice(sess: ChatSession, idx: number): ChatMessage[] {
  if (idx < 0 || idx >= sess.messages.length) return sess.messages;
  const next = [...sess.messages.slice(0, idx), ...sess.messages.slice(idx + 1)];
  sess.messages = next;
  return next;
}

/** 不可变切片移动：浅拷贝 `messages` 数组并将 `fromIdx` 移至 `toIdx`，所有消息引用恒等。 */
export function moveMessageSlice(sess: ChatSession, fromIdx: number, toIdx: number): ChatMessage[] {
  if (
    fromIdx < 0 ||
    fromIdx >= sess.messages.length ||
    toIdx < 0 ||
    toIdx >= sess.messages.length ||
    fromIdx === toIdx
  ) {
    return sess.messages;
  }
  const next = sess.messages.slice();
  const [moved] = next.splice(fromIdx, 1);
  if (moved !== undefined) next.splice(toIdx, 0, moved);
  sess.messages = next;
  return next;
}

/**
 * 按 `(sessionId, messageId)` 切片浅拷贝不可变更新（OCV5-1150）：
 * 仅克隆变更的目标 `ChatMessage` 对象，并对 `sess.messages` 做浅拷贝替换该下标；
 * 其余未变消息引用 100% 恒等，同时保持 `_streamingAssistant` / `_streamingThinking` 指针同步。
 */
export function replaceMessageSlice(
  sess: ChatSession,
  targetOrId: ChatMessage | string,
  updater: (prev: ChatMessage) => ChatMessage,
): ChatMessage | null {
  const idx =
    typeof targetOrId === "string"
      ? sess.messages.findIndex((m) => m.id === targetOrId)
      : sess.messages.indexOf(targetOrId);
  if (idx < 0) return null;
  const prev = sess.messages[idx]!;
  const next = updater(prev);
  if (next === prev) return prev;
  const nextMessages = sess.messages.slice();
  nextMessages[idx] = next;
  sess.messages = nextMessages;
  if (sess._streamingAssistant === prev) sess._streamingAssistant = next;
  if (sess._streamingThinking === prev) sess._streamingThinking = next;
  return next;
}

/** 现网 addMessage 等价：mint id（或用 extra.id canonical）、切片浅拷贝追加、设标题。*/
export function addMessage(
  sess: ChatSession,
  role: ChatMessage["role"],
  text: string,
  extra?: Partial<ChatMessage>,
): ChatMessage {
  const msg: ChatMessage = Object.assign(
    { id: mintMsgId(), role, text: text || "", ts: Date.now() },
    extra || {},
  ) as ChatMessage;
  if (
    sess._activeClientMessageId &&
    (role === "assistant" || role === "thinking" || role === "tool") &&
    msg._source !== "server"
  ) {
    // 本地新建的**生成内容行**一律盖当前活跃轮的 clientMessageId——无论 id 是 m-* fallback
    // 还是直接采用引擎 messageId(v7 起主 agent live text/thinking/tool 带 srv-* messageId,
    // 见 reducer.findOrCreateStreamingRow)。旧代码只盖 m-* 行,导致采用引擎 messageId 的本地
    // 行拿不到 _clientMessageId → turn finalize 后 server 展开成 srv-*-s{idx} 分段行(id 不同,
    // server-wins 按 id 漏)、完成证据去重又只认 m-*(漏)→ 与 server 副本并存重复渲染。
    // 权威守卫仍是 _source:'server'(server-authored 行绝不在此被本地 clientMessageId 污染);
    // 不给 user/system/agent-group/goal/delegate-progress 等 client-owned 行盖。
    msg._clientMessageId ??= sess._activeClientMessageId;
  }
  appendMessageSlice(sess, msg);
  sess.lastAt = Date.now();
  if (role === "user") {
    const userCount = sess.messages.filter((m) => m.role === "user").length;
    if (userCount === 1) {
      const keepQuickAskTitle =
        isQuickAskSessionId(sess.id) && sess.title.trim().startsWith(QUICK_ASK_TITLE_PREFIX.trim());
      if (!keepQuickAskTitle) {
        const display = extra?.text ?? text ?? "";
        sess.title = display.slice(0, 50) + (display.length > 50 ? "…" : "");
      }
    }
  }
  return msg;
}

export function updateMessageText(msg: ChatMessage, newText: string): void {
  msg.text = newText;
}

/** Hello detached snapshot still current: no frame has landed since it arrived. */
export function isTurnDetached(sess: Pick<ChatSession, "_turnDetachedAt" | "_lastFrameAt">): boolean {
  return sess._turnDetachedAt !== undefined && (sess._lastFrameAt ?? 0) <= sess._turnDetachedAt;
}

/** turn 收尾清理（isFinal / stop / stuck 共用）。*/
export function clearTurnTiming(sess: ChatSession): void {
  sess._turnStartedAt = null;
  sess._lastFrameAt = undefined;
  sess._isFirstTurnAfterReady = false;
  sess._turnStatus = null;
  sess._turnStatusSince = undefined;
  sess._turnProgressHint = undefined;
  sess._turnDetachedAt = undefined;
  sess._liveTurnUsage = undefined;
  sess._turnCostCredits = "0";
  sess._turnCostSeenRequestIds = new Set();
  sess._turnCostReminderCredits = undefined;
  sess._firstThinkingFlushedTurnKey = undefined;
  sess._firstTextFlushedTurnKey = undefined;
}

export function resetReplyTracker(sess: ChatSession): void {
  sess._replyingToMsgId = null;
  sess._currentTurnAnswerCount = 0;
  sess._trackerResetAt = Date.now();
  sess._firstThinkingFlushedTurnKey = undefined;
  sess._firstTextFlushedTurnKey = undefined;
  // server 域截止定格:此后凡 frame.ts ≤ 该值的帧都视为 stale(同域比较,见字段注释)。
  if (typeof sess._lastServerTs === "number") sess._trackerResetServerTs = sess._lastServerTs;
}

/** 每见一帧带 server ts 就推进(max);reset 时定格进 _trackerResetServerTs。*/
export function trackServerTs(sess: ChatSession, ts: unknown): void {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return;
  if (typeof sess._lastServerTs !== "number" || ts > sess._lastServerTs) sess._lastServerTs = ts;
}

export function markFrameReceived(sess: ChatSession): void {
  sess._lastFrameAt = Date.now();
}

/**
 * page-refresh / 加载历史 session 后从 messages 重建 _blockIdToMsgId 与
 * _agentGroups（含 nested Agent 子块），否则 subagent live 块会回退主流（§7）。
 */
export function rebuildIndexes(sess: ChatSession): void {
  if (!sess._blockIdToMsgId) sess._blockIdToMsgId = new Map();
  if (!sess._agentGroups) sess._agentGroups = new Map();
  for (const m of sess.messages) {
    // Every record from the unified timeline is immutable historical
    // evidence. They render like normal cards but never become live-delta
    // mutation targets when block ids are reused by a later turn. This covers
    // ordinary outer/archive records as well as finalized tape records.
    if (
      m._timelineRecord === true ||
      typeof m._turnTapeProcessLoadedFrom === "string"
    ) continue;
    if (m.blockId) sess._blockIdToMsgId.set(m.blockId, m.id);
    if (m.role === "agent-group") {
      if (m.blockId) sess._agentGroups.set(m.blockId, m.id);
      if (Array.isArray(m._swallowedToolBlockIds)) {
        for (const id of m._swallowedToolBlockIds) {
          if (id) sess._blockIdToMsgId.set(id, m.id);
        }
      }
      if (m.blockId && Array.isArray(m.childBlocks)) {
        for (const ch of m.childBlocks) {
          if (ch && ch.kind === "tool_use" && ch.blockId && /^Agent$/i.test(ch.toolName || "")) {
            sess._agentGroups.set(ch.blockId, m.id);
          }
        }
      }
    }
  }
}

/**
 * 该行是否为后端 server-authored 行(债A 团队卡跨设备骨架)。判定:显式 `_source === 'server'`
 * 优先;回退到 canonical id 前缀 `srv-`(server 重写/持久化行的既有命名惯例,见 persist.ts docstring)。
 *
 * ⚠️ **硬约束(B7):`srv-` 前缀兜底仅限 agent-group / 团队卡语义**(团队卡去重、live progress
 * 绑定守卫),用途是「server 骨架行永不接收 live childBlocks / 永不吞本地富卡」。
 * **严禁**用本函数判定 assistant / thinking / tool 生成内容行的权威归属:v7 起主 agent 的
 * live text/thinking/tool 直接采用引擎 messageId(形如 `srv-<peer>-<agent>-tN`),它们是 reducer
 * **本地铸的乐观行**(无 `_source`)却带 `srv-` 前缀 → 本函数会因前缀兜底把它们**误判成
 * server-authored**(参见 persist.ts `isSupersededLocalTurnRow` 为此显式改用 `_source` 的整段说明)。
 * **新调用一律走 `_source === 'server'`**;`srv-` 兜底只为不能改的 v7 legacy 团队卡路径保留。
 */
export function isServerAuthoredRow(
  m: Pick<ChatMessage, "id" | "_source"> | null | undefined,
): boolean {
  if (!m) return false;
  if (m._source === "server") return true;
  return typeof m.id === "string" && m.id.startsWith("srv-");
}

/**
 * agent-group 行的委派 run 标识(去重折叠键)。本地富卡写 `_delegateRunId`;server-authored
 * 行可能只带 `runId`(durable 载荷字段)——两者取其一,容忍后端契约命名(见报告待对齐点)。
 * 非 agent-group 行返回 undefined。
 */
export function agentGroupRunId(m: ChatMessage): string | undefined {
  if (m.role !== "agent-group") return undefined;
  const rid = m._delegateRunId || m.runId;
  return typeof rid === "string" && rid.length > 0 ? rid : undefined;
}

/** Monotonic merge for REST/WS goal snapshots. State changes are ordered by
 * stateRevision; usage/engine refreshes by snapshotRevision. Equal revisions
 * may still carry a later active-runtime sample, but no usage counter may
 * move backwards. A stale `null` GET never erases an observed goal. */
export function shouldApplyGoalSnapshot(
  current: GoalStateSnapshot | null | undefined,
  incoming: GoalStateSnapshot | null,
): boolean {
  if (!incoming) return !current;
  if (!current) return true;
  if (incoming.goalId !== current.goalId) {
    return incoming.stateRevision > current.stateRevision;
  }
  if (incoming.stateRevision !== current.stateRevision) {
    return incoming.stateRevision > current.stateRevision;
  }
  if (incoming.snapshotRevision !== current.snapshotRevision) {
    return incoming.snapshotRevision > current.snapshotRevision;
  }
  let creditsMonotonic = false;
  try {
    creditsMonotonic = BigInt(incoming.creditsUsed) >= BigInt(current.creditsUsed);
  } catch {
    return false;
  }
  return (
    incoming.tokensUsed >= current.tokensUsed &&
    incoming.timeUsedSeconds >= current.timeUsedSeconds &&
    creditsMonotonic
  );
}
