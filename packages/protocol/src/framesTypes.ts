/**
 * Pure zero-TypeBox runtime constants, validators, and type-only re-exports for frames.
 * Also the single source of truth (OCV5-1151 / P1-3) for the wire-level runtime fields and
 * the lightweight runtime frames (`WireRuntimeFields`, `CronPushMeta`, `OutboundMessageMeta`,
 * cost/cold-start/repo/ack/pong/legacy-error frames, `OutboundWire`, `InboundWire`) that the
 * gateway stamps on the wire. TypeBox counterparts live in `./framesSchema.ts` and are kept in
 * lock-step by compile-time mutual-assignability assertions + `frames.test.ts`.
 * Browser/frontend consumers should import from `@openclaude/protocol/framesTypes` instead
 * of `@openclaude/protocol/frames` or `@openclaude/protocol/browser` to avoid pulling
 * `@sinclair/typebox` into the first-screen bundle.
 */

import type {
  InboundControlStop,
  InboundMessage,
  InboundPermissionResponse,
  InboundPromptQueueDelete,
  InboundPromptQueueEdit,
  InboundPromptQueueEnqueue,
  InboundPromptQueueInterject,
  InboundPromptQueueReorder,
  OutboundCallUsage,
  OutboundError,
  OutboundMessage,
  OutboundPermissionRequest,
  OutboundPermissionSettled,
  OutboundResumeFailed,
  OutboundSessionSnapshot,
  OutboundTurnStatus,
  OutboundTurnUsage,
  Peer,
  PromptQueueMutationFrame,
  PromptQueueSnapshot,
  SysRecoveryStatus,
} from './frames.js'
import type { GoalStateSnapshot } from './goalState.js'
import type { MediaGenerationJob } from './mediaGeneration.js'
import type { AutomaticRetryStatus, UserError } from './userErrorTypes.js'

/** Browser-authored user-message id carried across the active-turn replay
 * protocol. Keep one validator for gateway ingress and lossless-tape parsing
 * so the runtime marker and durable attribution cannot drift. */
export const CLIENT_MESSAGE_ID_PATTERN = '^[A-Za-z0-9_-]{1,128}$'
export const CLIENT_MESSAGE_ID_RE = new RegExp(CLIENT_MESSAGE_ID_PATTERN)
export const isClientMessageId = (value: unknown): value is string =>
  typeof value === 'string' && CLIENT_MESSAGE_ID_RE.test(value)

/** Durable session rows predate the browser protocol contract and may contain
 * a legacy colon-delimited id (for example `cm:user:large`). Readers and the
 * legacy REST append route must accept the union without weakening new
 * browser-authored frame validation. */
export const PERSISTED_CLIENT_MESSAGE_ID_PATTERN =
  '^(?:[A-Za-z0-9_-]{1,128}|[A-Za-z0-9_:-]{1,80})$'
export const PERSISTED_CLIENT_MESSAGE_ID_RE = new RegExp(PERSISTED_CLIENT_MESSAGE_ID_PATTERN)
export const isPersistedClientMessageId = (value: unknown): value is string =>
  typeof value === 'string' && PERSISTED_CLIENT_MESSAGE_ID_RE.test(value)

export const CONTROL_ID_PATTERN = '^[A-Za-z0-9._:-]{1,128}$'
export const CONTROL_ID_RE = new RegExp(CONTROL_ID_PATTERN)
export const isControlId = (value: unknown): value is string =>
  typeof value === 'string' && CONTROL_ID_RE.test(value)

export type SessionWorkspaceMode = 'legacy' | 'isolated_v1'
export const parseSessionWorkspaceMode = (value: unknown): SessionWorkspaceMode | null =>
  value === 'legacy' || value === 'isolated_v1' ? value : null

export const MAX_ATTACHMENTS_PER_MESSAGE = 8

/** Prompt queue durable JSON and HTTP body budget. Referenced attachment
 * bytes use MAX_UPLOAD_TOTAL_BYTES and are not copied into this body. */
export const PROMPT_QUEUE_MAX_TOTAL_CONTENT_BYTES = 300 * 1024 * 1024

export const PROMPT_QUEUE_V1_ENV = 'OC_PROMPT_QUEUE_V1'
export const PROMPT_STEER_CODEX_NATIVE_ENV = 'OC_PROMPT_STEER_CODEX_NATIVE'
export const PROMPT_STEER_CCB_FORK_ENV = 'OC_PROMPT_STEER_CCB_FORK'
export const PROMPT_QUEUE_V1_CAPABILITY = 'promptQueueV1'

export const PROMPT_QUEUE_VERSION_PATTERN = '^(0|[1-9][0-9]*)$'
const PROMPT_QUEUE_VERSION_RE = new RegExp(PROMPT_QUEUE_VERSION_PATTERN)
export type PromptQueueVersion = string

export const isPromptQueueVersion = (value: unknown): value is PromptQueueVersion =>
  typeof value === 'string' && PROMPT_QUEUE_VERSION_RE.test(value)

/** Parse the canonical decimal wire version without crossing JS's safe-integer boundary. */
export function parsePromptQueueVersion(value: PromptQueueVersion): bigint {
  if (!isPromptQueueVersion(value)) throw new TypeError('invalid prompt queue version')
  return BigInt(value)
}

/** Return the next canonical wire version. The result is strictly greater than the input. */
export function nextPromptQueueVersion(value: PromptQueueVersion): PromptQueueVersion {
  return (parsePromptQueueVersion(value) + 1n).toString()
}

/** Compare canonical queue versions while preserving the full BIGINT range. */
export function comparePromptQueueVersions(
  left: PromptQueueVersion,
  right: PromptQueueVersion,
): -1 | 0 | 1 {
  const leftValue = parsePromptQueueVersion(left)
  const rightValue = parsePromptQueueVersion(right)
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0
}

export type PromptQueueItemId = string
export const isPromptQueueItemId = isClientMessageId

export function promptQueueItemIdFromClientMessageId(clientMessageId: string): PromptQueueItemId {
  if (!isPromptQueueItemId(clientMessageId)) {
    throw new TypeError('invalid prompt queue item id')
  }
  return clientMessageId
}

// Type-only re-exports of frame contracts (erased at compile time; zero runtime TypeBox edge).
export type {
  AnyFrame,
  CallTokenUsageSnapshot,
  InboundControlStop,
  InboundPermissionResponse,
  InboundPromptQueueEdit,
  InboundPromptQueueEnqueue,
  PromptQueueSnapshot,
  ControlCompact,
  ControlFrame,
  GoalStateSnapshot,
  InboundFrame,
  InboundMessage,
  InboundPromptQueueDelete,
  InboundPromptQueueInterject,
  InboundPromptQueueReorder,
  MediaRef,
  OutboundAck,
  OutboundActiveTurnReplayStart,
  OutboundCallUsage,
  OutboundCodexBilling,
  OutboundContentBlock,
  OutboundControlReceipt,
  OutboundError,
  OutboundExternalEngineBilling,
  OutboundMessage,
  OutboundModelSwitchPrepared,
  OutboundPermissionRequest,
  OutboundPermissionSettled,
  OutboundResumeFailed,
  OutboundSessionCompactResult,
  OutboundSessionSnapshot,
  OutboundTurnStatus,
  OutboundTurnUsage,
  Peer,
  PromptQueueMutationFrame,
  RetryStatus,
  SessionContextPressure,
  SessionSnapshot,
  SysContextCompacted,
  SysContextRebuilt,
  SysGoalSnapshot,
  SysIncident,
  SysMuseResult,
  SysScienceResult,
  SysRecoveryStatus,
  SysStudioEvent,
  SysAssistantInflight,
  TurnTokenUsageSnapshot,
} from './frames.js'

/** Client device class a chat turn was authored on (OCV5-1154 `clientDeviceClass`). */
export const CLIENT_DEVICE_CLASSES = ['desktop', 'tablet', 'mobile'] as const
export type ClientDeviceClass = (typeof CLIENT_DEVICE_CLASSES)[number]
export const isClientDeviceClass = (value: unknown): value is ClientDeviceClass =>
  typeof value === 'string' && (CLIENT_DEVICE_CLASSES as readonly string[]).includes(value)

// ─── WS wire types (single source of truth; web-react/lib/chat/frames.ts re-exports) ───
// ─── runtime-augmented 公共片段 ──────────────────────────────────────
/**
 * gateway 在每个 session-scoped outbound 帧上盖的运行期字段，protocol typebox
 * schema 未声明但 wire 必有/可能有：
 *  - frameSeq：per-sessionKey 单调序号，去重游标用（§3）。可能缺省（legacy/无序帧）。
 *  - ts：server 时间戳（ms），stale-final 跨时钟域守卫用（§11）。
 *  - sessionKey：protocol 多数帧已声明；这里冗余以兼容偶发缺省。
 */
export type WireRuntimeFields = {
  frameSeq?: number
  ts?: number
  sessionKey?: string
}

/** cron/task 后台推送标记（无 peer 或落当前会话时带）。*/
export type CronPushMeta = {
  id?: string
  heartbeat?: boolean
  label?: string
}

/** outbound.message.meta + 运行期 interrupted / reconcile 标记（合成 final）。*/
export type OutboundMessageMeta = NonNullable<OutboundMessage['meta']> & {
  /** 'service_restart' = 重连期 gateway 推的带外清理 final（§11）。*/
  interrupted?: string
  /**
   * 'turn_completed' = 重连 hello 对账时,server 判定该轮**已在服务端正常收尾**但客户端仍挂
   * 发送态(missed final)而合成的空 blocks final。前端据此清发送态 + 强制 REST 对账拉回丢失内容,
   * 且**不合成空轮气泡**(它不是真正的空轮,内容在服务端已生成)。见 applyOutboundMessage。
   */
  reconcile?: string
  /**
   * 'tape_commit' = master 在 lossless tape 提交(HTTP)后合成的 turn_completed。它可能先于同一轮
   * 仍在 WS 上的 live 尾巴和真 final 到达(OCV5-424:grok 带工具的轮次实测领先 0.4–1s)。
   * 前端对**正在流式的本轮**不立即收口,等真 final;宽限期内没等到再按 reconcile 收口。
   */
  reconcileSource?: string
  errorCode?: string
  clientMessageId?: string
}

// ─── 出站帧（gateway → client，消费侧）───────────────────────────────
export type OutboundMessageWire = Omit<OutboundMessage, 'meta'> &
  WireRuntimeFields & {
    meta?: OutboundMessageMeta
    /** cron/task 推送（个人版语义，v5 商业版基本不触发，保留兜底分支）。*/
    cronJob?: CronPushMeta
  }

export type OutboundErrorWire = OutboundError & WireRuntimeFields
export type OutboundPermissionRequestWire = OutboundPermissionRequest & WireRuntimeFields
export type OutboundPermissionSettledWire = OutboundPermissionSettled & WireRuntimeFields
export type OutboundResumeFailedWire = OutboundResumeFailed & WireRuntimeFields
export type OutboundSessionSnapshotWire = OutboundSessionSnapshot
export type OutboundTurnStatusWire = OutboundTurnStatus & WireRuntimeFields & { clientMessageId?: string }
export type OutboundTurnUsageWire = OutboundTurnUsage & WireRuntimeFields
export type OutboundCallUsageWire = OutboundCallUsage & WireRuntimeFields
export type OutboundModelSwitchPreparedWire = {
  type: 'outbound.model_switch.prepared'
  requestId: string
  sessionKey: string
  sourceModel: string
  targetModel: string
  status: 'completed' | 'failed'
  errorCode?: string
  message?: string
} & WireRuntimeFields

export type OutboundControlReceiptWire = {
  type: 'outbound.control.receipt'
  controlId: string
  controlKind: 'stop' | 'permission'
  status: 'persisted' | 'applied' | 'terminal'
  peer?: Peer
  clientMessageId?: string
  requestId?: string
  attempt?: number
  errorCode?: string
} & WireRuntimeFields

/** legacy bridge error 帧（`type:'error'`，protocol 未建模）。*/
export type LegacyBridgeErrorWire = {
  type: 'error'
  peer?: Peer
  clientMessageId?: string
  code?: string
  message?: string
  traceId?: string
  /** 人话错误(#1206);旧服务没有,按 code 查目录。 */
  userError?: UserError
} & WireRuntimeFields

/** 商业版扣费广播（master→user）。**不进 frameSeq 去重**（§3）。*/
export type CostChargedWire = {
  type: 'outbound.cost_charged'
  /** Stable model-request identity. Chat billing paths always provide it;
   * media-only charges omit it and therefore cannot drive a turn reminder. */
  requestId?: string
  /** agent 内部会话 UUID（引擎会话，非 client peer 键）。历史字段，直接 sessions.get 必失配。*/
  sessionId?: string
  /** delegate 成本的父**客户端**会话 id（web-*，= sess.id / peerId）。仅委派 cost 非空。
   *  前端据此把 cost_charged **精确路由**到父客户端会话，消 60s TTL 启发式在多会话并发下的
   *  误算/丢弃（Fix B）；普通 chat 恒 undefined → 回落既有启发式。*/
  parentSessionId?: string
  balanceAfter?: string | null
  /** Nominal model cost. Kept as the existing response-badge source. */
  costCredits?: string | null
  /** Actual credits taken from the user's spendable buckets after clamp. */
  debitedCredits?: string | null
}

/** turn 免单退款广播（master→user）：精确退款与站内信已同事务提交。
 *  **不进 frameSeq 去重**（同 cost_charged，§3）。新 master 的 sessionId 是客户端会话
 *  id；旧兼容端点可缺省。*/
export type CostWaivedWire = {
  type: 'outbound.cost_waived'
  sessionId?: string
  /** Exact root logical turn. Missing/unknown keys never mutate a chat row. */
  turnKey: string
  balanceAfter?: string | null
  refundedCredits?: string | null
  reason?: string
  inboxMessageId?: string
}

/** 容器冷启提示（typing-indicator 加 “容器首次加载中” 后缀）。*/
export type ColdStartWire = { type: 'sys.cold_start'; peer?: Peer }

/** bridge↔容器 relay 真建立的就绪信号（containerWs open，冷暖都发）。readiness 单一权威：
 *  前端据此立即排空离线队列（冷启时 ws.onopen 早于 relay 就绪，期间消息排队等此信号）。*/
export type RelayReadyWire = {
  type: 'sys.relay_ready'
  peer?: Peer
  automaticRecoveryOwner?: 'master-v1'
  containerId?: number
  runtimeYieldMs?: number
}

/** Master-only admission hint. It is not a receipt or a transport state. */
export type RuntimeYieldWire = {
  type: 'sys.runtime_yield'
  containerId: number
  waitMs: number
  /** Only while the master actually holds this browser connection. Never an admission. */
  holdMs?: number
}

/** 前端版本握手：bridge 在 userWs accept 时下发（服务端权威=dist/index.html 的 oc-build meta）。
 *  build=服务端当前 oc-build id 字符串；appUpdate governor 据此在安全点软刷新长驻旧 bundle。*/
export type FrontendBuildWire = { type: 'sys.frontend_build'; build?: string }

/**
 * 上下文重建提示帧（容器 sessionManager 注入历史上下文成功后 emit,provider 切换 / 非原生续接场景）。
 * 前端据此插入一条 client-owned 的 system 提示行(role:'system',文案 pure.contextRebuiltNotice),
 * 告知用户"引擎已走兜底重建上下文,更早细节可能记不全"(boss 硬指标 3)。`messageCount` = 注入条数,
 * `ts`/`frameSeq` 供 per-turn 幂等去重。**依赖 Agent B 在 protocol/frames.ts 补同名帧类型**;protocol
 * 就绪前本地此 wire 定义即消费契约(同 FrontendBuildWire/RelayReadyWire 的本地补声明模式)。
 */
export type ContextRebuiltWire = {
  type: 'sys.context_rebuilt'
  peer?: Peer
  agentId?: string
  messageCount?: number
  clientMessageId?: string
  /** 同一段重建只提示一次的去重键(#1206);旧服务没有,退回 frameSeq/ts。 */
  noticeId?: string
  reason?: 'engine-switch' | 'native-resume-loss'
} & WireRuntimeFields

export type ContextPressureBreakdown = {
  systemBytes?: number
  memoryBytes?: number
  skillsBytes?: number
  projectBytes?: number
  historyBytes?: number
  toolsBytes?: number
}

/** 实时上下文窗口水位/压力观察帧（OCV5-840）。向后兼容：所有新增字段均可选。 */
export type SessionContextPressureWire = {
  type: 'session.context_pressure'
  sessionKey?: string
  channel?: string
  peer?: Peer
  agentId?: string
  engine: string
  scope: 'launch_prompt' | 'native_context'
  dimension: 'transport_bytes' | 'tokens'
  level: 'warning' | 'critical'
  usedRatio: number
  usedTokens?: number
  windowTokens?: number
  breakdown?: ContextPressureBreakdown
} & WireRuntimeFields

/** 上下文压缩完成回执帧（OCV5-840）。向后兼容：策略与明细字段均可选。 */
export type SysContextCompactedWire = {
  type: 'sys.context_compacted'
  sessionKey?: string
  sessionId?: string
  channel?: string
  peer?: Peer
  agentId?: string
  engine?: string
  scope?: 'launch_prompt' | 'native_context'
  strategy?: 'history_suffix' | 'file_reference' | 'native_summary' | 'checkpoint_reset' | string
  beforeBytes?: number
  afterBytes?: number
  droppedEntries?: number
  beforeTokens?: number
  afterTokens?: number
  summaryPreview?: string
  requestId?: string
} & WireRuntimeFields

/** 手动压缩控制帧回执（对应 control.session.compact）。 */
export type OutboundSessionCompactResultWire = {
  type: 'outbound.session_compact_result'
  sessionKey: string
  sessionId?: string
  peer?: Peer
  requestId?: string
  ok: boolean
  supported: boolean
  strategy?: string
  beforeTokens?: number
  afterTokens?: number
  beforeBytes?: number
  afterBytes?: number
  summaryPreview?: string
  error?: string
} & WireRuntimeFields

export type GoalSnapshotWire = {
  type: 'sys.goal_snapshot'
  goal: GoalStateSnapshot
}

/**
 * 审批后的用户恢复通知（master→user）。内部 incident 生命周期不再对用户可见；只有
 * userNoticeApproval 在可信全自动修复、精确影响证据、企微审批和在线收件人门禁全部通过后，
 * 才发送 `status='resolved' + noticeKind='approved_recovery'`。普通/open incident 一律忽略。
 * `rev` 按 incidentId 幂等，防重投或乱序导致重复 toast。
 */
export type IncidentWire = {
  type: 'sys.incident'
  incidentId: string
  rev: number
  status: 'open' | 'resolved'
  noticeKind?: 'approved_recovery'
  severity: 'info' | 'warning' | 'critical'
  surface: string
  title: string
  message: string
  ts: number
}

/** OCV5-591 A2-1c-2 studio activity (master-authored; a hint for the studio page to reload). */
export type StudioEventWire = {
  type: 'sys.studio_event'
  projectId: string
  status: string
  event: { id: string; type: string; ts: string; message: string | null }
}

/** OCV5-1266 Phase 3A: lightweight push hint telling Assistant Mode clients to refresh inflight immediately. */
export type AssistantInflightWire = {
  type: 'sys.assistant_inflight'
  reason?: string
  jobId?: string
  updatedAt: number
}

export type MuseResultWire = { type: 'sys.muse_result'; sessionId: string; jobId: string; ts: number }

export type ScienceResultWire = import('./frames.js').SysScienceResult

export type MediaJobWire = {
  type: 'sys.media_job'
  job: MediaGenerationJob
  ts: number
}

/**
 * Master 自动恢复裁决（master 权威，容器伪造会被 bridge 拒绝）。Phase B finalize 提交后广播到
 * uid 的全部 tab：`scheduled:true` 表示 master 已把恢复子轮入队（随后会有 `outbound.ack{recovery}`
 * 领养），前端据此把"终态报错"保持为软状态「模型繁忙，正在重试中（n/10）」而不是立刻画红卡；
 * `scheduled:false` 表示 master 决定不再自动恢复（暂停 / 放弃 / 拒绝），前端立刻物化红卡。
 */
export type RecoveryDecisionWire = {
  type: 'sys.recovery_decision'
  peer?: Peer
  sourceClientMessageId: string
  errorCode: string
  ts?: number
  /** #1206 起带:人话错误与重试进度(实际 N)。 */
  userError?: UserError
  retryStatus?: AutomaticRetryStatus
} & (
  | {
      scheduled: true
      rootClientMessageId: string
      mode: 'checkpoint' | 'replay'
      attempt: number
      max: number
      displayText?: string
      agentId?: string
      model?: string
    }
  | {
      scheduled: false
      reason: string
    }
)

/** server durable admission / completed-dedup acknowledgement. */
export type AckWire = {
  type: 'outbound.ack'
  admitted?: boolean
  accepted?: boolean
  deduplicated?: boolean
  /** Master atomically rejected a stale/unsafe recovery child. The browser
   * removes only that deterministic optimistic row and keeps the old tape. */
  recoverySkipped?: boolean
  recoverySkippedReason?: string
  sourceClientMessageId?: string
  idempotencyKey?: string
  peer?: Peer
  clientMessageId?: string
  /** 自动恢复子轮被受理时的进度(scheduled,实际 N);`recovery.max` 是兼容常量。 */
  retryStatus?: AutomaticRetryStatus
  /** Master-scheduled automatic recovery lineage (broadcast to every tab of
   * the uid). The browser does not own `m-recover-*` cmids, so without this it
   * would keep the source terminal card while the retry silently runs. */
  recovery?: {
    automatic: true
    mode: 'checkpoint' | 'replay'
    sourceClientMessageId: string
    rootClientMessageId: string
    attempt: number
    max: number
    agentId?: string
    model?: string
    displayText?: string
  }
  /** Server-injected callback turn (lease callback / async delegate callback /
   * origin-session cron). Broadcast to every tab of the uid on acceptance so
   * the active session adopts the turn and mounts TurnActivity immediately. */
  cronOrigin?: {
    text: string
    ts?: number
    agentId?: string
    model?: string
  }
}

/** master 把恢复子轮交给容器后广播「正在重试」(#1206)。按 rootClientMessageId 归并。 */
export type RecoveryStatusWire = SysRecoveryStatus

/** keepalive pong（按 id 匹配，先于一切 session handler 处理）。*/
export type PongWire = { type: 'pong'; id?: number }

/**
 * GitHub 仓库绑定状态推送（容器→bridge→client）。protocol 未建模的轻量控制帧。
 * 容器报告 git clone 进度/结果；bridge 落库更新选择状态。version-gate 用 selectionVersion。
 */
export type RepoStatusWire = {
  type: 'outbound.control.session_repo_status'
  sessionId: string
  selectionVersion?: number
  status: 'pending' | 'cloning' | 'ready' | 'failed'
  owner?: string
  repo?: string
  branch?: string
  headSha?: string
  errorCode?: string
  errorMessage?: string
} & WireRuntimeFields

/** GitHub 绑定校验失败（bridge→client，stale / link 失效 / 内部错）。*/
export type RepoBindErrorWire = {
  type: 'outbound.control.session_repo_bind_error'
  sessionId: string
  selectionVersion?: number
  errorCode?: string
  errorMessage?: string
} & WireRuntimeFields

/** 消费侧能识别的全部出站帧判别联合。*/
export type OutboundWire =
  | OutboundMessageWire
  | OutboundErrorWire
  | OutboundPermissionRequestWire
  | OutboundPermissionSettledWire
  | OutboundResumeFailedWire
  | OutboundSessionSnapshotWire
  | OutboundTurnStatusWire
  | OutboundSessionSnapshot
  | OutboundTurnUsageWire
  | OutboundCallUsageWire
  | OutboundControlReceiptWire
  | OutboundModelSwitchPreparedWire
  | PromptQueueSnapshot
  | LegacyBridgeErrorWire
  | CostChargedWire
  | CostWaivedWire
  | ColdStartWire
  | RelayReadyWire
  | RuntimeYieldWire
  | FrontendBuildWire
  | ContextRebuiltWire
  | SessionContextPressureWire
  | SysContextCompactedWire
  | OutboundSessionCompactResultWire
  | GoalSnapshotWire
  | IncidentWire
  | MuseResultWire
  | ScienceResultWire
  | MediaJobWire
  | StudioEventWire
  | AssistantInflightWire
  | RecoveryDecisionWire
  | RecoveryStatusWire
  | AckWire
  | PongWire
  | RepoStatusWire
  | RepoBindErrorWire

// ─── 入站帧（client → gateway，发送侧）───────────────────────────────

/** client 起手 hello（autoResume：每 peer 带 lastFrameSeq）。protocol 未建模。*/
export type InboundHelloWire = {
  type: 'inbound.hello'
  channel: 'webchat'
  automaticRecoveryOwner: 'master-v1'
  /** Actual DOM oc-build running in this browser tab. */
  clientBuild?: string
  /** Authoritative client viewport device class on WS handshake/reconnect (OCV5-1154). */
  clientDeviceClass?: ClientDeviceClass
  peers: Array<{
    peerId: string
    agentId: string
    inFlight: boolean
    lastFrameSeq: number
    /** Stream of the last applied session snapshot; pairs with lastFrameSeq as afterSeq. */
    lastStreamKey?: string
    /**
     * durable turn dispatch(RFC §4 身份对称):该 peer 当前在飞 turn 的 clientMessageId
     * (= _activeClientMessageId)。**仅在 inFlight 时携带**;autoResumeFromHello 用它绑定
     * ring/inbox 查询到具体 turn 身份,合成 reconcile 帧据此回带同一 clientMessageId,避免
     * 拿上一轮 outcome 冒充当前在飞 turn(R3 根因)。缺省(legacy)→ 服务端走旧行为。
     */
    inFlightClientMessageId?: string
  }>
}

/** keepalive ping。*/
export type InboundPingWire = { type: 'ping'; id: number }

/**
 * GitHub 仓库绑定（client→bridge→容器）。前端只发 sessionId + 版本 + peer/agentId/channel；
 * bridge 富化 owner/repo/branch/accessToken/headSha 后转发容器。形状严格对齐 v3
 * websocket.js _buildBindFrame。
 */
export type InboundRepoBindWire = {
  type: 'inbound.control.session_repo_bind'
  sessionId: string
  selectionVersion: number
  peer: Peer
  agentId: string
  channel: 'webchat'
}

/** GitHub 解绑（client→bridge→容器）。*/
export type InboundRepoUnbindWire = {
  type: 'inbound.control.session_repo_unbind'
  sessionId: string
  selectionVersion: number
}

/** 手动压缩会话上下文控制帧（client→gateway）。 */
export type ControlSessionCompactWire = {
  type: 'control.session.compact'
  sessionKey?: string
  sessionId?: string
  instructions?: string
  requestId?: string
}

export type InboundWire =
  | InboundMessage
  | InboundControlStop
  | InboundPermissionResponse
  | PromptQueueMutationFrame
  | InboundHelloWire
  | InboundPingWire
  | InboundRepoBindWire
  | InboundRepoUnbindWire
  | ControlSessionCompactWire
