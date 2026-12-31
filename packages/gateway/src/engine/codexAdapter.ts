import type { PromptPrivacyPolicy, ServiceTier } from '@openclaude/protocol'
/**
 * CodexAdapter — codex(gpt-5.5,app-server 形态)底座的 EngineAdapter 实现(M1a)。
 *
 * 内核 = CodexAppServerRunner(P1f 复活,长驻 `codex app-server` JSON-RPC)。
 * 内核产出的 Anthropic-SDK-shape fake-SDK RunnerMessage 是**本模块内部实现细节**:
 * adapter 内部自建 per-turn CcbMessageParser 实例把 fake-SDK 流转成 EngineEvent,
 * 对外只暴露 canonical EngineEvent / TurnSummary / PartialSnapshot —— 避免重写
 * 内核 1.9k 行已验证事件映射,同时外部 seam 干净(方案 §B)。
 *
 * 硬约束:fake-SDK 形状不得跨出 codexAdapter.ts / codexAppServerRunner.ts。
 *
 * 与 CcbAdapter 的结构差异:
 *   - 无 TelemetryChannel:codex 没有 CCB 的 _oc_telemetry side-channel,
 *     phantomSignals 恒 { apiState: 'unknown' } → 上层沿用 legacy 9-AND 启发式。
 *   - billing 侧信道:codex 是 engine-reported 计费(capabilities.billingMode)。
 *     内核 result 帧携带 server-owned requestId 时,adapter 在 parser.parse **之前**
 *     经独立 'billing' 事件通道 emit EngineBillingEvent(billing 先于 'final',
 *     与 P1f 前 sessionManager 的发射顺序一致)。engineSessionId 由
 *     engine/engineSessionId.ts 唯一 helper 派生，作为 usage_records 的
 *     稳定会话维度；turn 账务归因另用 turnKey。
 *   - errorKind 分类按 codex 错误形状(401 / token 失效 / 认证失败),分类语料 =
 *     assistantText + result 帧的原始 error 字符串(lastErrorText)。turn-retry 批
 *     起,内核 failed / catch 两路径**都不再注入** "[turn failed: ...]" delta ——
 *     错误只走结构化 errorClass + result.result,故 assistantText 恒为真实模型正文,
 *     分类完全由 lastErrorText(result.result)承载(与 catch 路径一直以来一致)。
 *   - 安全 gate:内核的 agentProvider **强制归一为 'codex-native'**(不透传
 *     agents.yaml 原值)。promptSlots 的 literature scrub(SKILLS_LITERATURE 含
 *     master 凭证通道提示)以 `provider !== 'codex-native'` 判定 —— engine 由
 *     registry 按模型判定后,任意 provider 的 agent 都可能落到 codex 底座,
 *     这里收口保证 codex 路径永远命中 scrub,与 buildCodexEnv 的 env scrub 成对。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeServiceTierForModel,
  type CallTokenUsageSnapshot,
  type GoalStateSnapshot,
  type JobTerminal,
  type TurnTokenUsageSnapshot,
} from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { IntelligentUiApplied } from '../promptSlots.js'
import type { CcbMessageParser, TurnResult } from '../ccbMessageParser.js'
import { openTurnExecution } from './turnStreamOwner.js'
import { buildCodexLaunchOverrides } from '../codexLaunchOverrides.js'
import { CREDIT_EXHAUSTED_TERMINAL, CreditBudgetGuard } from './turnCredit.js'
import { createLogger } from '../logger.js'
import type { ExecutionTarget } from '../remoteTarget.js'
import { SubprocessRunner, type SdkMessage, type UsageAttributionTag } from '../subprocessRunner.js'
import { asCcbSessionTotals } from './ccbAdapter.js'
import { CodexAppServerRunner } from './codexAppServerRunner.js'
import type { CodexProviderConfigOverride } from './codexShared.js'
import { isPersistentTurn } from './engineAdapter.js'
import type {
  EngineAdapter,
  NativeModelHandoffArtifact,
  EngineCapabilities,
  EngineTurnRun,
  TurnParams,
} from './engineAdapter.js'
import type {
  EngineBillingEvent,
  EngineEvent,
  PartialSnapshot,
  PhantomSignals,
  SessionStreamEvent,
  TurnSummary,
} from './engineEvents.js'
import { engineSessionId } from './engineSessionId.js'
import { ModelProgressEmitter, type ModelProgressPhase } from './modelProgressEmitter.js'
import {
  type EngineCreateOpts,
  registerEngine,
  registerEngineRemoteContext,
} from './registry.js'
import { buildCodexDelegateTerminalNotification } from '../engineNotifier.js'

const log = createLogger({ module: 'codexAdapter' })

// Codex auth 错误形状(底座私有知识,对位 CcbAdapter 的 AUTH_KEYWORDS_RE):
//   - HTTP 401 / unauthorized:relay 或官方端点的鉴权拒绝
//   - token expired/invalid/revoked、refresh token 失败:账号池 token 失效
//   - `account/chatgptAuthTokens/refresh` 反向 RPC 失败文案(内核 -32603 透传)
// 仅在 result.isError 时匹配,宽词是安全的(与 CCB 侧同一立场)。
const CODEX_AUTH_ERROR_RE =
  /authenticat|credentials|\b401\b|unauthorized|token (?:is )?(?:expired|invalid|revoked)|invalid[ _]?(?:access[ _]?)?token|refresh(?:ing)? (?:the )?token|chatgptauthtokens|not logged in/i

/** codex 错误字符串分类。`lastErrorText` = result 帧的原始 error 字符串
 *  (assistantText 在 catch 路径为空,error 只在 result.result 里)。 */
export function classifyCodexErrorKind(
  result: { isError: boolean; assistantText: string },
  lastErrorText: string | null,
): 'auth' | 'other' | undefined {
  if (!result.isError) return undefined
  const corpus = `${result.assistantText}\n${lastErrorText ?? ''}`
  return CODEX_AUTH_ERROR_RE.test(corpus) ? 'auth' : 'other'
}

/** codex 无 telemetry → 恒 unknown,上层 phantom 判定走 legacy 启发式兜底。 */
const CODEX_PHANTOM_SIGNALS: Readonly<PhantomSignals> = Object.freeze({
  apiState: 'unknown' as const,
  skipReason: null,
})

/** per-turn 上下文(parser + 本 turn 最近一条 result error 原文)。 */
interface CodexTurnContext {
  requestId?: string
  parser: CcbMessageParser
  lastErrorText: string | null
  onEvent: (event: EngineEvent) => void
  cardTargetsByKernelTarget: Map<string, Set<string>>
  latestCallUsageById: Map<string, CallTokenUsageSnapshot>
  turnKey?: string
  usageAttribution?: UsageAttributionTag
  /** OCV5-92: master-admitted spendable budget → hard-stop mid-turn. */
  creditGuard: CreditBudgetGuard
  /** OCV5-1146 (P0-2c): per-turn edge-triggered model_progress heartbeat state machine. */
  modelProgress: ModelProgressEmitter
  rest?: { id: string; until: number }
}

function observeCodexStreamProgress(turn: CodexTurnContext, event: unknown): void {
  if (!event || typeof event !== 'object') return
  const { type, delta } = event as Record<string, unknown>
  if (type !== 'content_block_delta' || !delta || typeof delta !== 'object') return
  const deltaType = (delta as Record<string, unknown>).type
  if (deltaType === 'thinking_delta') turn.modelProgress.markThinkingStart()
  else if (deltaType === 'text_delta' || deltaType === 'input_json_delta') {
    turn.modelProgress.markContentOrTool()
  }
}

function observeCodexMessageModelProgress(
  turn: CodexTurnContext,
  msg: Record<string, unknown>,
): void {
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'stream_event') {
    observeCodexStreamProgress(turn, msg.event)
    return
  }
  if (msg.type === 'assistant') {
    const inner = msg.message
    const content =
      inner && typeof inner === 'object' && Array.isArray((inner as Record<string, unknown>).content)
        ? ((inner as Record<string, unknown>).content as unknown[])
        : []
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const blockType = (block as Record<string, unknown>).type
      if (blockType === 'thinking') {
        turn.modelProgress.markThinkingStart()
      } else if (blockType === 'text' || blockType === 'tool_use') {
        turn.modelProgress.markContentOrTool()
      }
    }
    return
  }
  if (msg.type === 'result') {
    turn.modelProgress.finalize()
  }
}

function resolveCallUsageTargets(
  ctx: CodexTurnContext,
  call: CallTokenUsageSnapshot,
): CallTokenUsageSnapshot {
  const targetIds = new Set<string>()
  for (const targetId of call.targetIds) {
    const cardTargets = ctx.cardTargetsByKernelTarget.get(targetId)
    if (cardTargets?.size) {
      for (const cardTarget of cardTargets) targetIds.add(cardTarget)
    } else {
      // Tool item ids and plan block ids are already durable card ids.
      targetIds.add(targetId)
    }
  }
  return {
    ...structuredClone(call),
    targetIds: [...targetIds],
  }
}

function observeKernelCardTarget(
  ctx: CodexTurnContext,
  msg: Record<string, unknown>,
): void {
  const kernelTarget =
    typeof msg.openclaude_call_target_id === 'string'
      ? msg.openclaude_call_target_id
      : ''
  if (!kernelTarget) return
  let cardTarget: string | undefined
  if (msg.type === 'stream_event') {
    const event =
      msg.event && typeof msg.event === 'object'
        ? msg.event as Record<string, unknown>
        : undefined
    const delta =
      event?.delta && typeof event.delta === 'object'
        ? event.delta as Record<string, unknown>
        : undefined
    if (delta?.type === 'text_delta') {
      const segment = ctx.parser.assistantSegments.at(-1)
      if (segment && ctx.parser.assistantMessageId) {
        cardTarget = `${ctx.parser.assistantMessageId}-s${segment.index}`
      }
    } else if (delta?.type === 'thinking_delta') {
      const segment = ctx.parser.thinkingSegments.at(-1)
      if (segment && ctx.parser.thinkingMessageId) {
        cardTarget = `${ctx.parser.thinkingMessageId}-s${segment.index}`
      }
    }
  } else if (msg.type === 'openclaude_plan') {
    const plan =
      msg.plan && typeof msg.plan === 'object'
        ? msg.plan as Record<string, unknown>
        : undefined
    if (typeof plan?.blockId === 'string' && plan.blockId) cardTarget = plan.blockId
  }
  if (!cardTarget) return
  let targets = ctx.cardTargetsByKernelTarget.get(kernelTarget)
  if (!targets) {
    targets = new Set()
    ctx.cardTargetsByKernelTarget.set(kernelTarget, targets)
  }
  const before = targets.size
  targets.add(cardTarget)
  if (targets.size === before) return
  // A late-visible segment/plan must receive an already-observed exact usage.
  for (const call of ctx.latestCallUsageById.values()) {
    if (call.targetIds.includes(kernelTarget)) {
      ctx.onEvent({ kind: 'call_usage', call: resolveCallUsageTargets(ctx, call) })
    }
  }
}

function buildTurnSummary(result: TurnResult, ctx: CodexTurnContext): TurnSummary {
  if (ctx.creditGuard.isExhausted) {
    // The kernel reports our budget interrupt as a plain `interrupted`
    // (USER_CANCELLED) terminal. Rewrite it into a credit-exhaustion error
    // so the browser gets the top-up card instead of "已由用户停止".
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
      ...CREDIT_EXHAUSTED_TERMINAL,
      numTurns: result.numTurns,
      staleResumeId: false,
      phantomSignals: { ...CODEX_PHANTOM_SIGNALS },
    }
  }
  const errorKind = classifyCodexErrorKind(result, ctx.lastErrorText)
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
    stopReason: result.stopReason,
    numTurns: result.numTurns,
    isError: result.isError,
    ...(errorKind ? { errorKind } : {}),
    // 审计 R3:把 runner 现场预分类的 errorClass 从 TurnResult 逐字段复制到
    // TurnSummary —— 此前漏复制,sessionManager 读到恒 undefined、只靠重新正则
    // 解析 errorDetail 偶然兜住。现链路贯通。
    ...(result.errorClass !== undefined ? { errorClass: result.errorClass } : {}),
    ...(result.errorDetail !== undefined ? { errorDetail: result.errorDetail } : {}),
    // codex 的 stale-thread 自愈在内核内(thread/resume -32600 "no rollout
    // found" → 透明 thread/start + 重发 session_id),不经 resume-map 逐出路径;
    // parser 的 staleResumeId 检测词是 CCB 专属,codex 帧恒 false — 直通。
    staleResumeId: result.staleResumeId,
    phantomSignals: { ...CODEX_PHANTOM_SIGNALS },
  }
}

function snapshotOf(parser: CcbMessageParser): PartialSnapshot {
  return {
    assistantText: parser.assistantBuf,
    thinkingText: parser.thinkingBuf,
    completedTools: parser.snapshotToolsForPersistence(),
    assistantSegments: parser.assistantSegments.map((s) => ({ ...s })),
    thinkingSegments: parser.thinkingSegments.map((s) => ({ ...s })),
    runtimeEvents: parser.runtimeEvents.map((event) => structuredClone(event)),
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

function readCodexRateLimits(rl: unknown) {
  if (!rl || typeof rl !== 'object') return undefined
  const r = rl as Record<string, unknown>
  const out: { util5h?: number; reset5h?: string; util7d?: number; reset7d?: string } = {}
  if (typeof r.util5h === 'number' && Number.isFinite(r.util5h)) out.util5h = r.util5h
  if (typeof r.reset5h === 'string') out.reset5h = r.reset5h
  if (typeof r.util7d === 'number' && Number.isFinite(r.util7d)) out.util7d = r.util7d
  if (typeof r.reset7d === 'string') out.reset7d = r.reset7d
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * 从内核 result 帧构造 EngineBillingEvent。字段清洗逻辑与 P1f 删除前
 * sessionManager 的 codex_billing 发射块逐条件一致(typeof 防御 → undefined
 * 字段不进 payload;rateLimits 数值必须 Number.isFinite,防 NaN/Infinity 被
 * JSON 序列化成 null 进 wire)。
 */
export function buildCodexBillingEvent(
  msg: Record<string, unknown>,
  requestId: string,
  sessionEngineId: string,
  turnKey?: string,
  usageAttribution?: UsageAttributionTag,
  opts?: { creditExhausted?: boolean },
): EngineBillingEvent {
  // A budget hard-stop is not a user cancel and not an engine error: the
  // tokens were really consumed upstream, so settle them as `success` (master
  // clamp still applies). Never let it surface as USER_CANCELLED / CODEX_ERROR
  // or the drained remainder would be a free overage.
  const isOk = msg.is_error !== true || opts?.creditExhausted === true
  const terminalCode = !isOk
    ? msg.billing_terminal_code === 'USER_CANCELLED' ? 'USER_CANCELLED' as const : 'CODEX_ERROR' as const
    : undefined
  const u = msg.usage as
    | {
        input_tokens?: unknown
        output_tokens?: unknown
        cache_read_input_tokens?: unknown
        cache_creation_input_tokens?: unknown
        reasoning_output_tokens?: unknown
      }
    | undefined
  const usagePayload =
    u && typeof u === 'object'
      ? {
          ...(typeof u.input_tokens === 'number' ? { input_tokens: u.input_tokens } : {}),
          ...(typeof u.output_tokens === 'number' ? { output_tokens: u.output_tokens } : {}),
          ...(typeof u.cache_read_input_tokens === 'number'
            ? { cache_read_input_tokens: u.cache_read_input_tokens }
            : {}),
          ...(typeof u.cache_creation_input_tokens === 'number'
            ? { cache_creation_input_tokens: u.cache_creation_input_tokens }
            : {}),
          ...(typeof u.reasoning_output_tokens === 'number'
            ? { reasoning_output_tokens: u.reasoning_output_tokens }
            : {}),
        }
      : undefined
  const rateLimitsPayload = readCodexRateLimits(msg.rateLimits)
  return {
    requestId,
    ...(typeof turnKey === 'string' && /^[0-9a-f]{64}$/.test(turnKey) ? { turnKey } : {}),
    ...(typeof usageAttribution?.parentTurnKey === 'string' &&
    /^[0-9a-f]{64}$/.test(usageAttribution.parentTurnKey)
      ? { parentTurnKey: usageAttribution.parentTurnKey }
      : {}),
    ...(typeof usageAttribution?.parentSessionId === 'string'
      ? { parentSessionId: usageAttribution.parentSessionId }
      : {}),
    ...(typeof usageAttribution?.delegateAgentId === 'string'
      ? { delegateAgentId: usageAttribution.delegateAgentId }
      : {}),
    engineSessionId: sessionEngineId,
    status: isOk ? 'success' : 'error',
    ...(terminalCode ? { terminalCode } : {}),
    durationMs: typeof msg.duration_ms === 'number' ? msg.duration_ms : 0,
    ...(usagePayload && Object.keys(usagePayload).length > 0 ? { usage: usagePayload } : {}),
    ...(rateLimitsPayload ? { rateLimits: rateLimitsPayload } : {}),
    ...(msg.authRotatedInTurn === true ? { authRotatedInTurn: true } : {}),
  }
}

/** 内核事件直通转发清单(getOrCreate / _runOneTurn 消费面)。内核不产
 *  'overflow' / 'stderr' / 'telemetry'(stderr 在内核内直接进日志)。 */
const FORWARDED_KERNEL_EVENTS = ['spawn', 'exit', 'error', 'parse_error'] as const

export class CodexAdapter extends EventEmitter implements EngineAdapter {
  readonly engineId = 'codex'
  readonly capabilities: EngineCapabilities = {
    billingMode: 'engine-reported',
    supportsEffort: true,
    resumeKind: 'codex-thread',
    needsServerRequestId: true,
    historyMode: 'native-resume',
    // codex 的审批面是 app-server approval 协议(native 语义)。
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
  }

  private readonly kernel: CodexAppServerRunner
  /** engineSessionId(sessionKey) 固化 —— billing 事件的记账键(M2 settle/waive)。 */
  private readonly _engineSessionId: string
  private readonly _sessionKey: string
  private readonly agentId: string

  /** 最近一次内核上报的 codex thread id(nativeSessionId 权威;内核无公开 getter)。 */
  private _threadId: string | null

  /** stdout 路由目标 / watchdog 作用域 —— 语义与 CcbAdapter 完全一致(见彼处注释):
   *  _routeTurn 跨 turn 保留直到下一次 submitTurn 替换;_activeTurn 在 turn 终态
   *  经 identity guard 清空。 */
  private _routeTurn: CodexTurnContext | null = null
  private _activeTurn: CodexTurnContext | null = null
  /** InlinePush eligibility is revoked at interrupt / terminal persistence. */
  private _interrupting = false
  /** Goal sync happens at the session lock boundary before submitTurn installs
   * its parser. Codex may synchronously notify from thread/goal/set, so retain
   * the latest such notification and replay it into the next turn boundary. */
  private _pendingGoalMessage: SdkMessage | null = null

  // toolsets / executionTarget:codex 内核不支持,adapter 侧 stash 满足契约。
  private _toolsets: string[] | undefined
  private _executionTarget: ExecutionTarget = { kind: 'local' }

  /** @param kernelOverride 测试注入结构等价 fake(生产恒为内部构造的内核)。 */
  constructor(opts: EngineCreateOpts, kernelOverride?: CodexAppServerRunner) {
    super()
    this._engineSessionId = engineSessionId(opts.sessionKey)
    this._sessionKey = opts.sessionKey
    this.agentId = opts.agentId
    this._threadId = opts.resumeSessionId ?? null
    this._toolsets = opts.agentToolsets
    this.kernel =
      kernelOverride ??
      new CodexAppServerRunner({
        sessionKey: opts.sessionKey,
        systemHelpContextFile: opts.systemHelpContextFile,
        agentId: opts.agentId,
        cwd: opts.agentBaseDir,
        resumeSessionId: opts.resumeSessionId,
        resolveResumeFallback: opts.resolveResumeFallback,
        model: opts.model,
        persona: opts.persona,
        identityCompat: opts.identityCompat,
        // 安全 gate(见文件头):engine 路由后任意 provider 的 agent 都可能落到
        // codex 底座,这里强制 'codex-native' 让 promptSlots 的 literature scrub
        // 与 GPT understand_image 提示段按 codex 语义生效,不受 agents.yaml 摆布。
        agentProvider: 'codex-native',
        effortLevel: opts.effortLevel,
        config: opts.config,
        agentToolsets: opts.agentToolsets,
        agentMcpServers: opts.agentMcpServers,
        delegationDepth: opts.delegationDepth,
        sessionId: opts.sessionId,
        projectId: opts.projectId,
        runContext: opts.runContext,
        frozenProjectContext: opts.frozenProjectContext,
        getRepoSnapshot: opts.getRepoSnapshot,
        hermeticNoTools: opts.hermeticNoTools,
        structuredOutputSchema: opts.structuredOutputSchema,
      })
    this.bindTurnMessages()
    this.kernel.on('clock_sleep', (id: string, until?: number) => {
      const turn = this._activeTurn
      if (!turn || turn.parser.finalized || this._interrupting) return
      if (until !== undefined) turn.rest = { id, until }
      else if (turn.rest?.id === id) turn.rest = undefined
    })
    this.kernel.on('model_progress', (phase: ModelProgressPhase) => {
      const turn = this._activeTurn
      if (!turn || turn.parser.finalized) return
      if (phase === 'thinking_start') turn.modelProgress.markThinkingStart()
      else if (phase === 'thinking_stop') turn.modelProgress.markThinkingStop()
      else if (phase === 'call_start') turn.modelProgress.markContentOrTool()
    })
    this.kernel.on('runtime_event', (payload: unknown) => {
      this.emit('activity')
      const turn = this._routeTurn
      turn?.parser.captureRuntimeEvent(payload, 'codex-jsonrpc')
    })
    this.kernel.on('context_observation', (event: import('@openclaude/protocol').ContextObservation) => {
      const turn = this._routeTurn
      if (turn && this._activeTurn === turn && !turn.parser.finalized) turn.onEvent(event)
    })
    this.kernel.on('usage', (usage: TurnTokenUsageSnapshot) => {
      this.emit('activity')
      const turn = this._activeTurn
      if (!turn || turn.parser.finalized) return
      turn.onEvent({ kind: 'usage', usage })
      // Kernel usage is already the per-turn cumulative delta.
      turn.creditGuard.observe({
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        cacheCreationTokens: usage.cacheCreationTokens ?? 0,
      })
    })
    this.kernel.on('call_usage', (call: CallTokenUsageSnapshot) => {
      this.emit('activity')
      const turn = this._activeTurn
      if (!turn || turn.parser.finalized) return
      turn.latestCallUsageById.set(call.callId, structuredClone(call))
      turn.onEvent({ kind: 'call_usage', call: resolveCallUsageTargets(turn, call) })
    })
    this.kernel.on('session_id', (id: string) => {
      this._threadId = typeof id === 'string' && id ? id : null
      this.emit('session_id', id)
    })
    for (const name of FORWARDED_KERNEL_EVENTS) {
      this.kernel.on(name, (...args: unknown[]) => {
        this.emit(name, ...args)
      })
    }
  }

  private bindTurnMessages(): void {
    // 常驻 stdout 路由(每 session 恰一个)。'activity' 先于 parse emit,对 parser
    // 会忽略的帧同样计活 —— 与 CcbAdapter / 旧 handleMessage 时序逐条对齐。
    this.kernel.on('message', (msg: Record<string, unknown>) => {
      this.emit('activity')
      const turn = this._routeTurn
      if (
        msg &&
        typeof msg === 'object' &&
        msg.type === 'openclaude_goal' &&
        (!turn || turn.parser.finalized || this._activeTurn !== turn)
      ) {
        this._pendingGoalMessage = structuredClone({ ...msg, type: msg.type })
        return
      }
      if (turn && msg && typeof msg === 'object' && msg.type === 'result') {
        // A delayed result belongs to its submitted request, never the next parser.
        if (turn.requestId && typeof msg.requestId === 'string' && msg.requestId !== turn.requestId) return
        if (msg.is_error === true && typeof msg.result === 'string') {
          turn.lastErrorText = msg.result
        }
        // billing 侧信道:仅"尚未终态的当前 turn"的 result 且带 server-owned
        // requestId 才发(旧 `!detached` guard 的对位物 —— idle/error 已收尾的
        // turn 不再补发,防撞二次 settle)。emit 先于 parse → billing 先于 final。
        const requestId = msg.requestId
        if (
          typeof requestId === 'string' &&
          requestId.length > 0 &&
          requestId === turn.requestId &&
          this._activeTurn === turn &&
          !turn.parser.finalized
        ) {
          this.emit(
            'billing',
            buildCodexBillingEvent(
              msg,
              requestId,
              this._engineSessionId,
              turn.turnKey,
              turn.usageAttribution,
              { creditExhausted: turn.creditGuard.isExhausted },
            ),
          )
        }
      }
      // fake-SDK RunnerMessage 是 SdkMessage 子集(内核注释明示),cast 内聚在此。
      if (turn) {
        if (this._activeTurn === turn && !turn.parser.finalized) {
          observeCodexMessageModelProgress(turn, msg)
        }
        turn.parser.parse(msg as unknown as SdkMessage)
        // Parser has now chosen the exact segment/block id. Bind the kernel
        // item id to that durable card before the runner emits call_usage.
        observeKernelCardTarget(turn, msg)
      }
    })
  }

  // ── lifecycle ──────────────────────────────────────────────────────────

  start(): Promise<void> {
    return this.kernel.start()
  }

  /** Session-open preheat = spawn + initialize + a fresh volatile thread in the long-lived app-server
   * (no resume/turn/compact RPCs → zero upstream LLM calls / billing). */
  preheat(): Promise<void> {
    return this.kernel.preheat()
  }

  retireIdleForTurn(policy: NonNullable<TurnParams['collabAgentPolicy']>): Promise<void> | undefined {
    if (this._executionTarget.kind !== 'local' || this._activeTurn || this._interrupting ||
        (this._routeTurn && !this._routeTurn.parser.finalized)) return
    return this.kernel.retireIdleForTurn?.(policy)
  }

  private createTurnContext(params: TurnParams) {
    const ctx: CodexTurnContext = {
      ...(params.requestId ? { requestId: params.requestId } : {}),
      parser: null as unknown as CcbMessageParser,
      lastErrorText: null,
      onEvent: params.onEvent,
      cardTargetsByKernelTarget: new Map(),
      latestCallUsageById: new Map(),
      ...(params.turnKey ? { turnKey: params.turnKey } : {}),
      ...(params.usageAttribution
        ? { usageAttribution: { ...params.usageAttribution } }
        : {}),
      creditGuard: null as unknown as CreditBudgetGuard,
      modelProgress: null as unknown as ModelProgressEmitter,
    }
    ctx.modelProgress = new ModelProgressEmitter(
      (phase) => {
        if (this._routeTurn === ctx && !ctx.parser?.finalized) {
          this.emit('model_progress', phase)
        }
      },
      { isFinalized: () => Boolean(ctx.parser?.finalized) || this._routeTurn !== ctx },
    )
    const turnServiceTier = params.readOnly
      ? null
      : normalizeServiceTierForModel(this.kernel.model, params.serviceTier)
    ctx.creditGuard = new CreditBudgetGuard({
      budgetFen: params.creditBudgetFen,
      modelId: () => this.kernel.model,
      agentId: this.agentId,
      // Codex settlement composes agent_cost_overrides and active turn speed tier.
      composeAgentMultiplier: true,
      codexServiceTier: () => turnServiceTier,
      isLive: () => this._activeTurn === ctx && !ctx.parser.finalized,
      onExhausted: () => {
        // Same wire as a user Stop: turn/interrupt. The kernel then emits an
        // `interrupted` result with the partial usage; buildTurnSummary /
        // buildCodexBillingEvent relabel it via creditGuard.isExhausted.
        log.warn('codex turn aborted: credit budget exhausted', {
          sessionKey: this._sessionKey,
          budgetFen: params.creditBudgetFen?.toString(),
        })
        this.kernel.interrupt()
      },
    })
    return { ctx, turnServiceTier }
  }

  submitTurn(params: TurnParams): EngineTurnRun {
    let resolveSummary!: (s: TurnSummary | null) => void
    const summary = new Promise<TurnSummary | null>((res) => {
      resolveSummary = res
    })
    const { ctx, turnServiceTier } = this.createTurnContext(params)
    const { parser, codex } = openTurnExecution({
      toolUseIdToName: params.toolUseIdToName,
      onEvent: (e: SessionStreamEvent) => params.onEvent(e as EngineEvent),
      assistantMessageId: params.assistantMessageId,
      thinkingMessageId: params.thinkingMessageId,
      toolMessageIdFactory: params.toolMessageIdFactory,
      nextDurableEventOrdinal: params.nextDurableEventOrdinal,
      onToolUse: (tool) => {
        ctx.modelProgress.markContentOrTool()
        params.onEvent({ kind: 'tool_use_detected', tool })
      },
      onToolResult: (result) => params.onEvent({ kind: 'tool_result_detected', result }),
      onModelProgress: (phase) => {
        if (phase === 'thinking_start') ctx.modelProgress.markThinkingStart()
        else if (phase === 'thinking_stop') ctx.modelProgress.markThinkingStop()
        else if (phase === 'call_start') ctx.modelProgress.markCallStart()
      },
      onFinish: (result) => {
        ctx.modelProgress.finalize()
        if (this._activeTurn === ctx) this._activeTurn = null
        resolveSummary(result ? buildTurnSummary(result, ctx) : null)
      },
      // 成本 delta 基线:codex result 帧 total_cost_usd 恒 0(计费走 billing
      // 侧信道 + master settle),parser 仍按 CCB 语义 mutate totals —— cost 恒 0
      // delta、turns += 1,与 P1f 前 codex 路径共用 parser 的行为逐字节一致。
      sessionTotals: asCcbSessionTotals(params.sessionTotals),
    })
    ctx.parser = parser
    this._routeTurn = ctx
    // Billing ownership starts before submit can synchronously return a result or Stop.
    this._activeTurn = ctx
    this._interrupting = false
    // kernel.submit() covers the full turn, so do not wait for it to arm
    // stdout routing. InlinePush eligibility is kernel.hasIngestedParentTurn
    // (turn/start ACK), not this microtask or queue/processing.
    if (this._pendingGoalMessage) {
      const pendingGoal = this._pendingGoalMessage
      this._pendingGoalMessage = null
      parser.parse(pendingGoal)
    }
    if (params.consultTurn && params.turnKey) {
      this.kernel.setConsultTurn({
        turnKey: params.turnKey,
        turnIndex: params.consultTurn.turnIndex,
        configVersion: params.consultTurn.configVersion,
      })
    } else {
      this.kernel.setConsultTurn(undefined)
    }
    let submitted: Promise<void>
    try {
      submitted = this.kernel.submit(
        params.input as string | Array<{ type: string; text?: string }>,
        params.requestId,
        params.collabAgentPolicy,
        params.queueTurn,
        params.automaticRetryState,
        params.traceId ?? null,
        params.readOnly === true,
        isPersistentTurn(params.collabAgentPolicy) ? params.serviceTier ?? null : turnServiceTier,
        codex,
      )
    } catch (err) {
      submitted = Promise.reject(err)
    }
    void submitted.catch(() => {
      if (this._activeTurn === ctx) this._activeTurn = null
    })
    return {
      submitted,
      summary,
      end: () => {
        ctx.modelProgress.finalize()
        parser.finish()
      },
      getPartialSnapshot: () => snapshotOf(parser),
      getPhantomSignals: () => ({ ...CODEX_PHANTOM_SIGNALS }),
      get finalized() {
        return parser.finalized
      },
      get pendingToolCalls() {
        return parser.pendingToolCalls
      },
    }
  }

  interrupt(): boolean {
    // Keep the active turn routed until the interrupted terminal result.
    // `_interrupting` already revokes InlinePush eligibility; clearing
    // `_activeTurn` here would also suppress partial-usage billing.
    this._interrupting = true
    return this.kernel.interrupt()
  }

  shutdown(): Promise<void> {
    return this.kernel.shutdown()
  }

  waitForOutputDrain(): Promise<void> {
    return this.kernel.waitForOutputDrain()
  }

  hasNativeFollowupRoom(input: number, window: number, bytes: number): boolean {
    return !!this._threadId && this.kernel.hasNativeFollowupRoom(this._threadId, input, window, bytes)
  }

  compactForHandoff(): Promise<NativeModelHandoffArtifact> {
    return this.kernel.compactForHandoff()
  }

  // ── resume ─────────────────────────────────────────────────────────────

  get nativeSessionId(): string | null {
    return this._threadId
  }

  clearSessionId(): void {
    this._threadId = null
    this.kernel.clearSessionId()
  }

  setResumeSessionId(sessionId: string): void {
    this._threadId = sessionId
    this.kernel.setResumeSessionId(sessionId)
  }

  // ── setters ────────────────────────────────────────────────────────────

  setModel(model: string | undefined): void {
    this.kernel.setModel(model)
  }

  get model(): string | undefined {
    return this.kernel.model
  }

  setEffortLevel(level: string | undefined): void {
    this.kernel.setEffortLevel(level)
  }

  get effortLevel(): string | undefined {
    return this.kernel.effortLevel
  }

  /** OCV5-798: Codex speed tier is sent per turn via turn/start; never restarts app-server. */
  setServiceTier(tier: ServiceTier | null, model: string | undefined): 'unchanged' {
    return this.kernel.setServiceTier(tier, model)
  }

  bindTurnRecall(query: string, allowed: boolean, readIndex: () => Promise<string | null>, delivery?: import('./memoryPromptPolicy.js').HintDelivery) {
    return this.kernel.bindTurnRecall?.(query, allowed, readIndex, delivery)
  }

  needsRestartForConfigChange(
    changes: Parameters<CodexAppServerRunner['needsRestartForConfigChange']>[0],
  ): boolean {
    return typeof this.kernel.needsRestartForConfigChange === 'function'
      ? this.kernel.needsRestartForConfigChange(changes)
      : changes.effortChanged || changes.modelChanged || changes.toolsetsChanged
  }

  get serviceTier(): ServiceTier | null {
    return this.kernel.serviceTier
  }

  /** Intelligent UI(OCV5-361):spawn 时系统提示是否含组件协议(sessionManager 判断开关切换是否需重启)。 */
  clearPromptPrivacy(): void {
    (this.kernel as { clearPromptPrivacy?: () => void }).clearPromptPrivacy?.()
  }
  assertPromptPrivacyStopped(): void {
    const assertStopped = (this.kernel as { assertPromptPrivacyStopped?: () => void }).assertPromptPrivacyStopped
    if (!assertStopped) throw new Error('助手隐私刷新无法核验旧进程状态。')
    assertStopped.call(this.kernel)
  }
  get promptPolicyFingerprint(): string | undefined {
    return (this.kernel as { promptPolicyFingerprint?: string }).promptPolicyFingerprint
  }
  setPromptPrivacy(policy: PromptPrivacyPolicy): void {
    (this.kernel as { setPromptPrivacy?: (p: PromptPrivacyPolicy) => void }).setPromptPrivacy?.(policy)
  }
  get promptIntelligentUi(): IntelligentUiApplied | undefined {
    return (this.kernel as { promptIntelligentUi?: IntelligentUiApplied }).promptIntelligentUi
  }

  setTraceId(traceId: string | undefined): void {
    this.kernel.setTraceId(traceId)
  }

  setGoalState(goal: GoalStateSnapshot | null): Promise<void> {
    return this.kernel.setGoalState(goal)
  }

  updateConfig(config: OpenClaudeConfig): void {
    this.kernel.updateConfig(config)
  }

  setToolsets(toolsets: string[] | undefined): void {
    // codex 内核无 toolset gating(CCB --toolsets 是 CCB 私有概念)。stash 满足
    // 契约 + submit() 的 change-detection 不再触发无谓 shutdown 循环。
    this._toolsets = toolsets
  }

  get toolsets(): string[] | undefined {
    return this._toolsets
  }

  setExecutionTarget(target: ExecutionTarget): void {
    if (target.kind !== 'local') {
      // remote 执行目标是 SubprocessRunner(ssh ControlMaster)私有能力。
      log.warn('codex engine does not support remote execution target; keeping local', {
        requested: target.kind,
      })
      return
    }
    this._executionTarget = target
  }

  get executionTarget(): ExecutionTarget {
    return this._executionTarget
  }

  /** M1b/M2 relay 接线口:master 下发的 per-turn provider 路由覆盖(API relay
   *  账号组)。直通内核;route 变化由内核在下一 turn 判定并自重启进程。 */
  setCodexRoute(route: CodexProviderConfigOverride | null | undefined): void {
    this.kernel.setCodexRoute(route)
  }

  // ── permission ─────────────────────────────────────────────────────────

  sendPermissionResponse(requestId: string, response: unknown): boolean {
    // approvalPolicy=never + sandbox danger-full-access(容器即沙箱);app-server
    // 反向 approval/elicitation 请求在内核 handleLine 内受控 auto-approve。
    return this.kernel.sendPermissionResponse(requestId, response)
  }

  // ── runtime state ──────────────────────────────────────────────────────

  getPartialSnapshot(): PartialSnapshot {
    return this._activeTurn ? snapshotOf(this._activeTurn.parser) : EMPTY_SNAPSHOT
  }

  get pendingToolCalls(): number {
    return this._activeTurn?.parser.pendingToolCalls ?? 0
  }

  get toolWaitUntil(): number | undefined {
    if (this._interrupting || !this.pendingToolCalls || this._activeTurn?.parser.finalized) return undefined
    return this.kernel.toolWaitUntil
  }

  get restingUntil(): number | undefined {
    return this._interrupting ? undefined : this._activeTurn?.rest?.until
  }

  get waitingForUserInput(): boolean {
    return this.kernel.waitingForUserInput
  }

  get isRunning(): boolean {
    return this.kernel.isRunning
  }

  get lastActivityAt(): number {
    return this.kernel.lastActivityAt
  }

  set lastActivityAt(ts: number) {
    this.kernel.lastActivityAt = ts
  }

  getBoundRepoBinding(): { selectionVersion: number; workspaceDir: string } | null {
    return this.kernel.getBoundRepoBinding()
  }

  /**
   * R3 档 A. Notification is only useful while a turn is routing (`_activeTurn`);
   * idle → degrade to ResumeInject. Write failures do not kill app-server.
   */
  async writeDelegateTerminal(
    event: JobTerminal,
    body: string,
  ): Promise<{ ok: boolean; processAlive: boolean; unknown?: boolean }> {
    if (!this.kernel.isRunning) return { ok: false, processAlive: false }
    if (this._interrupting) return { ok: false, processAlive: true }
    const turn = this._activeTurn
    if (!turn || !turn.parser || turn.parser.finalized) return { ok: false, processAlive: true }
    // queue/processing is not ingest; reject after A write would orphan.
    if (this.kernel.hasIngestedParentTurn === false) return { ok: false, processAlive: true }
    return this.kernel.writeDelegateTerminalNotification(
      buildCodexDelegateTerminalNotification(event, body),
    )
  }
}

// ── registry 注册(import 本模块即生效;sessionManager 顶部显式 import)──────
registerEngine('codex', (opts) => {
  if (opts.executionBackend?.kind === 'codex-app-server-v1') {
    throw new Error('CODEX_REMOTE_V1_RETIRED')
  }
  return new CodexAdapter(opts)
})

registerEngineRemoteContext('codex', async ({ opts, promptPolicy, promptOnly }) => {
  let profile: {
    cwd: string
    mcpConfigPath: string | null
    settingsPath: string | null
    disallowedTools: string[]
  }
  let env: NodeJS.ProcessEnv
  let cleanup: () => void
  let refreshMcpCaller: import('../callerIdentity.js').RemoteMcpCallerRefresh | undefined
  let refreshBrokerHook:
    | ((opts?: { readonly force?: boolean; readonly readOnly?: boolean }) => Promise<void>)
    | undefined
  let revokeBrokerHook: (() => void) | undefined
  if (promptOnly) {
    profile = {
      cwd: opts.agentBaseDir,
      mcpConfigPath: null,
      settingsPath: null,
      disallowedTools: [],
    }
    env = {}
    cleanup = () => {}
  } else {
    const sub = new SubprocessRunner(opts)
    if (promptPolicy !== undefined) {
      sub.setPromptPrivacy(promptPolicy)
    }
    const prepared = await sub.prepareRemoteToolContext()
    profile = prepared.profile
    env = prepared.env
    refreshMcpCaller = prepared.refreshMcpCaller
    refreshBrokerHook = prepared.refreshBrokerHook
    revokeBrokerHook = prepared.revokeBrokerHook
    cleanup = prepared.cleanup
  }
  const dir = mkdtempSync(join(tmpdir(), 'oc-codex-rv4-'))
  try {
    let repoSnap: ReturnType<NonNullable<EngineCreateOpts['getRepoSnapshot']>> | null = null
    if (opts.sessionId && opts.getRepoSnapshot) {
      try {
        repoSnap = opts.getRepoSnapshot(opts.sessionId)
      } catch {
        repoSnap = null
      }
    }
    const overrides = await buildCodexLaunchOverrides({
      promptPolicy,
      systemHelpContextFile: opts.systemHelpContextFile,
      agentId: opts.agentId,
      sessionKey: opts.sessionKey,
      persona: opts.persona,
      identityCompat: opts.identityCompat,
      provider: 'codex-native',
      model: opts.model,
      effortLevel: opts.effortLevel,
      sessionDir: dir,
      claudeCodePath: opts.config?.auth?.claudeCodePath,
      gatewayPort: opts.config?.gateway?.port,
      gatewayToken: opts.config?.gateway?.accessToken,
      delegationDepth: opts.delegationDepth,
      repoSnapshot: repoSnap,
      sessionId: opts.sessionId,
      projectId: opts.projectId,
      runContext: opts.runContext,
      frozenProjectContext: opts.frozenProjectContext,
      cwd: opts.agentBaseDir,
      readOnly: false,
      config: opts.config,
      agentToolsets: opts.agentToolsets,
      agentMcpServers: opts.agentMcpServers,
    })
    return {
      profile,
      env,
      refreshMcpCaller,
      refreshBrokerHook,
      revokeBrokerHook,
      platformPrompt: overrides.instructionsContent,
      promptCwd: opts.agentBaseDir,
      promptPolicyFingerprint: overrides.promptPolicyFingerprint,
      promptIntelligentUi: overrides.intelligentUiApplied,
      cleanup,
    }
  } catch (err) {
    cleanup()
    throw err
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* swallow */
    }
  }
})
