import { createHash } from 'node:crypto'
import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import type { TurnParams } from './engineAdapter.js'
import type {
  EngineBillingEvent,
  EngineExternalBillingEvent,
  PartialSnapshot,
  PhantomSignals,
  SegmentRecord,
  TurnSummary,
  TurnToolEntry,
} from './engineEvents.js'
import type { EngineCreateOpts } from './registry.js'
import type { ClassifiedErrorCode } from '../errorClassify.js'
import { prepareBoundedPrompt } from './boundedPrompt.js'
import {
  CURSOR_MAX_PROMPT_ARG_BYTES,
  CURSOR_MAX_TURN_PAYLOAD_BYTES,
  validateCursorFinalPrompt,
  validateCursorTurnPayload,
  type CursorTurnLaunchInput,
} from './cursorResumeId.js'
import {
  finalUsageMeta,
  parseCursorSlotResults,
  textOf,
  type ReportedUsage,
} from './cursorStreamParser.js'

export const REQUEST_ID_RE = /^[0-9a-f]{32}$/
export const EMPTY_SIGNALS: PhantomSignals = { apiState: 'unknown', skipReason: null }

export interface TurnCtx {
  params: TurnParams
  startedAt: number
  proc: ChildProcessByStdio<null, Readable, Readable> | null
  assistantText: string
  thinkingText: string
  assistantSegments: SegmentRecord[]
  thinkingSegments: SegmentRecord[]
  tools: Map<string, TurnToolEntry>
  pending: Set<string>
  startedTools: Map<string, number>
  silentToolIds: Set<string>
  presentOptionsCount: number
  stderr: string
  terminal: boolean
  procClosed: boolean
  abandoned: boolean
  resolveDrain: (() => void) | null
  interrupted: boolean
  creditExhausted: boolean
  error: string | null
  resultSeen: boolean
  resultDetail: string | null
  usage?: ReportedUsage
  assistantPartialText: string
  pendingAssistantText: string | null
  assistantSegmentClosed: boolean
  thinkingSegmentClosed: boolean
  lastContentKind: 'text' | 'thinking' | null
  contextDir: string | null
  revokeBrokerHook: (() => void) | null
  rawToSafeToolId: Map<string, string>
  safeToRawToolId: Map<string, string>
  fallbackToolSequence: number
  sessionIdEmitted: boolean
  promptInputsKey: string | null
  elidedPlatformContext: boolean
  resolve: (value: TurnSummary | null) => void
}

export function createTurnCtx(
  params: TurnParams,
  resolve: (value: TurnSummary | null) => void,
): TurnCtx {
  return {
    params, startedAt: Date.now(), proc: null,
    assistantText: '', thinkingText: '', assistantSegments: [], thinkingSegments: [],
    tools: new Map(), pending: new Set(), startedTools: new Map(), silentToolIds: new Set(),
    presentOptionsCount: 0, stderr: '', terminal: false, procClosed: false, abandoned: false,
    resolveDrain: null, interrupted: false, creditExhausted: false, error: null,
    resultSeen: false, resultDetail: null, assistantPartialText: '', pendingAssistantText: null,
    assistantSegmentClosed: false, thinkingSegmentClosed: false, lastContentKind: null,
    contextDir: null, revokeBrokerHook: null, rawToSafeToolId: new Map(), safeToRawToolId: new Map(),
    fallbackToolSequence: 0, sessionIdEmitted: false, promptInputsKey: null,
    elidedPlatformContext: false, resolve,
  }
}

export function snapshotOf(ctx: TurnCtx | null): PartialSnapshot {
  if (!ctx) {
    return {
      assistantText: '', thinkingText: '', completedTools: [],
      assistantSegments: [], thinkingSegments: [], runtimeEvents: [],
    }
  }
  return {
    assistantText: ctx.assistantText,
    thinkingText: ctx.thinkingText,
    completedTools: [...ctx.tools.values()].map((v) => structuredClone(v)),
    assistantSegments: ctx.assistantSegments.map((v) => ({ ...v })),
    thinkingSegments: ctx.thinkingSegments.map((v) => ({ ...v })),
    runtimeEvents: [],
  }
}

export function totalTokensOf(usage: ReportedUsage | undefined): number {
  if (!usage) return 0
  return (
    (usage.input_tokens ?? 0) +
    (usage.output_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  )
}

export function safeToolId(ctx: TurnCtx, rawId: string): string {
  const existing = ctx.rawToSafeToolId.get(rawId)
  if (existing) return existing
  for (let counter = 0; ; counter += 1) {
    const digest = createHash('sha256')
      .update(`openclaude:cursor-tool-id:v1:${counter}:${rawId}`)
      .digest('hex')
    const candidate = `cursor-tool-${digest}`
    const owner = ctx.safeToRawToolId.get(candidate)
    if (owner !== undefined && owner !== rawId) continue
    ctx.rawToSafeToolId.set(rawId, candidate)
    ctx.safeToRawToolId.set(candidate, rawId)
    return candidate
  }
}

export function nextFallbackToolId(ctx: TurnCtx): string {
  ctx.fallbackToolSequence += 1
  return `generated:${ctx.fallbackToolSequence}`
}

export function closeContentSegments(ctx: TurnCtx): void {
  ctx.assistantPartialText = ''
  ctx.pendingAssistantText = null
  ctx.assistantSegmentClosed = ctx.assistantSegments.length > 0
  ctx.thinkingSegmentClosed = ctx.thinkingSegments.length > 0
  ctx.lastContentKind = null
}

export function emitTurnTextBlock(
  ctx: TurnCtx,
  kind: 'text' | 'thinking',
  value: unknown,
  separate = false,
): void {
  const valueText = textOf(value)
  if (!valueText) return
  if (ctx.lastContentKind !== kind) {
    if (ctx.lastContentKind === 'text') ctx.assistantSegmentClosed = ctx.assistantSegments.length > 0
    else if (ctx.lastContentKind === 'thinking') {
      ctx.thinkingSegmentClosed = ctx.thinkingSegments.length > 0
    }
    ctx.lastContentKind = kind
  }
  const segments = kind === 'text' ? ctx.assistantSegments : ctx.thinkingSegments
  const segmentClosed = kind === 'text' ? ctx.assistantSegmentClosed : ctx.thinkingSegmentClosed
  if (!segments.at(-1) || segmentClosed) {
    segments.push({
      index: segments.length,
      text: '',
      ts: Date.now(),
      eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
    })
    if (kind === 'text') ctx.assistantSegmentClosed = false
    else ctx.thinkingSegmentClosed = false
  }
  const segment = segments.at(-1)!
  const needsBoundary =
    separate && kind === 'text' && segment.text.length > 0 && !segment.text.endsWith('\n')
  const appended = (needsBoundary ? '\n\n' : '') + valueText
  segment.text += appended
  if (kind === 'text') ctx.assistantText += appended
  else ctx.thinkingText += appended
  const messageIdBase =
    kind === 'text' ? ctx.params.assistantMessageId : ctx.params.thinkingMessageId
  ctx.params.onEvent({
    kind: 'block',
    block: {
      kind,
      text: appended,
      ...(messageIdBase ? { messageId: `${messageIdBase}-s${segment.index}` } : {}),
    },
  })
}

export function externalTerminalCodeFor(
  ctx: TurnCtx,
  cls: 'auth' | 'quota' | null,
  errorClass: ClassifiedErrorCode | undefined,
  detail: string | null,
): EngineExternalBillingEvent['terminalCode'] {
  if (ctx.creditExhausted) return undefined
  if (ctx.interrupted) return 'USER_CANCELLED'
  if (cls === 'auth') return 'AUTH_UNAVAILABLE'
  if (cls === 'quota') return 'QUOTA_UNAVAILABLE'
  if (errorClass === 'context_too_long') return undefined
  return detail ? 'ENGINE_ERROR' : undefined
}

export function buildExternalBillingEvent(
  ctx: TurnCtx,
  opts: EngineCreateOpts,
  status: EngineExternalBillingEvent['status'],
  cls: 'auth' | 'quota' | null,
  errorClass: ClassifiedErrorCode | undefined,
  detail: string | null,
  durationMs: number,
): EngineExternalBillingEvent {
  const slotResults = parseCursorSlotResults(ctx.stderr)
  const cred = opts.cursorCredentialSelection
  const stableCred =
    cred && cred.accountId !== '0'
      ? {
          cursorAccountId: cred.accountId,
          cursorPoolGeneration: cred.poolGeneration,
          cursorKeyFingerprint: cred.keyFingerprint,
        }
      : {}
  const terminalCode = externalTerminalCodeFor(ctx, cls, errorClass, detail)
  return {
    requestId: ctx.params.requestId!,
    engine: 'cursor',
    status,
    durationMs,
    ...(ctx.usage ? { usage: ctx.usage } : {}),
    ...(slotResults.length ? { cursorSlotResults: slotResults } : {}),
    ...stableCred,
    ...(terminalCode ? { terminalCode } : {}),
  }
}

export function buildDurableBillingEvent(
  ctx: TurnCtx,
  stableEngineSessionId: string,
  status: EngineExternalBillingEvent['status'],
  durationMs: number,
): EngineBillingEvent {
  const u = ctx.usage
  const durableStatus: 'success' | 'error' = status === 'success' ? 'success' : 'error'
  const attr = ctx.params.usageAttribution
  const validTurnKey = ctx.params.turnKey && /^[0-9a-f]{64}$/.test(ctx.params.turnKey)
  return {
    requestId: ctx.params.requestId!,
    engine: 'cursor',
    ...(validTurnKey ? { turnKey: ctx.params.turnKey } : {}),
    ...(attr?.parentTurnKey ? { parentTurnKey: attr.parentTurnKey } : {}),
    ...(attr?.parentSessionId ? { parentSessionId: attr.parentSessionId } : {}),
    ...(attr?.delegateAgentId ? { delegateAgentId: attr.delegateAgentId } : {}),
    engineSessionId: stableEngineSessionId,
    status: durableStatus,
    ...(durableStatus === 'error' && !ctx.creditExhausted
      ? { terminalCode: ctx.interrupted ? ('USER_CANCELLED' as const) : ('CODEX_ERROR' as const) }
      : {}),
    durationMs,
    ...(u ? { usage: { ...u } } : {}),
  }
}

export function emitTurnTerminalEvents(
  ctx: TurnCtx,
  safeDetail: string | null,
  errorClass: ClassifiedErrorCode | undefined,
  creditExhaustedDetail: string,
  detail: string | null,
): void {
  if (ctx.creditExhausted) {
    ctx.params.onEvent({
      kind: 'error',
      error: creditExhaustedDetail,
      errorClass: 'insufficient_credits',
    })
  } else if (detail) {
    ctx.params.onEvent({
      kind: 'error',
      error: safeDetail!,
      errorClass,
      ...(ctx.interrupted ? { errorCode: 'user_cancelled' as const } : {}),
    })
  }
  if (ctx.usage) {
    ctx.params.onEvent({
      kind: 'usage',
      usage: {
        inputTokens: ctx.usage.input_tokens ?? 0,
        outputTokens: ctx.usage.output_tokens ?? 0,
        cacheReadTokens: ctx.usage.cache_read_input_tokens ?? 0,
        cacheCreationTokens: ctx.usage.cache_creation_input_tokens ?? 0,
        totalTokens: totalTokensOf(ctx.usage),
      },
    })
  }
  const stopReason = ctx.creditExhausted ? 'error' : ctx.interrupted ? 'interrupted' : undefined
  ctx.params.onEvent({
    kind: 'final',
    meta: { ...finalUsageMeta(ctx.usage), ...(stopReason ? { stopReason } : {}) },
  })
}

export function buildTurnSummary(
  ctx: TurnCtx,
  safeDetail: string | null,
  errorClass: ClassifiedErrorCode | undefined,
  detail: string | null,
): TurnSummary {
  const u = ctx.usage
  const isError = ctx.creditExhausted || Boolean(detail)
  return {
    usage: {
      cost: 0,
      inputTokens: u?.input_tokens ?? 0,
      outputTokens: u?.output_tokens ?? 0,
      cacheReadTokens: u?.cache_read_input_tokens ?? 0,
      cacheCreationTokens: u?.cache_creation_input_tokens ?? 0,
      totalTokens: totalTokensOf(u),
    },
    assistantText: ctx.assistantText,
    thinkingText: ctx.thinkingText,
    assistantSegments: ctx.assistantSegments.map((v) => ({ ...v })),
    thinkingSegments: ctx.thinkingSegments.map((v) => ({ ...v })),
    tools: [...ctx.tools.values()].map((v) => structuredClone(v)),
    runtimeEvents: [],
    stopReason: ctx.creditExhausted ? 'error' : ctx.interrupted ? 'interrupted' : null,
    numTurns: 1,
    isError,
    ...(isError ? { errorKind: 'other' as const, errorClass, errorDetail: safeDetail! } : {}),
    staleResumeId: false,
    phantomSignals: { ...EMPTY_SIGNALS },
  }
}

export async function composeBoundedCursorPrompt(
  input: CursorTurnLaunchInput,
  renderTurnPrompt: (turnPayload: string) => string,
  rawPayload: string,
  cwd: string,
): Promise<string> {
  const serializeCursorPrompt = (turnPayload: string): string => {
    const rendered = renderTurnPrompt(turnPayload)
    return input.params.readOnly
      ? `This turn is read-only. The user's workspace is ${JSON.stringify(cwd)}. Read and search it using absolute paths.\n\n${rendered}`
      : rendered
  }
  const emptyEnvelopeBytes = Buffer.byteLength(serializeCursorPrompt(''), 'utf8')
  const maxPromptArgBytes = Math.min(
    CURSOR_MAX_PROMPT_ARG_BYTES,
    emptyEnvelopeBytes + CURSOR_MAX_TURN_PAYLOAD_BYTES,
  )
  let boundedInput = rawPayload
  let prompt: string
  try {
    prompt = await prepareBoundedPrompt({
      input: rawPayload,
      serialize: (candidate) => {
        boundedInput = candidate
        return serializeCursorPrompt(candidate)
      },
      maxBytes: maxPromptArgBytes,
      cwd,
      engine: input.engineId,
      sessionKey: input.opts.sessionKey,
      onEvent: input.onTurnEvent,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('PAYLOAD_TOO_LARGE')) throw new Error(`PROMPT_TOO_LONG: ${msg}`)
    throw err
  }
  const payloadBytes = validateCursorTurnPayload(boundedInput)
  validateCursorFinalPrompt(prompt, payloadBytes)
  return prompt
}
