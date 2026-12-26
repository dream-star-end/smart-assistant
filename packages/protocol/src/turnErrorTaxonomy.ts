import { MINIMAX_M4_MODEL_ID } from './staticKeyProviders.js'
import type { AutomaticRetryStatus } from './userErrorTypes.js'

/**
 * Turn 错误语义单一权威表(2026-07-18 turn-retry 批,Codex 设计审 v3 PASS)。
 *
 * 背景:错误码→UX 语义此前散在三处手写映射(gateway errorClassify、前端
 * ERROR_LABELS 标题表、前端 friendlyBridgeErrorMessage 正文表),key 集合
 * 互相漂移(upstream_failed 有正文没标题→红卡标题回退「出错了」;capacity
 * 词表缺失→裸串直达用户)。本表收敛为唯一权威:
 *
 *   - **这里只放跨端稳定语义**:retryable / cta / allowPublicServerMessage /
 *     expected / waivable。**展示目录在 userErrorCatalog**(文案/建议动作按本表 key 派生;gateway 的 provider 原文识别正则留在 errorClassify,
 *     server-only)。三方靠契约测试锁 key 集合同源,不靠 import 同一份文案。
 *   - gateway 发出的一切 turn 级错误码(outbound.error.code、tape _errorCode、
 *     bridge error 帧 code)归一化后必须 ∈ 本表;新增码先加表再发帧。
 *   - legacy tape 控制码(大写 ENGINE_ERROR/NO_RESPONSE/…)通过
 *     normalizeTurnErrorCode 映射到小写语义码;**大写原值仍原样持久化**
 *     (免单查询 internalTurnWaive 按大写码精确匹配,不迁移存量)。
 */

/** 红卡/错误气泡的行动引导。前端按枚举渲染按钮,不自由发挥。 */
export type TurnErrorCta =
  /** 精确重发原轮(需 _clientMessageId 命中,见 CTA 硬门) */
  | 'retry'
  /** 重试或切换模型(容量类:同模型稍后可用,换模型立即可用) */
  | 'retry_or_switch'
  | 'topup'
  | 'refresh'
  | 'switch_model'
  | 'relogin'
  /** 上下文超限类:本会话无法继续本轮,引导到新会话延续目标(导航,非重发)。 */
  | 'new_session'
  | 'none'

/** Active durable recovery jobs projected with the exact session timeline snapshot.
 * An omitted list is an older backend; an empty list proves absence only for
 * terminal source rows returned in that same snapshot. No request payload. */
export interface AutomaticTurnRecoverySnapshot {
  retryStatus?: AutomaticRetryStatus
  sourceClientMessageId: string
  rootClientMessageId: string
  clientMessageId: string
  errorCode: string
  mode: 'replay' | 'checkpoint'
  attempt: number
}

export interface TurnErrorSemantics {
  /** 瞬时错误:同请求稍后重试有意义(自动重试资格的必要非充分条件)。 */
  retryable: boolean
  /**
   * 允许在服务端 exact tape 已终态、checkpoint 安全门通过后自动恢复一次。
   * 与 retryable 分开：认证、持久化准入或外部副作用结果未知等场景即便手动
   * 重试有意义，也不能由客户端自行自动执行。
   */
  automaticRecovery?: true
  cta: TurnErrorCta
  /**
   * 帧携带的服务端 message 允许直接展示给用户(白名单;展示侧仍须过
   * 长度 ≤200 字符且非 JSON/堆栈形态的守卫)。缺省 false:未知/上游原文
   * 只进服务端日志与「查看详情」的脱敏摘要。
   */
  allowPublicServerMessage?: boolean
  /** 预期业务态(用户意图/业务规则的正常分支,非故障)。 */
  expected?: boolean
  /**
   * 是否进错误遥测(前端 reportTurnError)。**与 expected 解耦**(Codex 审计
   * R4-5c 裁定):capacity/图片繁忙这类"对单用户是预期态"的码,对平台是
   * 运营故障信号,必须保持上报聚合。缺省 true;只有用户主动行为(停止/
   * 取消)与纯业务规则拒绝(未开通/配置变更)才 false。
   */
  reportable?: boolean
  /** 免单类:命中即走自动免单展示分支(前端 WAIVED_ERROR_CODES 由此派生)。 */
  waivable?: boolean
}

/**
 * key = 归一化语义码(小写 snake_case)。
 * 注释标注每码的发射源,防止"表里有码但无人发射"的僵尸项。
 */
export const TURN_ERROR_TAXONOMY = {
  // ── 计费/配额 ────────────────────────────────────────────
  insufficient_credits: { retryable: false, cta: 'topup', expected: true, reportable: false },
  rate_limited: { retryable: true, automaticRecovery: true, cta: 'retry', expected: true },

  // ── 上游模型服务(errorClassify / codex runner 分类产物)────
  /** 新增:模型容量满载("at capacity"/overloaded/model busy 词族)。 */
  model_capacity: { retryable: true, automaticRecovery: true, cta: 'retry_or_switch', expected: true },
  /** 远端执行节点/通道并发槽位已满(保持独立语义码供前端 isRemoteCapacityExhaustedCode 渲染专属容量黄卡)。 */
  remote_node_profile_capacity_exhausted: {
    retryable: true,
    automaticRecovery: true,
    cta: 'retry_or_switch',
    expected: true,
  },
  remote_lane_capacity_exhausted: {
    retryable: true,
    automaticRecovery: true,
    cta: 'retry_or_switch',
    expected: true,
  },
  upstream_failed: { retryable: true, automaticRecovery: true, cta: 'retry' },
  /** 上游请求超时(errorClassify 词族;历史前端码 upstream_timeout 归并于此)。 */
  upstream_timeout: { retryable: true, automaticRecovery: true, cta: 'retry' },
  network_error: { retryable: true, automaticRecovery: true, cta: 'retry' },
  context_too_long: { retryable: false, cta: 'new_session' },
  request_too_large: { retryable: false, cta: 'none' },
  bad_request: { retryable: false, cta: 'none' },

  // ── 引擎/平台执行 ────────────────────────────────────────
  // CLI observer failure does not prove that model/tools did not execute.
  antigravity_start_observation_failed: { retryable: false, cta: 'none' },
  engine_error: { retryable: true, automaticRecovery: true, cta: 'retry' },
  internal_error: { retryable: true, automaticRecovery: true, cta: 'retry' },
  auth_error: { retryable: false, cta: 'relogin' },
  /** gateway errorClassify: a platform-issued engine credential expired mid-turn
   * (OCV5-556). The next message gets a fresh one, so a manual retry works;
   * automatic recovery would replay the same failure. */
  platform_credential_expired: { retryable: true, cta: 'retry' },
  /** gateway errorClassify: the Box proxy refused the turn with 409
   * BOX_CAPACITY_HELD before any model call (OCV5-649). The session's slot is
   * still held by an earlier run, so automatic recovery only waits on the same
   * hold again; a manual retry after it is released works. */
  box_capacity_held: { retryable: true, cta: 'retry' },
  service_restart: { retryable: true, automaticRecovery: true, cta: 'retry', expected: true },
  // Only retry the metadata read locally, never replay a turn without fresh consent.
  prompt_privacy_unavailable: { retryable: true, cta: 'retry' },
  // Waiting for compaction is owned by submit; a terminal rejection must not trigger another turn.
  session_compact_in_progress: { retryable: true, cta: 'retry', expected: true },
  session_persist_unavailable: { retryable: true, cta: 'retry' },
  /** Soft-deleted conversation. Same-peer retry cannot revive it; restore from
   * the recycle bin (or start a new session) is the only recovery. */
  session_deleted: { retryable: false, cta: 'new_session', expected: true, reportable: false },
  /** 对话历史无法接到当前模型/后端上继续(跨池/后端不兼容等);本轮未开始未计费,
   *  必须新开对话或换回原模型,不可自动恢复或在同会话重试。 */
  new_session_required: {
    retryable: false,
    cta: 'new_session',
    expected: true,
    reportable: false,
    allowPublicServerMessage: true,
  },
  /** gateway 在派发前读不到会话所属项目(主控超时/出错),本轮挂起未执行未计费;
   *  只给手动重试:主控恢复前自动重试只会再挂一次。 */
  project_context_unavailable: { retryable: true, cta: 'retry', allowPublicServerMessage: true },
  /** bridge bindAuthorityTurnDispatch 失败(含 cron-origin 未收养成功)。手动重试走新 dispatch。 */
  durable_dispatch_unavailable: { retryable: true, cta: 'retry' },
  stopped: { retryable: false, cta: 'none', expected: true, reportable: false },
  user_cancelled: { retryable: false, cta: 'none', expected: true, reportable: false },
  system_interrupt: { retryable: false, cta: 'none', expected: true, reportable: false },
  runner_crashed: { retryable: true, automaticRecovery: true, cta: 'retry' },
  remote_lease_expired: { retryable: false, automaticRecovery: true, cta: 'retry' },
  remote_lease_revoked: { retryable: false, cta: 'switch_model' },
  remote_billing_pending: { retryable: false, cta: 'refresh', expected: true },
  remote_receipt_conflict: { retryable: false, cta: 'none' },
  remote_disallowed_item: { retryable: false, cta: 'retry' },
  remote_catalog_drift_on_lane: { retryable: true, automaticRecovery: true, cta: 'retry', expected: true, reportable: false },

  // ── 免单类(tape 大写码归一化后落这里;waive 查询仍用大写原值)──
  model_authority_expired: { retryable: false, automaticRecovery: true, cta: 'retry', waivable: true },
  liveness_timeout: { retryable: false, automaticRecovery: true, cta: 'retry', waivable: true },
  idle_timeout: { retryable: false, automaticRecovery: true, cta: 'retry', waivable: true },
  no_response: { retryable: false, automaticRecovery: true, cta: 'retry', waivable: true },
  phantom_turn: { retryable: false, automaticRecovery: true, cta: 'retry', waivable: true },
  turn_limit: { retryable: false, cta: 'none', waivable: true },

  // ── 模型权威 gate 拒帧(bridge/egress)─────────────────────
  model_config_changed_retry_turn: { retryable: false, cta: 'retry', expected: true, reportable: false },
  /** Antigravity admission is fail-closed when its OAuth client or account pool is unavailable. */
  antigravity_unavailable: { retryable: false, cta: 'switch_model', expected: true, reportable: false },
  model_not_available: { retryable: false, cta: 'switch_model', expected: true, reportable: false },
  unresolved_agent_model: { retryable: false, cta: 'switch_model' },
  admission_restart_unexecuted: { retryable: true, automaticRecovery: true, cta: 'retry', expected: true, reportable: false },
  model_authority_unavailable: { retryable: true, automaticRecovery: true, cta: 'retry' },
  model_catalog_unavailable: { retryable: true, automaticRecovery: true, cta: 'retry' },
  unauthorized_model: { retryable: false, cta: 'switch_model', expected: true, reportable: false },

  // ── 连接/环境(bridge error 帧码归一化产物)────────────────
  unauthorized: { retryable: false, cta: 'relogin' },
  maintenance: { retryable: false, cta: 'none', expected: true, reportable: false },
  conn_kicked: { retryable: true, cta: 'none', expected: true, reportable: false },
  /** 运行环境已重建:重试无效,必须刷新页面(服务端 message 指路,可信展示)。 */
  container_outdated: { retryable: false, cta: 'refresh', allowPublicServerMessage: true },
  err_container: { retryable: true, automaticRecovery: true, cta: 'retry' },
  err_container_timeout: { retryable: true, automaticRecovery: true, cta: 'retry' },
  err_internal: { retryable: true, automaticRecovery: true, cta: 'retry' },
  forbidden: { retryable: false, cta: 'none' },
  err_frame_too_big: { retryable: false, cta: 'none' },
  bad_json: { retryable: false, cta: 'none' },
  bad_sequence: { retryable: true, cta: 'retry' },
  unknown_control: { retryable: false, cta: 'none' },

  // ── 媒体/子系统(服务端已产出用户向原因,白名单展示)────────
  /** 图片生成/编辑上游拒绝(含审核拦截:服务端 message 说明换图/改词)。 */
  image_upstream_rejected: { retryable: false, cta: 'none', allowPublicServerMessage: true },
  image_server_busy: { retryable: true, automaticRecovery: true, cta: 'retry', expected: true },
  voice_upstream_error: { retryable: true, automaticRecovery: true, cta: 'retry' },
  voice_timeout: { retryable: true, automaticRecovery: true, cta: 'retry' },

  // ── 遗留兼容(新 bridge 不再发射;归一化仍认,防旧 master 回滚窗残帧)──
  codex_turn_busy: { retryable: true, cta: 'none', expected: true, reportable: false },
  codex_pool_busy: { retryable: true, automaticRecovery: true, cta: 'retry', expected: true, reportable: false },
  codex_route_unavailable: { retryable: true, automaticRecovery: true, cta: 'retry', expected: true, reportable: false },
  codex_container_recycled: { retryable: true, automaticRecovery: true, cta: 'retry', expected: true, reportable: false },
  codex_billing: { retryable: true, cta: 'retry' },
  /** 历史前端码(与 upstream_failed 语义重复,仅存量会话水合可见)。 */
  upstream_error: { retryable: true, automaticRecovery: true, cta: 'retry' },
} as const satisfies Record<string, TurnErrorSemantics>

export type TurnErrorCode = keyof typeof TURN_ERROR_TAXONOMY

/**
 * legacy 大写 tape/终态控制码 → 语义码。
 * **只用于展示/语义判定;持久化与免单查询继续用大写原值**(internalTurnWaive
 * 按 _errorCode=ANY('{NO_RESPONSE,PHANTOM_TURN,…}') 精确匹配存量,不迁移)。
 */
const LEGACY_CODE_ALIASES: Record<string, TurnErrorCode> = {
  ENGINE_ERROR: 'engine_error',
  AUTH_ERROR: 'auth_error',
  MODEL_AUTHORITY_EXPIRED: 'model_authority_expired',
  NO_RESPONSE: 'no_response',
  PHANTOM_TURN: 'phantom_turn',
  LIVENESS_TIMEOUT: 'liveness_timeout',
  IDLE_TIMEOUT: 'idle_timeout',
  TURN_LIMIT: 'turn_limit',
  USER_CANCELLED: 'user_cancelled',
  RUNNER_CRASHED: 'runner_crashed',
  // Rolling compatibility: older gateways emitted three implementation-
  // specific labels for the same unexpected runner loss.  Recovery policy
  // must not depend on which side of a rolling deploy finalized the tape.
  RUNNER_ERROR: 'runner_crashed',
  RUNNER_INTERRUPTED: 'runner_crashed',
  TURN_SUBMIT_FAILED: 'runner_crashed',
  CODEX_ERROR: 'engine_error',
  INSUFFICIENT_CREDITS: 'insufficient_credits',
  DURABLE_DISPATCH_UNAVAILABLE: 'durable_dispatch_unavailable',
  SESSION_DELETED: 'session_deleted',
  NEW_SESSION_REQUIRED: 'new_session_required',
  CC5_BACKEND_REQUIRES_NEW_SESSION: 'new_session_required',
  CC5_BACKEND_SCOPE_CHANGED_NEW_CHAT_REQUIRED: 'new_session_required',
  CC5_BACKEND_SCOPE_CHANGED: 'new_session_required',
  CC5_TEST_REMOTE_RESUME_UNSUPPORTED: 'new_session_required',
  ERR_INSUFFICIENT_CREDITS: 'insufficient_credits',
  UNAUTHORIZED_MODEL: 'unauthorized_model',
  MAINTENANCE: 'maintenance',
  ERR_CONN_KICKED: 'conn_kicked',
  CONN_KICKED: 'conn_kicked',
  ERR_BACKPRESSURE: 'conn_kicked',
  RATE_LIMITED: 'rate_limited',
  UPSTREAM_FAILED: 'upstream_failed',
  SINK_STAGE_FAILED: 'session_persist_unavailable',
  AUTOMATIC_RETRY_EXHAUSTED: 'engine_error',
  API_TIMEOUT: 'upstream_timeout',
  UPSTREAM_401: 'auth_error',
  UPSTREAM_403: 'forbidden',
  UPSTREAM_429: 'rate_limited',
  UPSTREAM_5XX: 'upstream_failed',
  STALE_RESUME_ID: 'engine_error',
  ANTIGRAVITY_MODEL_NOT_ALLOWED: 'unauthorized_model',
  ANTIGRAVITY_BUDGET_EXHAUSTED: 'insufficient_credits',
  ANTIGRAVITY_ROUTE_EXPIRED: 'upstream_failed',
  ANTIGRAVITY_ROUTE_BUSY: 'rate_limited',
  ANTIGRAVITY_AUX_ROUTE_BUSY: 'rate_limited',
  ANTIGRAVITY_MODEL_COOLING_DOWN: 'model_capacity',
  ANTIGRAVITY_MODEL_RETIRED: 'model_not_available',
  ANTIGRAVITY_AUTH_REQUIRED: 'auth_error',
  ANTIGRAVITY_AUTH_UNAVAILABLE: 'upstream_failed',
  ANTIGRAVITY_CREDENTIAL_EXPIRED: 'platform_credential_expired',
  ANTIGRAVITY_UPSTREAM_UNAVAILABLE: 'upstream_failed',
  ANTIGRAVITY_PRICING_UNAVAILABLE: 'internal_error',
  ANTIGRAVITY_METERING_UNAVAILABLE: 'internal_error',
  ANTIGRAVITY_AUTHORITY_UNAVAILABLE: 'model_authority_unavailable',
  ANTIGRAVITY_NOT_CONFIGURED: 'model_not_available',
  ANTIGRAVITY_EMPTY_RUN: 'engine_error',
  ANTIGRAVITY_SWARM_DEADLOCKED: 'engine_error',
  REMOTE_NODE_MEMORY_EXHAUSTED: 'model_capacity',
  REMOTE_NODE_TASKS_EXHAUSTED: 'model_capacity',
}

/**
 * 归一化任意来源的错误码(帧 code / tape _errorCode / bridge 码)到语义码。
 * 未知码返回小写原串(调用方可用 isKnownTurnErrorCode 判定后走兜底 UX),
 * 空值返回 'unknown'。
 */
export function normalizeTurnErrorCode(raw: unknown): string {
  const s = String(raw ?? '').trim()
  if (!s) return 'unknown'
  const alias = LEGACY_CODE_ALIASES[s.toUpperCase()]
  if (alias) return alias
  return s.toLowerCase()
}

export function isKnownTurnErrorCode(code: string): code is TurnErrorCode {
  return Object.prototype.hasOwnProperty.call(TURN_ERROR_TAXONOMY, code)
}

/** 语义查询:未知码按"不可自动重试、无 CTA、不可信 message"保守兜底。 */
export function turnErrorSemantics(code: string): TurnErrorSemantics {
  if (isKnownTurnErrorCode(code)) return TURN_ERROR_TAXONOMY[code]
  return { retryable: false, cta: 'none' }
}

/** Exact automatic-recovery policy. Unknown and merely-manually-retryable
 * codes stay false. */
export function supportsAutomaticTurnRecovery(code: string): boolean {
  return turnErrorSemantics(normalizeTurnErrorCode(code)).automaticRecovery === true
}

const SILENT_AUTOMATIC_RECOVERY_CODES = new Set([
  'liveness_timeout',
  'idle_timeout',
  'no_response',
  'phantom_turn',
])

export function isSilentAutomaticRecoveryError(code: string): boolean {
  return SILENT_AUTOMATIC_RECOVERY_CODES.has(normalizeTurnErrorCode(code))
}

/** A narrow, versioned allow-list for evidence that a failed turn advanced
 * beyond a silent first-event stall. Generic runtime/status/error metadata is
 * intentionally ignored. Any model text, tool boundary or non-zero token
 * observation keeps the ordinary recovery budget available. */
export function hasMeaningfulAutomaticRecoveryProgress(records: readonly unknown[]): boolean {
  return recordsShowProgress(records,
    /(?:input|output|cacheRead|cacheWrite|cacheCreation|reasoning|total)[_]?tokens/i, () => false)
}

/** Usage counters of one call or one turn, matched whole: `maxOutputTokens`
 * and `contextWindow` are model limits, not usage. */
const TURN_USAGE_TOKEN_KEY =
  /^(?:input|output|total|reasoning|reasoning_?output|cache_?read(?:_?input)?|cache_?write|cache_?creation(?:_?input)?)_?tokens$/i

/** OCV5-571 (#75f47e31): the same evidence restricted to this turn. Claude
 * Code's closing `result` event carries `modelUsage`, summed over the whole
 * CLI session (it repeated the first turn's 52k cache tokens on every empty
 * recovery) and listing `maxOutputTokens`; this turn's own count is its
 * `usage`, which stays here. */
function hasCurrentTurnRecoveryProgress(records: readonly unknown[]): boolean {
  return recordsShowProgress(records, TURN_USAGE_TOKEN_KEY, (key) => key === 'modelUsage')
}

function recordsShowProgress(records: readonly unknown[], tokenKey: RegExp,
  skipKey: (key: string) => boolean): boolean {
  let progressed = false
  const seen = new Set<unknown>()
  const visit = (value: unknown): void => {
    if (progressed || !value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    const row = value as Record<string, unknown>
    const role = typeof row.role === 'string' ? row.role : ''
    const terminalError = row._isError === true ||
      typeof row._errorCode === 'string' || typeof row.errorCode === 'string'
    if (
      !terminalError &&
      (role === 'assistant' || role === 'thinking') &&
      typeof row.text === 'string' && row.text.trim().length > 0
    ) {
      progressed = true
      return
    }
    if (
      role === 'tool' || row.kind === 'tool_use' || row.type === 'tool_use' ||
      row.kind === 'tool_result' || row.type === 'tool_result' ||
      row._leftoverTruncated === true
    ) {
      progressed = true
      return
    }
    for (const [key, nested] of Object.entries(row)) {
      if (skipKey(key)) continue
      if (
        tokenKey.test(key) &&
        typeof nested === 'number' && Number.isFinite(nested) && nested > 0
      ) {
        progressed = true
        return
      }
      visit(nested)
    }
  }
  for (const record of records) visit(record)
  return progressed
}

/** Runner-loss codes that are individually recoverable (a respawn usually
 * works) but become a self-inflicted loop when the replacement process is
 * torn down again before producing anything. Two consecutive zero-progress
 * losses is the signature of that loop (INC 2026-09-04: gateway recycle →
 * SIGKILL → RUNNER_CRASHED → respawn → recycle …, 10/10 attempts burnt in
 * 60s). One extra attempt over the silent-stall rule keeps a genuine one-off
 * crash recoverable. */
const RUNNER_LOSS_NO_PROGRESS_CODES = new Set([
  'runner_crashed',
  'service_restart',
])
export const RUNNER_LOSS_NO_PROGRESS_PAUSE_ATTEMPT = 2

export function isRunnerLossAutomaticRecoveryError(code: string): boolean {
  return RUNNER_LOSS_NO_PROGRESS_CODES.has(normalizeTurnErrorCode(code))
}

/**
 * Leftover SERVICE_RESTART is a continuation checkpoint only when the tape
 * itself has no semantic progress. A live official-cc that already produced
 * assistant/tool/token output must not be recovered into a new child that
 * the control plane then SIGKILLs (OCV5-241: yellow 「任务已中断」 while the
 * runner is still billing Anthropic).
 *
 * Empty completed + leftover restart still returns true: that is the genuine
 * deploy-kill-before-output case.
 */
export function allowUnsafeAutomaticCheckpoint(input: {
  status: string
  errorCode: string
  leftoverBacked: boolean
  records: readonly unknown[]
}): boolean {
  if (
    input.records.some(
      (r) =>
        Boolean(r) &&
        typeof r === 'object' &&
        !Array.isArray(r) &&
        (r as Record<string, unknown>)._leftoverTruncated === true,
    )
  ) {
    return false
  }
  if (modelPlaneFailureAfterSettledTools(input.errorCode, input.records)) return true
  if (hasMeaningfulAutomaticRecoveryProgress(input.records)) return false
  if (input.status === 'completed') return true
  return input.leftoverBacked &&
    normalizeTurnErrorCode(input.errorCode) === 'service_restart'
}

/** OCV5-317 (#b6df9aee): a model call that fails *between* tool steps leaves
 * every tool finished and its result in the native session. A checkpoint
 * continuation never re-runs those tools: the resume prompt starts a new model
 * call over the persisted results and requires an observable-state check
 * before any repeated write. Requiring per-tool effect proof here sent every
 * Box Claude turn that had used Bash to a manual 「从断点继续」 card.
 * Only model-plane failures qualify (runner loss/restart keep their own
 * rules), and only when no tool, delegate or permission is still open. */
const MODEL_PLANE_CHECKPOINT_CODES = new Set([
  'upstream_failed',
  'upstream_error',
  'upstream_timeout',
  'network_error',
  'rate_limited',
  'model_capacity',
  'engine_error',
])

function topLevelNonTerminal(row: Record<string, unknown>): boolean {
  for (const key of ['kind', 'status', 'outcome']) {
    const value = row[key]
    if (typeof value === 'string' && NON_TERMINAL_RECOVERY_STATES.has(value.toLowerCase())) {
      return true
    }
  }
  return false
}

// Exact engine result objects are stronger evidence than a completed envelope.
// Do not inspect input/command/text or parse strings: a Bash output mentioning
// a business status is not itself a pending tool execution.
function structuredResultNonTerminal(value: unknown, seen = new Set<unknown>()): boolean {
  if (!value || typeof value !== 'object' || seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) return value.some((item) => structuredResultNonTerminal(item, seen))
  const row = value as Record<string, unknown>
  return topLevelNonTerminal(row) ||
    Object.values(row).some((item) => structuredResultNonTerminal(item, seen))
}

function settledToolHasNonTerminalState(row: Record<string, unknown>): boolean {
  return topLevelNonTerminal(row) || structuredResultNonTerminal(row.outputJson) ||
    structuredResultNonTerminal(row._toolEffect)
}

function childToolsSettled(value: unknown): boolean {
  if (!Array.isArray(value)) return true
  return value.every((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return true
    const child = item as Record<string, unknown>
    if (child.kind === 'tool_use' &&
      (child._completed !== true || settledToolHasNonTerminalState(child))) {
      return false
    }
    return childToolsSettled(child.childBlocks)
  })
}

/** Checkpoints admitted only by modelPlaneFailureAfterSettledTools get a
 * shorter automatic budget: a failure that repeats on a fresh continuation
 * call is deterministic, and the user should see the card instead of ten
 * automatic bubbles. */
export const SETTLED_TOOLS_CHECKPOINT_RETRY_MAX = 3

export function modelPlaneFailureAfterSettledTools(
  errorCode: string,
  records: readonly unknown[],
): boolean {
  if (!MODEL_PLANE_CHECKPOINT_CODES.has(normalizeTurnErrorCode(errorCode))) return false
  const observed = new Set<string>()
  const settled = new Set<string>()
  let sawTool = false
  for (const raw of records) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const record = raw as Record<string, unknown>
    const role = record.role
    if (role === 'tool') {
      sawTool = true
      const id = toolObservationId(record)
      if (!id || record._completed !== true || settledToolHasNonTerminalState(record)) return false
      settled.add(id)
    } else if (role === 'agent-group' || role === 'delegate-progress') {
      sawTool = true
      if (record._completed !== true || topLevelNonTerminal(record) ||
        !childToolsSettled(record.childBlocks)) return false
    } else if (role === 'permission') {
      if (record._resolved !== true) return false
    } else if (role === 'runtime-event') {
      if (topLevelNonTerminal(record)) return false
    }
    if (record.kind === 'tool_use' || record.type === 'tool_use') {
      const id = toolObservationId(record)
      if (!id) return false
      observed.add(id)
    }
  }
  return sawTool && [...observed].every((id) => settled.has(id))
}

/** Claude Code's own "API Error: <status> …" result row: the CLI reports a
 * failed request as an assistant message, but no model produced it. */
function isCliApiErrorRow(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return row.role === 'assistant' && typeof row.text === 'string' &&
    /^API Error: [1-5][0-9]{2}\b/.test(row.text.trim())
}

/** OCV5-322: an automatic recovery that failed with a model-plane error
 * before any model output (only the CLI's own "API Error" row) is repeating a
 * deterministic failure; it gets the short settled-tools budget instead of
 * ten back-to-back retries. */
export function emptyRecoveryRepeatsModelPlaneFailure(input: {
  errorCode: string
  currentAttempt: number
  records: readonly unknown[]
}): boolean {
  if (input.currentAttempt < 1) return false
  if (!MODEL_PLANE_CHECKPOINT_CODES.has(normalizeTurnErrorCode(input.errorCode))) return false
  // Its text is not output; any usage it carries still counts as progress.
  // Only this turn's usage counts (OCV5-571); the other gates keep the wider rule.
  return !hasCurrentTurnRecoveryProgress(
    input.records.map((record) => isCliApiErrorRow(record)
      ? { ...(record as Record<string, unknown>), text: '' } : record),
  )
}

/** Call this *before* the `checkpoint && !checkpointSafe` bypass.
 * Safe checkpoints with live official-cc output still schedule `--resume`
 * (OCV5-241). Only SERVICE_RESTART is gated; other completed-error
 * checkpoints stay on the existing path.
 *
 * Callers must pass leftover live-frame records as well as tape records.
 * Unpublished tapes look empty even when leftover frames already have
 * assistant/tool/token progress (OCV5-242). Successful upstream usage is
 * an independent live-runner signal. */
export function shouldDeclineLiveServiceRestartRecovery(input: {
  errorCode: string
  records: readonly unknown[]
  leftoverRecords?: readonly unknown[]
  hasSuccessfulUpstreamUsage?: boolean
}): boolean {
  if (normalizeTurnErrorCode(input.errorCode) !== 'service_restart') return false
  if (input.hasSuccessfulUpstreamUsage === true) return true
  return hasMeaningfulAutomaticRecoveryProgress([
    ...input.records,
    ...(input.leftoverRecords ?? []),
  ])
}

/** The master owns the one checkpoint retry for a failed M4 stream. Do not
 * infer this from a provider family: M3, aliases and local engines differ. */
export function usesM4StreamRecovery(model: unknown): boolean {
  return typeof model === 'string' && model.trim().toLowerCase() === MINIMAX_M4_MODEL_ID.toLowerCase()
}

/** OCV5-1345: execution evidence and useful recovery progress are different.
 * Thinking and input usage still forbid unsafe replay. They must not buy
 * another 400k-token continuation after the first recovery also failed.
 * Inspect only this turn's projected records, never previous tool history
 * embedded in runtime diagnostics. This can only STOP automatic dispatch. */
export function shouldPauseM4Recovery(input: {
  model: unknown
  errorCode: string
  currentAttempt: number
  records: readonly unknown[]
}): boolean {
  if (input.currentAttempt < 1 || !usesM4StreamRecovery(input.model)) return false
  const code = normalizeTurnErrorCode(input.errorCode)
  if (!MODEL_PLANE_CHECKPOINT_CODES.has(code) && !isSilentAutomaticRecoveryError(code)) return false
  for (const item of input.records) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    if (row.role === 'tool' || row.role === 'agent-group' || row.role === 'delegate-progress' ||
        row.role === 'permission' || row.type === 'tool_use' || row.kind === 'tool_use' ||
        row.type === 'tool_result' || row.kind === 'tool_result') return false
    if (row.role === 'assistant' && !isSyntheticOrTerminalErrorRow(row) &&
        typeof row.text === 'string' && row.text.trim()) return false
  }
  return true
}

export function shouldPauseSilentAutomaticRecovery(input: {
  errorCode: string
  currentAttempt: number
  records: readonly unknown[]
}): boolean {
  if (isSilentAutomaticRecoveryError(input.errorCode)) {
    return input.currentAttempt >= 1 &&
      !hasMeaningfulAutomaticRecoveryProgress(input.records)
  }
  if (isRunnerLossAutomaticRecoveryError(input.errorCode)) {
    return input.currentAttempt >= RUNNER_LOSS_NO_PROGRESS_PAUSE_ATTEMPT &&
      !hasMeaningfulAutomaticRecoveryProgress(input.records)
  }
  return false
}

export function shouldResetNativeSessionForRecovery(input: {
  errorCode: string
  currentAttempt: number
  records: readonly unknown[]
}): boolean {
  return input.currentAttempt === 0 &&
    isSilentAutomaticRecoveryError(input.errorCode) &&
    !hasMeaningfulAutomaticRecoveryProgress(input.records)
}

/** Errors whose authoritative terminal code proves execution never crossed a
 * local tool/effect boundary. An empty tape is otherwise ambiguous after a
 * runner/process loss and must not be replayed automatically. */
const PRE_EXECUTION_AUTOMATIC_RECOVERY_CODES: ReadonlySet<TurnErrorCode> = new Set([
  // These are emitted by the control plane before a runner/tool can start.
  // Model/upstream/network errors are deliberately absent: the same code can
  // also occur on a continuation after a tool, so an empty tape alone cannot
  // prove that no external effect happened.
  'admission_restart_unexecuted',
  'model_authority_unavailable',
  'model_catalog_unavailable',
  'codex_pool_busy',
  'codex_route_unavailable',
  'codex_container_recycled',
])

export function supportsAutomaticRecoveryWithoutCheckpoint(code: string): boolean {
  const normalized = normalizeTurnErrorCode(code)
  return isKnownTurnErrorCode(normalized) &&
    PRE_EXECUTION_AUTOMATIC_RECOVERY_CODES.has(normalized)
}

/** Model-plane failures that can be an upstream rejection of the first call.
 * Runner-loss and silent-stall codes stay out: an empty tape after a crash
 * does not prove that no tool ran. */
const EMPTY_EXECUTION_REPLAY_CODES: ReadonlySet<string> = new Set([
  'engine_error',
  'rate_limited',
  'upstream_failed',
  'upstream_error',
  'upstream_timeout',
  'network_error',
  'model_capacity',
])

/** Box CLI names for "the upstream refused before any model output". The
 * gateway often rewrites these to engine_error; either form is the same fact. */
const EMPTY_EXECUTION_RAW_CODES: ReadonlySet<string> = new Set([
  'BOX_CLI_UPSTREAM_REFUSED',
  'BOX_CLI_UPSTREAM_RATE_LIMITED',
  'BOX_UPSTREAM_REFUSED',
  'BOX_UPSTREAM_RATE_LIMITED',
])

/** Remote-pool admission checks that fail synchronously in `relay.admitTurn()`
 * (or during relay drain) before any driver call or tool invocation can start.
 * Unlike generic `RUNNER_CRASHED`, these prove zero execution occurred and make
 * replaying the user's original prompt safe (OCV5-1267). */
const REMOTE_PRE_EXECUTION_REJECTION_RE =
  /(?:^|[^A-Z0-9_])(REMOTE_CATALOG_DRIFT_ON_LANE|REMOTE_ADMIT_BUSY_OR_CLOSED|REMOTE_RELAY_DRAINING)(?:$|[^A-Z0-9_])/

/** Gateway-synthesized terminal error audit rows (`retainTerminalError` in
 * `turnTerminal.ts`) are persisted on every crashed/interrupted turn so the
 * tape retains the terminal code/detail. They are NOT execution progress and
 * must not flip an empty crash into a fake checkpoint continuation (OCV5-1267). */
function isGatewayTerminalErrorRuntimeEvent(record: Record<string, unknown>): boolean {
  if (record.role !== 'runtime-event') return false
  const rawEvent = record._runtimeEvent
  if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) return false
  const event = rawEvent as Record<string, unknown>
  if (event.type !== 'terminal_error') return false
  if (record._runtimeSource !== undefined && record._runtimeSource !== 'gateway') return false
  return true
}

function hasProvenPreExecutionRemoteAdmissionRejection(records: readonly unknown[]): boolean {
  for (const item of records) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    if (isGatewayTerminalErrorRuntimeEvent(row)) {
      const event = row._runtimeEvent as Record<string, unknown>
      if (typeof event.detail === 'string' && REMOTE_PRE_EXECUTION_REJECTION_RE.test(event.detail)) {
        return true
      }
    }
    if (row.role === 'assistant' && isSyntheticOrTerminalErrorRow(row)) {
      if (typeof row._errorDetail === 'string' && REMOTE_PRE_EXECUTION_REJECTION_RE.test(row._errorDetail)) {
        return true
      }
    }
  }
  return false
}

const TOOL_USE_PAYLOAD = /["']?(?:kind|type)["']?\s*[:=]\s*["']tool_use\b/i

function isSyntheticOrTerminalErrorRow(row: Record<string, unknown>): boolean {
  if (row._isError === true) return true
  if (typeof row._errorCode === 'string' || typeof row.errorCode === 'string') return true
  if (row.is_api_error_message === true) return true
  if (row.model === '<synthetic>') return true
  const message = row.message
  if (message && typeof message === 'object' && !Array.isArray(message)) {
    const nested = message as Record<string, unknown>
    if (nested.model === '<synthetic>') return true
    if (nested.is_api_error_message === true) return true
  }
  return isCliApiErrorRow(row)
}

/** True only when every record is noise from a refusal: no tool, delegate,
 * permission, real assistant/thinking text, or this-turn token. A string that
 * merely looks like a tool_use payload fails closed. `modelUsage` is the CLI
 * session total and is ignored, same as OCV5-571. */
function provenNoToolNoOutput(records: readonly unknown[]): boolean {
  let executed = false
  const seen = new Set<unknown>()
  const visit = (value: unknown, underRealAssistant: boolean): void => {
    if (executed) return
    if (typeof value === 'string') {
      if (TOOL_USE_PAYLOAD.test(value)) executed = true
      return
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item, underRealAssistant)
      return
    }
    const row = value as Record<string, unknown>
    const role = typeof row.role === 'string' ? row.role : ''
    const kind = typeof row.kind === 'string' ? row.kind : ''
    const type = typeof row.type === 'string' ? row.type : ''
    if (
      role === 'tool' || role === 'agent-group' || role === 'delegate-progress' || role === 'permission' ||
      kind === 'tool_use' || type === 'tool_use' || kind === 'tool_result' || type === 'tool_result' ||
      kind === 'permission' || type === 'permission'
    ) {
      executed = true
      return
    }
    const synthetic = isSyntheticOrTerminalErrorRow(row)
    const realAssistant = !synthetic && (
      role === 'assistant' || role === 'thinking' || kind === 'thinking' || type === 'thinking'
    )
    if (
      (underRealAssistant || realAssistant) &&
      typeof row.text === 'string' && row.text.trim().length > 0
    ) {
      executed = true
      return
    }
    const nextReal = underRealAssistant || realAssistant
    for (const [key, nested] of Object.entries(row)) {
      if (key === 'modelUsage') continue
      if (
        TURN_USAGE_TOKEN_KEY.test(key) &&
        typeof nested === 'number' && Number.isFinite(nested) && nested > 0
      ) {
        executed = true
        return
      }
      visit(nested, nextReal)
    }
  }
  for (const record of records) visit(record, false)
  return !executed
}

/** Resend original user text only when execution provably never started (`hasSuccessfulUpstreamUsage`
 * checked by caller; recovery children never rewritten). Matches model-plane empty refusals,
 * `remote_catalog_drift_on_lane`, or legacy `runner_crashed` with proven pre-execution admission rejection. */
export function shouldReplayOriginalAfterEmptyExecution(input: {
  errorCode: string
  records: readonly unknown[]
  sourceIsAutomaticRecovery?: boolean
  hasSuccessfulUpstreamUsage?: boolean
}): boolean {
  if (input.sourceIsAutomaticRecovery === true) return false
  if (input.hasSuccessfulUpstreamUsage === true) return false
  const raw = String(input.errorCode ?? '').trim()
  const normalized = normalizeTurnErrorCode(raw)
  const codeMatches =
    EMPTY_EXECUTION_REPLAY_CODES.has(normalized) ||
    EMPTY_EXECUTION_RAW_CODES.has(raw) ||
    normalized === 'remote_catalog_drift_on_lane' ||
    (normalized === 'runner_crashed' && hasProvenPreExecutionRemoteAdmissionRejection(input.records))
  if (!codeMatches) return false
  return provenNoToolNoOutput(input.records)
}

function stableTurnRecoveryHash(value: string): string {
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < value.length; i++) {
    hash ^= BigInt(value.charCodeAt(i))
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return hash.toString(36)
}

/** Attempt zero is the original submission. Gateway and durable recovery
 * consume the same root counter, never five attempts per layer. */
export const AUTOMATIC_TURN_RETRY_LIMIT = 5
export const AUTOMATIC_TURN_RETRY_DELAY_MS = 30_000

/** Legacy wire/tape discriminator. Preserve it for old clients and history;
 * never use this compatibility ceiling as the scheduling budget. */
export const AUTOMATIC_TURN_RETRY_MAX = 10

export function turnRecoveryAttemptIdentity(
  sessionId: string,
  rootClientMessageId: string,
  attempt: number,
): { clientMessageId: string; idempotencyKey: string } {
  const safeAttempt = Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : 1
  // Preserve the deployed first-hop identity for rolling compatibility. Later
  // attempts bind the immutable root plus the exact monotonic attempt.
  const material = safeAttempt === 1
    ? `${sessionId}\0${rootClientMessageId}`
    : `${sessionId}\0${rootClientMessageId}\0${safeAttempt}`
  const hash = stableTurnRecoveryHash(material)
  return {
    clientMessageId: `m-recover-${hash}`,
    idempotencyKey: `recover-turn-${hash}`,
  }
}

/** Browser/master shared deterministic identity for one recovery child of one
 * failed client turn. Durable admission, not a tab-local TTL, owns dedup. */
export function turnRecoveryIdentity(
  sessionId: string,
  sourceClientMessageId: string,
): { clientMessageId: string; idempotencyKey: string } {
  return turnRecoveryAttemptIdentity(sessionId, sourceClientMessageId, 1)
}

/** Read the highest durable retry attempt for one recovery root. Tape payloads
 * may expose raw runtime events, hydrated rows, or the terminal assistant
 * stamp retained when runtime events were compacted into an opaque batch. */
export function maxAutomaticTurnRetryAttempt(
  records: readonly unknown[],
  rootClientMessageId: string,
): number {
  let maxAttempt = 0
  const visit = (value: unknown, seen: Set<unknown>): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item, seen)
      return
    }
    const row = value as Record<string, unknown>
    if (
      row._automaticRetryRootClientMessageId === rootClientMessageId &&
      row._automaticRetryMax === AUTOMATIC_TURN_RETRY_MAX &&
      typeof row._automaticRetryAttempt === 'number' &&
      Number.isSafeInteger(row._automaticRetryAttempt) &&
      row._automaticRetryAttempt >= 1 &&
      row._automaticRetryAttempt <= AUTOMATIC_TURN_RETRY_MAX
    ) {
      maxAttempt = Math.max(maxAttempt, row._automaticRetryAttempt)
    }
    if (
      row.type === 'retry_status' &&
      row.rootClientMessageId === rootClientMessageId &&
      row.max === AUTOMATIC_TURN_RETRY_MAX &&
      typeof row.attempt === 'number' &&
      Number.isSafeInteger(row.attempt) &&
      row.attempt >= 1 &&
      row.attempt <= AUTOMATIC_TURN_RETRY_MAX
    ) {
      maxAttempt = Math.max(maxAttempt, row.attempt)
    }
    for (const nested of Object.values(row)) visit(nested, seen)
  }
  const seen = new Set<unknown>()
  for (const record of records) visit(record, seen)
  return maxAttempt
}

const NON_TERMINAL_RECOVERY_STATES = new Set([
  'in_progress',
  'executing',
  'incomplete',
  'pending',
  'queued',
  'unknown',
])

function containsNonTerminalRecoveryState(
  value: unknown,
  seen: Set<unknown> = new Set(),
): boolean {
  if (typeof value === 'string') {
    return /["']?(?:kind|status|outcome)["']?\s*[:=]\s*["']?(?:in_progress|executing|incomplete|pending|queued|unknown)\b/i
      .test(value)
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) {
    return value.some((item) => containsNonTerminalRecoveryState(item, seen))
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (
      /^(?:kind|status|outcome)$/i.test(key) &&
      typeof nested === 'string' &&
      NON_TERMINAL_RECOVERY_STATES.has(nested.toLowerCase())
    ) {
      return true
    }
    if (containsNonTerminalRecoveryState(nested, seen)) return true
  }
  return false
}

function recoveryChildToolsAreTerminal(value: unknown): boolean {
  if (!Array.isArray(value)) return true
  return value.every((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return true
    const child = item as Record<string, unknown>
    if (
      child.kind === 'tool_use' &&
      (
        child._completed !== true ||
        containsNonTerminalRecoveryState(child) ||
        !hasAuthoritativeToolEffect(child)
      )
    ) {
      return false
    }
    return recoveryChildToolsAreTerminal(child.childBlocks)
  })
}

/** A completed-looking tool result is not sufficient evidence for automatic
 * continuation: Bash/MCP/browser/third-party adapters can have committed an
 * external effect before the runtime disappeared.  Only the Gateway may
 * attach this registry proof, after the owning adapter has either declared
 * the operation read-only or durably committed its downstream idempotency
 * key.  Unknown/legacy records deliberately remain manual-reconcile. */
function hasAuthoritativeToolEffect(record: Record<string, unknown>): boolean {
  const raw = record._toolEffect
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const effect = raw as Record<string, unknown>
  return effect.authority === 'gateway-v1' &&
    typeof effect.registryEntrySha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(effect.registryEntrySha256) &&
    effect.outcome === 'completed' &&
    (effect.safety === 'read_only' || effect.safety === 'idempotency_committed')
}

function isDurableRecoveryProcessRecord(record: Record<string, unknown>): boolean {
  const role = record.role
  if (role === 'runtime-event') {
    return !isGatewayTerminalErrorRuntimeEvent(record)
  }
  if (
    role === 'thinking' ||
    role === 'tool' ||
    role === 'agent-group' ||
    role === 'delegate-progress' ||
    role === 'permission'
  ) {
    return true
  }
  return (
    role === 'assistant' &&
    !record._errorCode &&
    typeof record.text === 'string' &&
    record.text.trim().length > 0
  )
}

function recoveryRecordIsSafe(record: Record<string, unknown>): boolean {
  if (
    (
      record.role === 'tool' ||
      record.role === 'agent-group' ||
      record.role === 'delegate-progress' ||
      record.role === 'permission' ||
      record.role === 'runtime-event'
    ) &&
    containsNonTerminalRecoveryState(record)
  ) {
    return false
  }
  if (record.role === 'permission' && record._resolved !== true) return false
  if (
    record.role === 'tool' &&
    (record._completed !== true || !hasAuthoritativeToolEffect(record))
  ) {
    return false
  }
  if (
    (record.role === 'agent-group' || record.role === 'delegate-progress') &&
    (
      record._completed !== true ||
      !recoveryChildToolsAreTerminal(record.childBlocks)
    )
  ) {
    return false
  }
  return true
}

function toolObservationId(record: Record<string, unknown>): string | null {
  for (const key of ['toolUseId', 'tool_use_id', 'blockId', 'id']) {
    if (typeof record[key] === 'string' && record[key].length > 0) return record[key]
  }
  return null
}

/** Match every durable tool-use observation to a completed Gateway-stamped
 * effect record. This closes the crash window where a raw runtime block was
 * persisted but the summarized `role:tool` record never materialized. */
function observedToolEffectsAreProven(records: readonly Record<string, unknown>[]): boolean {
  const observed = new Set<string>()
  const proven = new Set<string>()
  let unboundObservation = false
  const visit = (value: unknown, seen: Set<unknown>): void => {
    if (typeof value === 'string') {
      if (/["']?(?:kind|type)["']?\s*[:=]\s*["']tool_use\b/i.test(value)) {
        unboundObservation = true
      }
      return
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item, seen)
      return
    }
    const row = value as Record<string, unknown>
    const isObservation = row.kind === 'tool_use' || row.type === 'tool_use'
    const isSummary = row.role === 'tool'
    if (isObservation || isSummary) {
      const id = toolObservationId(row)
      if (isObservation) {
        if (id) observed.add(id)
        else unboundObservation = true
      }
      if (
        id &&
        row._completed === true &&
        !containsNonTerminalRecoveryState(row) &&
        hasAuthoritativeToolEffect(row)
      ) {
        proven.add(id)
      }
    }
    for (const nested of Object.values(row)) visit(nested, seen)
  }
  const seen = new Set<unknown>()
  for (const record of records) visit(record, seen)
  return !unboundObservation && [...observed].every((id) => proven.has(id))
}

/**
 * Browser and master shared assessment of exact finalized tape records.
 * The browser uses it for UX; the master repeats it over authoritative PG
 * bytes before admission, so forged recovery metadata cannot make an unknown
 * external outcome executable.
 */
export function assessTurnRecoveryTape(records: readonly unknown[]): {
  mode: 'checkpoint' | 'replay'
  checkpointSafe: boolean
} {
  const structured = records.filter(
    (record): record is Record<string, unknown> =>
      !!record && typeof record === 'object' && !Array.isArray(record),
  )
  return {
    mode: structured.some(isDurableRecoveryProcessRecord) ? 'checkpoint' : 'replay',
    checkpointSafe:
      structured.every(recoveryRecordIsSafe) &&
      observedToolEffectsAreProven(structured),
  }
}

/**
 * A remote lease may expire in the gap between tool delivery and its
 * terminal receipt. Both scheduling and admission must inspect the union:
 * a complete tape alone cannot disprove an open call in the live tail.
 * Never replay the original prompt on loss of a remote lease.
 */
export function unsafeRemoteLeaseCheckpoint(code: string, records: readonly unknown[]): boolean {
  if (normalizeTurnErrorCode(code) !== 'remote_lease_expired') return false
  if (!hasMeaningfulAutomaticRecoveryProgress(records) ||
      records.some(r => (r as { _leftoverTruncated?: unknown } | null)?._leftoverTruncated === true)) return true
  const assessment = assessTurnRecoveryTape(records)
  return assessment.mode !== 'checkpoint' || !assessment.checkpointSafe
}

/** 派生集合(前端 EXPECTED_TURN_ERR_CODES / WAIVED_ERROR_CODES 的权威源)。 */
const _taxonomyView: Record<string, TurnErrorSemantics> = TURN_ERROR_TAXONOMY
export const EXPECTED_TURN_ERROR_CODES: ReadonlySet<string> = new Set(
  Object.keys(_taxonomyView).filter((k) => _taxonomyView[k].expected === true),
)
export const WAIVED_TURN_ERROR_CODES: ReadonlySet<string> = new Set(
  Object.keys(_taxonomyView).filter((k) => _taxonomyView[k].waivable === true),
)
/** 不进错误遥测的码(前端 reportTurnError 豁免集;与 expected 解耦,见字段注释)。 */
export const REPORT_EXEMPT_TURN_ERROR_CODES: ReadonlySet<string> = new Set(
  Object.keys(_taxonomyView).filter((k) => _taxonomyView[k].reportable === false),
)

/**
 * allowPublicServerMessage 码的展示守卫:长度与形态约束(≤200 字符、
 * 非 JSON/堆栈/内部串形态)。两端(gateway 组帧、前端渲染)都必须调用;
 * 不通过则回退按码文案。
 */
export function isDisplayableServerMessage(message: unknown): message is string {
  if (typeof message !== 'string') return false
  const s = message.trim()
  if (!s || s.length > 200) return false
  if (/^[\[{]/.test(s)) return false
  if (/"(?:error|errors|status|code)"\s*:|\bat\s+\S+\s*\(|https?:\/\//i.test(s)) return false
  return true
}
