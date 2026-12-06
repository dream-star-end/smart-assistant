/**
 * Shared types and pure token-usage / synthetic-result helpers for
 * `ccbMessageParser.ts` (`gateway-engines` L2, matching `ccb*.ts`).
 */
import type { TurnTokenUsageSnapshot, UpstreamRetryHint } from '@openclaude/protocol'
import type {
  DurableRuntimeEvent,
  EngineTurnPhase,
  SegmentRecord,
  SessionStreamEvent,
  TurnRetryMeta,
  TurnToolEntry,
} from './engine/engineEvents.js'
import type { ClassifiedErrorCode } from './errorClassify.js'

/**
 * Gateway 权威终态码(wire OutboundError.code 的预分类子集)。engine 底座只发射
 * user_cancelled;其余由 gateway 编排层在 engine 边界之外盖章。
 */
export type GatewayTerminalErrorCode =
  | 'user_cancelled'
  | 'runner_crashed'
  | 'service_restart'
  | 'engine_error'
  | 'auth_error'
  | 'session_persist_unavailable'

/** error 事件的 gateway 侧加宽形状(errorCode 扩到 GatewayTerminalErrorCode)。 */
export type GatewayEngineErrorEvent = Omit<
  Extract<SessionStreamEvent, { kind: 'error' }>,
  'errorCode'
> & {
  errorCode?: GatewayTerminalErrorCode
}

export type GatewayTurnPhase = EngineTurnPhase

/** Main-agent model progress observed on the stream before any visible block. */
export type ModelProgressPhase = 'call_start' | 'thinking_start' | 'thinking_stop'
export type GatewayStreamEvent = SessionStreamEvent

/** 校验底座 fake-SDK retrying 状态携带的 retry 载荷;形状非法返回 null。 */
export function normalizeTurnRetry(raw: unknown): TurnRetryMeta | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const { attempt, max, delayMs, retryAt } = r
  if (
    typeof attempt !== 'number' ||
    !Number.isFinite(attempt) ||
    attempt < 1 ||
    typeof max !== 'number' ||
    !Number.isFinite(max) ||
    max < 1 ||
    typeof delayMs !== 'number' ||
    !Number.isFinite(delayMs) ||
    delayMs < 0 ||
    typeof retryAt !== 'number' ||
    !Number.isFinite(retryAt) ||
    retryAt < 0
  ) {
    return null
  }
  return {
    attempt: Math.floor(attempt),
    max: Math.floor(max),
    delayMs: Math.floor(delayMs),
    retryAt: Math.floor(retryAt),
  }
}

/** Accumulated turn result stats */
export interface TurnResult {
  /** Safe metadata from an API-error terminal only; never from message content. */
  retryHint?: Readonly<UpstreamRetryHint>
  cost: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  totalTokens: number
  assistantText: string
  /** Main-agent thinking text accumulated this turn from thinking_delta events. */
  thinkingText: string
  /** True if CCB marked the result as an error (e.g. API failure) */
  isError: boolean
  /** 底座在 result 帧上现场预分类的结构化错误码(codex runner 产物)。 */
  errorClass?: ClassifiedErrorCode
  errorDetail?: string
  /** Anthropic API stop_reason from CCB's result row; null when absent. */
  stopReason: string | null
  /** Stock Claude Code's result-level terminal_reason. CCB normally omits it. */
  terminalReason?: string
  /** num_turns from CCB result row, for diagnostics. null when absent. */
  numTurns: number | null
  /** True when CCB's result row indicates `--resume` session id no longer exists on disk. */
  staleResumeId: boolean
  /** Top-level tool calls that completed within this turn, in tool_result arrival order. */
  tools: TurnToolEntry[]
  /** Per-segment assistant text rows between tool_use boundaries. */
  assistantSegments: SegmentRecord[]
  /** Per-segment thinking rows between tool_use boundaries. */
  thinkingSegments: SegmentRecord[]
  /** Exact ordered engine/protocol messages observed during this turn. */
  runtimeEvents: DurableRuntimeEvent[]
}

export const TOKEN_USAGE_KEYS = {
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  cacheReadTokens: 'cache_read_input_tokens',
  cacheCreationTokens: 'cache_creation_input_tokens',
} as const

function safeTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

export function tokenUsagePatch(raw: unknown): Partial<TurnTokenUsageSnapshot> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const patch: Partial<TurnTokenUsageSnapshot> = {}
  for (const [field, key] of Object.entries(TOKEN_USAGE_KEYS) as Array<
    [keyof typeof TOKEN_USAGE_KEYS, (typeof TOKEN_USAGE_KEYS)[keyof typeof TOKEN_USAGE_KEYS]]
  >) {
    const value = safeTokenCount(obj[key])
    if (value !== undefined) patch[field] = value
  }
  const total = safeTokenCount(obj.total_tokens)
  if (total !== undefined) patch.totalTokens = total
  return Object.keys(patch).length > 0 ? patch : null
}

export function mergeTokenUsage(
  base: TurnTokenUsageSnapshot,
  patch: Partial<TurnTokenUsageSnapshot>,
): TurnTokenUsageSnapshot {
  const merged = { ...base, ...patch }
  if (patch.totalTokens === undefined) {
    merged.totalTokens =
      (merged.inputTokens ?? 0) +
      (merged.outputTokens ?? 0) +
      (merged.cacheReadTokens ?? 0) +
      (merged.cacheCreationTokens ?? 0)
  }
  return merged
}

/**
 * Detect stock official-cc (`claude` 2.1.x) startup bookkeeping result frames
 * emitted when `--resume` cleans up an orphaned background task before reading
 * the newly submitted user message from stdin (OCV5-1074).
 */
export function isSyntheticTaskNotificationEmptyResult(msg: unknown): boolean {
  if (!msg || typeof msg !== 'object') return false
  const raw = msg as Record<string, unknown>
  if (raw.type !== 'result') return false
  if (raw.is_error === true) return false
  if (raw.subtype !== undefined && raw.subtype !== 'success') return false
  const origin = raw.origin
  if (
    !origin ||
    typeof origin !== 'object' ||
    (origin as { kind?: unknown }).kind !== 'task-notification'
  ) {
    return false
  }
  if (raw.num_turns !== 0) return false
  if (raw.duration_api_ms !== undefined && raw.duration_api_ms !== 0) return false
  if (raw.stop_reason !== undefined && raw.stop_reason !== null) return false
  if (typeof raw.result === 'string' && raw.result.length > 0) return false
  if (raw.result !== undefined && raw.result !== null && typeof raw.result !== 'string')
    return false
  if (Array.isArray(raw.errors) && raw.errors.length > 0) return false
  if (
    Object.prototype.hasOwnProperty.call(raw, 'structured_output') &&
    raw.structured_output !== undefined
  ) {
    return false
  }
  const usagePatch = tokenUsagePatch(raw.usage)
  if (usagePatch) {
    const merged = mergeTokenUsage({ totalTokens: 0 }, usagePatch)
    if (merged.totalTokens > 0) return false
  }
  return true
}
