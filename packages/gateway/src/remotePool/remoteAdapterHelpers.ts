/**
 * Pure event-translation, usage accounting, tool receipt settlement, schema/capability conversion,
 * and cross-pool resume/migration helpers for `RemoteEngineAdapter`.
 */
import type {
  CallTokenUsageSnapshot,
  ContextCompaction,
  OutboundContentBlock,
  RemotePresentationItem,
  RemoteReceiptV4,
  RemoteSecurityEvent,
  SwarmPhase,
  TurnTokenUsageSnapshot,
} from '@openclaude/protocol'
import type { NormalizedInferenceEvent } from '@openclaude/protocol/inference-pool'
export {
  ORTHOGONAL_CAPSULE_RESUME_PREFIX,
  formatOrthogonalCapsuleToken,
  parseOrthogonalResumeToken,
  type ParsedOrthogonalResumeToken,
} from '@openclaude/protocol/collaboration'
import { CREDIT_EXHAUSTED_DETAIL, CREDIT_EXHAUSTED_TERMINAL, type CreditBudgetGuard } from '../execEnv/creditBudget.js'
import { computerActionPreview } from '../execEnv/desktopComputer.js'
import { buildCodexBillingEvent } from '../engine/codexAdapter.js'
import type { EngineCapabilities, TurnParams } from '../engine/engineAdapter.js'
import type {
  DurableRuntimeEvent,
  PartialSnapshot,
  PhantomSignals,
  SegmentRecord,
  TurnSummary,
  TurnToolEntry,
} from '../engine/engineEvents.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { classifyRunError, type ClassifiedErrorCode } from '../execEnv/errorClassify.js'
import { lookupRemoteDriverErrorSpec, lookupUsagePolicyBySemanticsId } from './driverContract.js'
import {
  applyCompletedToolResultEntry,
  snapshotSettledTurnTools,
  type ToolResultCompletionMeta,
} from './toolExecutionPool.js'
import type { RemotePoolBinding } from './types.js'

export const DEFAULT_PHANTOM_SIGNALS: PhantomSignals = { apiState: 'called', skipReason: null }

export interface RawUsageCounters {
  readonly rawInput: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheCreation: number
}

export interface NormalizedUsageSnapshot {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheCreationTokens: number
  readonly totalTokens: number
}

export const ZERO_RAW_USAGE: RawUsageCounters = {
  rawInput: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
}

export const ZERO_NORMALIZED_USAGE: NormalizedUsageSnapshot = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  totalTokens: 0,
}

export function renderToolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (
          b &&
          typeof b === 'object' &&
          (b as { type?: unknown }).type === 'text' &&
          typeof (b as { text?: unknown }).text === 'string'
        ) {
          return (b as { text: string }).text
        }
        return JSON.stringify(b)
      })
      .join('\n')
  }
  return JSON.stringify(content ?? '')
}

export function formatInputPreview(input: unknown): string {
  const raw = typeof input === 'string' ? input : JSON.stringify(input ?? {})
  return raw.length > 400 ? `${raw.slice(0, 400)}…` : raw
}

function pickUsageCounter(raw: Readonly<Record<string, number>>, keys: readonly string[]): number {
  for (const key of keys) {
    const val = raw[key]
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.trunc(val)
    }
  }
  return 0
}

export function rawUsageFromCounters(raw: Readonly<Record<string, number>>): RawUsageCounters {
  return {
    rawInput: pickUsageCounter(raw, ['input_tokens', 'inputTokens']),
    output: pickUsageCounter(raw, ['output_tokens', 'outputTokens']),
    cacheRead: pickUsageCounter(raw, [
      'cache_read_input_tokens',
      'cachedInputTokens',
      'cache_read_tokens',
      'cacheReadTokens',
    ]),
    cacheCreation: pickUsageCounter(raw, [
      'cache_creation_input_tokens',
      'cacheWriteInputTokens',
      'cacheWriteTokens',
      'cache_write_tokens',
      'cacheCreationTokens',
    ]),
  }
}

export function normalizeUsageSnapshot(
  raw: RawUsageCounters,
  baseline: RawUsageCounters | null,
  inputIncludesCacheRead: boolean,
): NormalizedUsageSnapshot {
  const deltaRawInput = baseline ? Math.max(0, raw.rawInput - baseline.rawInput) : raw.rawInput
  const deltaOutput = baseline ? Math.max(0, raw.output - baseline.output) : raw.output
  const deltaCacheRead = baseline ? Math.max(0, raw.cacheRead - baseline.cacheRead) : raw.cacheRead
  const deltaCacheCreation = baseline
    ? Math.max(0, raw.cacheCreation - baseline.cacheCreation)
    : raw.cacheCreation
  const inputTokens = inputIncludesCacheRead
    ? Math.max(0, deltaRawInput - deltaCacheRead)
    : deltaRawInput
  return {
    inputTokens,
    outputTokens: deltaOutput,
    cacheReadTokens: deltaCacheRead,
    cacheCreationTokens: deltaCacheCreation,
    totalTokens: inputTokens + deltaOutput + deltaCacheRead + deltaCacheCreation,
  }
}

export function mergeCumulativeUsageBaseline(
  current: RawUsageCounters,
  finalRaw: RawUsageCounters,
  latestCumulativeRaw: RawUsageCounters | null,
): RawUsageCounters {
  return {
    rawInput: Math.max(current.rawInput, finalRaw.rawInput, latestCumulativeRaw?.rawInput ?? 0),
    output: Math.max(current.output, finalRaw.output, latestCumulativeRaw?.output ?? 0),
    cacheRead: Math.max(current.cacheRead, finalRaw.cacheRead, latestCumulativeRaw?.cacheRead ?? 0),
    cacheCreation: Math.max(
      current.cacheCreation,
      finalRaw.cacheCreation,
      latestCumulativeRaw?.cacheCreation ?? 0,
    ),
  }
}

export function resolveAdapterSupportsVision(
  opts: EngineCreateOpts,
  binding?: Readonly<RemotePoolBinding>,
): boolean {
  const optsWithAuthority = opts as EngineCreateOpts & {
    readonly executionAuthority?: {
      readonly supportsVision?: boolean
      readonly executionDescriptor?: { readonly supportsVision?: boolean }
    }
  }
  const bindingVision = binding !== undefined && Reflect.get(binding, 'supportsVision') === true
  return (
    optsWithAuthority.executionAuthority?.executionDescriptor?.supportsVision === true ||
    optsWithAuthority.executionAuthority?.supportsVision === true ||
    bindingVision
  )
}

const MAX_SINGLE_TRACK_LOOKAHEAD = 256

export type NormalizedTextDeltaTrackEvent = Pick<
  Extract<NormalizedInferenceEvent, { readonly kind: 'text_delta' }>,
  'kind' | 'channel' | 'delta' | 'ts'
>

/**
 * Deterministic single-track `NormalizedInferenceEvent` stream tracker (`OCV5-1185 P1-2B`).
 *
 * Eliminates dual-channel drift when remote drivers emit overlapping deltas across
 * `security` (`text_delta`) and `presentation` (`thinking_delta` / `text_delta`) in either order,
 * while preserving repeated identical tokens emitted legitimately on the same source channel.
 */
export class SingleTrackStreamDeduper {
  private readonly pendingByChannel: Readonly<
    Record<
      'answer' | 'reasoning',
      { readonly fromPresentation: string[]; readonly fromSecurity: string[] }
    >
  > = {
    answer: { fromPresentation: [], fromSecurity: [] },
    reasoning: { fromPresentation: [], fromSecurity: [] },
  }

  ingestDelta(input: {
    readonly channel: 'answer' | 'reasoning'
    readonly delta: string
    readonly source: 'security' | 'presentation'
    readonly ts?: string
  }): NormalizedTextDeltaTrackEvent | null {
    if (input.delta.length === 0) return null
    const rawChannel = input.channel as string
    const channel: 'answer' | 'reasoning' =
      rawChannel === 'answer' || rawChannel === 'assistant' ? 'answer' : 'reasoning'
    if (channel === 'answer') {
      // Answering marks the end of prior reasoning lookahead.
      this.pendingByChannel.reasoning.fromPresentation.length = 0
      this.pendingByChannel.reasoning.fromSecurity.length = 0
    }
    const bucket = this.pendingByChannel[channel]
    const oppositeQueue =
      input.source === 'security' ? bucket.fromPresentation : bucket.fromSecurity
    const ownQueue = input.source === 'security' ? bucket.fromSecurity : bucket.fromPresentation

    const matchedIdx = oppositeQueue.indexOf(input.delta)
    if (matchedIdx >= 0) {
      oppositeQueue.splice(0, matchedIdx + 1)
      return null
    }
    if (input.source === 'security' && oppositeQueue.length > 0) {
      oppositeQueue.length = 0
    }
    if (ownQueue.length >= MAX_SINGLE_TRACK_LOOKAHEAD) {
      ownQueue.shift()
    }
    ownQueue.push(input.delta)
    return Object.freeze({
      kind: 'text_delta' as const,
      channel,
      delta: input.delta,
      ts: input.ts ?? new Date().toISOString(),
    })
  }

  onBarrier(): void {
    this.pendingByChannel.answer.fromPresentation.length = 0
    this.pendingByChannel.answer.fromSecurity.length = 0
    this.pendingByChannel.reasoning.fromPresentation.length = 0
    this.pendingByChannel.reasoning.fromSecurity.length = 0
  }
}

export interface AdapterTurnStreamState {
  assistantBuf: string
  thinkingBuf: string
  readonly assistantSegments: SegmentRecord[]
  readonly thinkingSegments: SegmentRecord[]
  currentTextSegmentIndex: number
  currentThinkingSegmentIndex: number
  pendingTextBump: boolean
  pendingThinkingBump: boolean
  readonly toolsById: Map<string, TurnToolEntry>
  readonly toolStartPerf: Map<string, number>
  readonly emittedToolResultIds: Set<string>
  readonly executingToolCallIds: Set<string>
  usageSequence: number
  latestPromptStep?: { readonly scopeId: string; readonly step: number }
  readonly observedAtUsageSeq: Map<string, number>
  readonly runtimeEvents: DurableRuntimeEvent[]
  readonly pendingPresentationThinkingDeltas: string[]
  readonly streamDeduper: SingleTrackStreamDeduper
  pendingToolCalls: number
  compacting?: boolean
  presentationErrorText?: string
  presentationErrorCode?: string
  terminalErrorCode?: string
  readonly latestUsageByScope: Map<string, NormalizedUsageSnapshot>
  turnStartBaseline: RawUsageCounters
  latestCumulativeRaw: RawUsageCounters | null
  prevTurnNet: NormalizedUsageSnapshot
}

export function createAdapterTurnStreamState(
  initialBaseline: RawUsageCounters,
): AdapterTurnStreamState {
  return {
    assistantBuf: '',
    thinkingBuf: '',
    assistantSegments: [],
    thinkingSegments: [],
    currentTextSegmentIndex: 0,
    currentThinkingSegmentIndex: 0,
    pendingTextBump: false,
    pendingThinkingBump: false,
    toolsById: new Map(),
    toolStartPerf: new Map(),
    emittedToolResultIds: new Set(),
    executingToolCallIds: new Set(),
    usageSequence: 0,
    observedAtUsageSeq: new Map(),
    runtimeEvents: [],
    pendingPresentationThinkingDeltas: [],
    streamDeduper: new SingleTrackStreamDeduper(),
    pendingToolCalls: 0,
    latestUsageByScope: new Map(),
    turnStartBaseline: { ...initialBaseline },
    latestCumulativeRaw: null,
    prevTurnNet: { ...ZERO_NORMALIZED_USAGE },
  }
}

function ensureStreamDeduper(state: AdapterTurnStreamState): SingleTrackStreamDeduper {
  let deduper = state.streamDeduper
  if (!deduper) {
    deduper = new SingleTrackStreamDeduper()
    ;(state as { streamDeduper: SingleTrackStreamDeduper }).streamDeduper = deduper
  }
  return deduper
}

export function clonePartialSnapshotFromState(state: AdapterTurnStreamState): PartialSnapshot {
  return {
    assistantText: state.assistantBuf,
    thinkingText: state.thinkingBuf,
    completedTools: [...state.toolsById.values()].map((t) => structuredClone(t)),
    assistantSegments: state.assistantSegments.map((s) => ({ ...s })),
    thinkingSegments: state.thinkingSegments.map((s) => ({ ...s })),
    runtimeEvents: state.runtimeEvents.map((e) => structuredClone(e)),
  }
}

export function completeAdapterToolResult(input: {
  readonly callId: string
  readonly toolName: string
  readonly content: unknown
  readonly isError: boolean
  readonly meta?: ToolResultCompletionMeta
  readonly state: AdapterTurnStreamState
  readonly finalized: boolean
  readonly nextOrdinal: () => number
  readonly onEvent: TurnParams['onEvent']
  readonly skipStreamBarrier?: boolean
}): void {
  const { state, callId, toolName, isError, meta } = input
  // The model receives the original result on the lane, not through this
  // presentation channel. Never persist window labels or JPEGs in chat history.
  const content = toolName === 'Computer'
    ? [{ type: 'text', text: isError ? '桌面操作未完成' : '桌面操作已返回结果' }]
    : input.content
  if (state.emittedToolResultIds.has(callId)) return
  state.emittedToolResultIds.add(callId)
  if (!input.skipStreamBarrier) ensureStreamDeduper(state).onBarrier()
  if (state.pendingToolCalls > 0) state.pendingToolCalls -= 1
  const fullOutput = renderToolResultText(content)
  const startedPerf = state.toolStartPerf.get(callId)
  state.toolStartPerf.delete(callId)
  const { preview, detected } = applyCompletedToolResultEntry({
    toolsById: state.toolsById,
    callId,
    toolName,
    content,
    fullOutput,
    isError,
    startedPerf,
    nowMs: Date.now(),
    nextOrdinal: input.nextOrdinal,
    meta,
  })
  if (!input.finalized) {
    const block: OutboundContentBlock = {
      kind: 'tool_result',
      blockId: `${callId}:result`,
      toolUseBlockId: callId,
      toolName,
      isError,
      preview,
      output: fullOutput,
      outputJson: content,
    }
    input.onEvent({ kind: 'block', block })
    input.onEvent({ kind: 'tool_result_detected', result: detected })
  }
}

export function markAdapterToolExecuting(state: AdapterTurnStreamState, callId: string): void {
  state.executingToolCallIds.add(callId)
}

/**
 * Reconcile observed-but-never-submitted tool calls (`toolCallObserved(started)` that never
 * entered `onToolExecuting` over `tool-socket`) into neutral completed entries so they cannot
 * leak `pendingToolCalls` or hijack live UI timers.
 * Preserves any callId in `executingToolCallIds` unless `includeExecuting` is explicitly set
 * (e.g., on normal/interrupted turn settlement or planned shutdown — never on unplanned crashes).
 */
export function reconcileUnsubmittedObservedTools(input: {
  readonly state: AdapterTurnStreamState
  readonly params: TurnParams
  readonly nextOrdinal: () => number
  readonly finalized?: boolean
  readonly requireUsageAdvance?: boolean
  readonly excludeCallId?: string
  readonly skipStreamBarrier?: boolean
  readonly includeExecuting?: boolean
}): string[] {
  const { state, params } = input
  const reconciled: string[] = []
  for (const [callId, entry] of state.toolsById) {
    if (callId === input.excludeCallId) continue
    if (entry.completed || state.emittedToolResultIds.has(callId)) continue
    if (!input.includeExecuting && state.executingToolCallIds.has(callId)) continue
    if (input.requireUsageAdvance) {
      const observedSeq = state.observedAtUsageSeq.get(callId) ?? 0
      if (state.usageSequence <= observedSeq) continue
    }
    completeAdapterToolResult({
      callId,
      toolName: entry.toolName,
      content: [{ type: 'text', text: '' }],
      isError: false,
      state,
      finalized: input.finalized ?? false,
      nextOrdinal: input.nextOrdinal,
      onEvent: params.onEvent,
      skipStreamBarrier: input.skipStreamBarrier,
    })
    reconciled.push(callId)
  }
  return reconciled
}

function resolveUsageEventPolicy(
  semanticsId: string,
  rawCounters: Readonly<Record<string, number>>,
  billingMode: EngineCapabilities['billingMode'],
): { readonly isCumulative: boolean; readonly inputIncludesCacheRead: boolean } {
  const contractPolicy = lookupUsagePolicyBySemanticsId(semanticsId)
  const isCumulative =
    contractPolicy !== undefined
      ? contractPolicy.mode === 'cumulative'
      : billingMode === 'engine-reported' ||
        semanticsId.startsWith('codex-') ||
        semanticsId.includes('cumulative')
  const inputIncludesCacheRead =
    contractPolicy !== undefined
      ? contractPolicy.inputIncludesCacheRead
      : isCumulative || Object.prototype.hasOwnProperty.call(rawCounters, 'cachedInputTokens')
  return { isCumulative, inputIncludesCacheRead }
}

function sumNormalizedUsageScopes(
  scopes: ReadonlyMap<string, NormalizedUsageSnapshot>,
): NormalizedUsageSnapshot {
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheCreationTokens = 0
  for (const latest of scopes.values()) {
    inputTokens += latest.inputTokens
    outputTokens += latest.outputTokens
    cacheReadTokens += latest.cacheReadTokens
    cacheCreationTokens += latest.cacheCreationTokens
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
  }
}

function hasUsageNetIncrease(
  next: NormalizedUsageSnapshot,
  prev: NormalizedUsageSnapshot,
): boolean {
  return (
    next.inputTokens > prev.inputTokens ||
    next.outputTokens > prev.outputTokens ||
    next.cacheReadTokens > prev.cacheReadTokens ||
    next.cacheCreationTokens > prev.cacheCreationTokens
  )
}

export function applyUsageSecurityEvent(input: {
  readonly payload: Extract<RemoteSecurityEvent['payload'], { readonly kind: 'usage' }>
  readonly billingMode: EngineCapabilities['billingMode']
  readonly state: AdapterTurnStreamState
  readonly params: TurnParams
  readonly creditGuard: CreditBudgetGuard
  readonly onThreadBaselineUpdate: (next: RawUsageCounters) => void
}): void {
  const { payload, state, params, creditGuard } = input
  const { isCumulative, inputIncludesCacheRead } = resolveUsageEventPolicy(
    payload.semanticsId,
    payload.rawCounters,
    input.billingMode,
  )
  const rawCounters = rawUsageFromCounters(payload.rawCounters)
  if (payload.scopeId === 'resume_replay') {
    if (isCumulative) {
      state.turnStartBaseline = { ...rawCounters }
      input.onThreadBaselineUpdate({ ...rawCounters })
    }
    return
  }
  if (isCumulative) state.latestCumulativeRaw = rawCounters
  const scopeSnapshot = normalizeUsageSnapshot(
    rawCounters,
    isCumulative ? state.turnStartBaseline : null,
    inputIncludesCacheRead,
  )
  const scopeKey = isCumulative ? '__thread_cumulative__' : payload.scopeId || payload.sampleId
  const prevScope = state.latestUsageByScope.get(scopeKey)
  const deltaInput = Math.max(0, scopeSnapshot.inputTokens - (prevScope?.inputTokens ?? 0))
  const deltaOutput = Math.max(0, scopeSnapshot.outputTokens - (prevScope?.outputTokens ?? 0))
  const deltaCacheRead = Math.max(
    0,
    scopeSnapshot.cacheReadTokens - (prevScope?.cacheReadTokens ?? 0),
  )
  const deltaCacheCreation = Math.max(
    0,
    scopeSnapshot.cacheCreationTokens - (prevScope?.cacheCreationTokens ?? 0),
  )
  const deltaTotal = deltaInput + deltaOutput + deltaCacheRead + deltaCacheCreation
  state.latestUsageByScope.set(scopeKey, scopeSnapshot)

  if (prevScope === undefined || deltaTotal > 0) {
    state.usageSequence += 1
    const primaryTarget = params.assistantMessageId
      ? `${params.assistantMessageId}-s${state.currentTextSegmentIndex}`
      : payload.scopeId || payload.sampleId
    const callUsage: CallTokenUsageSnapshot = {
      callId: payload.sampleId,
      targetIds: [primaryTarget],
      usage: {
        inputTokens: deltaInput,
        outputTokens: deltaOutput,
        cacheReadTokens: deltaCacheRead,
        cacheCreationTokens: deltaCacheCreation,
        totalTokens: deltaTotal,
      },
    }
    // AGY v1 reports cumulative usage in DONE arrival order. Only the new
    // scoped -step-N ID attests to a step; legacy -sN may be a synthetic count.
    // Keep all samples and net usage independent of the last-prompt watermark.
    let preserveContextWatermark = false
    if (payload.semanticsId === 'antigravity-stream-json-v1' && deltaInput + deltaCacheRead > 0) {
      const prefix = `${payload.scopeId}-step-`
      const step = Number(payload.sampleId.slice(prefix.length))
      if (Number.isSafeInteger(step) && step >= 0 && payload.sampleId === `${prefix}${step}`) {
        const last = state.latestPromptStep
        preserveContextWatermark = last?.scopeId === payload.scopeId && last.step >= step
        if (!preserveContextWatermark) state.latestPromptStep = { scopeId: payload.scopeId, step }
      } else {
        // No order can be proved across an unindexed prompt.
        state.latestPromptStep = undefined
      }
    }
    params.onEvent({
      kind: 'call_usage',
      call: callUsage,
      ...(preserveContextWatermark ? { preserveContextWatermark: true as const } : {}),
    })
  }

  const nextTurnNet = sumNormalizedUsageScopes(state.latestUsageByScope)
  const hasPositiveNetDelta = hasUsageNetIncrease(nextTurnNet, state.prevTurnNet)
  state.prevTurnNet = nextTurnNet
  if (creditGuard.active && hasPositiveNetDelta) {
    creditGuard.observe({
      inputTokens: nextTurnNet.inputTokens,
      outputTokens: nextTurnNet.outputTokens,
      cacheReadTokens: nextTurnNet.cacheReadTokens,
      cacheCreationTokens: nextTurnNet.cacheCreationTokens,
    })
  }
}

export function applyToolCallObservedStarted(input: {
  readonly callId: string
  readonly toolName: string
  readonly arguments: Record<string, unknown>
  readonly state: AdapterTurnStreamState
  readonly params: TurnParams
  readonly nextOrdinal: () => number
}): void {
  const { callId, toolName, state, params } = input
  reconcileUnsubmittedObservedTools({
    state,
    params,
    nextOrdinal: input.nextOrdinal,
    requireUsageAdvance: true,
    excludeCallId: callId,
  })
  const visibleArgs = toolName === 'Computer' ? computerActionPreview(input.arguments) : input.arguments
  const inputPreview = formatInputPreview(visibleArgs)
  const nowMs = Date.now()
  params.toolUseIdToName.set(callId, toolName)
  state.pendingPresentationThinkingDeltas.length = 0
  ensureStreamDeduper(state).onBarrier()
  if (state.assistantSegments.length > 0) state.pendingTextBump = true
  if (state.thinkingSegments.length > 0) state.pendingThinkingBump = true
  state.pendingToolCalls += 1
  state.toolStartPerf.set(callId, performance.now())
  state.observedAtUsageSeq.set(callId, state.usageSequence)

  state.toolsById.set(callId, {
    toolUseId: callId,
    blockId: callId,
    toolName,
    inputJson: structuredClone(visibleArgs),
    inputPreview,
    output: '',
    completed: false,
    isError: false,
    durationMs: 0,
    ts: nowMs,
    arrivedAt: nowMs,
    eventOrdinal: input.nextOrdinal(),
  })

  params.onEvent({
    kind: 'tool_use_detected',
    tool: {
      id: callId,
      name: toolName,
      input: structuredClone(visibleArgs),
    },
  })
  const messageId = params.toolMessageIdFactory ? params.toolMessageIdFactory(callId) : undefined
  const block: OutboundContentBlock = {
    kind: 'tool_use',
    blockId: callId,
    toolName,
    inputPreview,
    inputJson: structuredClone(visibleArgs),
    partial: false,
    ...(messageId !== undefined ? { messageId } : {}),
  }
  params.onEvent({ kind: 'block', block })
}

export function applyTextDeltaEvent(input: {
  readonly channel: 'answer' | 'reasoning'
  readonly delta: string
  readonly source?: 'security' | 'presentation'
  readonly state: AdapterTurnStreamState
  readonly params: TurnParams
  readonly nextOrdinal: () => number
}): void {
  const { channel, delta, state, params } = input
  const normalized = ensureStreamDeduper(state).ingestDelta({
    channel,
    delta,
    source: input.source ?? 'security',
  })
  if (!normalized) return
  reconcileUnsubmittedObservedTools({
    state,
    params,
    nextOrdinal: input.nextOrdinal,
    skipStreamBarrier: true,
  })
  if (normalized.channel === 'answer') {
    state.pendingPresentationThinkingDeltas.length = 0
    if (state.pendingTextBump) {
      state.currentTextSegmentIndex += 1
      state.pendingTextBump = false
    }
    state.assistantBuf += normalized.delta
    let cur = state.assistantSegments[state.assistantSegments.length - 1]
    if (!cur || cur.index !== state.currentTextSegmentIndex) {
      cur = {
        index: state.currentTextSegmentIndex,
        text: '',
        ts: Date.now(),
        eventOrdinal: input.nextOrdinal(),
      }
      state.assistantSegments.push(cur)
    }
    cur.text += normalized.delta
    const block: OutboundContentBlock = {
      kind: 'text',
      text: normalized.delta,
      ...(params.assistantMessageId
        ? { messageId: `${params.assistantMessageId}-s${state.currentTextSegmentIndex}` }
        : {}),
    }
    params.onEvent({ kind: 'block', block })
    return
  }
  if (state.pendingThinkingBump) {
    state.currentThinkingSegmentIndex += 1
    state.pendingThinkingBump = false
  }
  state.thinkingBuf += normalized.delta
  let cur = state.thinkingSegments[state.thinkingSegments.length - 1]
  if (!cur || cur.index !== state.currentThinkingSegmentIndex) {
    cur = {
      index: state.currentThinkingSegmentIndex,
      text: '',
      ts: Date.now(),
      eventOrdinal: input.nextOrdinal(),
    }
    state.thinkingSegments.push(cur)
  }
  cur.text += normalized.delta
  const block: OutboundContentBlock = {
    kind: 'thinking',
    text: normalized.delta,
    ...(params.thinkingMessageId
      ? { messageId: `${params.thinkingMessageId}-s${state.currentThinkingSegmentIndex}` }
      : {}),
  }
  params.onEvent({ kind: 'block', block })
}

export function clearRemoteCompacting(state: AdapterTurnStreamState, emit: TurnParams['onEvent']): void {
  if (!state.compacting) return
  state.compacting = false
  emit({ kind: 'turn_status', status: null })
}

export function applyPresentationItemEvent(input: {
  readonly item: RemotePresentationItem
  readonly engineName: string
  readonly nativeId: string | null
  readonly requestId: string | undefined
  readonly state: AdapterTurnStreamState
  readonly params?: TurnParams
  readonly nextOrdinal?: () => number
  readonly onEvent: TurnParams['onEvent']
}): void {
  const { item, state } = input
  if (item.kind === 'compaction' || item.kind === 'error') clearRemoteCompacting(state, input.onEvent)
  if (
    (item.kind === 'thinking_delta' || item.kind === 'text_delta') &&
    typeof item.text === 'string' &&
    item.text.length > 0
  ) {
    const channel = item.kind === 'text_delta' ? 'answer' : 'reasoning'
    if (input.params && input.nextOrdinal) {
      applyTextDeltaEvent({
        channel,
        delta: item.text,
        source: 'presentation',
        state,
        params: input.params,
        nextOrdinal: input.nextOrdinal,
      })
    } else {
      const normalized = ensureStreamDeduper(state).ingestDelta({
        channel,
        delta: item.text,
        source: 'presentation',
      })
      if (!normalized) return
      if (channel === 'answer') {
        state.assistantBuf += normalized.delta
        input.onEvent({ kind: 'block', block: { kind: 'text', text: normalized.delta } })
      } else {
        state.thinkingBuf += normalized.delta
        input.onEvent({ kind: 'block', block: { kind: 'thinking', text: normalized.delta } })
      }
    }
  } else if (item.kind === 'status' && item.code === 'compacting') {
    if (state.compacting) return
    state.compacting = true
    input.onEvent({ kind: 'turn_status', status: 'compacting' })
  } else if (item.kind === 'compaction') {
    ensureStreamDeduper(state).onBarrier()
    const compaction: ContextCompaction = {
      engine: input.engineName,
      scope: 'native_context',
      strategy: item.code === 'checkpoint_reset' ? 'checkpoint_reset' : 'native_summary',
      ...(typeof item.text === 'string' && item.text.trim().length > 0
        ? { summaryPreview: item.text.trim().slice(0, 500) }
        : {}),
      ...(input.nativeId ? { sessionId: input.nativeId } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
    }
    input.onEvent({ kind: 'context_compacted', compaction })
  } else if (item.kind === 'error') {
    if (!state.presentationErrorCode && typeof item.code === 'string' && item.code.length > 0) {
      state.presentationErrorCode = item.code
    }
    if (!state.presentationErrorText && typeof item.text === 'string' && item.text.trim().length > 0) {
      state.presentationErrorText = item.text.trim().slice(0, 2_000)
    }
  }
}

function resolveReceiptErrorDetails(input: {
  readonly receipt: RemoteReceiptV4
  readonly state: AdapterTurnStreamState
  readonly isError: boolean
  readonly isInterrupted: boolean
}): {
  readonly rawErrorText: string
  readonly isAuthError: boolean
  readonly resolvedErrorClass: ClassifiedErrorCode | undefined
} {
  const effectiveErrorCode = input.state.terminalErrorCode ?? input.state.presentationErrorCode
  const rawErrorText =
    input.state.presentationErrorText ??
    (effectiveErrorCode
      ? `Remote turn ended with status ${input.receipt.nativeStatus} (${effectiveErrorCode})`
      : `Remote turn ended with status ${input.receipt.nativeStatus}`)
  const classified =
    input.isError && !input.isInterrupted
      ? classifyRunError(
          [effectiveErrorCode, input.state.presentationErrorText].filter(Boolean).join('\n') ||
            rawErrorText,
        )
      : { code: 'unknown' as const, message: '' }
  const contractError = lookupRemoteDriverErrorSpec(effectiveErrorCode)
  const isAuthError =
    input.isError &&
    !input.isInterrupted &&
    (classified.code === 'auth_error' || contractError?.category === 'auth')
  const resolvedErrorClass =
    classified.code !== 'unknown'
      ? classified.code
      : contractError && contractError.errorClass !== 'engine_error'
        ? contractError.errorClass
        : undefined
  return { rawErrorText, isAuthError, resolvedErrorClass }
}

function emitReceiptTerminalEvent(input: {
  readonly receipt: RemoteReceiptV4
  readonly totalTokens: number
  readonly params: TurnParams
  readonly creditExhausted: boolean
  readonly isInterrupted: boolean
  readonly isError: boolean
  readonly rawErrorText: string
  readonly isAuthError: boolean
  readonly resolvedErrorClass: ClassifiedErrorCode | undefined
}): void {
  if (input.creditExhausted) {
    input.params.onEvent({
      kind: 'error',
      error: CREDIT_EXHAUSTED_DETAIL,
      errorClass: CREDIT_EXHAUSTED_TERMINAL.errorClass,
      errorCode: 'engine_error',
    })
    return
  }
  if (input.isInterrupted) {
    input.params.onEvent({
      kind: 'error',
      error: 'Turn cancelled by user',
      errorCode: 'user_cancelled',
    })
    return
  }
  if (input.isError) {
    input.params.onEvent({
      kind: 'error',
      error: input.rawErrorText,
      ...(input.isAuthError
        ? { errorCode: 'auth_error' as const, errorClass: 'auth_error' as const }
        : input.resolvedErrorClass !== undefined
          ? { errorClass: input.resolvedErrorClass }
          : { errorCode: 'engine_error' as const }),
    })
    return
  }
  input.params.onEvent({
    kind: 'final',
    meta: {
      cost: 0,
      inputTokens: input.receipt.usage.inputTokens,
      outputTokens: input.receipt.usage.outputTokens,
      cacheReadTokens: input.receipt.usage.cacheReadTokens,
      cacheCreationTokens: input.receipt.usage.cacheWriteTokens,
      totalTokens: input.totalTokens,
      totalCost: input.params.sessionTotals.totalCostUSD,
      turn: input.params.sessionTotals.turns,
      stopReason: 'end_turn',
    },
  })
}

function emitReceiptBillingIfEnabled(input: {
  readonly creditExhausted: boolean
  readonly billingMode: EngineCapabilities['billingMode']
  readonly receipt: RemoteReceiptV4
  readonly durationMs: number
  readonly isError: boolean
  readonly isInterrupted: boolean
  readonly engineSessionId: string
  readonly params: TurnParams
  readonly emitBilling: (event: ReturnType<typeof buildCodexBillingEvent>) => void
}): void {
  if (input.billingMode !== 'engine-reported' || !input.params.requestId) return
  input.emitBilling(
    buildCodexBillingEvent(
      {
        is_error: input.isError,
        ...(input.isInterrupted ? { billing_terminal_code: 'USER_CANCELLED' } : {}),
        duration_ms: input.durationMs,
        usage: {
          input_tokens: input.receipt.usage.inputTokens,
          output_tokens: input.receipt.usage.outputTokens,
          cache_read_input_tokens: input.receipt.usage.cacheReadTokens,
          cache_creation_input_tokens: input.receipt.usage.cacheWriteTokens,
        },
      },
      input.params.requestId,
      input.engineSessionId,
      input.params.turnKey,
      input.params.usageAttribution,
      { creditExhausted: input.creditExhausted },
    ),
  )
}

export interface SettleTurnWithReceiptInput {
  readonly receipt: RemoteReceiptV4
  readonly durationMs: number
  readonly userCancelled: boolean
  readonly billingMode: EngineCapabilities['billingMode']
  readonly engineSessionId: string
  readonly currentThreadBaseline: RawUsageCounters
  readonly state: AdapterTurnStreamState
  readonly params: TurnParams
  readonly creditGuard: CreditBudgetGuard
  readonly nextOrdinal?: () => number
  readonly commitSwarmBoard: (phase: SwarmPhase) => void
  readonly emitBilling: (event: ReturnType<typeof buildCodexBillingEvent>) => void
  readonly onThreadBaselineUpdate: (next: RawUsageCounters) => void
}

export function settleTurnWithReceipt(input: SettleTurnWithReceiptInput): TurnSummary {
  const { receipt, state, params, creditGuard } = input
  clearRemoteCompacting(state, params.onEvent)
  const isInterrupted = receipt.nativeStatus === 'interrupted' || input.userCancelled
  const creditExhausted = creditGuard.isExhausted
  const isError = creditExhausted || receipt.status === 'error' || isInterrupted
  reconcileUnsubmittedObservedTools({
    state,
    params,
    nextOrdinal: input.nextOrdinal ?? params.nextDurableEventOrdinal ?? (() => 0),
    includeExecuting: receipt.status !== 'error' || isInterrupted,
  })
  if (receipt.usageMode === 'cumulative' || input.billingMode === 'engine-reported') {
    const finalRaw = rawUsageFromCounters(receipt.countersFinal)
    input.onThreadBaselineUpdate(
      mergeCumulativeUsageBaseline(input.currentThreadBaseline, finalRaw, state.latestCumulativeRaw),
    )
  }

  const u = receipt.usage
  const totalTokens = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens
  const usageSnapshot: TurnTokenUsageSnapshot = {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheReadTokens: u.cacheReadTokens,
    cacheCreationTokens: u.cacheWriteTokens,
    totalTokens,
  }
  params.onEvent({ kind: 'usage', usage: usageSnapshot })

  const finalSwarmPhase: SwarmPhase = isInterrupted
    ? 'interrupted'
    : isError
      ? 'error'
      : 'completed'
  input.commitSwarmBoard(finalSwarmPhase)
  emitReceiptBillingIfEnabled({
    creditExhausted,
    billingMode: input.billingMode,
    receipt,
    durationMs: input.durationMs,
    isError,
    isInterrupted,
    engineSessionId: input.engineSessionId,
    params,
    emitBilling: input.emitBilling,
  })
  params.sessionTotals.turns += 1

  const { rawErrorText, isAuthError, resolvedErrorClass } = resolveReceiptErrorDetails({
    receipt,
    state,
    isError,
    isInterrupted,
  })
  emitReceiptTerminalEvent({
    receipt,
    totalTokens,
    params,
    creditExhausted,
    isInterrupted,
    isError,
    rawErrorText,
    isAuthError,
    resolvedErrorClass,
  })

  return {
    usage: {
      cost: 0,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens,
      cacheCreationTokens: u.cacheWriteTokens,
      totalTokens,
    },
    assistantText: state.assistantBuf,
    thinkingText: state.thinkingBuf,
    assistantSegments: state.assistantSegments.map((s) => ({ ...s })),
    thinkingSegments: state.thinkingSegments.map((s) => ({ ...s })),
    tools: snapshotSettledTurnTools(state.toolsById, isInterrupted),
    runtimeEvents: state.runtimeEvents.map((e) => structuredClone(e)),
    stopReason: isInterrupted ? 'aborted' : isError ? null : 'end_turn',
    ...(isInterrupted && !creditExhausted ? { terminalReason: 'aborted_streaming' } : {}),
    numTurns: 1,
    isError,
    ...(creditExhausted ? CREDIT_EXHAUSTED_TERMINAL : isError && !isInterrupted
      ? {
          errorKind: isAuthError ? ('auth' as const) : ('other' as const),
          ...(resolvedErrorClass !== undefined ? { errorClass: resolvedErrorClass } : {}),
          errorDetail: rawErrorText,
        }
      : {}),
    staleResumeId: false,
    phantomSignals: { ...DEFAULT_PHANTOM_SIGNALS },
  }
}
