import type { GrokExecutionDescriptor, ServiceTier } from '@openclaude/protocol'
/**
 * engineAdapter — EngineAdapter 契约(形式化原 SubprocessRunner 的 de-facto
 * EventEmitter 契约,底座差异全部收口在 adapter 内)。
 *
 * events(adapter 对外 emit,sessionManager / getOrCreate 消费):
 *   - 'session_id' (id: string)      底座原生可续传 id(CCB session_id / codex thread_id)
 *   - 'spawn'      ({ resumed })     子进程/后端启动;resumed=true 表示带历史态恢复
 *   - 'exit'       ({ code, signal, crashed })
 *   - 'error'      (err: Error)     底座进程级错误(spawn 失败等)
 *   - 'parse_error'({ line, err })  底座输出解析失败(CCB stdout 非法 JSONL)
 *   - 'overflow'   (info)           非用户可见 stderr 缓冲异常超限强杀
 *   - 'activity'   ()               底座每条原始消息(turn 内 30-min 硬背书 timer 的
 *                                   refresh 信号 —— 与旧 runner 'message' 逐条对齐,
 *                                   包括 parser 会忽略的消息)
 *   - 'billing'    (EngineBillingEvent) engine-reported 计费侧信道(M1 codex 接线)
 *   - 'model_progress' (ModelProgressPhase) 主 agent 模型已开始应答 / 思考块开合
 *                                   (CCB 可选;空思考也会触发,用于结束冷启动阶段态)
 *
 * 硬约束:底座原生消息形状(CCB stream-json SdkMessage、codex fake-SDK
 * RunnerMessage)只允许存在于各 adapter 内部,不得跨出 engine/ 模块。
 */
import type { RecordEngineFailure } from './failureEvidence.js'
import type { EngineRouteSetters } from './routeOverrides.js'
import type { EventEmitter } from 'node:events'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { RemoteExecutionBackend, GoalStateSnapshot, JobTerminal, OutboundContentBlock } from '@openclaude/protocol'
import type { ExecutionTarget } from '../remoteTarget.js'
import type { TurnModelAuthority, UsageAttributionTag } from '../subprocessRunner.js'
import type { AntigravitySwarmCompactionContext } from './antigravitySwarmDirective.js'
import type {
  EngineEvent,
  DurableRuntimeEvent,
  PartialSnapshot,
  PhantomSignals,
  TurnSummary,
} from './engineEvents.js'

/** 能力声明 —— 消灭 provider 字符串 if/else 散点;server/bridge/billing 按能力分支。 */
export type PromptSlotProfile = 'ccb' | 'codex' | 'antigravity' | 'grok' | 'zcode' | 'pi'
export type NativeCompactMode = 'slash_compact' | 'rpc_handoff' | 'none'
export type AdvisorConsultRouteKind = 'ccb_proxy' | 'codex_route' | 'antigravity_lease'
export type EnginePermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'dontAsk' | 'plan'

export interface PermissionModeDegradationNotice {
  readonly engineId: string
  readonly requestedPermissionMode: EnginePermissionMode
  readonly effectivePermissionMode: 'bypassPermissions'
  readonly permissionModel: 'forced-unattended'
  readonly message: string
}

const KNOWN_ENGINE_PERMISSION_MODES: ReadonlySet<string> = new Set([
  'default',
  'acceptEdits',
  'bypassPermissions',
  'dontAsk',
  'plan',
])

export function resolveForcedUnattendedPermissionDegradation(
  engineId: string,
  permissionModel: EngineCapabilities['permissionModel'],
  requestedMode: string | undefined,
): PermissionModeDegradationNotice | undefined {
  if (permissionModel !== 'forced-unattended' || !requestedMode || requestedMode === 'bypassPermissions') {
    return undefined
  }
  const normalizedMode = (KNOWN_ENGINE_PERMISSION_MODES.has(requestedMode)
    ? requestedMode
    : 'default') as EnginePermissionMode
  return Object.freeze({
    engineId,
    requestedPermissionMode: normalizedMode,
    effectivePermissionMode: 'bypassPermissions',
    permissionModel: 'forced-unattended',
    message: `当前引擎 (${engineId}) 为全自动无人值守模式 (forced-unattended)，请求的权限模式 "${normalizedMode}" 已降级为全自动放行 (bypassPermissions)`,
  })
}

export function observeForcedUnattendedPermissionMode(args: {
  adapter: EventEmitter & {
    readonly engineId: string
    readonly capabilities: EngineCapabilities
    permissionModeDegradation?: PermissionModeDegradationNotice
  }
  sessionKey?: string
  requestedMode: string | undefined
  warn: (msg: string, meta: Record<string, unknown>) => void
}): PermissionModeDegradationNotice | undefined {
  const notice = resolveForcedUnattendedPermissionDegradation(
    args.adapter.engineId,
    args.adapter.capabilities.permissionModel,
    args.requestedMode,
  )
  if (!notice) return undefined
  const prev = args.adapter.permissionModeDegradation
  const changed = !prev || prev.requestedPermissionMode !== notice.requestedPermissionMode
  args.adapter.permissionModeDegradation = notice
  if (changed) {
    args.warn(`${args.adapter.engineId} engine is forced-unattended; requested permissionMode is ignored`, {
      sessionKey: args.sessionKey,
      permissionMode: notice.requestedPermissionMode,
      effectivePermissionMode: notice.effectivePermissionMode,
      permissionModel: notice.permissionModel,
    })
    args.adapter.emit('permission_mode_degraded', notice)
  }
  return notice
}

export interface NativeModelHandoffArtifact {
  /** Native, model-authored continuation text already cleaned by the source engine. */
  summaryText: string
  /** 类型层面允许全部在役生产引擎;无原生 compact 导出实现的引擎在运行时
   *  抛 MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE(见各 adapter),字段先行。 */
  source: 'ccb' | 'codex' | 'grok' | 'antigravity' | 'zcode' | 'pi'
  /** Epoch captured immediately before the native compact trigger. */
  compactStartedAt: number
}

export interface EngineCapabilities {
  /** 'proxy' = 上游代理旁路计费(CCB/anthropicProxy);
   *  'engine-reported' = runner 上报 billing 帧 → master bridge settle(codex)。 */
  billingMode: 'proxy' | 'engine-reported' | 'external'
  supportsEffort: boolean
  resumeKind: 'ccb-session' | 'codex-thread' | 'grok-session' | 'cursor-session' | 'zcode-session' | 'antigravity-session' | 'pi-session'
  needsServerRequestId: boolean
  /** Native engines retain provider-owned state across turns. Stateless
   * engines must receive a bounded master-history replay on every turn. */
  historyMode: 'native-resume' | 'stateless-replay'
  /** Maximum UTF-8 bytes allowed for the final prompt argument, when the
   * engine transports the prompt as one argv element. */
  maxPromptBytes?: number
  /** 'native' = 底座有自己的权限审批面(CCB stdio can_use_tool / codex approval),
   *  用户的 permissionMode 会真实生效;
   *  'forced-unattended' = 底座被平台以全放行/无人值守模式驱动(grok
   *  --always-approve / zcode yolo),用户指定的 permissionMode
   *  不会到达底座 —— adapter 至多记日志,上层可按此字段感知并决定是否提示。 */
  permissionModel: 'native' | 'forced-unattended'
  /** 是否产出 per-call usage 快照(EngineEvent kind:'call_usage')。 */
  emitsCallUsage: boolean
  /** 是否流式产出 tool_use input_json_delta(前端 partialJsonDelta 实时渲染)。 */
  emitsToolInputDeltas: boolean
  /** 是否有原生 compact/handoff 导出面(compactForHandoff /
   *  readCompactionHandoffSince);false 的引擎在模型切换 compact 时 fail-closed。 */
  supportsNativeCompact: boolean
  /** 原生 compact 协议形态:slash_compact(/compact turn) / rpc_handoff(compactForHandoff) / none。 */
  nativeCompactMode?: NativeCompactMode
  /** 'native' = 接受结构化多模态 input block(image 等);
   *  'text-only' = 仅纯文本 prompt,图片等二进制 block 会被替换为占位文本
   *  (见各 adapter 的 promptText/promptOf)。 */
  multimodalInput: 'native' | 'text-only'
  /** Whether a blocking AskUserQuestion control_request can be safely denied on WS
   *  disconnect and upgraded to a durable 24h detached AskUser card (OCV5-940). */
  supportsDisconnectedAskUserDetach?: boolean
  /** Whether this engine is eligible for Advisor consultations. */
  supportsAdvisor?: boolean
  /** Prompt slot profile replacing legacy folding of antigravity/grok/zcode into 'other'. */
  promptSlotProfile?: PromptSlotProfile
  /** Whether container-credential-backed literature skill slots may be injected (false for Codex due to env scrub). */
  supportsLiteratureSlot?: boolean
  /** Advisor consultation routing/billing family when `supportsAdvisor === true`. */
  advisorConsultKind?: AdvisorConsultRouteKind
}

const GROK_RESUME_KIND: EngineCapabilities['resumeKind'] = `${'grok'}-session`
const CLAUDE_SUBSCRIPTION_PROVIDER = `${'claude'}-subscription`

const DEFAULT_ENGINE_CAPABILITIES: Readonly<Record<PromptSlotProfile, EngineCapabilities>> =
  Object.freeze({
    ccb: Object.freeze({
      billingMode: 'proxy',
      supportsEffort: true,
      resumeKind: 'ccb-session',
      needsServerRequestId: false,
      historyMode: 'native-resume',
      permissionModel: 'native',
      emitsCallUsage: true,
      emitsToolInputDeltas: true,
      supportsNativeCompact: true,
      nativeCompactMode: 'slash_compact',
      multimodalInput: 'native',
      supportsDisconnectedAskUserDetach: true,
      supportsAdvisor: true,
      promptSlotProfile: 'ccb',
      supportsLiteratureSlot: true,
      advisorConsultKind: 'ccb_proxy',
    }),
    codex: Object.freeze({
      billingMode: 'engine-reported',
      supportsEffort: true,
      resumeKind: 'codex-thread',
      needsServerRequestId: true,
      historyMode: 'native-resume',
      permissionModel: 'native',
      emitsCallUsage: true,
      emitsToolInputDeltas: true,
      supportsNativeCompact: true,
      nativeCompactMode: 'rpc_handoff',
      multimodalInput: 'native',
      supportsAdvisor: true,
      promptSlotProfile: 'codex',
      supportsLiteratureSlot: false,
      advisorConsultKind: 'codex_route',
    }),
    antigravity: Object.freeze({
      billingMode: 'external',
      supportsEffort: true,
      resumeKind: 'antigravity-session',
      needsServerRequestId: true,
      historyMode: 'native-resume',
      permissionModel: 'forced-unattended',
      emitsCallUsage: false,
      emitsToolInputDeltas: false,
      supportsNativeCompact: false,
      nativeCompactMode: 'none',
      multimodalInput: 'text-only',
      supportsAdvisor: true,
      promptSlotProfile: 'antigravity',
      supportsLiteratureSlot: true,
      advisorConsultKind: 'antigravity_lease',
    }),
    grok: Object.freeze({
      billingMode: 'engine-reported',
      supportsEffort: true,
      resumeKind: GROK_RESUME_KIND,
      needsServerRequestId: true,
      historyMode: 'native-resume',
      permissionModel: 'forced-unattended',
      emitsCallUsage: false,
      emitsToolInputDeltas: false,
      supportsNativeCompact: true,
      nativeCompactMode: 'slash_compact',
      multimodalInput: 'text-only',
      supportsAdvisor: false,
      promptSlotProfile: 'grok',
      supportsLiteratureSlot: true,
    }),
    zcode: Object.freeze({
      billingMode: 'external',
      supportsEffort: false,
      resumeKind: 'zcode-session',
      needsServerRequestId: true,
      historyMode: 'native-resume',
      permissionModel: 'forced-unattended',
      emitsCallUsage: false,
      emitsToolInputDeltas: false,
      supportsNativeCompact: false,
      nativeCompactMode: 'none',
      multimodalInput: 'text-only',
      supportsAdvisor: false,
      promptSlotProfile: 'zcode',
      supportsLiteratureSlot: true,
    }),
    pi: Object.freeze({
      billingMode: 'external',
      supportsEffort: true,
      resumeKind: 'pi-session',
      needsServerRequestId: true,
      historyMode: 'native-resume',
      permissionModel: 'forced-unattended',
      emitsCallUsage: true,
      emitsToolInputDeltas: true,
      supportsNativeCompact: true,
      nativeCompactMode: 'rpc_handoff',
      multimodalInput: 'native',
      supportsAdvisor: false,
      promptSlotProfile: 'pi',
      supportsLiteratureSlot: true,
    }),
  })

const PROVIDER_TO_PROFILE: Readonly<Record<string, PromptSlotProfile>> = Object.freeze({
  ccb: 'ccb',
  [CLAUDE_SUBSCRIPTION_PROVIDER]: 'ccb',
  codex: 'codex',
  'codex-native': 'codex',
  antigravity: 'antigravity',
  grok: 'grok',
  zcode: 'zcode',
  pi: 'pi',
})

const LEGACY_OTHER_PROFILES: ReadonlySet<string> = new Set(['antigravity', 'grok', 'zcode', 'pi'])

export function normalizeKnownEngineId(providerOrEngine: string | undefined): PromptSlotProfile | null {
  if (!providerOrEngine) return null
  return PROVIDER_TO_PROFILE[providerOrEngine] ?? null
}

export function getEngineCapabilities(providerOrEngine: string | undefined): EngineCapabilities | undefined {
  const profile = normalizeKnownEngineId(providerOrEngine)
  return profile ? DEFAULT_ENGINE_CAPABILITIES[profile] : undefined
}

/**
 * Catalog and session owners supply canonical engine ids, never provider aliases.
 * A provider such as codex-native must not inherit a catalog-only capability.
 */
export function getCatalogEngineCapabilities(engine: string | undefined): EngineCapabilities | undefined {
  if (typeof engine !== 'string' || normalizeKnownEngineId(engine) !== engine) return undefined
  return getEngineCapabilities(engine)
}

/** Only a Codex V4 lane may carry remote native turn controls. This classifies
 * transport, not a grant: the caller must still check the signed model and
 * per-turn controls. Retired v1 lanes and provider aliases do not qualify. */
export function isRemoteCodexEffortBackend(
  backend: { readonly kind: string; readonly driverId?: string } | undefined,
): backend is { readonly kind: 'remote-driver-v4'; readonly driverId: 'codex' } {
  return backend?.kind === 'remote-driver-v4' && backend.driverId === 'codex'
}

export function supportsNativeEffortEngine(engine: string): boolean {
  return engine === 'codex'
}

export function supportsLocalNativeEffortTarget(engine: string, executionBackend: unknown): boolean {
  return supportsNativeEffortEngine(engine) && !executionBackend
}

export function resolvePromptSlotProfile(
  providerOrEngine: string | undefined,
  capabilities?: Partial<EngineCapabilities>,
): PromptSlotProfile | null {
  if (capabilities?.promptSlotProfile) return capabilities.promptSlotProfile
  return normalizeKnownEngineId(providerOrEngine)
}

export function matchesPromptEngineBlock(blockEngines: readonly string[], engine: string | null): boolean {
  if (engine === null) return true
  if (blockEngines.includes(engine)) return true
  return blockEngines.includes('other') && LEGACY_OTHER_PROFILES.has(engine)
}

export function resolveNativeCompactMode(
  capabilities: Partial<EngineCapabilities> | undefined,
  engineHint?: string,
): NativeCompactMode {
  if (capabilities?.supportsNativeCompact !== true) return 'none'
  if (capabilities.nativeCompactMode) return capabilities.nativeCompactMode
  if (capabilities.resumeKind === 'codex-thread' || capabilities.resumeKind === 'pi-session') return 'rpc_handoff'
  if (capabilities.resumeKind === 'ccb-session' || capabilities.resumeKind === GROK_RESUME_KIND) {
    return 'slash_compact'
  }
  return getEngineCapabilities(engineHint)?.nativeCompactMode ?? 'none'
}

export function supportsLiteratureSkillSlot(
  providerOrEngine: string | undefined,
  capabilities?: Partial<EngineCapabilities>,
): boolean {
  if (typeof capabilities?.supportsLiteratureSlot === 'boolean') {
    return capabilities.supportsLiteratureSlot
  }
  const cap = getEngineCapabilities(providerOrEngine)
  return cap ? cap.supportsLiteratureSlot !== false : true
}

export function resolveAdvisorConsultKind(
  engineId: string | undefined,
): AdvisorConsultRouteKind | null {
  const cap = getEngineCapabilities(engineId)
  return cap?.supportsAdvisor === true ? (cap.advisorConsultKind ?? null) : null
}

export function isMinimaxPromptProvider(provider: string | undefined): boolean {
  return provider === 'minimax'
}

/**
 * Session 级跨 turn 累计的 engine 中立契约(M0 Codex 评审 nit①)。
 * `_lastCcbCumulativeCost` 之类的底座私有 delta 基线字段**不在**本契约里 ——
 * CCB 兼容子契约(CcbSessionTotals,含该字段)收在 engine/ccbAdapter.ts,
 * 新底座不被迫认识 CCB 私有字段。adapter 可 mutate 此引用(totalCostUSD +=
 * delta / turns += 1),单一权威仍是 AgentSession 对象。
 */
export interface EngineSessionTotals {
  totalCostUSD: number
  turns: number
}

// Queued turns carry their own reasoning override and original delegation mode.
export type PersistentTurn = Readonly<{ effort: 'persistent'; team: boolean }>
export type CollabAgentPolicy = 'team-mode-prefer-delegate' | Readonly<{ effort: 'ultra'; team: boolean }> | PersistentTurn

export function isPersistentTurn(policy?: CollabAgentPolicy): policy is PersistentTurn {
  return typeof policy === 'object' && policy?.effort === 'persistent'
}

export function isUltraTurn(policy?: CollabAgentPolicy): boolean {
  return typeof policy === 'object' && policy.effort === 'ultra'
}

/** Mutable turn-scoped counter shared by adapter-internal and orchestrator
 * retries. The browser/master persist only values, never this object. */
export interface AutomaticRetryState {
  rootClientMessageId: string
  attempt: number
  max: number
  /** In-process same-class transient circuit count; not persisted. */
  consecutiveSameClass?: number
  /** Last counted transient error class; not persisted. */
  lastErrorClass?: string
}

/** 一次 turn 的入参。spec 契约字段之外,M0 为保 CCB 成本 delta 基线逐字节不变,
 *  额外携带 sessionTotals ref / toolUseIdToName(spec 明示允许 totals ref 方案)。 */
export interface TurnParams {
  /** In-process diagnostics only. Capture causes before pool/driver projection. */
  onEngineFailure?: RecordEngineFailure
  /** Frozen user no-write restriction for this advisor turn, including retries. */
  readOnly?: boolean
  /** Explicit per-turn permissionMode override (subject to non-bridged policy; forced-unattended engines surface degradation). */
  permissionMode?: EnginePermissionMode
  /** Explicit per-turn speed tier ('fast' | 'ultrafast' | null). Omission means Standard. */
  serviceTier?: ServiceTier | null
  input: string | Array<{ type: string; [k: string]: unknown }>
  /** PG coordinator-originated turn. Adapters may use this to enforce that
   * no hidden runner-local queue forms behind the platform claim. */
  queueTurn?: boolean
  /** PR2 v1.0.66 — server-owned requestId(engine-reported 计费关联用;CCB noop 透传)。 */
  requestId?: string
  /**
   * Remaining spendable credits (fen) captured at master admission.
   * Engine-reported adapters abort the in-flight process once running
   * platform cost reaches this budget instead of finishing the whole
   * agentic loop and clamping at settle.
   */
  creditBudgetFen?: bigint
  /** Stable logical paid-turn key shared by persistence and proxy billing. */
  turnKey?: string
  /** Trusted delegate billing attribution captured when the AgentSession was
   * created. CCB already consumes this tag at runner spawn; engine-reported
   * adapters carry it on their billing sideband. */
  usageAttribution?: UsageAttributionTag
  /**
   * 模型权威批次 §4 —— 本 turn 的 master 签名 authority + turn lease bundle。
   *
   * 有值 = bridge turn(inbound 帧带 `__oc_model_authority`,gateway 验签后原样带下来);
   * 无值 = 本地路径 turn(cron/synthetic/delegate)→ CCB 侧自取 `x-oc-local-catalog` token。
   *
   * 只有 CCB 路径消费:gateway 先验签/消费短 authority,runner 再经
   * ANTHROPIC_CUSTOM_HEADERS 把长 lease 挂到每个 `/v1/messages`;codex 路径的请求绑定
   * 走 bridge journal / codex-relay,不读本字段(engine 中立 = 允许底座忽略)。
   */
  modelAuthority?: TurnModelAuthority
  /** Trusted per-turn Grok admission; same generation as frozen billing price. */
  grokExecutionDescriptor?: GrokExecutionDescriptor
  traceId?: string
  /** Correlation only. Not a route, authorization or billing input. */
  timingDispatch?: Readonly<{ dispatchId: string; attemptNo: number }>
  engineAttempt?: number
  /** V3 v7 — canonical assistant/thinking row id(见 sessionManager.runOneTurnWithRetry)。 */
  assistantMessageId?: string
  thinkingMessageId?: string
  /** V3 v7.1 — canonical tool row id factory。 */
  toolMessageIdFactory?: (blockId: string) => string
  /** One turn-wide sequence shared by engine projections and delegation cards. */
  nextDurableEventOrdinal?: () => number
  /** OpenClaude team-mode hint for Codex native collaboration tool calls. */
  collabAgentPolicy?: CollabAgentPolicy
  /** Per-turn Antigravity swarm compaction metadata so CLI internal compaction / reset upgrades resumed reminders idempotently (OCV5-882). */
  antigravitySwarmCompaction?: AntigravitySwarmCompactionContext
  /** Advisor-mode parent turn: mint an immutable per-turn consult token. */
  consultTurn?: {
    configVersion: string
    turnIndex: number
  }
  automaticRetryState?: AutomaticRetryState
  /** turn 事件流(内容事件 + tool_use/result_detected)。同步、按底座输出顺序回调。 */
  onEvent: (e: EngineEvent) => void
  /** Runtime output that legitimately arrives after the engine's terminal
   * result. The orchestrator must durably continue the finalized turn before
   * surfacing the projected live block. */
  onPostTerminalRuntimeEvent?: (
    event: DurableRuntimeEvent,
    block: OutboundContentBlock,
  ) => void
  /**
   * Session 级跨 turn 累计(engine 中立;见 EngineSessionTotals)。CCB 路径
   * parser 直接 mutate 此引用(totalCostUSD += delta / turns += 1,另经
   * CcbSessionTotals 兼容子契约维护 _lastCcbCumulativeCost 基线),与迁移前
   * sessionManager 传 `sessionTotals: session` 完全一致 —— 单一权威仍是
   * AgentSession 对象,auth/phantom 回滚由 sessionManager 就地恢复。
   */
  sessionTotals: EngineSessionTotals
  /** 跨 turn 的 tool_use id → name 映射(session 拥有,submit 每 turn clear)。 */
  toolUseIdToName: Map<string, string>
}

/**
 * 一次 turn 的运行句柄。turn-scoped(等价旧 _runOneTurn 里的 parser 闭包),
 * 避免 stale detach / 交叠 turn 场景下跨 turn 误读误清(旧代码
 * `session._currentParser === parser` identity guard 的对位物,guard 收在 adapter 内)。
 */
export interface EngineTurnRun {
  /** 底层 submit(stdin 写入/请求发出)的结果。失败(spawn 失败、crash-loop
   *  backoff)时 reject —— 对位旧 `runner.submit(...).catch(...)`。 */
  submitted: Promise<void>
  /** turn 汇总。正常终态(底座 result 行)resolve TurnSummary;异常终态
   *  (error/exit/timeout 路径经 end() 强制收尾)resolve null(= 旧 onFinish(null))。
   *  永不 reject。 */
  summary: Promise<TurnSummary | null>
  /** 强制结束本 turn(幂等)。等价旧 detach() 里的 parser.finish():触发 summary
   *  以当前累积态 resolve(有 result 行则带汇总,否则 null)。只作用于本 turn。 */
  end(): void
  /** crash/interrupt 部分持久化数据源(本 turn 的实时快照,数组为拷贝)。 */
  getPartialSnapshot(): PartialSnapshot
  /** phantom 三态信号(turn 异常终态、summary=null 时仍可读 —— 旧代码在
   *  onFinish(null) 里同样消费 telemetry signals)。 */
  getPhantomSignals(): PhantomSignals
  /** 本 turn 是否已终态(= 旧 parser.finalized)。 */
  readonly finalized: boolean
  /** 本 turn 未完成的 tool call 数(= 旧 parser.pendingToolCalls)。 */
  readonly pendingToolCalls: number
}

/**
 * EngineAdapter — 每个 AgentSession 一个实例(getOrCreate 经 registry factory 构造)。
 *
 * "runtime passthrough" 段是 sessionManager/server 既有引用面的直通口
 * (effort/model/toolsets/executionTarget/lastActivityAt/repoBinding),
 * M0 保持与 SubprocessRunner 同名同语义,后续底座各自实现或声明不支持。
 */
export interface EngineAdapter extends EventEmitter, EngineRouteSetters {
  readonly supportsScopedMemoryHints?: boolean
  /** Optional submit-lock scope. Only current user text, never serialized history. */
  bindTurnRecall?(query: string, allowed: boolean, readIndex: () => Promise<string | null>, delivery?: import('./memoryPromptPolicy.js').HintDelivery):
    Promise<(() => void) | undefined> | undefined
  readonly executionBackend?: RemoteExecutionBackend
  readonly engineId: string // 'ccb' | 'codex' | 'grok' | 'cursor' | 'zcode' | 'antigravity' | 'pi'
  readonly capabilities: EngineCapabilities
  readonly permissionModeDegradation?: PermissionModeDegradationNotice

  // ── lifecycle ──
  start(): Promise<void>
  /** Optional session-open preheat: warm the engine process (spawn/initialize)
   * WITHOUT submitting a turn — zero upstream LLM calls, zero billing. Engines
   * with a persistent cross-turn process implement it (CCB spawns the long-lived
   * subprocess, codex boots the app-server, antigravity warms persistent CLI,
   * pi boots `oc-pi --mode rpc` + MCP handshake); one-shot CLIs
   * (grok/cursor/zcode) omit it and are skipped by the caller. */
  preheat?(opts?: {
    reason?: string
    model?: string
    effort?: string
  }): Promise<void> | Promise<string | undefined>
  submitTurn(params: TurnParams): EngineTurnRun
  /** Only the explicit browser Stop may use reason='user'; automatic timeout,
   * quota and recovery interrupts default to system. */
  interrupt(reason?: 'user' | 'system'): boolean
  /** Process is exiting (SIGTERM/SIGINT): no live turn of this generation can
   * continue. Synchronous and fire-and-forget; called before any other
   * shutdown stage so remote side effects start inside the stop grace. */
  beginPlannedShutdown?(): void
  shutdown(): Promise<void>
  /**
   * Local-only cleanup when the host has already superseded this remote lane's
   * generation with a strictly newer sticky generation for the same `operationId`
   * (e.g. after blue-green cutover or idle lane re-acquisition). Must NOT call
   * `/stop` on the shared `relay.sock` now owned by the newer generation.
   */
  detachSupersededGeneration?(nextBackend: RemoteExecutionBackend): Promise<void>
  /**
   * Local-only cleanup when the container replaces this session/adapter for a
   * non-backend change (e.g. `projectId`, `workspaceCwd`, or agent identity)
   * while the replacement adapter reuses the exact same live host `relay.sock`
   * binding (`operationId` + `generation`). Must NOT call `/stop` on the shared
   * socket or the host will unlink `relay.sock` before the replacement admits.
   */
  detachForSameBackendReplacement?(nextBackend: RemoteExecutionBackend): Promise<void>
  /** Resolves only after the current process generation's stdout has closed.
   * `shutdown()` itself is deliberately bounded for process supervision, so
   * terminal persistence must additionally await this barrier before freezing
   * a paid turn's immutable tape. */
  waitForOutputDrain(): Promise<void>
  /** Optional native compact/export path. Engines without a stable export
   * surface must omit it; callers fail closed instead of inventing a summary. */
  compactForHandoff?(): Promise<NativeModelHandoffArtifact>
  /** Positive evidence from a live local thread; never an estimate from cumulative usage. */
  hasNativeFollowupRoom?(inputTokens: number, windowTokens: number, inputBytes: number): boolean
  /** Some CLIs are compacted through their ordinary slash-command turn and
   * only expose the cleaned artifact through durable session files. */
  readCompactionHandoffSince?(compactStartedAt: number): Promise<NativeModelHandoffArtifact>

  // ── resume ──
  /** 底座原生可续传 id(CCB session_id / codex thread_id);未知为 null。 */
  readonly nativeSessionId: string | null
  /** True only when this adapter already holds resumable/completed native conversation turns. */
  readonly hasNativeConversationHistory?: boolean
  /** Optional transport-level discriminator for engines that multiplex more
   * than one incompatible native transcript format behind the same engine id.
   * SessionManager uses it before deciding that a mapped id suppresses
   * bounded history reconstruction. */
  isResumeIdCompatible?(sessionId: string): boolean
  clearSessionId(): void
  /** Optional: point the NEXT spawn at a different native id without
   * restarting now. SessionManager uses it when the head resume id turned out
   * stale at runtime and a prior id from the durable-artifact ladder is still
   * resumable. Engines that omit it are cleared instead (fresh session). */
  setResumeSessionId?(sessionId: string): void

  // ── setters(与原 SubprocessRunner 对齐;均为 opts mutator,重启后生效)──
  /** True when applying this model would change an incompatible transport and
   * therefore requires SessionManager to replace the adapter, not merely
   * restart its current subprocess. */
  requiresReopenForModel?(model: string | undefined): boolean
  /** Engine-owned recognition of an exact native cancellation result. The
   * gateway still requires a matching browser USER_CANCELLED request before
   * it may override a terminal summary. */
  isUserCancellationResult?(summary: TurnSummary): boolean
  setModel(model: string | undefined): void
  readonly model: string | undefined
  setEffortLevel(level: string | undefined): void
  readonly effortLevel: string | undefined
  setTraceId(traceId: string | undefined): void
  /** Synchronize the platform-authoritative session goal. Called only at a
   * SessionManager lock boundary, never as a turn interruption mechanism. */
  setGoalState(goal: GoalStateSnapshot | null): Promise<void>
  updateConfig(config: OpenClaudeConfig): void
  setToolsets(toolsets: string[] | undefined): void
  readonly toolsets: string[] | undefined
  setExecutionTarget(target: ExecutionTarget): void | Promise<void>
  readonly executionTarget: ExecutionTarget

  // ── permission ──
  /** Accept only a pending request owned by the active turn. On successful
   * delivery, renew lastActivityAt and emit activity before returning so
   * neither idle timer counts time spent waiting for the human. Unknown,
   * consumed or failed responses must not extend either idle deadline. */
  sendPermissionResponse(requestId: string, response: unknown): boolean

  // ── runtime state ──
  /** 当前 turn 的部分快照(无活跃 turn 时为空快照)。crash-flush 优先用
   *  EngineTurnRun.getPartialSnapshot()(turn-scoped,防交叠 turn 误读)。 */
  getPartialSnapshot(): PartialSnapshot
  /** 当前活跃 turn 的未完成 tool call 数(idle watchdog 阈值选择用;turn 间为 0)。 */
  readonly pendingToolCalls: number
  /** True only while the active engine turn is blocked on an explicit human
   * answer. The idle watchdog must not reinterpret that wait as a dead model;
   * the logical-turn hard limit remains authoritative. */
  readonly waitingForUserInput?: boolean
  readonly isRunning: boolean
  /** True when the adapter retains a warm cross-turn process or remote lane even while
   * `isRunning` is false between turns, so cold-start `engine_starting` is not re-emitted. */
  readonly hasWarmProcess?: boolean
  /** 底座最近输出活动时间戳(liveness watchdog 读;submit 开始时会重置写入)。 */
  lastActivityAt: number
  /** Optional engine-owned idle clock for bounded work already in progress.
   * Synthetic process heartbeats must not extend that work's deadline.
   * Absent means the existing lastActivityAt policy remains authoritative. */
  readonly idleWatchdogActivityAt?: number
  /** Bounded native clock sleep, cleared on resume, cancellation or completion. */
  readonly restingUntil?: number
  /** Absolute expiry of an engine-confirmed, currently executing tool. Never
   * derived from a proposal, pending count, display text or transport ping. */
  readonly toolWaitUntil?: number
  /** Phase 5:当前活跃进程 spawn 时绑定的 ready repo snapshot(recycle 决策用)。 */
  getBoundRepoBinding(): { selectionVersion: number; workspaceDir: string } | null
  /**
   * R3 档 A InlinePush. CCB writes a stdin `type:user` line; Codex writes a
   * JSON-RPC `delegate/terminal` notification. Optional: Cursor/Grok/zcode
   * omit it and EngineNotifier degrades to ResumeInject.
   * Fail closed (do not kill the parent process) so the notifier can fall
   * back to lane B with the same notifyId.
   */
  writeDelegateTerminal?(
    event: JobTerminal,
    body: string,
  ): Promise<{ ok: boolean; processAlive: boolean; unknown?: boolean }>
}
