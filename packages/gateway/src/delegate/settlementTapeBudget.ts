/**
 * Turn-tape byte & event-count governance for DurableAgentGroup payloads.
 *
 * Prevents multi-MB Turn Tape bloat from:
 *   1. Uncoalesced CCB `stream_event` delta streams (~5k-7k events/turn) landing
 *      verbatim in `DurableAgentGroup.runtimeEvents` (especially for
 *      `streamProgress: false` Roundtable turns where SwarmBoard owns the UI).
 *   2. Oversized `transcript` arrays (which `losslessTurnTapeCore` mirrors into
 *      both `transcript` and `childBlocks`).
 */
import type { DurableRuntimeEvent } from '@openclaude/protocol'
import type { RunDelegateInput } from '../delegatePolicy.js'

export const DELEGATE_RUNTIME_EVENTS_MAX_COUNT = 256
export const DELEGATE_RUNTIME_EVENTS_MAX_BYTES = 128 * 1024

export const DELEGATE_SILENT_RUNTIME_EVENTS_MAX_COUNT = 32
export const DELEGATE_SILENT_RUNTIME_EVENTS_MAX_BYTES = 16 * 1024

export const DELEGATE_TRANSCRIPT_MAX_BYTES = 200 * 1024
export const DELEGATE_ROUNDTABLE_RESULT_SUMMARY_MAX_BYTES = 64 * 1024

const DELEGATE_SILENT_RESULT_TEXT_LIMIT = 2_048
const COMPACT_FIELD_STRING_LIMIT = 2_048
const COMPACT_TEXT_BLOCK_LIMIT = 8_192

export function estimateJsonBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value)
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8')
  } catch {
    return -1
  }
}

export function isRoundtableDelegateInput(
  input: Pick<RunDelegateInput, 'delegationGuardOwnerKey' | 'sessionKey'>,
): boolean {
  if (
    typeof input.delegationGuardOwnerKey === 'string' &&
    input.delegationGuardOwnerKey.startsWith('roundtable:')
  ) {
    return true
  }
  if (typeof input.sessionKey === 'string' && /:delegate:rt-/.test(input.sessionKey)) {
    return true
  }
  return false
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clampStringPreservingEnds(str: string, maxChars: number): string {
  if (str.length <= maxChars) return str
  if (maxChars <= 64) return str.slice(0, Math.max(0, maxChars))
  const marker = '\n…[truncated]\n'
  const budget = maxChars - marker.length
  if (budget <= 16) return str.slice(0, maxChars)
  const head = Math.floor(budget * 0.65)
  const tail = budget - head
  return `${str.slice(0, head)}${marker}${tail > 0 ? str.slice(str.length - tail) : ''}`
}

function clampUtf8BytesPreservingEnds(str: string, maxBytes: number): string {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let approxChars = Math.min(str.length, maxBytes)
  let out = clampStringPreservingEnds(str, approxChars)
  while (Buffer.byteLength(out, 'utf8') > maxBytes && approxChars > 64) {
    approxChars = Math.floor(approxChars * 0.75)
    out = clampStringPreservingEnds(str, approxChars)
  }
  return out
}

function clampStringsInValue(value: unknown, maxStringChars: number, depth = 0): unknown {
  if (typeof value === 'string') {
    return clampStringPreservingEnds(value, maxStringChars)
  }
  if (depth >= 6 || !value || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => clampStringsInValue(item, maxStringChars, depth + 1))
  }
  const src = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(src)) {
    out[k] = clampStringsInValue(v, maxStringChars, depth + 1)
  }
  return out
}

type DeltaKind = 'text_delta' | 'thinking_delta' | 'input_json_delta'

const DELTA_TEXT_FIELD: Record<DeltaKind, string> = {
  text_delta: 'text',
  thinking_delta: 'thinking',
  input_json_delta: 'partial_json',
}

interface ParsedCcbDelta {
  sessionId: unknown
  parentToolUseId: string | null
  index: number
  deltaType: DeltaKind
  field: string
  chunk: string
}

function parseCcbStreamDelta(event: DurableRuntimeEvent): ParsedCcbDelta | null {
  if (event.source !== 'ccb' || !isPlainObject(event.payload)) return null
  if (event.payload.type !== 'stream_event') return null
  const inner = event.payload.event
  if (!isPlainObject(inner) || inner.type !== 'content_block_delta') return null
  if (typeof inner.index !== 'number') return null
  const delta = inner.delta
  if (!isPlainObject(delta)) return null
  const dt = delta.type
  if (dt !== 'text_delta' && dt !== 'thinking_delta' && dt !== 'input_json_delta') return null
  const field = DELTA_TEXT_FIELD[dt]
  const chunk = delta[field]
  if (typeof chunk !== 'string') return null
  const keys = Object.keys(delta)
  if (keys.length !== 2) return null
  const rawParent = event.payload.parent_tool_use_id
  const parentToolUseId = typeof rawParent === 'string' && rawParent.length > 0 ? rawParent : null
  return {
    sessionId: event.payload.session_id,
    parentToolUseId,
    index: inner.index,
    deltaType: dt,
    field,
    chunk,
  }
}

/**
 * Merge consecutive CCB `stream_event` `content_block_delta` frames sharing
 * the same stream identity, content block index, and delta type.
 */
export function coalesceCcbStreamRuntimeEvents(
  events: readonly DurableRuntimeEvent[],
): DurableRuntimeEvent[] {
  if (events.length <= 1) return events.slice()
  const out: DurableRuntimeEvent[] = []
  let prevDelta: ParsedCcbDelta | null = null
  let prevMergedClone = false

  for (const event of events) {
    const currDelta = parseCcbStreamDelta(event)
    if (
      currDelta &&
      prevDelta &&
      prevDelta.sessionId === currDelta.sessionId &&
      prevDelta.parentToolUseId === currDelta.parentToolUseId &&
      prevDelta.index === currDelta.index &&
      prevDelta.deltaType === currDelta.deltaType
    ) {
      const last = out[out.length - 1]!
      const target = prevMergedClone ? last : structuredClone(last)
      if (!prevMergedClone) {
        out[out.length - 1] = target
        prevMergedClone = true
      }
      const targetPayload = target.payload as Record<string, unknown>
      const targetEvent = targetPayload.event as Record<string, unknown>
      const targetDelta = targetEvent.delta as Record<string, unknown>
      targetDelta[currDelta.field] = `${String(targetDelta[currDelta.field])}${currDelta.chunk}`
      continue
    }
    out.push(event)
    prevDelta = currDelta
    prevMergedClone = false
  }
  return out
}

type EventPriority = 'critical' | 'high' | 'normal' | 'noise'

function classifyRuntimeEventPriority(event: DurableRuntimeEvent): EventPriority {
  const payload = event.payload
  if (!isPlainObject(payload)) return 'normal'
  if (event.source === 'codex-jsonrpc') {
    if (payload.method === 'item/completed' || payload.error !== undefined) return 'high'
    return 'normal'
  }
  if (event.source !== 'ccb') {
    return payload.error !== undefined || payload.type === 'error' ? 'critical' : 'normal'
  }
  const type = payload.type
  if (type === 'assistant_error' || type === 'error' || type === 'result') return 'critical'
  if (type === 'system') {
    if (payload.subtype === 'bash_output_tail' || payload.subtype === 'error') return 'critical'
    return 'noise'
  }
  if (type === 'openclaude_tool_snapshot') return 'noise'
  if (type === 'assistant') {
    const msg = isPlainObject(payload.message) ? payload.message : null
    const content = msg && Array.isArray(msg.content) ? msg.content : null
    if (content?.some((c) => isPlainObject(c) && c.type === 'tool_use')) return 'high'
    return 'normal'
  }
  if (type === 'user') {
    const msg = isPlainObject(payload.message) ? payload.message : null
    const content = msg && Array.isArray(msg.content) ? msg.content : null
    if (content?.some((c) => isPlainObject(c) && c.type === 'tool_result')) return 'high'
    return 'normal'
  }
  if (type === 'stream_event') {
    const ev = isPlainObject(payload.event) ? payload.event : null
    const evType = ev?.type
    if (
      evType === 'message_start' ||
      evType === 'message_delta' ||
      evType === 'message_stop' ||
      evType === 'content_block_stop'
    ) {
      return 'noise'
    }
    if (evType === 'content_block_start') {
      const cb = isPlainObject(ev?.content_block) ? ev.content_block : null
      return cb?.type === 'tool_use' ? 'high' : 'noise'
    }
    return 'normal'
  }
  return 'normal'
}

function isCcbStreamDeltaEvent(event: DurableRuntimeEvent): boolean {
  return parseCcbStreamDelta(event) !== null
}

function boundSilentResultPayload(event: DurableRuntimeEvent): DurableRuntimeEvent {
  if (event.source !== 'ccb' || !isPlainObject(event.payload)) return event
  if (event.payload.type !== 'result') return event
  const rawResult = event.payload.result
  const hasOversizedResult =
    typeof rawResult === 'string' && rawResult.length > DELEGATE_SILENT_RESULT_TEXT_LIMIT
  const hasStructuredOutput = event.payload.structured_output !== undefined
  if (!hasOversizedResult && !hasStructuredOutput) return event
  const cloned = structuredClone(event)
  const payload = cloned.payload as Record<string, unknown>
  if (
    typeof payload.result === 'string' &&
    payload.result.length > DELEGATE_SILENT_RESULT_TEXT_LIMIT
  ) {
    payload.result = clampStringPreservingEnds(payload.result, DELEGATE_SILENT_RESULT_TEXT_LIMIT)
  }
  if (payload.structured_output !== undefined) {
    payload.structured_output = clampStringsInValue(payload.structured_output, 512)
  }
  return cloned
}

function filterSilentRuntimeEvents(events: readonly DurableRuntimeEvent[]): DurableRuntimeEvent[] {
  const out: DurableRuntimeEvent[] = []
  for (const event of events) {
    if (event.source === 'ccb' && isPlainObject(event.payload)) {
      const type = event.payload.type
      if (
        type === 'stream_event' ||
        type === 'openclaude_tool_snapshot' ||
        type === 'assistant' ||
        type === 'user'
      ) {
        continue
      }
      if (type === 'system') {
        const sub = event.payload.subtype
        if (sub !== 'bash_output_tail' && sub !== 'error') continue
      }
      if (type === 'result') {
        out.push(boundSilentResultPayload(event))
        continue
      }
    }
    out.push(event)
  }
  return out
}

function clampSingleRuntimeEventForBudget(
  event: DurableRuntimeEvent,
  maxEventBytes: number,
  priority: EventPriority,
): DurableRuntimeEvent {
  const rawBytes = estimateJsonBytes(event)
  if (rawBytes >= 0 && rawBytes <= maxEventBytes) return event
  const limit = priority === 'critical' ? 4_096 : COMPACT_FIELD_STRING_LIMIT
  const pass1: DurableRuntimeEvent = {
    ...event,
    payload: clampStringsInValue(event.payload, limit),
  }
  const pass1Bytes = estimateJsonBytes(pass1)
  if (pass1Bytes >= 0 && pass1Bytes <= maxEventBytes) return pass1
  const pass2: DurableRuntimeEvent = {
    ...event,
    payload: clampStringsInValue(event.payload, 384),
  }
  const pass2Bytes = estimateJsonBytes(pass2)
  if (pass2Bytes >= 0 && pass2Bytes <= maxEventBytes) return pass2
  const summaryType =
    isPlainObject(event.payload) && typeof event.payload.type === 'string'
      ? event.payload.type
      : 'unknown'
  return {
    ordinal: event.ordinal,
    observedAt: event.observedAt,
    source: event.source,
    payload: { type: summaryType, _truncated: true },
  }
}

function enforceRuntimeEventBudget(
  candidates: readonly DurableRuntimeEvent[],
  maxCount: number,
  maxBytes: number,
): DurableRuntimeEvent[] {
  if (candidates.length === 0) return []
  const perEventCap = Math.max(1_024, Math.floor(maxBytes / 2))
  const priorities = candidates.map(classifyRuntimeEventPriority)
  const bounded = candidates.map((ev, i) =>
    clampSingleRuntimeEventForBudget(ev, perEventCap, priorities[i]!),
  )
  const sizes = bounded.map((ev) => Math.max(2, estimateJsonBytes(ev)))

  const selected = new Set<number>()
  let usedBytes = 2 // surrounding '[' and ']'

  const tryAdd = (index: number): boolean => {
    if (selected.has(index) || selected.size >= maxCount) return false
    const addBytes = sizes[index]! + (selected.size > 0 ? 1 : 0)
    if (usedBytes + addBytes > maxBytes) return false
    selected.add(index)
    usedBytes += addBytes
    return true
  }

  // 1. Critical events (tail, errors, terminal results)
  for (let i = 0; i < bounded.length; i++) {
    if (priorities[i] === 'critical') tryAdd(i)
  }
  // 2. Head (first 4) and tail (last 8) anchors
  for (let i = 0; i < Math.min(4, bounded.length); i++) tryAdd(i)
  for (let i = Math.max(0, bounded.length - 8); i < bounded.length; i++) tryAdd(i)
  // 3. Tool / high-signal events
  for (let i = 0; i < bounded.length; i++) {
    if (priorities[i] === 'high') tryAdd(i)
  }
  // 4. Remaining non-noise events
  for (let i = 0; i < bounded.length; i++) {
    if (priorities[i] !== 'noise') tryAdd(i)
  }

  const orderedIndices = [...selected].sort((a, b) => a - b)
  const result = orderedIndices.map((i) => bounded[i]!)
  while (result.length > 1 && estimateJsonBytes(result) > maxBytes) {
    const dropIdx = result.findIndex((ev) => classifyRuntimeEventPriority(ev) !== 'critical')
    result.splice(dropIdx >= 0 ? dropIdx : 0, 1)
  }
  if (result.length === 1 && estimateJsonBytes(result) > maxBytes) {
    result[0] = clampSingleRuntimeEventForBudget(result[0]!, maxBytes - 4, 'critical')
  }
  return result
}

export interface GovernRuntimeEventsResult {
  events: DurableRuntimeEvent[]
  rawCount: number
  coalescedCount: number
  rawBytes: number
  finalBytes: number
  compacted: boolean
}

export function governDelegateRuntimeEvents(
  rawEvents: readonly DurableRuntimeEvent[],
  opts: { streamProgress: boolean },
): GovernRuntimeEventsResult {
  const rawCount = rawEvents.length
  if (rawCount === 0) {
    return {
      events: [],
      rawCount: 0,
      coalescedCount: 0,
      rawBytes: 0,
      finalBytes: 0,
      compacted: false,
    }
  }
  const rawBytes = estimateJsonBytes(rawEvents)

  if (!opts.streamProgress) {
    const filtered = filterSilentRuntimeEvents(rawEvents)
    const filteredBytes = estimateJsonBytes(filtered)
    const withinSilentCap =
      filtered.length <= DELEGATE_SILENT_RUNTIME_EVENTS_MAX_COUNT &&
      filteredBytes >= 0 &&
      filteredBytes <= DELEGATE_SILENT_RUNTIME_EVENTS_MAX_BYTES
    const events = withinSilentCap
      ? filtered
      : enforceRuntimeEventBudget(
          filtered,
          DELEGATE_SILENT_RUNTIME_EVENTS_MAX_COUNT,
          DELEGATE_SILENT_RUNTIME_EVENTS_MAX_BYTES,
        )
    const finalBytes = estimateJsonBytes(events)
    const compacted =
      events.length < rawCount || (rawBytes >= 0 && finalBytes >= 0 && finalBytes < rawBytes)
    return {
      events,
      rawCount,
      coalescedCount: filtered.length,
      rawBytes,
      finalBytes,
      compacted,
    }
  }

  const coalesced = coalesceCcbStreamRuntimeEvents(rawEvents)
  const coalescedBytes = estimateJsonBytes(coalesced)
  if (
    coalesced.length <= DELEGATE_RUNTIME_EVENTS_MAX_COUNT &&
    coalescedBytes >= 0 &&
    coalescedBytes <= DELEGATE_RUNTIME_EVENTS_MAX_BYTES
  ) {
    return {
      events: coalesced,
      rawCount,
      coalescedCount: coalesced.length,
      rawBytes,
      finalBytes: coalescedBytes,
      compacted: false,
    }
  }

  // Pass 1: drop framing noise (message_start/delta/stop, content_block_stop, non-tool starts).
  let candidates = coalesced.filter((ev) => classifyRuntimeEventPriority(ev) !== 'noise')
  let candidateBytes = estimateJsonBytes(candidates)

  // Pass 2: if still over budget and assistant/result snapshots exist, drop raw stream deltas.
  if (
    candidates.length > DELEGATE_RUNTIME_EVENTS_MAX_COUNT ||
    candidateBytes < 0 ||
    candidateBytes > DELEGATE_RUNTIME_EVENTS_MAX_BYTES
  ) {
    const hasAssistantOrResult = candidates.some(
      (ev) =>
        ev.source === 'ccb' &&
        isPlainObject(ev.payload) &&
        (ev.payload.type === 'assistant' || ev.payload.type === 'result'),
    )
    if (hasAssistantOrResult) {
      candidates = candidates.filter((ev) => !isCcbStreamDeltaEvent(ev))
      candidateBytes = estimateJsonBytes(candidates)
    }
  }

  const events =
    candidates.length <= DELEGATE_RUNTIME_EVENTS_MAX_COUNT &&
    candidateBytes >= 0 &&
    candidateBytes <= DELEGATE_RUNTIME_EVENTS_MAX_BYTES
      ? candidates
      : enforceRuntimeEventBudget(
          candidates,
          DELEGATE_RUNTIME_EVENTS_MAX_COUNT,
          DELEGATE_RUNTIME_EVENTS_MAX_BYTES,
        )
  const finalBytes = estimateJsonBytes(events)
  return {
    events,
    rawCount,
    coalescedCount: coalesced.length,
    rawBytes,
    finalBytes,
    compacted: true,
  }
}

function trimTranscriptBlockForBudget(
  raw: unknown,
  maxStringChars = COMPACT_FIELD_STRING_LIMIT,
): unknown {
  if (!isPlainObject(raw)) return raw
  const { _nestedDelegateRuntimeEvents: _droppedNestedEvents, ...rest } = raw
  void _droppedNestedEvents
  const out: Record<string, unknown> = rest
  const kind = out.kind
  if (
    kind === 'tool_result' &&
    typeof out.output === 'string' &&
    out.output.length > maxStringChars
  ) {
    out.output = clampStringPreservingEnds(out.output, maxStringChars)
  } else if (
    kind === 'tool_output_tail' &&
    typeof out.tail === 'string' &&
    out.tail.length > 1_024
  ) {
    out.tail = clampStringPreservingEnds(out.tail, 1_024)
  } else if (kind === 'tool_use') {
    if (typeof out.inputPreview === 'string' && out.inputPreview.length > 400) {
      out.inputPreview = out.inputPreview.slice(0, 400)
    }
    if (out.inputJson !== undefined && estimateJsonBytes(out.inputJson) > maxStringChars) {
      const { inputJson: _droppedInputJson, ...withoutInputJson } = out
      void _droppedInputJson
      return withoutInputJson
    }
  } else if (
    kind === 'thinking' &&
    typeof out.text === 'string' &&
    out.text.length > maxStringChars
  ) {
    out.text = clampStringPreservingEnds(out.text, maxStringChars)
  } else if (kind === 'text' && typeof out.text === 'string') {
    const textLimit = Math.max(maxStringChars, COMPACT_TEXT_BLOCK_LIMIT)
    if (out.text.length > textLimit) {
      out.text = clampStringPreservingEnds(out.text, textLimit)
    }
  }
  return out
}

function isCriticalTranscriptBlock(block: unknown): boolean {
  if (!isPlainObject(block)) return false
  if (block.kind === 'error' || block.kind === 'final') return true
  return Object.keys(block).some((k) => k.startsWith('_nestedDelegate'))
}

function compactTranscriptBlocks(transcript: readonly unknown[], maxBytes: number): unknown[] {
  const trimmed = transcript.map((b) => trimTranscriptBlockForBudget(b, COMPACT_FIELD_STRING_LIMIT))
  const trimmedBytes = estimateJsonBytes(trimmed)
  if (trimmedBytes >= 0 && trimmedBytes <= maxBytes) return trimmed

  const tight = transcript.map((b) => trimTranscriptBlockForBudget(b, 512))
  const tightBytes = estimateJsonBytes(tight)
  if (tightBytes >= 0 && tightBytes <= maxBytes) return tight

  const perBlockCap = Math.max(1_024, Math.floor(maxBytes / 4))
  const sizes = tight.map((b) => Math.max(2, estimateJsonBytes(b)))
  const selected = new Set<number>()
  let usedBytes = 2

  const tryAdd = (index: number): boolean => {
    if (selected.has(index) || sizes[index]! > perBlockCap) return false
    const addBytes = sizes[index]! + (selected.size > 0 ? 1 : 0)
    if (usedBytes + addBytes > maxBytes) return false
    selected.add(index)
    usedBytes += addBytes
    return true
  }

  for (let i = 0; i < tight.length; i++) {
    if (isCriticalTranscriptBlock(tight[i])) tryAdd(i)
  }
  for (let i = 0; i < Math.min(4, tight.length); i++) tryAdd(i)
  for (let i = Math.max(0, tight.length - 16); i < tight.length; i++) tryAdd(i)
  for (let i = 4; i < tight.length - 16; i++) tryAdd(i)

  const ordered = [...selected].sort((a, b) => a - b).map((i) => tight[i]!)
  while (ordered.length > 1 && estimateJsonBytes(ordered) > maxBytes) {
    const dropIdx = ordered.findIndex((b) => !isCriticalTranscriptBlock(b))
    ordered.splice(dropIdx >= 0 ? dropIdx : 0, 1)
  }
  return ordered
}

export interface GovernTranscriptResult {
  transcript: unknown[]
  rawBytes: number
  finalBytes: number
  compacted: boolean
  omitted: boolean
}

export function governDelegateTranscript(
  coalescedTranscript: readonly unknown[],
  opts: { streamProgress: boolean; isRoundtable: boolean },
): GovernTranscriptResult {
  if (coalescedTranscript.length === 0) {
    return { transcript: [], rawBytes: 0, finalBytes: 0, compacted: false, omitted: false }
  }
  const rawBytes = estimateJsonBytes(coalescedTranscript)
  if (!opts.streamProgress && opts.isRoundtable) {
    return {
      transcript: [],
      rawBytes,
      finalBytes: 0,
      compacted: true,
      omitted: true,
    }
  }
  if (rawBytes >= 0 && rawBytes <= DELEGATE_TRANSCRIPT_MAX_BYTES) {
    return {
      transcript: coalescedTranscript as unknown[],
      rawBytes,
      finalBytes: rawBytes,
      compacted: false,
      omitted: false,
    }
  }
  const transcript = compactTranscriptBlocks(coalescedTranscript, DELEGATE_TRANSCRIPT_MAX_BYTES)
  const finalBytes = estimateJsonBytes(transcript)
  return {
    transcript,
    rawBytes,
    finalBytes,
    compacted: true,
    omitted: false,
  }
}

export function boundRoundtableResultSummary(
  resultSummary: string,
  opts: { streamProgress: boolean; isRoundtable: boolean },
): { resultSummary: string; truncated: boolean } {
  if (!resultSummary || opts.streamProgress || !opts.isRoundtable) {
    return { resultSummary, truncated: false }
  }
  if (Buffer.byteLength(resultSummary, 'utf8') <= DELEGATE_ROUNDTABLE_RESULT_SUMMARY_MAX_BYTES) {
    return { resultSummary, truncated: false }
  }
  return {
    resultSummary: clampUtf8BytesPreservingEnds(
      resultSummary,
      DELEGATE_ROUNDTABLE_RESULT_SUMMARY_MAX_BYTES,
    ),
    truncated: true,
  }
}
