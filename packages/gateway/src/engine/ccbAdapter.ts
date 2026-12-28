import { isCc5ExecutionBackend, type Cc5ExecutionBackend, type PromptPrivacyPolicy } from '@openclaude/protocol'
/**
 * CcbAdapter — CCB(claude-code-best)底座的 EngineAdapter 实现。
 *
 * 组合 SubprocessRunner(spawn/stdin/stdout 归它,argv/env/wire 帧零改动)+
 * per-turn CcbMessageParser(解析语义零改动)。从 sessionManager._runOneTurn
 * 下沉进本 adapter 的 CCB 私有逻辑:
 *   - parser 构造与生命周期(per-turn 实例;turn 结束后保留路由给 bg-bash
 *     bash_output_tail,直到下一次 submitTurn 替换 —— 旧 _currentMessageListener 语义)
 *   - TelemetryChannel 每 turn 实例(→ TurnSummary.phantomSignals / diagnostics)
 *   - auth 错误分类(AUTH_KEYWORDS_RE / AUTH_ERROR_PREFIX_RE → errorKind:'auth')
 *   - staleResumeId 透传
 *   - interrupt / sendPermissionResponse 的 stdin control_request 协议(在 runner 内,保持)
 *
 * engine 中立编排(idle timer / phantom 判定 / 回滚 / cron 桥接 / waive / 持久化)
 * 留在 sessionManager,经 EngineEvent / TurnSummary / PartialSnapshot 消费。
 *
 * 硬约束:CCB stream-json SdkMessage 形状不跨出本模块。
 */
import { isBoxApiModel } from '@openclaude/protocol'
import { EventEmitter } from 'node:events'
import type { GoalStateSnapshot, JobTerminal, ServiceTier } from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { IntelligentUiApplied } from '../promptSlots.js'
import type { CcbMessageParser } from '../ccbMessageParser.js'
import { isSyntheticTaskNotificationEmptyResult, type TurnResult } from '../ccbParserTypes.js'
import { openTurnStream } from './turnStreamOwner.js'
import { isCcbSlashCommandPrompt } from '../ccbNativeCompaction.js'
import { CREDIT_EXHAUSTED_DETAIL, CreditBudgetGuard } from '../creditExhaustion.js'
import type { ExecutionTarget } from '../remoteTarget.js'
import {
  SubprocessRunner,
  resolveCcbHarness,
  type PermissionResponse,
  type SdkMessage,
  type TurnModelAuthority,
} from '../subprocessRunner.js'
import { TelemetryChannel, type OcTelemetryEvent } from './telemetryChannel.js'
import type {
  EngineAdapter,
  EngineCapabilities,
  EngineSessionTotals,
  EngineTurnRun,
  TurnParams,
} from './engineAdapter.js'
import type {
  DurableRuntimeEvent,
  EngineEvent,
  PartialSnapshot,
  PhantomSignals,
  SessionStreamEvent,
  TurnSummary,
} from './engineEvents.js'
import { type EngineCreateOpts, registerEngine } from './registry.js'
import { notifyClaimFenceOf } from '../engineNotifier.js'
import { createLogger } from '../logger.js'
import { RenewTurnLeaseError } from '../contracts/turnLeaseRenewal.js'
import { notifyBoxUserStop } from './boxUserStopClient.js'
import {
  FENCED_TURN_LEASE_CODES,
  FENCED_TURN_SHUTDOWN_GRACE_MS,
  refreshCcbTurnLease,
  startCcbTurnLeaseRenewal,
} from './ccbLeaseRenewal.js'

export { FENCED_TURN_LEASE_CODES, FENCED_TURN_SHUTDOWN_GRACE_MS }

const log = createLogger({ module: 'ccbAdapter' })

// Auth error keywords — only matched when result.isError is true, so safe to be broad.
// Covers CCB's auth-related error strings from src/services/api/errors.ts:
//   INVALID_API_KEY_ERROR_MESSAGE           = 'Not logged in · Please run /login'
//   INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL  = 'Invalid API key · Fix external API key'
//   TOKEN_REVOKED_ERROR_MESSAGE             = 'OAuth token revoked · Please run /login'
//   OAUTH_ORG_NOT_ALLOWED_ERROR_MESSAGE     = 'Your account does not have access to Claude Code. Please run /login.'
//   Generic 401/403 handler                 = 'Please run /login · API Error: ...' / 'Failed to authenticate. ...'
//   ORG_DISABLED_ERROR_MESSAGE_ENV_KEY(_WITH_OAUTH) = 'Your ANTHROPIC_API_KEY belongs to a disabled organization · ...'
// The `run /login` substring is the common signal across all CCB login-required
// paths; the rest catch status-code / revoke / org-disabled phrasings that
// don't necessarily include a /login prompt.
const AUTH_KEYWORDS_RE =
  /authenticat|credentials|\b401\b|unauthorized|run \/login|token (?:has been )?revoked|invalid api key|organization has been disabled/i
// CCB's exact error prefix when API auth fails — safe to match even without isError flag.
const AUTH_ERROR_PREFIX_RE = /^Failed to authenticate\b/
const MODEL_AUTHORITY_INVALID_RE = /\bMODEL_AUTHORITY_INVALID\b/

function containsModelAuthorityInvalid(value: unknown): boolean {
  if (typeof value === 'string') return MODEL_AUTHORITY_INVALID_RE.test(value)
  try {
    return MODEL_AUTHORITY_INVALID_RE.test(JSON.stringify(value))
  } catch {
    return false
  }
}

function redactModelAuthorityRuntimeEvents(
  events: readonly DurableRuntimeEvent[],
): DurableRuntimeEvent[] {
  return events.map((event) =>
    containsModelAuthorityInvalid(event.payload)
      ? {
          ordinal: event.ordinal,
          observedAt: event.observedAt,
          source: event.source,
          payload: {
            type: 'platform_error',
            code: 'MODEL_AUTHORITY_EXPIRED',
          },
        }
      : structuredClone(event),
  )
}

/**
 * CCB 协作式 abort 的 result 帧指纹。CCB 没有 stopReason='interrupted',而是
 * 从 QueryEngine 发一条 error_during_execution,errors[0] 是 isResultSuccessful
 * 的诊断行。用户点 Stop 时有两种形态,都是同一个用户动作:
 *   - 流式阶段(query.ts aborted_streaming):最后一条是 user 提示或空,
 *     stop_reason=null;
 *   - 工具执行阶段(query.ts aborted_tools):CCB 先 yield
 *     "[Request interrupted by user for tool use]" 这条 user 文本消息,
 *     最近一次 API 的 stop_reason 仍是 tool_use。
 * errors[] 里若还有别的条目(如 "Error: upstream request failed"),说明不是
 * 干净的 abort,不得当成取消。仅 "Error: Request was aborted." 允许尾随。
 * 本函数只看 result 形状;调用方仍必须要求浏览器确实发过 USER_CANCELLED。
 */
const CCB_EDE_CANCEL_DIAGNOSTIC_RE =
  /^\[ede_diagnostic\] result_type=(?:user|undefined) last_content_type=n\/a stop_reason=(?:null|tool_use)$/

/** OCV5-315 (#72191544): egress answers a deterministic Box continuation
 * reject (409 BOX_*, "continuation rejected") before any Box call. Claude
 * Code ends the turn on it, but the Box CLI that handed off the tool calls is
 * still parked waiting for their results, holding the account slot. Its idle
 * proof then stays pending, so the session's idle candidate blocks every next
 * message with IDLE_HISTORY_PENDING ("消息未开始处理"). At first only this
 * exact reject qualified (OCV5-488 widened it, below); transient Box errors
 * keep their own recovery.
 * OCV5-486 (commercial uid 4, 10-17 #49fab402): a catalog change bumps the
 * global model security epoch, and egress' authority gate answers the next
 * continuation 409 MODEL_CONFIG_CHANGED_RETRY_TURN before any Box call. Same
 * parked CLI, same pinned session; the gate's exact reject stops it too. */
/* OCV5-488 (user-approved deviation, 10-17): adding one more exact code per
 * incident left the next code to pin a session. Any refusal egress answers
 * before the request reaches Box qualifies: a 4xx in egress' own error shape.
 * Not: 408 and 429 (retried, may still reach Box), BOX_REPLAY_PENDING (the
 * earlier call is still resolving), and every 5xx or timeout, where the run
 * may still finish and the cleanup worker's success recovery delivers its
 * answer; stopping it would throw that answer away. */
const BOX_CONTINUATION_REFUSED =
  /^API Error: (4[0-9]{2}) \{"error":\{"code":"([A-Z][A-Z0-9_]{0,63})","message":"[^"\\]{0,200}"\}/

export function isBoxContinuationRejectedDetail(errorDetail: string | undefined): boolean {
  if (!errorDetail || !errorDetail.includes('API Error: 4')) return false
  let parsed: unknown
  try { parsed = JSON.parse(errorDetail) } catch { return false }
  const result = (parsed as { result?: unknown } | null)?.result
  const refused = typeof result === 'string' ? BOX_CONTINUATION_REFUSED.exec(result) : null
  if (!refused) return false
  const status = Number(refused[1])
  return status !== 408 && status !== 429 && refused[2] !== 'BOX_REPLAY_PENDING'
}

export function isCcbUserCancellationDiagnostic(
  errorDetail: string | undefined,
  stopReason: string | null | undefined,
): boolean {
  if (!errorDetail || !errorDetail.includes('"subtype":"error_during_execution"')) return false
  let parsed: unknown
  try { parsed = JSON.parse(errorDetail) } catch { return false }
  const errors = (parsed as { errors?: unknown } | null)?.errors
  if (!Array.isArray(errors) || errors.length === 0) return false
  const first = errors[0]
  if (typeof first !== 'string') return false
  if (first.startsWith('Error: Request was aborted.')) {
    // Legacy shape without a diagnostic line only ever came from the
    // streaming-phase AbortController path, whose result frame carries
    // stop_reason=null. An authoritative terminal such as stop_reason=refusal
    // that merely lists an abort error is CCB's own verdict, not the user's
    // Stop, and must keep painting ENGINE_ERROR.
    if ((stopReason ?? null) !== null) return false
    return errors.every((e) => typeof e === 'string' && e.startsWith('Error: Request was aborted.'))
  }
  const m = CCB_EDE_CANCEL_DIAGNOSTIC_RE.exec(first)
  if (!m) return false
  const diagStopReason = first.endsWith('stop_reason=tool_use') ? 'tool_use' : null
  // stopReason on the TurnResult mirrors the result frame's stop_reason.
  if ((stopReason ?? null) !== diagStopReason) return false
  return errors.slice(1).every(
    (e) => typeof e === 'string' && e.startsWith('Error: Request was aborted.'),
  )
}

/** CCB 错误字符串分类(底座私有知识,从 sessionManager 下沉)。
 *  与迁移前 sessionManager.onFinish 的 isAuthError 判定逐条件一致。 */
export function classifyCcbErrorKind(result: {
  isError: boolean
  assistantText: string
  errorDetail?: string
}): 'auth' | 'model_authority' | 'other' | undefined {
  // 只有 CCB 自己报错(is_error)时,MODEL_AUTHORITY_INVALID 才是 egress 拒了本 turn 的
  // 上游请求。正常完成的 turn 里模型正文提到这串字(复述子 agent 的 403、讨论代码)
  // 不是平台凭证失效;此前无条件扫正文会把成功轮改写成 crashed + 自动免单
  // (2026-09-02/03 selfhost 6 轮 cursor-fable 零计费,见 turn_waivers 48-58)。
  if (
    result.isError &&
    (
      containsModelAuthorityInvalid(result.errorDetail) ||
      containsModelAuthorityInvalid(result.assistantText)
    )
  ) {
    return 'model_authority'
  }
  const isAuth =
    (result.isError && AUTH_KEYWORDS_RE.test(result.assistantText)) ||
    AUTH_ERROR_PREFIX_RE.test(result.assistantText)
  if (isAuth) return 'auth'
  return result.isError ? 'other' : undefined
}

/**
 * CCB 兼容子契约(M0 Codex 评审 nit①):在 engine 中立的 EngineSessionTotals 之上
 * 追加 CCB 私有的成本 delta 基线字段。`_lastCcbCumulativeCost` 是"CCB 进程累计
 * cost 的上一次取值"(per-turn delta = cumulative − baseline),属底座私有知识,
 * 不进 TurnParams 公开契约 —— CodexAdapter 等新底座不被迫实现它。
 */
export interface CcbSessionTotals extends EngineSessionTotals {
  _lastCcbCumulativeCost: number
}

/**
 * 把 engine 中立 totals 收窄为 CCB 兼容形态(CcbMessageParser 需要 delta 基线
 * 字段)。AgentSession 恒带该字段(初始化于 getOrCreate);裸 EngineSessionTotals
 * (理论上的新 caller / 测试 stub)就地补 0 —— 与 fresh session 的种子值一致,
 * parser 的 `cumulative < baseline` 回退逻辑保证首个 result 语义正确。
 * 就地 mutate(非拷贝):单一权威必须仍是传入的引用本身。
 */
export function asCcbSessionTotals(totals: EngineSessionTotals): CcbSessionTotals {
  const t = totals as EngineSessionTotals & { _lastCcbCumulativeCost?: number }
  if (typeof t._lastCcbCumulativeCost !== 'number') t._lastCcbCumulativeCost = 0
  return t as CcbSessionTotals
}

/** per-turn 上下文(旧 _runOneTurn 里 parser + telemetry 闭包的对位物)。 */
interface CcbTurnContext {
  parser: CcbMessageParser
  telemetry: TelemetryChannel
  turnKey?: string
  boxStopNotified: boolean
  /**
   * F3 — 本 turn **明确拥有**的 Bash tool_use_id 集(只收 name==='Bash' 的工具)。
   * 用于 bash_output_tail 路由的 fail-closed 判定:全局 origin map 若把某 id 逐出,
   * 只有当"当前 _routeTurn 明确拥有它"才允许回落 _routeTurn,否则丢弃(绝不把归属
   * 不明的 tail 灌进当前 turn)。per-turn 不设上限(受本 turn 工具数天然约束)。
   */
  ownedBashToolUseIds: Set<string>
  /**
   * P1-6 — 本 turn 未决的 can_use_tool permission_request(request_id 集)。
   * CCB 在 stdio 等待 control_response 期间零输出,idle watchdog 若不感知会把
   * "等用户审批"误判成模型死亡强杀 turn。waitingForUserInput getter 据此为 true;
   * sendPermissionResponse 成功即出集,turn 终态(onFinish)整体清空。
   */
  pendingPermissionRequestIds: Set<string>
  stopLeaseRenewal?: () => void
  stopFencedShutdown?: () => void
  /** OCV5-92: master-admitted spendable budget → hard-stop mid-turn. */
  creditGuard: CreditBudgetGuard
  creditErrorEmitted: boolean
  /** Per-turn read-only anti-loop tool-call guardrail (defense-in-depth alongside CLI --max-turns). */
  maxTurnsLimit?: number
  maxToolCalls?: number
  toolUseCount: number
  maxToolCallsError?: string
  maxToolCallsErrorEmitted: boolean
}

function toPhantomSignals(telemetry: TelemetryChannel): PhantomSignals {
  const signals = telemetry.getTurnSignals()
  return { apiState: signals.apiState, skipReason: signals.skipReason }
}

function buildTurnSummary(
  result: TurnResult,
  telemetry: TelemetryChannel,
  nativeCompactionSummary?: string,
  creditExhausted = false,
  nativeIdleReceipt?: { opId: string; digest: string },
  maxToolCallsError?: string,
): TurnSummary {
  if (creditExhausted) {
    // Our own interrupt lands as CCB's cooperative-abort diagnostic (an
    // error_during_execution result). Relabel it as credit exhaustion so the
    // browser gets the top-up card and sessionManager does not treat it as a
    // user Stop. CCB egress is per-request settled by the proxy, so the
    // already-consumed requests are charged regardless of this label.
    return {
      usage: {
        cost: result.cost,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        cacheReadTokens: result.cacheReadTokens,
        cacheCreationTokens: result.cacheCreationTokens,
        totalTokens: result.totalTokens,
      },
      assistantText: result.assistantText,
      thinkingText: result.thinkingText,
      assistantSegments: result.assistantSegments,
      thinkingSegments: result.thinkingSegments,
      tools: result.tools,
      runtimeEvents: result.runtimeEvents,
      stopReason: 'error',
      numTurns: result.numTurns,
      isError: true,
      ...(nativeCompactionSummary ? { nativeCompactionSummary } : {}),
      ...(nativeIdleReceipt ? { nativeIdleReceipt } : {}),
      errorKind: 'other',
      errorClass: 'insufficient_credits',
      errorDetail: CREDIT_EXHAUSTED_DETAIL,
      staleResumeId: false,
      phantomSignals: toPhantomSignals(telemetry),
    }
  }
  if (maxToolCallsError) {
    return {
      usage: {
        cost: result.cost,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        cacheReadTokens: result.cacheReadTokens,
        cacheCreationTokens: result.cacheCreationTokens,
        totalTokens: result.totalTokens,
      },
      assistantText: result.assistantText,
      thinkingText: result.thinkingText,
      assistantSegments: result.assistantSegments,
      thinkingSegments: result.thinkingSegments,
      tools: result.tools,
      runtimeEvents: result.runtimeEvents,
      stopReason: 'error',
      numTurns: result.numTurns,
      isError: true,
      ...(nativeCompactionSummary ? { nativeCompactionSummary } : {}),
      ...(nativeIdleReceipt ? { nativeIdleReceipt } : {}),
      errorKind: 'other',
      errorDetail: maxToolCallsError,
      staleResumeId: false,
      phantomSignals: toPhantomSignals(telemetry),
    }
  }
  const errorKind = classifyCcbErrorKind(result)
  const apiResp = telemetry.getTurnApiResponse()
  const lastTool = telemetry.getLastToolPreUse()
  return {
    usage: {
      cost: result.cost,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      cacheReadTokens: result.cacheReadTokens,
      cacheCreationTokens: result.cacheCreationTokens,
      totalTokens: result.totalTokens,
    },
    assistantText: result.assistantText,
    thinkingText: result.thinkingText,
    assistantSegments: result.assistantSegments,
    thinkingSegments: result.thinkingSegments,
    tools: result.tools,
    runtimeEvents: errorKind === 'model_authority'
      ? redactModelAuthorityRuntimeEvents(result.runtimeEvents)
      : result.runtimeEvents,
    stopReason: result.stopReason,
    ...(result.terminalReason !== undefined ? { terminalReason: result.terminalReason } : {}),
    numTurns: result.numTurns,
    isError: result.isError,
    ...(result.retryHint ? { retryHint: result.retryHint } : {}),
    ...(nativeCompactionSummary ? { nativeCompactionSummary } : {}),
    ...(nativeIdleReceipt ? { nativeIdleReceipt } : {}),
    ...(errorKind ? { errorKind } : {}),
    // 审计 R3:与 codexAdapter 对称,把 TurnResult.errorClass 复制到 TurnSummary。
    // CCB result 帧不产 errorClass(恒 undefined,不落),此处仅保证映射对称、不丢字段。
    ...(result.errorClass !== undefined ? { errorClass: result.errorClass } : {}),
    ...(errorKind === 'model_authority'
      ? { errorDetail: 'MODEL_AUTHORITY_EXPIRED' }
      : result.errorDetail !== undefined
        ? { errorDetail: result.errorDetail }
        : {}),
    staleResumeId: result.staleResumeId,
    phantomSignals: toPhantomSignals(telemetry),
    // apiState='called' 且零输出时 sessionManager 的 warn 日志字段(与旧代码
    // 直读 TelemetryChannel 的取值逐项一致)。
    diagnostics: {
      hadApiResponse: !!apiResp,
      apiRespStopReason: apiResp?.data.stopReason,
      lastToolPreUse: lastTool?.data.toolName,
      toolErrorCount: telemetry.getToolErrors().length,
    },
  }
}

function snapshotOf(parser: CcbMessageParser): PartialSnapshot {
  return {
    assistantText: parser.assistantBuf,
    thinkingText: parser.thinkingBuf,
    completedTools: parser.snapshotToolsForPersistence(),
    assistantSegments: parser.assistantSegments.map((s) => ({ ...s })),
    thinkingSegments: parser.thinkingSegments.map((s) => ({ ...s })),
    runtimeEvents: redactModelAuthorityRuntimeEvents(parser.runtimeEvents),
  }
}

const EMPTY_SNAPSHOT: PartialSnapshot = {
  assistantText: '',
  thinkingText: '',
  completedTools: [],
  assistantSegments: [],
  thinkingSegments: [],
  runtimeEvents: [],
}

/** runner 事件直通转发清单(getOrCreate / _runOneTurn 消费面)。 */
const FORWARDED_RUNNER_EVENTS = [
  'session_id',
  'spawn',
  'exit',
  'error',
  'parse_error',
  'overflow',
  'stderr',
] as const

export class CcbAdapter extends EventEmitter implements EngineAdapter {
  readonly engineId: string = 'ccb'
  readonly executionBackend?: Cc5ExecutionBackend
  readonly capabilities: EngineCapabilities = {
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
  }

  private readonly runner: SubprocessRunner
  private harness: 'ccb' | 'official-cc'
  private readonly authorityEngine: 'ccb' | 'cursor'

  /**
   * stdout 路由目标 = 最近一次 submitTurn 的 turn 上下文。turn 结束后**保留**
   * (CCB bg bash 的 bash_output_tail 在 turn 终态后仍持续 emit,finalized parser
   * 只放行 tail → block 事件继续流向旧 turn 的 onEvent → deliver),直到下一次
   * submitTurn 替换 —— 与旧 session._currentMessageListener 的跨 turn 保留语义一致,
   * 旧闭包链在替换时可被 GC。
   */
  private _routeTurn: CcbTurnContext | null = null
  /**
   * watchdog / telemetry 作用域 = 尚未终态的当前 turn。turn 终态(onFinish)时
   * identity-guard 清空(旧 `session._currentParser === parser` guard 的对位物):
   * pendingToolCalls 归 0、telemetry 停止 ingest。
   */
  private _activeTurn: CcbTurnContext | null = null
  private _boxStopPending: Promise<void> | null = null
  /** InlinePush eligibility is revoked at interrupt / terminal persistence. */
  private _interrupting = false
  /** True only after resuming a prior CCB session or submitting >=1 non-slash user turn. */
  private _hasNativeHistory = false
  /** Optional per-turn agentic loop ceiling propagated to CCB CLI `--max-turns` + tool-call backstop. */
  private _maxTurns: number | undefined
  /**
   * A0/F3 owner attribution:Bash tool_use_id → 发起它的 turn 上下文。CCB bg bash 的
   * bash_output_tail 在后续 turn 期间仍持续 emit,若一律按 _routeTurn(最近一次
   * submitTurn)路由,turn1 的 bg bash tail 会被错误灌进 turn2 的活跃 parser
   * (记进 turn2 的 runtimeEvents/tape)。靠本 map 把 tail 路由回**发起 turn**的
   * (已 finalized)parser → onPostFinalRuntimeEvent → 正确 ownerTurnKey。
   * F3:只登记 name==='Bash' 的 tool_use_id(仅它产 bash_output_tail);命中即刷新
   * LRU 位置;超上限逐出最旧;shutdown(await runner 停产后)清空。
   */
  private readonly _toolOriginByUseId = new Map<string, CcbTurnContext>()
  private static readonly TOOL_ORIGIN_MAX = 256
  /** F3:归属不明 tail 丢弃告警的限频闸(每 30s 最多 warn 一次,防洪泛 warn)。 */
  private _lastDroppedTailWarnAt = 0

  /** @param runnerOverride 测试注入结构等价 fake(生产恒为内部构造的 SubprocessRunner)。 */
  constructor(opts: EngineCreateOpts, runnerOverride?: SubprocessRunner) {
    super()
    if (Boolean(opts.executionBackend) !== Boolean(opts.cc5BridgePort)) throw new Error('CC5_BACKEND_TRANSPORT_REQUIRED')
    if (opts.executionBackend && !isCc5ExecutionBackend(opts.executionBackend)) throw new Error('CC5_BACKEND_SCOPE_INVALID')
    this.executionBackend = opts.executionBackend ? Object.freeze({ ...opts.executionBackend }) : undefined
    // Hermetic one-shots (Auto-Dream, advisor) only run on CCB: the stock CLI
    // refuses them (OFFICIAL_CC_REQUIRES_LOCAL_NON_HERMETIC), so OC_CCB_OFFICIAL_CC
    // must not move them off CCB.
    this.harness = opts.hermeticNoTools ? 'ccb' : resolveCcbHarness(opts.harness)
    this.authorityEngine = opts.authorityEngine ?? 'ccb'
    this._hasNativeHistory = Boolean(opts.resumeSessionId || runnerOverride?.sessionId)
    this.runner = runnerOverride ?? new SubprocessRunner({ ...opts, harness: this.harness })
    // 常驻 stdout 路由(每 session 恰一个,替代旧 per-turn 'message' 闭包链)。
    // 'activity' 先于 parse emit —— 对位旧 handleMessage 里 timer.refresh() 在
    // parser.parse 之前的顺序,且对 parser 会忽略的消息(system init 等)同样计活。
    this.runner.on('message', (msg: SdkMessage) => {
      this.emit('activity')
      this._routeMessage(msg)
    })
    // telemetry 只喂尚未终态的当前 turn(旧 per-turn 'telemetry' 监听在 detach()
    // 卸载 → turn 间事件丢弃,语义一致)。
    this.runner.on('telemetry', (ev: OcTelemetryEvent) => {
      (this._activeTurn ?? this._routeTurn)?.telemetry.ingest(ev)
    })
    for (const name of FORWARDED_RUNNER_EVENTS) {
      this.runner.on(name, (...args: unknown[]) => {
        this.emit(name, ...args)
      })
    }
  }

  // ── lifecycle ──────────────────────────────────────────────────────────

  get nativeWriterNeverStarted(): boolean {
    return this.runner.neverStarted === true
  }

  start(): Promise<void> {
    return this.runner.start()
  }

  /** Session-open preheat = spawn the long-lived CCB subprocess (bun boot +
   * `--resume` JSONL load) so a cold first turn skips ~20s. The idle process
   * waits on stdin; no user line is written, no upstream LLM call happens.
   * Official Claude Code skips preheat: `--resume` without a master dispatch
   * continues the native session (OCV5-241), and a cold spawn would drop the
   * transcript. The next submitTurn() still `--resume`s under an admitted turn. */
  preheat(): Promise<void> {
    if (this.harness === 'official-cc') return Promise.resolve()
    return this.runner.start()
  }

  submitTurn(params: TurnParams): EngineTurnRun {
    if (params.modelAuthority) {
      const pinned = this.runner.pinBoxNativeHarness(params.modelAuthority.executionDescriptor)
      if (pinned === 'ccb') this.harness = 'ccb'
    }
    const isSlashTurn = isCcbSlashCommandPrompt(params.input)
    const telemetry = new TelemetryChannel()
    let nativeCompactionSummary: string | undefined
    let nativeIdleReceipt: { opId: string; digest: string } | undefined
    let resolveSummary!: (s: TurnSummary | null) => void
    const summary = new Promise<TurnSummary | null>((res) => {
      resolveSummary = res
    })
    const parser = openTurnStream({
      toolUseIdToName: params.toolUseIdToName,
      // parser 只会产出内容事件(codex_billing 变体无生产者),向 EngineEvent 收窄安全。
      onEvent: (e: SessionStreamEvent) => {
        // A platform lease rejection is not a provider-login failure and its
        // raw internal response must not become a red user-facing card. The
        // terminal result below emits one normalized, recoverable outcome.
        if (e.kind === 'error' && containsModelAuthorityInvalid(e.error)) return
        // P1-6:登记未决 permission_request(waitingForUserInput 数据源)。
        if (e.kind === 'permission_request' && e.request.requestId) {
          ctx.pendingPermissionRequestIds.add(e.request.requestId)
        }
        // Budget hard-stop: swallow the raw abort diagnostic and emit exactly
        // one normalized insufficient_credits error ahead of `final`, mirroring
        // grok/cursor so the browser shows the top-up card.
        if (ctx.creditGuard.isExhausted) {
          if (e.kind === 'error') return
          if (e.kind === 'final' && !ctx.creditErrorEmitted) {
            ctx.creditErrorEmitted = true
            params.onEvent({
              kind: 'error',
              error: CREDIT_EXHAUSTED_DETAIL,
              errorClass: 'insufficient_credits',
            })
          }
        }
        if (ctx.maxToolCallsError) {
          if (e.kind === 'error') return
          if (e.kind === 'final' && !ctx.maxToolCallsErrorEmitted) {
            ctx.maxToolCallsErrorEmitted = true
            params.onEvent({
              kind: 'error',
              error: ctx.maxToolCallsError,
            })
          }
        }
        params.onEvent(e as EngineEvent)
        if (e.kind === 'usage') {
          // Parser live usage is the per-turn cumulative (completed calls +
          // current call), so a single snapshot prices the whole turn so far.
          ctx.creditGuard.observe({
            inputTokens: e.usage.inputTokens ?? 0,
            outputTokens: e.usage.outputTokens ?? 0,
            cacheReadTokens: e.usage.cacheReadTokens ?? 0,
            cacheCreationTokens: e.usage.cacheCreationTokens ?? 0,
          })
        }
      },
      assistantMessageId: params.assistantMessageId,
      thinkingMessageId: params.thinkingMessageId,
      toolMessageIdFactory: params.toolMessageIdFactory,
      nextDurableEventOrdinal: params.nextDurableEventOrdinal,
      // 旧 parser 回调升格为一等事件,与内容事件同一条同步顺序流:
      // tool_use_detected 先于 finalized tool_use block,tool_result block 先于
      // tool_result_detected —— 与旧回调触发点逐一对位。
      // 主 agent-only 桥接事件(与登记解耦,见下方 onBashToolObserved)。
      onToolUse: (tool) => {
        params.onEvent({ kind: 'tool_use_detected', tool })
        if (ctx.maxToolCalls !== undefined && !ctx.maxToolCallsError) {
          ctx.toolUseCount += 1
          if (ctx.toolUseCount > ctx.maxToolCalls) {
            ctx.maxToolCallsError = `本轮只读工具调用超过上限（${ctx.maxToolCalls} 次，maxTurns=${ctx.maxTurnsLimit}），已中止以防死循环`
            log.warn('ccb turn aborted: max tool calls exceeded', {
              harness: this.harness,
              maxTurns: ctx.maxTurnsLimit,
              maxToolCalls: ctx.maxToolCalls,
              toolUseCount: ctx.toolUseCount,
              toolName: tool.name,
            })
            if (this._activeTurn === ctx && !ctx.parser.finalized) {
              this.runner.interrupt()
            }
          }
        }
      },
      // F5:所有 Bash tool_use(含子 agent)的归属登记入口 —— 只登记 tool_use_id → 本
      // turn ctx(fail-closed:非 Bash id 绝不进 origin map),供 tail 归位(活跃 turn /
      // post-terminal 皆然)。不触发 host bridge(那是 onToolUse 的职责)。
      onBashToolObserved: (toolUseId) => {
        ctx.ownedBashToolUseIds.add(toolUseId)
        this._registerToolOrigin(toolUseId, ctx)
      },
      onToolResult: (result) => params.onEvent({ kind: 'tool_result_detected', result }),
      // Model-start / thinking side channel (not a content event): lets the
      // gateway end its cold-start phase on message_start even when the
      // thinking text is empty. Scoped to the routed, unfinished turn.
      onModelProgress: (phase) => {
        if (this._routeTurn === ctx && !ctx.parser.finalized) this.emit('model_progress', phase)
      },
      onNativeCompactionSummary: (summaryText) => { nativeCompactionSummary = summaryText },
      onIdleArtifactReceipt: (receipt) => { nativeIdleReceipt = receipt },
      onPostFinalRuntimeEvent: params.onPostTerminalRuntimeEvent,
      onFinish: (result) => {
        // parser.finish() 幂等 → onFinish 恰好一次。identity guard:只有当
        // activeTurn 仍指向本 turn 才清(防 stale end 误清后继 turn)。
        if (this._activeTurn === ctx) this._activeTurn = null
        ctx.stopLeaseRenewal?.(); ctx.stopFencedShutdown?.(); this.runner.revokeTurnBrokerHook?.()
        if (result?.staleResumeId) this._hasNativeHistory = false
        else if (result && !isSlashTurn) this._hasNativeHistory = true
        if (result?.isError && isBoxContinuationRejectedDetail(result.errorDetail)) {
          this._notifyBoxStop(ctx, 'continuation_rejected')
        }
        resolveSummary(
          result
            ? buildTurnSummary(
                result,
                telemetry,
                nativeCompactionSummary,
                ctx.creditGuard.isExhausted,
                nativeIdleReceipt,
                ctx.maxToolCallsError,
              )
            : null,
        )
      },
      // CCB 成本 delta 基线:parser 直接 mutate session 引用,行为逐字节不变
      // (见 TurnParams.sessionTotals / CcbSessionTotals 注释)。
      sessionTotals: asCcbSessionTotals(params.sessionTotals),
      costMode: this.harness === 'official-cc' && this.authorityEngine === 'cursor'
        ? 'external'
        : 'native',
    })
    const maxTurnsLimit = this._maxTurns
    const maxToolCalls = maxTurnsLimit !== undefined ? Math.max(maxTurnsLimit * 4, maxTurnsLimit) : undefined
    const ctx: CcbTurnContext = {
      parser,
      telemetry,
      turnKey: params.turnKey,
      boxStopNotified: false,
      ownedBashToolUseIds: new Set(),
      pendingPermissionRequestIds: new Set(),
      creditGuard: null as unknown as CreditBudgetGuard,
      creditErrorEmitted: false,
      maxTurnsLimit,
      maxToolCalls,
      toolUseCount: 0,
      maxToolCallsErrorEmitted: false,
    }
    ctx.creditGuard = new CreditBudgetGuard({
      budgetFen: params.creditBudgetFen,
      modelId: () => this.model,
      // CCB egress settles at catalog price per request (proxyBilling); no
      // agent_cost_overrides composition on this path.
      composeAgentMultiplier: false,
      isLive: () => this._activeTurn === ctx && !ctx.parser.finalized,
      onExhausted: () => {
        log.warn('ccb turn aborted: credit budget exhausted', {
          harness: this.harness,
          budgetFen: params.creditBudgetFen?.toString(),
        })
        // Same cooperative wire as a user Stop (stdin control_request).
        this.runner.interrupt()
      },
    })
    this._routeTurn = ctx
    this._interrupting = false
    // InlinePush must not treat a not-yet-ingested parent turn as live.
    // _activeTurn is armed only after submit() confirms the user line landed.
    this.runner.setReadOnly?.(params.readOnly === true)
    if (params.consultTurn && params.turnKey) {
      this.runner.setConsultTurn({
        turnKey: params.turnKey,
        turnIndex: params.consultTurn.turnIndex,
        configVersion: params.consultTurn.configVersion,
      })
    } else {
      this.runner.setConsultTurn(undefined)
    }
    const submitted = this.runner
      .submit(params.input, params.requestId, params.modelAuthority, params.turnKey, params.traceId ?? null)
      .then(() => this._activateSubmittedTurn(ctx, params, isSlashTurn))
    void submitted.catch(() => { if (this._activeTurn === ctx) this._activeTurn = null; if (this._routeTurn === ctx) this.runner.revokeTurnBrokerHook?.() })
    return {
      submitted,
      summary,
      end: () => parser.finish(),
      getPartialSnapshot: () => snapshotOf(parser),
      getPhantomSignals: () => toPhantomSignals(telemetry),
      get finalized() { return parser.finalized },
      get pendingToolCalls() { return parser.pendingToolCalls },
    }
  }

  private _activateSubmittedTurn(ctx: CcbTurnContext, params: TurnParams, isSlashTurn: boolean): void {
    if (!isSlashTurn && this._routeTurn === ctx && !this._interrupting) this._hasNativeHistory = true
    if (this._routeTurn === ctx && !ctx.parser.finalized && !this._interrupting) {
      if (this._activeTurn !== ctx) {
        this._activeTurn?.stopLeaseRenewal?.(); this._activeTurn?.stopFencedShutdown?.()
      }
      this._activeTurn = ctx
    }
    if (params.modelAuthority && params.turnKey && this._activeTurn === ctx) {
      ctx.stopLeaseRenewal = this._startLeaseRenewal(ctx, params.turnKey, params.modelAuthority)
    }
  }

  private _startLeaseRenewal(
    ctx: CcbTurnContext,
    turnKey: string,
    authority: TurnModelAuthority,
    refresh = refreshCcbTurnLease,
    fencedShutdownGraceMs = FENCED_TURN_SHUTDOWN_GRACE_MS,
  ): () => void {
    return startCcbTurnLeaseRenewal({
      ctx,
      turnKey,
      authority,
      isActiveTurn: (candidate) => this._activeTurn === candidate,
      runner: this.runner,
      log,
      refresh,
      extractNonRetryableCode: (err) =>
        err instanceof RenewTurnLeaseError && !err.retryable ? err.code : null,
      fencedShutdownGraceMs,
    })
  }

  /** A0/F3:登记 Bash tool_use_id → 本 turn ctx(LRU:重复/命中先删再插刷新位置,
   *  超上限逐出最旧)。仅 onToolUse 对 name==='Bash' 的工具调用。 */
  private _registerToolOrigin(toolUseId: string, ctx: CcbTurnContext): void {
    if (!toolUseId) return
    const map = this._toolOriginByUseId
    if (map.has(toolUseId)) map.delete(toolUseId)
    map.set(toolUseId, ctx)
    while (map.size > CcbAdapter.TOOL_ORIGIN_MAX) {
      const oldest = map.keys().next().value as string | undefined
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  /**
   * F3 stdout 路由(常驻,每 session 一个)。非 bash_output_tail 消息逐字节维持
   * _routeTurn 路由不变;bash_output_tail 走 fail-closed 归属:
   *   - origin map 命中(发起它的 Bash turn 仍在册)→ 刷新 LRU 位置,路由回 origin
   *     (无论 origin 是过去 turn 还是当前 _routeTurn);
   *   - 未命中(被 LRU 逐出 / 从未登记 / 子 agent 工具)→ 仅当当前 _routeTurn **明确
   *     拥有**该 Bash id 才回落,否则**丢弃 + 限频 warn(fail-closed)**,绝不把归属
   *     不明的 tail 灌进当前 turn(那正是 owner attribution bug 的成因)。
   */
  private _routeMessage(msg: SdkMessage): void {
    const m = msg as {
      type?: unknown
      subtype?: unknown
      tool_use_id?: unknown
      task_id?: unknown
      status?: unknown
      output_file?: unknown
      summary?: unknown
    }
    if (m?.type === 'system' && m?.subtype === 'task_notification') {
      const payload = {
        taskId: typeof m.task_id === 'string' ? m.task_id : '',
        status: typeof m.status === 'string' && m.status ? m.status : 'completed',
        outputFile: typeof m.output_file === 'string' ? m.output_file : '',
        summary: typeof m.summary === 'string' ? m.summary : '',
        ...(typeof m.tool_use_id === 'string' && m.tool_use_id
          ? { toolUseId: m.tool_use_id }
          : {}),
      }
      // Session-level emit so a missing / already-final _routeTurn cannot
      // drop the bookend. Parser path still runs when a turn exists so
      // onEvent consumers see the same independent event.
      this.emit('task_notification', payload)
      this._routeTurn?.parser.parse(msg)
      return
    }
    if (m?.type === 'system' && m?.subtype === 'task_notification_delivered') {
      const taskId = typeof m.task_id === 'string' ? m.task_id : ''
      this.emit('task_notification_delivered', {
        taskId,
        deliveredBy: 'ccb-mid-turn' as const,
      })
      this._routeTurn?.parser.parse(msg)
      return
    }
    if (m?.type !== 'system' || m?.subtype !== 'bash_output_tail') {
      if (isSyntheticTaskNotificationEmptyResult(msg)) {
        const raw = msg as {
          session_id?: unknown
          result_index?: unknown
          subtype?: unknown
          origin?: { kind?: unknown }
        }
        log.info('ccb ignored synthetic empty task-notification result frame', {
          harness: this.harness,
          sessionId: typeof raw.session_id === 'string' ? raw.session_id : undefined,
          resultIndex: typeof raw.result_index === 'number' ? raw.result_index : undefined,
          subtype: typeof raw.subtype === 'string' ? raw.subtype : undefined,
          originKind: typeof raw.origin?.kind === 'string' ? raw.origin.kind : undefined,
        })
      }
      // 非 tail:逐字节维持 _routeTurn 路由。
      this._routeTurn?.parser.parse(msg)
      return
    }
    const toolUseId = m.tool_use_id
    if (typeof toolUseId !== 'string' || toolUseId.length === 0) {
      // 无 tool_use_id 的 tail:无法归属,parser 侧 bashOutputTailBlock 也会得 null
      // (不产 block/tape),送当前 _routeTurn 维持既有无害行为。
      this._routeTurn?.parser.parse(msg)
      return
    }
    const origin = this._toolOriginByUseId.get(toolUseId)
    if (origin) {
      // 命中:刷新 LRU 位置,路由回发起 turn(已 finalized 则走 onPostFinalRuntimeEvent)。
      this._toolOriginByUseId.delete(toolUseId)
      this._toolOriginByUseId.set(toolUseId, origin)
      origin.parser.parse(msg)
      return
    }
    // 未命中:仅当当前 turn 明确拥有该 Bash id 才回落;否则 fail-closed 丢弃。
    if (this._routeTurn?.ownedBashToolUseIds.has(toolUseId)) {
      this._routeTurn.parser.parse(msg)
      return
    }
    this._warnDroppedTail(toolUseId)
  }

  /** F3:归属不明 tail 丢弃的限频 warn(每 30s 至多一次,防洪泛日志)。 */
  private _warnDroppedTail(toolUseId: string): void {
    const now = Date.now()
    if (now - this._lastDroppedTailWarnAt < 30_000) return
    this._lastDroppedTailWarnAt = now
    log.warn('dropped unattributable bash_output_tail (fail-closed)', { toolUseId })
  }

  /** Settle this turn's Box chain through the internal Stop route, once.
   * Browser Stop is explicit; an ordinary provider HTTP disconnect never
   * calls this notifier. The gateway owns it beyond the CLI interrupt. */
  private _notifyBoxStop(turn: CcbTurnContext,
    cause: 'user' | 'continuation_rejected' | 'planned_shutdown'): void {
    const nativeSessionId = this.runner.sessionId
    if (this.executionBackend || turn.boxStopNotified || !isBoxApiModel(this.model)
      || !turn.turnKey || !nativeSessionId) return
    turn.boxStopNotified = true
    const sent = notifyBoxUserStop({ sessionId: nativeSessionId,
      turnKey: turn.turnKey }).then((outcome) => {
      if (outcome === 'skipped') log.warn('box_user_stop_notification_skipped', { cause })
      else if (cause === 'continuation_rejected') log.info('box_stop_after_continuation_reject', { outcome })
      else if (cause === 'planned_shutdown') log.info('box_stop_on_planned_shutdown', { outcome })
    }).catch(() => {
      log.warn('box_user_stop_notification_pending', { cause })
    })
    const prior = this._boxStopPending
    this._boxStopPending = prior ? Promise.all([prior, sent]).then(() => {}) : sent
  }

  /** OCV5-733: a container restart killed the CLI mid Box run; egress keeps
   * an ordinary disconnect's run alive on purpose (first_round_unknown), so
   * the account seat stayed held until the stop probe settled it ~20 min
   * later. A process exit is final for this generation's turns (the restart
   * synthesizes SERVICE_RESTART; recovery uses a new turn key), so settle each
   * unfinished Box turn through the same Stop route a browser Stop uses.
   * Best effort: shutdown() waits at most 2s; egress finishes the stop on its
   * own and its fences decide what is cancelable. Finished turns are skipped. */
  beginPlannedShutdown(): void {
    for (const turn of new Set([this._activeTurn, this._routeTurn])) {
      if (turn && !turn.parser.finalized) this._notifyBoxStop(turn, 'planned_shutdown')
    }
  }

  interrupt(reason: 'user' | 'system' = 'system'): boolean {
    const active = this._activeTurn
    active?.stopLeaseRenewal?.(); active?.stopFencedShutdown?.()
    if (reason === 'user' && active) this._notifyBoxStop(active, 'user')
    this._interrupting = true
    if (this._activeTurn) this._activeTurn = null
    return this.runner.interrupt()
  }

  async shutdown(): Promise<void> {
    this._activeTurn?.stopLeaseRenewal?.(); this._activeTurn?.stopFencedShutdown?.()
    this._routeTurn?.stopLeaseRenewal?.(); this._routeTurn?.stopFencedShutdown?.()
    if (this._boxStopPending) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([this._boxStopPending, new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2_000)
        })])
      } finally { if (timer) clearTimeout(timer) }
    }
    // F3⑤:先 await 底座停产出(SIGTERM+SIGKILL 链走完),drain 期间的尾帧仍能按
    // origin map 正确归位;**之后**再清 map,避免清早了让尾 tail 落回 fail-closed 丢弃。
    await this.runner.shutdown()
    this._toolOriginByUseId.clear()
  }

  waitForOutputDrain(): Promise<void> {
    return this.runner.waitForOutputDrain()
  }

  // ── resume ─────────────────────────────────────────────────────────────

  get nativeSessionId(): string | null {
    return this.runner.sessionId
  }

  get hasNativeConversationHistory(): boolean {
    return this._hasNativeHistory
  }

  clearSessionId(): void {
    this._hasNativeHistory = false
    this.runner.clearSessionId()
  }

  setResumeSessionId(sessionId: string): void {
    this._hasNativeHistory = Boolean(sessionId)
    this.runner.setResumeSessionId(sessionId)
  }

  // ── setters(SubprocessRunner 直通)────────────────────────────────────

  needsRestartForConfigChange(changes: {
    modelChanged: boolean
    toolsetsChanged: boolean
    effortChanged: boolean
    prevEffort?: string
    nextEffort?: string
  }): boolean {
    return changes.modelChanged || changes.toolsetsChanged ||
      (changes.effortChanged && (changes.prevEffort ?? '') !== (changes.nextEffort ?? ''))
  }

  setModel(model: string | undefined): void {
    this.runner.setModel(model)
  }

  get model(): string | undefined {
    return this.runner.model
  }

  isUserCancellationResult(summary: TurnSummary): boolean {
    if (this.harness === 'ccb') {
      return summary.isError
        && isCcbUserCancellationDiagnostic(summary.errorDetail, summary.stopReason)
    }
    return this.harness === 'official-cc'
      && summary.isError
      && summary.stopReason === null
      && summary.terminalReason === 'aborted_streaming'
      && summary.errorDetail?.includes('"subtype":"error_during_execution"') === true
  }

  setEffortLevel(level: string | undefined): void {
    this.runner.setEffortLevel(level)
  }

  /** Optional per-turn agentic loop cap forwarded to CCB `--max-turns` + tool-call ceiling. */
  setMaxTurns(maxTurns: number | undefined): void {
    const normalized =
      typeof maxTurns === 'number' && Number.isFinite(maxTurns) && maxTurns > 0
        ? Math.max(1, Math.floor(maxTurns))
        : undefined
    this._maxTurns = normalized
    ;(this.runner as { setMaxTurns?: (n: number | undefined) => void }).setMaxTurns?.(normalized)
  }

  /** OCV5-434: see SubprocessRunner.setServiceTier. */
  setServiceTier(tier: ServiceTier | null, model: string | undefined): 'restart' | 'applied' | 'unchanged' {
    return this.runner.setServiceTier(tier, model)
  }

  get serviceTier(): ServiceTier | null {
    return this.runner.serviceTier
  }

  get effortLevel(): string | undefined {
    return this.runner.effortLevel
  }

  /** Intelligent UI(OCV5-361):spawn 时系统提示是否含组件协议(sessionManager 判断开关切换是否需重启)。 */
  clearPromptPrivacy(): void {
    (this.runner as { clearPromptPrivacy?: () => void }).clearPromptPrivacy?.()
  }
  assertPromptPrivacyStopped(): void {
    const assertStopped = (this.runner as { assertPromptPrivacyStopped?: () => void }).assertPromptPrivacyStopped
    if (!assertStopped) throw new Error('助手隐私刷新无法核验旧进程状态。')
    assertStopped.call(this.runner)
  }
  get promptPolicyFingerprint(): string | undefined {
    return (this.runner as { promptPolicyFingerprint?: string }).promptPolicyFingerprint
  }
  setPromptPrivacy(policy: PromptPrivacyPolicy): void {
    (this.runner as { setPromptPrivacy?: (p: PromptPrivacyPolicy) => void }).setPromptPrivacy?.(policy)
  }
  get promptIntelligentUi(): IntelligentUiApplied | undefined {
    return (this.runner as { promptIntelligentUi?: IntelligentUiApplied }).promptIntelligentUi
  }

  setTraceId(traceId: string | undefined): void {
    // OCV5-570: same rule as SessionManager.submit — a defined trace is a hard call; the per-turn clear
    // is optional-called so wrapped runner doubles that never carried a trace keep working.
    if (traceId !== undefined) this.runner.setTraceId(traceId)
    else this.runner.setTraceId?.(undefined)
  }

  async setGoalState(goal: GoalStateSnapshot | null): Promise<void> {
    const changed = this.runner.setGoalState(goal)
    if (changed && this.runner.isRunning) await this.runner.shutdown()
  }

  updateConfig(config: OpenClaudeConfig): void {
    this.runner.updateConfig(config)
  }

  setToolsets(toolsets: string[] | undefined): void {
    this.runner.setToolsets(toolsets)
  }

  get toolsets(): string[] | undefined {
    return this.runner.toolsets
  }

  setExecutionTarget(target: ExecutionTarget): void {
    this.runner.setExecutionTarget(target)
  }

  get executionTarget(): ExecutionTarget {
    return this.runner.executionTarget
  }

  // ── permission ─────────────────────────────────────────────────────────

  sendPermissionResponse(requestId: string, response: unknown): boolean {
    // Only a pending request owned by the active turn can resume execution.
    // _routeTurn can outlive a finalized turn for background output routing;
    // accepting one of its stale responses must not keep a successor alive.
    const turn = this._activeTurn
    if (!turn?.pendingPermissionRequestIds.has(requestId)) return false
    const sent = this.runner.sendPermissionResponse(requestId, response as PermissionResponse)
    if (sent) {
      turn.pendingPermissionRequestIds.delete(requestId)
      // Human wait is not engine silence. Renew BOTH idle clocks before
      // returning: the liveness timestamp and the 30min activity backstop.
      // Neither change moves the immutable logical-turn hard deadline.
      this.runner.lastActivityAt = Date.now()
      this.emit('activity')
    }
    return sent
  }

  // ── runtime state ──────────────────────────────────────────────────────

  getPartialSnapshot(): PartialSnapshot {
    return this._activeTurn ? snapshotOf(this._activeTurn.parser) : EMPTY_SNAPSHOT
  }

  get pendingToolCalls(): number {
    return this._activeTurn?.parser.pendingToolCalls ?? 0
  }

  /** P1-6:存在未决 can_use_tool permission_request(等用户审批)时为 true。
   *  idle watchdog 读到 true 即跳过强杀(shouldTripIdleWatchdog);turn 终态后
   *  _activeTurn 置空,自然回 false。 */
  get waitingForUserInput(): boolean {
    return (this._activeTurn?.pendingPermissionRequestIds.size ?? 0) > 0
  }

  get isRunning(): boolean {
    return this.runner.isRunning
  }

  get lastActivityAt(): number {
    return this.runner.lastActivityAt
  }

  set lastActivityAt(ts: number) {
    this.runner.lastActivityAt = ts
  }

  getBoundRepoBinding(): { selectionVersion: number; workspaceDir: string } | null {
    return this.runner.getBoundRepoBinding()
  }

  /**
   * R3 档 A. Only write while a live turn can route stdout (`_activeTurn`).
   * Idle process → fail with processAlive so Notifier degrades to ResumeInject
   * (dispatchInbound owns the next turn). Write failures do not kill CCB.
   */
  async writeDelegateTerminal(
    _event: JobTerminal,
    body: string,
  ): Promise<{ ok: boolean; processAlive: boolean; unknown?: boolean }> {
    if (!this.runner.isRunning) return { ok: false, processAlive: false }
    if (this._interrupting) return { ok: false, processAlive: true }
    const turn = this._activeTurn
    if (!turn || !turn.parser || turn.parser.finalized) return { ok: false, processAlive: true }
    const fence = notifyClaimFenceOf(_event)
    if (fence && !fence.isLive()) return { ok: false, processAlive: true }
    return this.runner.writeDelegateUserMessage(body)
  }
}

// ── registry 注册(import 本模块即生效;sessionManager 顶部显式 import)──────
// Local-only registration keeps direct adapter imports compatible. The production
// ccbFactory module installs the explicit backend selector after both classes initialize.
registerEngine('ccb', (opts) => new CcbAdapter(opts))
