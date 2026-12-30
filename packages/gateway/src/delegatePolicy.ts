/**
 * Delegate policy: inbound model allowlist and explicit-model check, gate/queue limits, per-turn hidden-delegation guard, run input shape, parent client-session resolution
 *
 * Moved verbatim out of server.ts (FINDINGS §7.6, OCV5-533); server.ts re-exports
 * these names, so importers are unchanged.
 */
export { ALLOWED_INBOUND_MODELS, DELEGATE_DEFAULT_PREFERRED_MODELS } from './contracts/inboundModels.js'
export { assertKnownExplicitDelegateModel } from './contracts/delegateModelChoice.js'
export {
  DELEGATE_GROK_FALLBACK_MODEL, DELEGATE_QUEUE_MAX_WAITERS, MAX_HIDDEN_DELEGATIONS_PER_TURN,
  MEMBER_DELEGATIONS_PER_TURN_DEFAULT, PerTurnDelegationGuard, resolveDelegateParentClientSessionId,
  type DelegationQuotaToken,
} from './contracts/delegationQuota.js'

// ── 团队模式审查任务书 ──────────────────────────────────────────────────────
// 2026-09-04 起两套模板(执行验收 / 审议对比)+ 成员证据块,全部在 teamMode.ts
// (buildTeamReviewContext);server.ts 只负责从队长会话取证据(_pendingAgentGroups)喂进去。

/** 资源闸拦截原因 —— 两道闸共用一个判定/拒绝收口,避免两套并行机制。 */
export type DelegateGateBlock =
  | { kind: 'concurrency' }
  | { kind: 'memory'; pct: number; limitPct: number }

/** P2 债C — `_runDelegateTask` 的结构化入参(HTTP 壳从请求 body 组装;gateway 硬编排
 *  review pass 直接构造)。把委派执行核心与 HTTP req/res 解耦,让编排能内部直调同一路径
 *  拿到结构化结果(verdict/output),不必伪造 req/res。 */
export interface RunDelegateInput {
  allowSelf?: boolean
  targetAgentId: string
  goal: string
  context?: string
  sourceAgent?: string
  toolsets?: unknown
  /** 父会话 sessionKey(容器内部键):委派归因 + 进度回传 + per-parent 分桶的解析源。 */
  traceId?: string
  parentTraceId?: string
  parentSessionKey?: string
  streamProgress?: boolean
  /** Internal roundtable planner only. Never populated by the HTTP delegate API. */
  onPlannerBlock?: (block: import('@openclaude/protocol').OutboundContentBlock) => void
  depth: number
  /** P2 批次4 — 子任务思考量级(low/medium/high),透传给 delegate session 的
   *  sessions.submit effortLevel(参照顶层会话 safeEffortLevel 传法)。缺省/非法 →
   *  undefined,不动子会话 runner 的默认 effort(= 该成员默认档位)。 */
  effort?: string
  /** gateway 硬编排触发的隐藏审查员委派。影响:runLog isReview / 资源闸走保留槽 + 免
   *  per-parent 桶 / 完成后解析结构化 verdict / 不置位"本 turn 有非隐藏委派"跟踪。 */
  isReview?: boolean
  /** 覆盖默认 `agent:<id>:delegate:...`。taskboard 巡检必须传入 buildPatrolSessionKey()。 */
  sessionKey?: string
  /** Optional read-only guardrail propagated to `sessions.submit` (used by Roundtable). */
  readOnly?: boolean
  /** Optional per-turn agentic loop cap (`--max-turns` / tool-step ceiling, used by Roundtable). */
  maxTurns?: number
  projectId?: string
  workspaceCwd?: string
  /** Hybrid swarm: optional named worker identifier for SwarmBoard projection & named resume. */
  memberName?: string
  /** Hybrid swarm: requested or resolved workspace isolation mode ('inherit' | 'share' | 'branch'). */
  workspaceMode?: import('./delegate/swarmProjection.js').DelegateWorkspaceMode
  /** Hybrid swarm: resolved git worktree branch name (when workspaceMode === 'branch'). */
  workspaceBranch?: string
  runContext?: import('./runContextPersist.js').RunContextDescriptor
  frozenProjectContext?: import('@openclaude/storage').FrozenProjectContext | null
  /** 覆盖默认 channel 'delegate'。taskboard 传 'taskboard',且不得加入
   *  MASTER_SINK_PERSIST_CHANNELS,否则巡检文本会写进 client_sessions 刷屏。 */
  channel?: string
  /** 可选的本次无活动超时。只按真实 child activity 续租,不是总运行时长上限。 */
  idleTimeoutMs?: number
  /** 可选:覆盖目标成员默认模型的 catalog 型号。审查委派忽略(审查员型号由 gateway 选)。 */
  model?: string
  /** Internal taskboard adapter only; HTTP request bodies never set this. */
  modelPolicy?: 'taskboard-stage-agent-auto'
  /** Internal root guard owner, distinct from real ancestry and billing. */
  delegationGuardOwnerKey?: string
  /** In-process only. Called synchronously after route resolution, immediately before submission. */
  beforeSubmit?: (model?: string) => boolean
  taskboardControl?: import('./taskboard/runControl.js').TaskboardRunControl
  /** 2026-09-04 团队模式:审查任务书模板(execution 验收 / deliberation 审议对比)。
   *  仅审查委派读取;非法/缺省 → execution。只影响提示词,不影响闸与计费。 */
  reviewMode?: string
  /** HTTP/MCP 可选续跑:已通过 DelegateResumeRegistry 占用的钥匙。 */
  resumable?: boolean
  /** 本次是否新 mint。早退时要 drop binding,避免占 cap。 */
  resumeMinted?: boolean
  /** send_to_agent: child 完成后把结论注入父 webchat 并新开父 turn；'none' 表示由调用方（如常驻集群）自管终态，不回注也不被 stdout-wait 接管。 */
  callbackOnComplete?: 'origin-inject' | 'none'
  /** Captured while the delegate parent chain is still live; nested parents are ephemeral. */
  callbackOriginSessionKey?: string
  callbackOriginUserId?: string
  /** Async handle returned to the send_to_agent tool, used as exact UI correlation. */
  backgroundJobId?: string
  /** Captured at claimQueued; never re-read from the store at terminal. */
  claimToken?: string
  fencingEpoch?: number
  /** SM: slot already reserved at Enqueue, skip the waiter loop. */
  capacityReserved?: boolean
  /** SM: the exact opts `_admitDelegateCreate` reserved with (slot or waiter). Every release
   *  of that reservation must use these — never a re-derived bucket key — or the per-parent
   *  running counter drifts and locks the parent out(2026-09-06 槽位泄漏事故:早退未释放)。 */
  capacitySlotOpts?: { parentBucketKey?: string; isReview?: boolean }
  idempotencyKey?: string
  _leaseTimer?: ReturnType<typeof setInterval>
}
