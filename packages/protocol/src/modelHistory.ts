/**
 * Model-context history helpers.
 *
 * These limits describe the physical execution window of the selected model;
 * they are not browser-history limits. The browser timeline remains exact and
 * independently pageable.
 */
import type { ModelAuthorityEngine } from './modelAuthority.js'
import {
  formatMessageReplyPrompt,
  normalizeMessageReplyQuote,
} from './messageReplyTypes.js'

/** Codex app-server 0.144 reports this executable window for the deployed
 * native runner. A null catalog value means "runner-owned", not infinite. */
export const CODEX_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS = 258_400

/** Cursor-engine catalog rows carry no context_window (the Cursor CLI owns
 * the physical window). A null value must still bound master-side history
 * transport: with no window the engine-context reader hydrates every turn
 * tape of the session (hundreds of MB on long sessions) and the preparation
 * fence times out. 200k is the smallest window among deployed Cursor models;
 * the runner still compacts against its real limit. */
export const CURSOR_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS = 200_000

/** Antigravity CLI / unknown-window engines still need a finite transport bound
 * so archive chunk walks never materialize hundreds of MB in memory. */
export const ANTIGRAVITY_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS = 200_000
/** Pi CLI Gemini models are capped to a 500k token context window on platform. */
export const PI_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS = 500_000
export const DEFAULT_FALLBACK_HISTORY_CONTEXT_WINDOW_TOKENS = 200_000

/** Default preview cap when decaying older tool/delegate records on replay. */
export const DECAYED_TOOL_OUTPUT_MAX_CHARS = 500
export const DECAYED_TOOL_INPUT_MAX_CHARS = 240
export const DEFAULT_RECENT_FULL_TURNS = 2

export interface ModelHistorySemanticOptions {
  /** Collapse heavy tool / delegate outputs for turns older than the hot tail. */
  decayToolOutput?: boolean
  /** Max characters kept for decayed tool output preview (default 500). */
  maxDecayedToolOutputChars?: number
  /** Max characters kept for decayed tool input summary (default 240). */
  maxDecayedToolInputChars?: number
}

export const MODEL_HISTORY_EXACT_SUFFIX_MARKER =
  '[Earlier bytes of this exact message exceed the current model context window; exact suffix follows.]\n'

/** Browser-visible semantic records that must survive a provider/runner
 * switch. Deliberately excludes private runtime envelopes and thinking: those
 * are useful UI/audit process, but are not authoritative facts the next model
 * needs in order to continue the task. */
export type ModelHistorySemanticRole =
  | 'user'
  | 'assistant'
  | 'tool'
  | 'plan'
  | 'goal'
  | 'agent-group'
  | 'error'

const MODEL_HISTORY_SEMANTIC_ROLES = new Set<ModelHistorySemanticRole>([
  'user',
  'assistant',
  'tool',
  'plan',
  'goal',
  'agent-group',
  'error',
])

type UnknownRecord = Record<string, unknown>

const DATA_URI_PREFIX = 'data:'
const DATA_URI_BASE64_SEPARATOR = ';base64,'
const API_MEDIA_URL_PREFIX = '/api/media/'
const MODEL_HISTORY_UPLOADS_PREFIX = '/home/agent/.openclaude/uploads/'
const MODEL_HISTORY_GENERATED_PREFIX = '/home/agent/.openclaude/generated/'
const MODEL_HISTORY_MEDIA_NAME_RE = /^[A-Za-z0-9._@+=,-]{1,180}$/
const MODEL_HISTORY_MEDIA_KIND_ORDER = ['image', 'audio', 'video', 'file'] as const
type ModelHistoryMediaKind = (typeof MODEL_HISTORY_MEDIA_KIND_ORDER)[number]

function isSafeMediaFileName(name: string): boolean {
  return MODEL_HISTORY_MEDIA_NAME_RE.test(name) && !name.includes('..')
}

function trustedContainerMediaPath(value: string): string | null {
  const path = value.trim()
  if (!path || path.includes('..') || /[\s\u0000-\u001F\u007F]/.test(path)) return null
  for (const prefix of [MODEL_HISTORY_UPLOADS_PREFIX, MODEL_HISTORY_GENERATED_PREFIX]) {
    if (!path.startsWith(prefix)) continue
    const rest = path.slice(prefix.length)
    if (!isSafeMediaFileName(rest)) return null
    return path
  }
  return null
}

function containerPathFromApiMediaUrl(url: string): string | null {
  if (!url.startsWith(API_MEDIA_URL_PREFIX)) return null
  const raw = url.slice(API_MEDIA_URL_PREFIX.length).split(/[?#]/, 1)[0] ?? ''
  let filename: string
  try {
    filename = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (!isSafeMediaFileName(filename)) return null
  return trustedContainerMediaPath(MODEL_HISTORY_UPLOADS_PREFIX + filename)
}

function mediaKindOf(value: unknown): ModelHistoryMediaKind | null {
  return value === 'image' || value === 'audio' || value === 'video' || value === 'file'
    ? value
    : null
}

function compactMediaMeta(value: unknown): string {
  if (typeof value !== 'string') return ''
  const compact = value.replace(/[\r\n]+/g, ' ').trim()
  if (!compact || compact.length > 128 || /[\u0000-\u001F\u007F]/.test(compact)) return ''
  return compact
}

function containerPathFromMediaItem(item: UnknownRecord): string | null {
  if (item.hidden === true) return null
  if (typeof item.path === 'string') {
    const fromPath = trustedContainerMediaPath(item.path)
    if (fromPath) return fromPath
  }
  if (typeof item.url === 'string') return containerPathFromApiMediaUrl(item.url)
  return null
}

function mediaKindHeading(kind: ModelHistoryMediaKind): string {
  switch (kind) {
    case 'image': return '用户附带了以下图片(已保存到服务器本地):'
    case 'audio': return '用户附带了以下音频文件(已保存到服务器本地):'
    case 'video': return '用户附带了以下视频文件(已保存到服务器本地):'
    case 'file': return '用户还附带了以下文档(已保存到服务器本地):'
  }
}

/** Fold persisted `_media` into model history as trusted container paths.
 * Never copies base64, localSrc, or data URIs. Master has no container volume,
 * so this is a textual projection only. */
function formatUserMediaPathHints(message: UnknownRecord, alreadyVisible: string): string {
  if (!Array.isArray(message._media)) return ''
  const grouped = new Map<ModelHistoryMediaKind, string[]>()
  const seen = new Set<string>()
  for (const raw of message._media) {
    const item = asRecord(raw)
    if (!item) continue
    const path = containerPathFromMediaItem(item)
    if (!path || seen.has(path) || alreadyVisible.includes(path)) continue
    seen.add(path)
    const kind = mediaKindOf(item.kind) ?? 'file'
    const mime = compactMediaMeta(item.mimeType)
    const name = compactMediaMeta(item.filename)
    const details = [mime, name ? `原名: ${name}` : ''].filter(Boolean).join(', ')
    const line = details ? `- \`${path}\` (${details})` : `- \`${path}\``
    const rows = grouped.get(kind)
    if (rows) rows.push(line)
    else grouped.set(kind, [line])
  }
  const sections: string[] = []
  for (const kind of MODEL_HISTORY_MEDIA_KIND_ORDER) {
    const rows = grouped.get(kind)
    if (!rows?.length) continue
    sections.push(mediaKindHeading(kind), ...rows)
  }
  return sections.join('\n')
}

const TRUSTED_CONTAINER_MEDIA_PATH_RE =
  /\/home\/agent\/\.openclaude\/(?:uploads|generated)\/[A-Za-z0-9._@+=,-]{1,180}/g

/** Unique trusted attachment paths from a history window. Used by native
 * model-switch handoff, which otherwise only carries a text summary. */
export function collectModelHistoryMediaPathHints(
  messages: unknown[],
  alreadyVisible = '',
): string {
  const already = new Set<string>()
  TRUSTED_CONTAINER_MEDIA_PATH_RE.lastIndex = 0
  for (const match of alreadyVisible.matchAll(TRUSTED_CONTAINER_MEDIA_PATH_RE)) {
    already.add(match[0])
  }
  const ordered: string[] = []
  const seen = new Set(already)
  for (const raw of messages) {
    const message = asRecord(raw)
    if (!message) continue
    const blob = [
      formatUserMediaPathHints(message, alreadyVisible),
      typeof message.text === 'string' ? message.text : '',
      typeof message._modelText === 'string' ? message._modelText : '',
    ].join('\n')
    TRUSTED_CONTAINER_MEDIA_PATH_RE.lastIndex = 0
    for (const match of blob.matchAll(TRUSTED_CONTAINER_MEDIA_PATH_RE)) {
      const path = match[0]
      if (seen.has(path)) continue
      seen.add(path)
      ordered.push(path)
    }
  }
  if (ordered.length === 0) return ''
  return [
    'Earlier user turns attached these local files. Read them if the task still depends on their contents.',
    ...ordered.map((path) => `- \`${path}\``),
  ].join('\n')
}

function isBase64Character(char: string): boolean {
  const code = char.charCodeAt(0)
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    char === '+' || char === '/' || char === '-' || char === '_' || char === '='
  )
}

function binaryProjectionMarker(mediaType: string, base64Characters: number): string {
  const approximateBytes = Math.max(0, Math.floor(base64Characters * 3 / 4))
  return `[binary ${mediaType || 'application/octet-stream'} omitted from model context; base64_chars=${base64Characters}; approx_bytes=${approximateBytes}]`
}

function isExplicitBase64Payload(value: string): boolean {
  if (!value) return false
  for (let index = 0; index < value.length; index += 1) {
    if (!isBase64Character(value[index]!)) return false
  }
  return true
}

function boundedIndexOf(text: string, needle: string, start: number, maxDistance: number): number {
  const end = Math.min(text.length - needle.length, start + maxDistance)
  for (let index = start; index <= end; index += 1) {
    if (text.startsWith(needle, index)) return index
  }
  return -1
}

/** Replace only explicit data:...;base64 payloads. The scanner is linear and
 * deliberately does not guess that an unlabelled long ASCII run is binary. */
function sanitizeExplicitDataUris(text: string): string {
  let cursor = 0
  let out = ''
  for (;;) {
    const start = text.indexOf(DATA_URI_PREFIX, cursor)
    if (start < 0) return out ? out + text.slice(cursor) : text
    const separator = boundedIndexOf(
      text,
      DATA_URI_BASE64_SEPARATOR,
      start + DATA_URI_PREFIX.length,
      256,
    )
    if (separator < 0) {
      out += text.slice(cursor, start + DATA_URI_PREFIX.length)
      cursor = start + DATA_URI_PREFIX.length
      continue
    }
    const mediaType = text.slice(start + DATA_URI_PREFIX.length, separator)
    if (!mediaType || /[\s"'<>]/.test(mediaType)) {
      out += text.slice(cursor, start + DATA_URI_PREFIX.length)
      cursor = start + DATA_URI_PREFIX.length
      continue
    }
    let end = separator + DATA_URI_BASE64_SEPARATOR.length
    while (end < text.length && isBase64Character(text[end]!)) end += 1
    const payloadStart = separator + DATA_URI_BASE64_SEPARATOR.length
    if (end === payloadStart) {
      out += text.slice(cursor, payloadStart)
      cursor = payloadStart
      continue
    }
    out += text.slice(cursor, start)
    out += binaryProjectionMarker(mediaType, end - payloadStart)
    cursor = end
  }
}

function serializedForModel(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return sanitizeExplicitDataUris(value)
  return JSON.stringify(value, function (key, child) {
    if (typeof child !== 'string') return child
    const parent = this as UnknownRecord
    if (
      key === 'data' &&
      parent.type === 'base64' &&
      isExplicitBase64Payload(child)
    ) {
      return binaryProjectionMarker(
        typeof parent.media_type === 'string' ? parent.media_type : 'application/octet-stream',
        child.length,
      )
    }
    return sanitizeExplicitDataUris(child)
  }) ?? ''
}

/** Sanitize immutable sidecars written before binary projection existed.
 * Only compact JSON objects with an explicit type=base64 + data field are
 * recognized. A SQL suffix that starts mid-payload is intentionally retained;
 * the byte-worst model budget still guarantees that it cannot overfill. */
export function sanitizePersistedModelHistoryText(text: string): string {
  const replacements: Array<{ start: number; end: number; marker: string }> = []
  let cursor = 0
  const typeNeedle = '"type":"base64"'
  const dataNeedle = '"data":"'
  while (cursor < text.length) {
    const typeAt = text.indexOf(typeNeedle, cursor)
    if (typeAt < 0) break
    const dataAt = boundedIndexOf(text, dataNeedle, typeAt + typeNeedle.length, 512)
    if (dataAt < 0) {
      cursor = typeAt + typeNeedle.length
      continue
    }
    if (text.slice(typeAt + typeNeedle.length, dataAt).includes('}')) {
      cursor = typeAt + typeNeedle.length
      continue
    }
    const payloadStart = dataAt + dataNeedle.length
    let payloadEnd = payloadStart
    while (payloadEnd < text.length && isBase64Character(text[payloadEnd]!)) payloadEnd += 1
    if (payloadEnd > payloadStart && text[payloadEnd] === '"') {
      const localPrefix = text.slice(typeAt, dataAt)
      const mediaMatch = localPrefix.match(/"media_type":"([^"\\]{1,128})"/)
      replacements.push({
        start: payloadStart,
        end: payloadEnd,
        marker: binaryProjectionMarker(mediaMatch?.[1] ?? 'application/octet-stream', payloadEnd - payloadStart),
      })
      cursor = payloadEnd
      continue
    }
    cursor = typeAt + typeNeedle.length
  }
  if (replacements.length === 0) return sanitizeExplicitDataUris(text)
  const parts: string[] = []
  let copyFrom = 0
  for (const replacement of replacements) {
    parts.push(text.slice(copyFrom, replacement.start), replacement.marker)
    copyFrom = replacement.end
  }
  parts.push(text.slice(copyFrom))
  return sanitizeExplicitDataUris(parts.join(''))
}

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : null
}

function textContent(message: UnknownRecord): string {
  if (typeof message.text === 'string') return message.text
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .map((part) => {
      const record = asRecord(part)
      return record && typeof record.text === 'string' ? record.text : ''
    })
    .filter(Boolean)
    .join('\n')
}

function serialized(value: unknown): string {
  return serializedForModel(value)
}

function appendSection(parts: string[], label: string, value: unknown): void {
  const body = serialized(value)
  if (!body.trim()) return
  const section = label ? `${label}: ${body}` : body
  if (!parts.includes(section)) parts.push(section)
}

function truncateUtf16Safe(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let end = maxChars
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff && end > 1) end -= 1
  return text.slice(0, end)
}

function decaySerializedValue(value: unknown, maxChars: number): string {
  const raw = serialized(value).trim()
  if (!raw) return ''
  if (raw.length <= maxChars) return raw
  return `${truncateUtf16Safe(raw, maxChars)}… [older output decayed; original ${raw.length} chars]`
}

function childBlockSemanticText(value: unknown, options?: ModelHistorySemanticOptions): string {
  const block = asRecord(value)
  if (!block || typeof block.kind !== 'string' || block.kind === 'thinking') return ''
  const decay = options?.decayToolOutput === true
  const maxOut = Math.max(64, options?.maxDecayedToolOutputChars ?? DECAYED_TOOL_OUTPUT_MAX_CHARS)
  const maxIn = Math.max(64, options?.maxDecayedToolInputChars ?? DECAYED_TOOL_INPUT_MAX_CHARS)
  const parts: string[] = []
  switch (block.kind) {
    case 'text':
      appendSection(parts, '', decay ? decaySerializedValue(block.text, maxOut) : block.text)
      break
    case 'tool_use':
      appendSection(parts, 'Tool', block.toolName)
      {
        const inp = block.inputJson ?? block.inputPreview
        appendSection(parts, 'Input', decay ? decaySerializedValue(inp, maxIn) : inp)
      }
      break
    case 'tool_result':
      {
        const out = block.output ?? block.outputJson ?? block.preview
        appendSection(
          parts,
          block.isError === true ? 'Tool error' : 'Tool result',
          decay ? decaySerializedValue(out, maxOut) : out,
        )
      }
      break
    case 'tool_output_tail':
      appendSection(
        parts,
        block.truncatedHead === true ? 'Exact tool output tail' : 'Tool output',
        decay ? decaySerializedValue(block.tail, maxOut) : block.tail,
      )
      break
    case 'plan':
      appendSection(parts, 'Plan', block.text)
      appendSection(parts, 'Plan explanation', block.explanation)
      appendSection(parts, 'Plan steps', block.steps)
      break
    case 'goal':
      appendSection(parts, 'Goal', block.objective)
      appendSection(parts, 'Goal status', block.status)
      break
    case 'delegate_progress':
      appendSection(parts, 'Delegate', block.agentId)
      appendSection(parts, 'Delegate goal', block.goal)
      appendSection(parts, 'Delegate progress', decay ? decaySerializedValue(block.text, maxOut) : block.text)
      appendSection(parts, '', childBlockSemanticText(block.block, options))
      break
    case 'error':
      appendSection(parts, 'Error', block.error)
      break
    default:
      break
  }
  return parts.join('\n')
}

/** Normalize a persisted browser-visible record into a model-continuity role. */
export function modelHistorySemanticRole(value: unknown): ModelHistorySemanticRole | null {
  const message = asRecord(value)
  const role = message?.role
  return typeof role === 'string' && MODEL_HISTORY_SEMANTIC_ROLES.has(role as ModelHistorySemanticRole)
    ? role as ModelHistorySemanticRole
    : null
}

/**
 * Serialize the model-useful semantic facts of one browser-visible record.
 *
 * This is intentionally not a UI projection or a summary. Tool input/output,
 * structured plans/goals and delegate child results are copied into a
 * deterministic textual envelope so a CCB↔Codex switch does not make the new
 * runner redo completed work. Explicit opaque binary bytes are represented by
 * deterministic size/type markers; their exact payload remains in the
 * immutable browser/audit tape. The later model-window selector may retain an
 * explicitly labelled exact suffix solely when the physical provider context
 * cannot hold the whole transcript; browser history remains untouched.
 */
export function modelHistorySemanticText(
  value: unknown,
  options?: ModelHistorySemanticOptions,
): string {
  const message = asRecord(value)
  const role = modelHistorySemanticRole(message)
  if (!message || !role || message.system === true) return ''
  const decay = options?.decayToolOutput === true
  const maxOut = Math.max(64, options?.maxDecayedToolOutputChars ?? DECAYED_TOOL_OUTPUT_MAX_CHARS)
  const maxIn = Math.max(64, options?.maxDecayedToolInputChars ?? DECAYED_TOOL_INPUT_MAX_CHARS)
  const parts: string[] = []
  const body = textContent(message)
  switch (role) {
    case 'user': {
      const prompt = formatMessageReplyPrompt(
        typeof message._modelText === 'string' ? message._modelText : body,
        normalizeMessageReplyQuote(message._replyTo),
      )
      appendSection(parts, '', prompt)
      appendSection(parts, '', formatUserMediaPathHints(message, prompt))
      break
    }
    case 'assistant':
      appendSection(parts, '', body)
      break
    case 'tool':
      appendSection(parts, 'Tool', message.toolName)
      {
        const inp = message.inputJson ?? message.toolInput ?? message.inputPreview
        appendSection(parts, 'Input', decay ? decaySerializedValue(inp, maxIn) : inp)
      }
      if (decay) {
        const status = message.isError === true || message.error ? 'error' : 'ok'
        appendSection(parts, 'Status', status)
        const output = message.output ?? message.outputJson ?? message.bashTail ?? body
        appendSection(parts, 'Output', decaySerializedValue(output, maxOut))
        appendSection(parts, 'Error', decaySerializedValue(message.error, maxOut))
      } else {
        const output = message.output ?? message.outputJson ?? message.bashTail
        // Materialized tool rows commonly carry the exact same bytes in both
        // `text` and `output`. Labels make the final sections unequal, so the
        // generic section de-duper cannot catch this. Compare the raw bodies
        // before labelling to avoid doubling giant Bash output in sidecars and
        // in the finite model window.
        if (body !== serialized(output)) appendSection(parts, 'Summary', body)
        appendSection(parts, 'Output', output)
        appendSection(parts, 'Error', message.error)
      }
      break
    case 'plan':
      appendSection(parts, 'Plan', body)
      appendSection(parts, 'Explanation', message.explanation)
      appendSection(parts, 'Steps', message.steps)
      break
    case 'goal':
      appendSection(parts, 'Goal', message.objective ?? body)
      appendSection(parts, 'Status', message.status ?? message.goalStatus)
      appendSection(parts, 'Token budget', message.tokenBudget)
      appendSection(parts, 'Tokens used', message.tokensUsed)
      break
    case 'agent-group':
      appendSection(parts, 'Delegation', decay ? decaySerializedValue(body, maxOut) : body)
      appendSection(parts, 'Agent', message._delegateAgentId ?? message.agentId)
      appendSection(parts, 'Goal', message._delegateGoal)
      appendSection(parts, 'Status', message._delegateStatus ?? message.status)
      appendSection(
        parts,
        'Result',
        decay ? decaySerializedValue(message._resultPreview, maxOut) : message._resultPreview,
      )
      if (Array.isArray(message.childBlocks)) {
        if (decay) {
          // Older delegated runs collapse child tool chatter to compact summaries.
          const toolNames: string[] = []
          for (const child of message.childBlocks) {
            const rec = asRecord(child)
            if (rec?.kind === 'tool_use' && typeof rec.toolName === 'string' && toolNames.length < 12) {
              toolNames.push(rec.toolName)
            } else if (rec?.kind === 'error' || rec?.kind === 'text') {
              appendSection(parts, '', childBlockSemanticText(child, options))
            }
          }
          if (toolNames.length > 0) {
            appendSection(parts, 'Tools used', `${toolNames.join(', ')} (${message.childBlocks.length} child blocks decayed)`)
          }
        } else {
          for (const child of message.childBlocks) {
            appendSection(parts, '', childBlockSemanticText(child))
          }
        }
      }
      break
    case 'error':
      appendSection(parts, 'Error', body || message.error)
      appendSection(parts, 'Detail', message._errorDetail)
      break
  }
  return parts.join('\n')
}

export interface ProjectedModelHistoryRow {
  role: ModelHistorySemanticRole
  text: string
  decayed: boolean
  raw: unknown
}

/**
 * Project a full chronological message sequence for replay/handoff.
 * Keeps the most recent `recentFullTurns` user-turn segments at full fidelity
 * while decaying older `tool` and `agent-group` rows to compact summaries so
 * historical tool noise never floods the replay window. Browser/lossless storage
 * is untouched.
 */
export function projectModelHistoryForReplay(
  messages: readonly unknown[],
  options?: {
    recentFullTurns?: number
    maxDecayedToolOutputChars?: number
    maxDecayedToolInputChars?: number
  },
): ProjectedModelHistoryRow[] {
  const recentFullTurns = Math.max(0, Math.floor(options?.recentFullTurns ?? DEFAULT_RECENT_FULL_TURNS))
  // Identify index of the Nth-from-last user message; anything before it is "older".
  let cutoffIndex = 0
  if (recentFullTurns > 0) {
    let seenUsers = 0
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (modelHistorySemanticRole(messages[i]) === 'user') {
        seenUsers += 1
        if (seenUsers === recentFullTurns) {
          cutoffIndex = i
          break
        }
      }
    }
  } else {
    cutoffIndex = messages.length
  }

  const out: ProjectedModelHistoryRow[] = []
  for (let i = 0; i < messages.length; i += 1) {
    const raw = messages[i]
    const role = modelHistorySemanticRole(raw)
    if (!role) continue
    const shouldDecay = i < cutoffIndex && (role === 'tool' || role === 'agent-group')
    const text = modelHistorySemanticText(
      raw,
      shouldDecay
        ? {
            decayToolOutput: true,
            maxDecayedToolOutputChars: options?.maxDecayedToolOutputChars,
            maxDecayedToolInputChars: options?.maxDecayedToolInputChars,
          }
        : undefined,
    ).trim()
    if (!text) continue
    out.push({ role, text, decayed: shouldDecay, raw })
  }
  return out
}

export function modelHistoryRoleLabel(role: ModelHistorySemanticRole): string {
  switch (role) {
    case 'user': return 'User'
    case 'assistant': return 'Assistant'
    case 'tool': return 'Tool record'
    case 'plan': return 'Plan update'
    case 'goal': return 'Goal update'
    case 'agent-group': return 'Delegate record'
    case 'error': return 'Agent error'
  }
}

/** Approximate provider tokens without coupling the platform to one tokenizer.
 * ASCII prose is charged at four characters/token; every non-ASCII code point
 * is charged as one token so Chinese history is not overfilled. */
export function estimateModelHistoryTokens(text: string): number {
  let ascii = 0
  let nonAscii = 0
  // This estimate runs synchronously on the streaming request's final
  // chunk. Avoid allocating a one-character string for each code point.
  for (let i = 0; i < text.length; i++) {
    const point = text.codePointAt(i)!
    if (point <= 0x7f) ascii += 1
    else {
      nonAscii += 1
      if (point > 0xffff) i += 1
    }
  }
  return Math.ceil(ascii / 4) + nonAscii
}

/** Conservative tokenizer-independent upper bound used when a transcript is
 * rebuilt as one synthetic prompt. Byte-level tokenizers cannot emit more
 * tokens than the UTF-8 bytes supplied to them. */
export function estimateModelHistoryUtf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

// Keep the native transport window and envelope reservation paired. The map
// accepts untrusted historical engine values without coercing them into keys.
type HistoryBudget = { window: number; reserved: number; nativeFiniteContext: boolean }
const historyBudgets: ReadonlyMap<unknown, HistoryBudget> = new Map(Object.entries({
  ccb: { window: ANTIGRAVITY_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS, reserved: 33_256, nativeFiniteContext: true },
  codex: { window: CODEX_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS, reserved: 33_256, nativeFiniteContext: true },
  grok: { window: CODEX_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS, reserved: 33_256, nativeFiniteContext: true },
  cursor: { window: CURSOR_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS, reserved: 16_256, nativeFiniteContext: false },
  antigravity: { window: ANTIGRAVITY_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS, reserved: 16_256, nativeFiniteContext: false },
  zcode: { window: ANTIGRAVITY_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS, reserved: 16_256, nativeFiniteContext: false },
  pi: { window: PI_NATIVE_HISTORY_CONTEXT_WINDOW_TOKENS, reserved: 16_256, nativeFiniteContext: false },
} satisfies Record<ModelAuthorityEngine, HistoryBudget>))

/**
 * Only engines with native finite-context reads use the wider byte allowance
 * for archived history. Unknown engines keep the conservative one-byte bound.
 */
export function usesNativeFiniteContextEngine(engine?: string): boolean {
  return historyBudgets.get(engine)?.nativeFiniteContext === true
}

/** Resolve the executable context window used for model-history transport. */
export function resolveModelHistoryContextWindow(
  declaredContextWindow: number | null | undefined,
  engine?: string,
): number | null {
  if (
    typeof declaredContextWindow === 'number' &&
    Number.isSafeInteger(declaredContextWindow) &&
    declaredContextWindow > 0
  ) return declaredContextWindow
  if (declaredContextWindow !== null) return null
  return historyBudgets.get(engine)?.window ?? null
}

/** Always returns a finite context window (200k default) for bounded archive walks. */
export function resolveEffectiveModelHistoryContextWindow(
  declaredContextWindow: number | null | undefined,
  engine?: string,
): number {
  return (
    resolveModelHistoryContextWindow(declaredContextWindow, engine) ??
    DEFAULT_FALLBACK_HISTORY_CONTEXT_WINDOW_TOKENS
  )
}

/** Tokens available to prior conversation after bytes and runner-specific
 * headroom already known at this layer. The final proxy composition boundary
 * still enforces the signed request window. */
export function availableModelHistoryTokens(
  contextWindow: number,
  currentUserText: string,
  additionalReservedTokens = 256,
): number {
  return Math.max(
    0,
    contextWindow - estimateModelHistoryTokens(currentUserText) -
      Math.max(0, Math.floor(additionalReservedTokens)),
  )
}

/**
 * CCB reconstructs provider-switch history as a new user message. On that
 * first request there is no previous API usage row, so its proactive compact
 * check can only estimate the reconstructed message itself; the system/tool
 * envelope is added later. Keep the same 20k summary-output + 13k compact
 * buffer that the runners need, plus the existing 256-token transport
 * allowance. A rebuilt Codex thread also needs this headroom: otherwise its
 * first compact request can itself exceed the window.
 * Antigravity / Cursor / ZCode also inject platform prompt + tool schemas,
 * so reserve 16k + 256 instead of only 256.
 */
export function modelHistoryReservedTokens(engine?: string): number {
  return historyBudgets.get(engine)?.reserved ?? 256
}

/** Return a Unicode-safe exact suffix that fits the approximate token budget. */
export function exactModelHistoryTextSuffix(text: string, maxTokens: number): string {
  let quarterTokens = 0
  const maxQuarterTokens = Math.max(0, Math.floor(maxTokens)) * 4
  let start = text.length
  while (start > 0) {
    let charStart = start - 1
    const last = text.charCodeAt(charStart)
    if (last >= 0xdc00 && last <= 0xdfff && charStart > 0) {
      const first = text.charCodeAt(charStart - 1)
      if (first >= 0xd800 && first <= 0xdbff) charStart -= 1
    }
    const codePoint = text.codePointAt(charStart)!
    const units = codePoint <= 0x7f ? 1 : 4
    if (quarterTokens + units > maxQuarterTokens) break
    quarterTokens += units
    start = charStart
  }
  return text.slice(start)
}
