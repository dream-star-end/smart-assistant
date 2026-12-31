import type { IncomingHttpHeaders } from 'node:http'
import { Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { createLimitRegistry } from '@openclaude/kernel'
import { estimateModelHistoryTokens } from '@openclaude/protocol'
import { sha256HexUtf8 } from '../crypto/digest.js'
import { codexObservedUsage, codexSampleHint } from './codexUsageObservation.js'

export type TimingFields = Record<string, number | string | null>
export type TimingObserver = (fields: TimingFields) => void
const _lim = createLimitRegistry()
_lim.register({
  id: 'commercial.codex_relay_timing.request_limit',
  domain: 'commercial.codex_relay_timing',
  tier: 'L2_budget',
  unit: 'bytes',
  rationale: 'Bound passive in-memory Codex request body tap buffer',
  onHit: 'truncate_with_ref',
  owner: 'commercial-http',
  value: 2 * 1024 * 1024,
})
_lim.register({
  id: 'commercial.codex_relay_timing.event_limit',
  domain: 'commercial.codex_relay_timing',
  tier: 'L2_budget',
  unit: 'bytes',
  rationale: 'Bound passive Codex SSE event line tap buffer',
  onHit: 'truncate_with_ref',
  owner: 'commercial-http',
  value: 256 * 1024,
})
const REQUEST_LIMIT = _lim.resolve('commercial.codex_relay_timing.request_limit')
const EVENT_LIMIT = _lim.resolve('commercial.codex_relay_timing.event_limit')
const OBSERVED_SERVICE_TIERS = new Set(['priority', 'ultrafast', 'default', 'flex', 'auto'])

const threadId = (s: unknown): s is string =>
  typeof s === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s)

export function codexThreadFields(headers: IncomingHttpHeaders) {
  const session = headers.session_id
  const conversation = headers.conversation_id
  return { codexSessionId: threadId(session) ? session : null,
    codexConversationId: threadId(conversation) ? conversation : null }
}

/** A cancelled fetch may never deliver the server request id to the gateway.
 * Match the gateway's CodexRelayEvidence digest, never raw CLI metadata. This
 * is caller-controlled: diagnostic only, not proof of a grant, cost or stop. */
export function codexChildDispatchHint(headers: IncomingHttpHeaders): TimingFields {
  const raw = headers['x-codex-turn-metadata']
  if (typeof raw !== 'string' || raw.length > 8192 || !threadId(headers['x-codex-parent-thread-id'])) return {}
  try {
    const p = JSON.parse(raw)
    if (!threadId(p?.session_id) || !threadId(p.root_turn_id) || !threadId(p.thread_id) || !threadId(p.turn_id) ||
        p.session_id === p.thread_id || p.root_turn_id === p.turn_id || p.thread_id !== headers['thread-id'] ||
        p.parent_thread_id !== p.session_id || p.parent_turn_id !== p.root_turn_id ||
        headers['x-codex-parent-thread-id'] !== p.session_id) return {}
    const digest = (...ids: string[]) => sha256HexUtf8(JSON.stringify(ids))
    const root = digest('root', p.session_id, p.root_turn_id)
    return { nativeMemberHint: digest(root, p.thread_id, p.turn_id) }
  } catch { return {} }
}

/** A stop can also strand the parent's next request before its response
 * headers. Keep the two hint namespaces disjoint, even on malformed input. */
export function codexNativeDispatchHint(headers: IncomingHttpHeaders): TimingFields {
  if (headers['x-codex-parent-thread-id'] !== undefined) return codexChildDispatchHint(headers)
  const raw = headers['x-codex-turn-metadata']
  if (typeof raw !== 'string' || raw.length > 8192) return {}
  try {
    const p = JSON.parse(raw)
    if (!threadId(p?.session_id) || !threadId(p.root_turn_id) ||
        p.thread_id !== p.session_id || p.turn_id !== p.root_turn_id ||
        p.parent_thread_id != null || p.parent_turn_id != null || headers['thread-id'] !== p.thread_id) return {}
    return { nativeRootHint: sha256HexUtf8(JSON.stringify(['root', p.session_id, p.root_turn_id])) }
  } catch { return {} }
}

function observedServiceTier(value: unknown): string | null {
  return typeof value === 'string' && OBSERVED_SERVICE_TIERS.has(value) ? value : null
}

// Only a fixed diagnostic label; never echo model-supplied or user-supplied text.
function effortLabel(raw: unknown): string | null {
  return typeof raw === 'string' && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(raw)
    ? raw : null
}

function obj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}
function tokens(value: unknown): number {
  return value === undefined ? 0 : estimateModelHistoryTokens(
    typeof value === 'string' ? value : JSON.stringify(value),
  )
}
function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}
function emit(observer: TimingObserver, fields: TimingFields): void {
  // Observation must never change transport success or retry/billing semantics.
  try { observer(fields) } catch { /* logger failure is not a model failure */ }
}

/** Observe a bounded copy in memory; every original byte is forwarded unchanged. */
export function codexRequestTiming(
  observe: TimingObserver,
  now: () => number = () => performance.now(),
  startedAt = now(),
  limit = REQUEST_LIMIT,
  replay?: { capture(chunk: Buffer): void; finish(): void },
  observeUsage = false,
): Transform {
  let chunks: Buffer[] = []
  let size = 0
  let skipped = false
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      replay?.capture(chunk)
      size += chunk.length
      if (!skipped && size <= limit) chunks.push(Buffer.from(chunk))
      else { skipped = true; chunks = [] }
      callback(null, chunk)
    },
    flush(callback) {
      replay?.finish()
      const tapStart = performance.now()
      try {
        if (skipped) emit(observe, { stage: 'request_context_skipped', elapsedMs: now() - startedAt })
        else {
          const request = obj(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          const input = Array.isArray(request.input) ? request.input : []
          const fields: TimingFields = {
            stage: 'request_context', elapsedMs: now() - startedAt, bodyBytes: size,
            ...(observeUsage ? {
              usageBodyHint: codexSampleHint(obj(request.client_metadata)['x-codex-turn-metadata']),
              requestEffort: effortLabel(obj(request.reasoning).effort),
            } : {}),
            instructionsTokensEstimate: tokens(request.instructions),
            toolsTokensEstimate: tokens(request.tools),
            toolCount: Array.isArray(request.tools) ? request.tools.length : 0,
            inputItemCount: input.length,
            requestModel: typeof request.model === 'string' && request.model.trim()
              ? request.model.trim().slice(0, 128) : null,
            requestedServiceTier: observedServiceTier(request.service_tier),
          }
          for (const role of ['system', 'developer', 'user', 'assistant', 'tool', 'other']) {
            fields[`${role}TokensEstimate`] = 0
          }
          for (const item of input) {
            const value = obj(item)
            const rawRole = value.role
            const role = typeof rawRole === 'string' && ['system', 'developer', 'user', 'assistant'].includes(rawRole)
              ? rawRole : value.type === 'function_call_output' ? 'tool' : 'other'
            fields[`${role}TokensEstimate`] = Number(fields[`${role}TokensEstimate`]) + tokens(item)
          }
          // Synchronous parsing and estimates only, not upload time or the upstream wait.
          fields.tapWorkMs = Math.round((performance.now() - tapStart) * 100) / 100
          emit(observe, fields)
        }
      } catch { emit(observe, { stage: 'request_context_unavailable', elapsedMs: now() - startedAt }) }
      chunks = []
      callback()
    },
  })
}

/** Bounded rolling tail window kept while skipping an oversized SSE event so
 *  trailing `"usage":{...}` (with arbitrary nesting) in large `response.completed`
 *  payloads is still parsed without unbounded buffering. */
const SKIPPED_USAGE_TAIL_CHARS = 16_384

/** Extract a balanced JSON object literal starting at `openBraceIdx` (string-aware). */
function sliceBalancedJsonObject(text: string, openBraceIdx: number): string | null {
  if (text[openBraceIdx] !== '{') return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(openBraceIdx, i + 1)
    }
  }
  return null
}

function extractSkippedEventUsage(tail: string): {
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  cacheWriteTokens: number | null
  reasoningTokens: number | null
  responseModel: string | null
  responseServiceTier: string | null
} | null {
  // Scan from the last occurrence of `"usage":` (top-level response.usage sits near the tail).
  const keyRe = /"usage"\s*:\s*\{/g
  let lastBraceIdx = -1
  let m: RegExpExecArray | null
  while ((m = keyRe.exec(tail))) {
    lastBraceIdx = m.index + m[0].length - 1
  }
  if (lastBraceIdx < 0) return null
  const usageJson = sliceBalancedJsonObject(tail, lastBraceIdx)
  if (!usageJson) return null
  try {
    const usage = obj(JSON.parse(usageJson))
    const inputTokens = count(usage.input_tokens)
    const outputTokens = count(usage.output_tokens)
    if (inputTokens === null && outputTokens === null) return null
    const input = obj(usage.input_tokens_details)
    const output = obj(usage.output_tokens_details)
    const tierMatch = /"service_tier"\s*:\s*"([^"]{1,32})"/.exec(tail)
    const modelMatch = /"model"\s*:\s*"([^"]{1,128})"/.exec(tail)
    return {
      inputTokens,
      outputTokens,
      cachedInputTokens: count(input.cached_tokens),
      cacheWriteTokens: count(input.cache_write_tokens),
      reasoningTokens: count(output.reasoning_tokens),
      responseModel: modelMatch?.[1]?.trim() || null,
      responseServiceTier: observedServiceTier(tierMatch?.[1]),
    }
  } catch {
    return null
  }
}

/** Passive SSE tap. Headers/keepalive/items are never counted as content deltas. */
export function codexResponseTiming(
  observe: TimingObserver,
  now: () => number = () => performance.now(),
  startedAt = now(),
  limit = EVENT_LIMIT,
  nativeEvidence: boolean | 'framed' = false,
  beforeChunkForward?: (flushing: boolean) => Promise<void> | undefined,
  observeUsage = false,
): Transform {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let bufferedBytes = 0
  let skipping = false
  let skippedTail = ''
  const seen = new Set<string>()
  // This is the upstream's stream state, NOT a cancellation acknowledgement
  // from a billing system. Never promote a disconnect or a CLI interrupt.
  let created: string | undefined
  let ambiguous = false
  // Relative to fetch, not added to header/TTFT. Piggyback on existing
  // diagnostics: neither a created event nor a reasoning item is text.
  const milestones: TimingFields = {}
  const once = (stage: string): void => {
    if (seen.has(stage)) return
    seen.add(stage)
    emit(observe, {
      stage, elapsedMs: now() - startedAt,
      ...(stage === 'first_text_delta' || stage === 'first_reasoning_delta' ? milestones : {}),
    })
  }
  const framed = nativeEvidence === 'framed'
  const oversized: TimingFields = observeUsage ? { usageAmountState: 'unobserved_oversize' } : {}
  const event = (block: string, delimited = true): void => {
    try {
      const lines = block.split(/\r?\n/)
      const data = lines.filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n')
      if (framed) {
        // No MIME declaration: only complete, bounded SSE events, never
        // e.g. a trailing JSON fragment flushed after a transport abort.
        if (!delimited || lines.some(line => !/^(?:data:|event:|:|$)/.test(line))) ambiguous = true
        if (data === '[DONE]') ambiguous = true
      }
      if (!data || data === '[DONE]') return
      const value = obj(JSON.parse(data))
      if (framed) {
        const names = lines.filter(line => line.startsWith('event:'))
        if (names.length > 1 || (names.length === 1 && names[0].slice(6).trim() !== value.type) ||
            typeof value.type !== 'string' || !value.type.startsWith('response.') ||
            (!created && (value.type !== 'response.created' || obj(value.response).status !== 'in_progress'))) {
          ambiguous = true
        }
      }
      if (observeUsage && delimited && value.type === 'response.created' && milestones.createdMs === undefined) {
        milestones.createdMs = now() - startedAt
      }
      if (observeUsage && delimited && value.type === 'response.output_item.added' && milestones.firstItemMs === undefined) {
        const kind = obj(value.item).type
        milestones.firstItemMs = now() - startedAt
        milestones.firstItemKind = kind === 'reasoning' || kind === 'message' || kind === 'function_call' ? kind : 'other'
      }
      if (typeof value.delta === 'string' && value.delta.trim().length > 0) {
        if (value.type === 'response.output_text.delta') once('first_text_delta')
        if (value.type === 'response.reasoning_text.delta' || value.type === 'response.reasoning_summary_text.delta') {
          once('first_reasoning_delta')
        }
      }
      if (nativeEvidence && value.type === 'response.created') {
        const id = obj(value.response).id
        if (created || typeof id !== 'string' || !/^resp_[A-Za-z0-9_-]{1,192}$/.test(id)) ambiguous = true
        else created = id
      }
      const cancelled = nativeEvidence && value.type === 'response.cancelled'
      if (cancelled || ['response.completed', 'response.incomplete', 'response.failed'].includes(String(value.type))) {
        const response = obj(value.response)
        const proof: TimingFields = {}
        if (nativeEvidence) {
          const state = response.status
          if (framed) proof.nativeStreamSource = 'framed'
          if (!ambiguous && created && created === response.id &&
              (state === 'completed' || state === 'cancelled' || state === 'failed' || state === 'incomplete') &&
              value.type === `response.${state}`) {
            proof.nativeResponseKey = sha256HexUtf8(`codex-response:${created}`)
            proof.nativeResponseStatus = state
          } else proof.nativeResponseStatus = 'unknown'
        }
        const usage = obj(response.usage)
        const input = obj(usage.input_tokens_details)
        const output = obj(usage.output_tokens_details)
        const fields = obj(obj(usage.attribution).request_fields)
        emit(observe, {
          ...proof,
          ...milestones,
          ...(observeUsage
            ? delimited ? codexObservedUsage(value.type, value.response) : { usageAmountState: 'unobserved_partial' }
            : {}),
          stage: cancelled ? 'native_terminal' : 'usage', elapsedMs: now() - startedAt,
          inputTokens: count(usage.input_tokens), outputTokens: count(usage.output_tokens),
          cachedInputTokens: count(input.cached_tokens), cacheWriteTokens: count(input.cache_write_tokens),
          reasoningTokens: count(output.reasoning_tokens),
          instructionsTokens: count(obj(fields.instructions).input_tokens),
          toolsTokens: count(obj(fields.tools).input_tokens),
          responseModel: typeof response.model === 'string' && response.model.trim()
            ? response.model.trim().slice(0, 128) : null,
          responseServiceTier: observedServiceTier(response.service_tier),
        })
      }
    } catch { if (framed) ambiguous = true }
  }
  const consume = (text: string): void => {
    buffer += text
    // Every separator ends with LF. For a long, fragmented JSON line,
    // count only the new complete UTF-8 characters from StringDecoder.
    // Never postpone overflow handling or delay forwarding a partial chunk.
    if (!skipping && !text.includes('\n')) {
      bufferedBytes += Buffer.byteLength(text)
      if (bufferedBytes <= limit) return
    }
    let separator: RegExpExecArray | null
    while ((separator = /\r?\n\r?\n/.exec(buffer))) {
      const block = buffer.slice(0, separator.index)
      if (!skipping && Buffer.byteLength(block) <= limit) event(block)
      else {
        if (framed) ambiguous = true
        const tail = (skippedTail + block).slice(-SKIPPED_USAGE_TAIL_CHARS)
        const extracted = extractSkippedEventUsage(tail)
        if (extracted) {
          emit(observe, {
            ...oversized,
            stage: 'usage',
            elapsedMs: now() - startedAt,
            inputTokens: extracted.inputTokens,
            outputTokens: extracted.outputTokens,
            cachedInputTokens: extracted.cachedInputTokens,
            cacheWriteTokens: extracted.cacheWriteTokens,
            reasoningTokens: extracted.reasoningTokens,
            instructionsTokens: null,
            toolsTokens: null,
            responseModel: extracted.responseModel,
            responseServiceTier: extracted.responseServiceTier,
          })
        } else {
          once('sse_observation_skipped')
          if (/(?:"type"\s*:\s*"response\.(?:completed|incomplete|cancelled)"|^event:\s*response\.(?:completed|incomplete|cancelled))/m.test(block.slice(0, 512))) {
            emit(observe, { ...oversized, stage: 'usage_unobserved', elapsedMs: now() - startedAt })
          }
        }
      }
      buffer = buffer.slice(separator.index + separator[0].length)
      skipping = false
      skippedTail = ''
    }
    bufferedBytes = Buffer.byteLength(buffer)
    if (bufferedBytes > limit) {
      if (framed) ambiguous = true
      skippedTail = (skippedTail + buffer).slice(-SKIPPED_USAGE_TAIL_CHARS)
      // Retain separator lookbehind, never a partial content event.
      buffer = buffer.slice(-3)
      skipping = true
      once('sse_observation_skipped')
    }
  }
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (chunk.length) once('first_body')
      try { consume(decoder.write(chunk)) } catch { once('sse_observation_unavailable') }
      const pending = beforeChunkForward?.(false)
      if (pending) {
        pending.then(
          () => callback(null, chunk),
          (err) => callback(err instanceof Error ? err : new Error(String(err))),
        )
        return
      }
      callback(null, chunk)
    },
    flush(callback) {
      try {
        consume(decoder.end())
        if (buffer) {
          if (!skipping) event(buffer, false)
          else {
            const tail = (skippedTail + buffer).slice(-SKIPPED_USAGE_TAIL_CHARS)
            const extracted = extractSkippedEventUsage(tail)
            if (extracted) {
              emit(observe, {
                ...oversized,
                stage: 'usage',
                elapsedMs: now() - startedAt,
                inputTokens: extracted.inputTokens,
                outputTokens: extracted.outputTokens,
                cachedInputTokens: extracted.cachedInputTokens,
                cacheWriteTokens: extracted.cacheWriteTokens,
                reasoningTokens: extracted.reasoningTokens,
                instructionsTokens: null,
                toolsTokens: null,
                responseModel: extracted.responseModel,
                responseServiceTier: extracted.responseServiceTier,
              })
            }
          }
        }
      } catch { once('sse_observation_unavailable') }
      buffer = ''
      skippedTail = ''
      const pending = beforeChunkForward?.(true)
      if (pending) {
        pending.then(
          () => callback(),
          (err) => callback(err instanceof Error ? err : new Error(String(err))),
        )
        return
      }
      callback()
    },
  })
}

/** Metadata-only tap for model directory bodies; never parses or logs their contents. */
export function codexBodyTiming(
  observe: TimingObserver, now: () => number = () => performance.now(), startedAt = now(),
): Transform {
  let bytes = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!bytes && chunk.length) emit(observe, { stage: 'first_body', elapsedMs: now() - startedAt })
      bytes += chunk.length
      callback(null, chunk)
    },
    flush(callback) {
      emit(observe, { stage: 'body_complete', elapsedMs: now() - startedAt, bodyBytes: bytes })
      callback()
    },
  })
}
