/**
 * Pure types and helper functions shared across Pi adapter modules (`gateway-engines`, L2).
 */
import type { GoalStateSnapshot, TurnTokenUsageSnapshot } from '@openclaude/protocol'
import type { PassiveStageTiming } from '../passiveStageTiming.js'
import type { ClassifiedErrorCode } from '../errorClassify.js'
import { renderCcbGoalPrompt } from '../goalPrompt.js'
import type { TurnParams } from './engineAdapter.js'
import type {
  EngineExternalBillingEvent,
  PartialSnapshot,
  PhantomSignals,
  SegmentRecord,
  TurnSummary,
  TurnToolEntry,
} from './engineEvents.js'
import type { ModelProgressEmitter } from './modelProgressEmitter.js'
import type { PiPlatformProjection } from './piPlatform.js'
import {
  classifyEngineError,
  type EngineTerminalErrorClass,
  type OcpEngineErrorClassification,
  type OcpErrorAction,
} from './ocpErrorClassifier.js'
import { BINARY_BLOCK_OMITTED_NOTICE, isBinaryInputBlock } from './promptInput.js'

export type { EngineTerminalErrorClass, OcpEngineErrorClassification, OcpErrorAction }

const PI_VALID_THINKING_LEVELS = new Set([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])
export const EMPTY_PI_SIGNALS: PhantomSignals = { apiState: 'unknown', skipReason: null }

export interface PiImageContent {
  type: 'image'
  data: string
  mimeType: string
}

export interface PiUsageTotals {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  totalTokens: number
  cost: number
}

export interface PiTurnContext {
  timing: PassiveStageTiming
  params: TurnParams
  startedAt: number
  turnSeq: number
  assistantText: string
  thinkingText: string
  assistantSegments: SegmentRecord[]
  thinkingSegments: SegmentRecord[]
  lastWasText: boolean
  lastWasThinking: boolean
  messageSeq: number
  streamedTextByIndex: Map<number, string>
  streamedThinkingByIndex: Map<number, string>
  toolIdByContentIndex: Map<number, string>
  currentCallTargetIds: Set<string>
  completedUsage: PiUsageTotals
  currentMessageUsage: PiUsageTotals
  lastEmittedTurnUsageKey: string
  lastEmittedCallUsageKey: string
  tools: Map<string, {
    entry: TurnToolEntry
    startedAt: number
    detectedEmitted: boolean
    /** Undefined before execution; null for a real execution with no trusted budget. */
    waitUntil?: number | null
  }>
  toolWaitBudgetMs?: PiPlatformProjection['toolWaitBudgetMs']
  pendingToolIds: Set<string>
  executingToolIds: Set<string>
  currentMessageToolIds: Set<string>
  numTurns: number
  stopReason: string | null
  sawAgentEnd: boolean
  promptDispatched: boolean
  terminal: boolean
  abandoned: boolean
  interrupted: boolean
  interruptReason: 'user' | 'system' | null
  abortFallbackTimer: NodeJS.Timeout | null
  inCompaction: boolean
  inAutoRetryBackoff: boolean
  awaitingModelStream: boolean
  streamChunkSeenInMessage: boolean
  streamStallTimer: NodeJS.Timeout | null
  streamStallDetail: string | null
  errorDetail: string | null
  errorKindOverride: 'auth' | 'model_authority' | 'other' | null
  errorClassOverride: ClassifiedErrorCode | null
  modelProgress: ModelProgressEmitter
  resolveSummary: (summary: TurnSummary | null) => void
}

export interface PiTurnSettlementHost {
  clearActiveIf(ctx: PiTurnContext): void
  emitExternalBilling(event: EngineExternalBillingEvent): void
  syncStreamWatchdog?(ctx: PiTurnContext): void
}

export function emptyUsage(): PiUsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    cost: 0,
  }
}

export function addUsage(a: PiUsageTotals, b: PiUsageTotals): PiUsageTotals {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    cost: a.cost + b.cost,
  }
}

export function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function safeCost(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

export function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * Parse Pi `Usage` record (`{ input, output, cacheRead, cacheWrite, totalTokens, cost }`).
 * Per Pi `message-types.md`, `reasoning` is already included in `output` — do not add twice.
 */
export function parsePiUsage(raw: unknown): PiUsageTotals {
  const obj = recordOf(raw)
  if (!obj) return emptyUsage()
  const inputTokens = safeCount(obj.input ?? obj.inputTokens ?? obj.input_tokens)
  const outputTokens = safeCount(obj.output ?? obj.outputTokens ?? obj.output_tokens)
  const cacheReadTokens = safeCount(
    obj.cacheRead ?? obj.cacheReadTokens ?? obj.cache_read_input_tokens ?? obj.cache_read_tokens,
  )
  const cacheCreationTokens = safeCount(
    obj.cacheWrite ??
      obj.cacheCreationTokens ??
      obj.cache_creation_input_tokens ??
      obj.cache_write_tokens,
  )
  const reportedTotal = safeCount(obj.totalTokens ?? obj.total_tokens)
  const costObj = recordOf(obj.cost)
  const cost = costObj ? safeCost(costObj.total) : safeCost(obj.cost)
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalTokens:
      reportedTotal || inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
    cost,
  }
}

export function toTurnTokenUsageSnapshot(u: PiUsageTotals): TurnTokenUsageSnapshot {
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheReadTokens: u.cacheReadTokens,
    cacheCreationTokens: u.cacheCreationTokens,
    totalTokens: u.totalTokens,
    ...(u.cost > 0 ? { cost: u.cost } : {}),
  }
}

export function usageKey(u: PiUsageTotals): string {
  return `${u.inputTokens}:${u.outputTokens}:${u.cacheReadTokens}:${u.cacheCreationTokens}:${u.totalTokens}`
}

export function normalizePiEffort(effort: string | undefined): string | undefined {
  if (!effort) return undefined
  const lower = effort.trim().toLowerCase()
  if (!lower) return undefined
  if (lower === 'extra_high' || lower === 'extra-high') return 'xhigh'
  if (lower === 'med') return 'medium'
  return PI_VALID_THINKING_LEVELS.has(lower) ? lower : undefined
}

/**
 * Split OpenClaude `TurnParams['input']` into Pi RPC `message` text and native `images[]`.
 */
export function extractPiPromptInput(
  input: TurnParams['input'],
  goal: GoalStateSnapshot | null = null,
): { message: string; images: PiImageContent[] } {
  const goalText = renderCcbGoalPrompt(goal)
  if (typeof input === 'string') {
    return { message: goalText ? `${goalText}\n\n${input}` : input, images: [] }
  }
  const textParts: string[] = []
  const images: PiImageContent[] = []
  for (const block of input) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
      continue
    }
    if (block.type === 'image') {
      const source = recordOf(block.source)
      if (
        source &&
        source.type === 'base64' &&
        typeof source.data === 'string' &&
        source.data.length > 0
      ) {
        const mime =
          (typeof source.media_type === 'string' && source.media_type.trim()) ||
          (typeof source.mimeType === 'string' && source.mimeType.trim()) ||
          'image/png'
        images.push({ type: 'image', data: source.data, mimeType: mime })
        continue
      }
      if (typeof block.data === 'string' && block.data.length > 0) {
        const mime =
          (typeof block.mimeType === 'string' && block.mimeType.trim()) ||
          (typeof block.media_type === 'string' && block.media_type.trim()) ||
          (typeof block.mime_type === 'string' && block.mime_type.trim()) ||
          'image/png'
        images.push({ type: 'image', data: block.data, mimeType: mime })
        continue
      }
      continue
    }
    if (isBinaryInputBlock(block)) {
      textParts.push(BINARY_BLOCK_OMITTED_NOTICE)
      continue
    }
    const serialized = asText(block)
    if (serialized) textParts.push(serialized)
  }
  const body = textParts.filter((p) => p.length > 0).join('\n')
  const message = goalText ? (body ? `${goalText}\n\n${body}` : goalText) : body
  return { message, images }
}

export function renderPiToolResult(result: unknown): string {
  if (typeof result === 'string') return result
  const obj = recordOf(result)
  if (!obj) return asText(result)
  if (Array.isArray(obj.content)) {
    const parts: string[] = []
    for (const item of obj.content) {
      const rec = recordOf(item)
      if (rec?.type === 'text' && typeof rec.text === 'string') parts.push(rec.text)
      else if (rec?.type === 'image') parts.push('[image]')
      else if (item !== undefined && item !== null) parts.push(asText(item))
    }
    if (parts.length > 0) return parts.join('\n')
  }
  if (typeof obj.output === 'string') return obj.output
  if (typeof obj.text === 'string') return obj.text
  return asText(result)
}

export function classifyPiUnavailable(detail: string): 'auth' | 'quota' | null {
  // Check quota / rate-limit / monthly allowance BEFORE auth heuristics so that
  // Google AI Ultra 429 messages mentioning "Switch to a Gemini API key (https://aistudio.google.com/apikey)"
  // are classified as quota exhaustion (rate_limited / QUOTA_UNAVAILABLE) rather than auth_error.
  if (
    /\b429\b|quota|rate.?limit|usage limit|resource_exhausted|credits? exhausted|reached your .{0,40}allowance|monthly .{0,30}allowance/i.test(
      detail,
    )
  ) {
    return 'quota'
  }
  if (
    /尚未登录|auth login|run \/login|not logged in|no models available|unauthorized|forbidden|invalid.?cred|invalid[ _-]?(?:x-)?api[ _-]?key|missing[ _-]?(?:x-)?api[ _-]?key|authentication[ _-]?(?:error|failed|required)|\bauth_error\b|\binvalid_grant\b|\bunauthorized_client\b|sign-in is no longer valid|token.{0,16}(?:expired|invalid|revoked)|credentials?.{0,16}(?:expired|invalid|missing|rejected)|\b401\b|\b403\b/i.test(
      detail,
    )
  ) {
    return 'auth'
  }
  return null
}

export function isPiStaleResumeError(detail: string): boolean {
  if (!detail) return false
  return /session\s+(file\s+)?not\s+found|no\s+session\s+found|cannot\s+open\s+session|failed\s+to\s+load\s+session/i.test(
    detail,
  )
}

/**
 * Detect Pi CLI's interactive cross-project confirmation abort when `--session <id>`
 * resolves to a session whose header `cwd` differs from the process working directory.
 * In non-interactive `--mode rpc`, stdin carries JSON-RPC rather than `y`, so Pi logs
 * `Session found in different project: ... Fork this session into current directory? [y/N] Aborted.`
 * and exits 0.
 */
export function isPiDifferentProjectResumeError(detail: string): boolean {
  if (!detail) return false
  return /session\s+found\s+in\s+different\s+project|fork\s+this\s+session\s+into\s+current\s+directory/i.test(
    detail,
  )
}

/**
 * OCP-03 structured 4-class error classifier for Pi engine failures.
 * Converges Pi-specific auth/quota/stale-resume diagnostics and generic `'other'`/`'unknown'`
 * errors deterministically into `PERMANENT | RETRYABLE | REAUTH | RESYNC`.
 */
export function classifyPiOcpError(
  detail: string | Error | null | undefined,
  opts?: { readonly code?: string | null; readonly statusCode?: number | null },
): OcpEngineErrorClassification {
  const rawMessage =
    typeof detail === 'string'
      ? detail
      : detail instanceof Error
        ? detail.message
        : ''
  const errnoCode =
    opts?.code ??
    (detail instanceof Error && typeof (detail as NodeJS.ErrnoException).code === 'string'
      ? (detail as NodeJS.ErrnoException).code
      : undefined)
  const cause = detail instanceof Error ? (detail as Error & { cause?: unknown }).cause : undefined

  if (isPiStaleResumeError(rawMessage) || isPiDifferentProjectResumeError(rawMessage)) {
    return classifyEngineError({
      message: rawMessage,
      code: errnoCode ?? 'STALE_RESUME_ID',
      statusCode: opts?.statusCode,
      engine: 'pi',
      cause,
    })
  }
  const unavail = rawMessage ? classifyPiUnavailable(rawMessage) : null
  if (unavail === 'quota') {
    return classifyEngineError({
      message: rawMessage,
      code: errnoCode ?? 'RATE_LIMITED',
      statusCode: opts?.statusCode ?? 429,
      engine: 'pi',
      cause,
    })
  }
  if (unavail === 'auth') {
    return classifyEngineError({
      message: rawMessage,
      code: errnoCode ?? 'AUTH_ERROR',
      statusCode: opts?.statusCode,
      engine: 'pi',
      cause,
    })
  }
  return classifyEngineError({
    message: rawMessage || null,
    code: errnoCode,
    statusCode: opts?.statusCode,
    engine: 'pi',
    cause,
  })
}

export function classifyPiTurnError(
  ctx: Pick<
    PiTurnContext,
    'errorDetail' | 'interrupted' | 'interruptReason' | 'errorKindOverride' | 'errorClassOverride'
  >,
): OcpEngineErrorClassification | null {
  if (ctx.interrupted && ctx.interruptReason === 'user') {
    return classifyEngineError({
      code: 'USER_CANCELLED',
      message: ctx.errorDetail ?? 'USER_CANCELLED: Pi turn cancelled',
      engine: 'pi',
    })
  }
  if (ctx.interrupted) {
    return classifyEngineError({
      code: 'UPSTREAM_FAILED',
      message: ctx.errorDetail ?? 'Pi turn interrupted by system',
      engine: 'pi',
    })
  }
  if (ctx.errorKindOverride === 'model_authority') {
    return classifyEngineError({
      message: ctx.errorDetail ?? 'model authority mismatch',
      engine: 'pi',
    })
  }
  if (ctx.errorKindOverride === 'auth' || ctx.errorClassOverride === 'auth_error') {
    return classifyEngineError({
      code: 'AUTH_ERROR',
      message: ctx.errorDetail ?? 'Pi auth error',
      engine: 'pi',
    })
  }
  if (ctx.errorClassOverride === 'upstream_timeout') {
    return classifyEngineError({
      code: 'UPSTREAM_TIMEOUT',
      message: ctx.errorDetail ?? 'Pi stream stalled',
      engine: 'pi',
    })
  }
  return ctx.errorDetail !== null ? classifyPiOcpError(ctx.errorDetail) : null
}

export function snapshotPiTurn(ctx: PiTurnContext | null): PartialSnapshot {
  if (!ctx) {
    return {
      assistantText: '',
      thinkingText: '',
      completedTools: [],
      assistantSegments: [],
      thinkingSegments: [],
      runtimeEvents: [],
    }
  }
  return {
    assistantText: ctx.assistantText,
    thinkingText: ctx.thinkingText,
    completedTools: [...ctx.tools.values()].map(({ entry }) => ({ ...entry })),
    assistantSegments: ctx.assistantSegments.map((s) => ({ ...s })),
    thinkingSegments: ctx.thinkingSegments.map((s) => ({ ...s })),
    runtimeEvents: [],
  }
}

export function clearPiAbortTimer(ctx: PiTurnContext): void {
  if (ctx.abortFallbackTimer) {
    clearTimeout(ctx.abortFallbackTimer)
    ctx.abortFallbackTimer = null
  }
}

export function clearPiStreamStallTimer(ctx: PiTurnContext): void {
  if (ctx.streamStallTimer) {
    clearTimeout(ctx.streamStallTimer)
    ctx.streamStallTimer = null
  }
}

export function envMs(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

const UNEXECUTED_TOOL_DISCARDED_NOTICE = '流式输出中断，未执行该工具调用'

export function beginAssistantMessage(ctx: PiTurnContext): void {
  ctx.messageSeq += 1
  ctx.errorDetail = null
  ctx.inAutoRetryBackoff = false
  ctx.awaitingModelStream = true
  ctx.streamChunkSeenInMessage = false
  ctx.currentMessageToolIds.clear()
  ctx.streamedTextByIndex.clear()
  ctx.streamedThinkingByIndex.clear()
  ctx.toolIdByContentIndex.clear()
  ctx.currentCallTargetIds.clear()
  ctx.currentMessageUsage = emptyUsage()
  ctx.lastEmittedCallUsageKey = ''
}

export function discardUnexecutedCurrentMessageTools(
  ctx: PiTurnContext,
  reason = UNEXECUTED_TOOL_DISCARDED_NOTICE,
): void {
  for (const id of ctx.currentMessageToolIds) {
    const rec = ctx.tools.get(id)
    // agent_end can retire an execution before auto_retry_start. A tool that
    // actually ran must never be relabelled as a discarded model proposal.
    if (ctx.executingToolIds.has(id) || rec?.waitUntil !== undefined) continue
    ctx.pendingToolIds.delete(id)
    if (rec && !rec.entry.completed) {
      ctx.tools.delete(id)
      ctx.params.onEvent({
        kind: 'block',
        block: {
          kind: 'tool_result',
          toolUseBlockId: id,
          toolName: rec.entry.toolName,
          isError: true,
          output: reason,
          preview: reason,
        },
      })
    }
  }
  ctx.currentMessageToolIds.clear()
}

export function ensureAssistantMessageStarted(ctx: PiTurnContext): void {
  if (ctx.messageSeq === 0) beginAssistantMessage(ctx)
}

export function appendText(ctx: PiTurnContext, text: string): void {
  if (!text) return
  ctx.modelProgress.markContentOrTool()
  ctx.lastWasThinking = false
  if (!ctx.lastWasText) {
    ctx.assistantSegments.push({
      index: ctx.assistantSegments.length,
      text: '',
      ts: Date.now(),
      eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
    })
  }
  ctx.lastWasText = true
  ctx.assistantText += text
  const segment = ctx.assistantSegments.at(-1)!
  segment.text += text
  const messageIdBase = ctx.params.assistantMessageId
  const messageId = messageIdBase ? `${messageIdBase}-s${segment.index}` : undefined
  if (messageId) ctx.currentCallTargetIds.add(messageId)
  ctx.params.onEvent({
    kind: 'block',
    block: { kind: 'text', text, ...(messageId ? { messageId } : {}) },
  })
}

export function appendThinking(ctx: PiTurnContext, text: string): void {
  if (!text) return
  ctx.modelProgress.markThinkingStart()
  ctx.lastWasText = false
  if (!ctx.lastWasThinking) {
    ctx.thinkingSegments.push({
      index: ctx.thinkingSegments.length,
      text: '',
      ts: Date.now(),
      eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
    })
  }
  ctx.lastWasThinking = true
  ctx.thinkingText += text
  const segment = ctx.thinkingSegments.at(-1)!
  segment.text += text
  const messageIdBase = ctx.params.thinkingMessageId
  const messageId = messageIdBase ? `${messageIdBase}-s${segment.index}` : undefined
  if (messageId) ctx.currentCallTargetIds.add(messageId)
  ctx.params.onEvent({
    kind: 'block',
    block: { kind: 'thinking', text, ...(messageId ? { messageId } : {}) },
  })
}
