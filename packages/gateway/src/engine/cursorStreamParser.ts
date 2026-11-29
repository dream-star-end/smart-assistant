import type { TurnParams } from './engineAdapter.js'
import type { EngineExternalBillingEvent } from './engineEvents.js'
import { BINARY_BLOCK_OMITTED_NOTICE, isBinaryInputBlock } from './promptInput.js'

export type CursorEvent = Record<string, unknown> & { type?: unknown; session_id?: unknown }
export type ReportedUsage = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

const MAX_SHELL_BYTE_DECODE = 2 * 1024 * 1024

export function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return ''
  try {
    return JSON.stringify(value)
  } catch (err) {
    void err
    return String(value)
  }
}

function oversizedOutputNotice(byteLength: number): string {
  return `[输出过大，已省略 ${byteLength} 字节]`
}

/** UTF-8 byte arrays from serde of `Vec<u8>`. Anything else → null (never stringify). */
export function decodeUtf8Bytes(value: unknown): string | null {
  if (value instanceof Uint8Array) {
    if (value.length > MAX_SHELL_BYTE_DECODE) return oversizedOutputNotice(value.length)
    return Buffer.from(value).toString('utf8')
  }
  if (!Array.isArray(value)) return null
  if (value.length === 0) return ''
  if (value.length > MAX_SHELL_BYTE_DECODE) return oversizedOutputNotice(value.length)
  const bytes = new Uint8Array(value.length)
  for (let i = 0; i < value.length; i += 1) {
    const n = value[i]
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 255) return null
    bytes[i] = n
  }
  return Buffer.from(bytes).toString('utf8')
}

export function shellFieldText(value: unknown): string {
  if (typeof value === 'string') return value
  return decodeUtf8Bytes(value) ?? ''
}

export function promptOf(input: TurnParams['input']): string {
  // P0-2: base64 二进制 block 绝不 stringify 进纯文本 prompt, 占位替换。
  if (typeof input === 'string') return input
  return input
    .map((v) => {
      if (v.type === 'text') return textOf(v.text)
      if (isBinaryInputBlock(v)) return BINARY_BLOCK_OMITTED_NOTICE
      return textOf(v)
    })
    .filter(Boolean)
    .join('\n')
}

export function nonnegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined
}

export function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function isStructuredThinkingBlock(item: Record<string, unknown>): boolean {
  const type = textOf(item.type ?? item.kind).toLowerCase()
  if (type === 'thinking' || type === 'thought') return true
  return typeof item.thinking === 'string'
}

function structuredThinkingTextOf(item: Record<string, unknown>): string {
  if (typeof item.thinking === 'string' && item.thinking) return item.thinking
  if (typeof item.text === 'string' && item.text) return item.text
  if (typeof item.content === 'string' && item.content) return item.content
  return ''
}

export function assistantContentBlocksOf(
  event: CursorEvent,
): Array<{ kind: 'text' | 'thinking'; text: string }> {
  const message = recordOf(event.message)
  const content = Array.isArray(message?.content)
    ? message.content
    : Array.isArray(event.content)
      ? event.content
      : null
  if (content) {
    const blocks: Array<{ kind: 'text' | 'thinking'; text: string }> = []
    for (const block of content) {
      const item = recordOf(block)
      if (!item) continue
      if (isStructuredThinkingBlock(item)) {
        const text = structuredThinkingTextOf(item)
        if (text) blocks.push({ kind: 'thinking', text })
        continue
      }
      if (textOf(item.type).toLowerCase() === 'text' && typeof item.text === 'string' && item.text) {
        blocks.push({ kind: 'text', text: item.text })
      }
    }
    return blocks
  }
  const text =
    typeof event.text === 'string'
      ? event.text
      : typeof event.content === 'string'
        ? event.content
        : typeof event.delta === 'string'
          ? event.delta
          : typeof event.message === 'string'
            ? event.message
            : ''
  return text ? [{ kind: 'text', text }] : []
}

export function assistantTextOf(event: CursorEvent): string {
  return assistantContentBlocksOf(event)
    .filter((block) => block.kind === 'text')
    .map((block) => block.text)
    .join('')
}

export function usageOf(event: CursorEvent): ReportedUsage | undefined {
  const raw = recordOf(event.usage)
  if (!raw) return undefined
  const input = nonnegative(raw.input_tokens ?? raw.inputTokens)
  const output = nonnegative(raw.output_tokens ?? raw.outputTokens)
  const cacheRead = nonnegative(
    raw.cache_read_input_tokens ?? raw.cacheReadInputTokens ?? raw.cacheReadTokens,
  )
  const cacheCreation = nonnegative(
    raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens ?? raw.cacheWriteTokens,
  )
  const usage: ReportedUsage = {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheCreation !== undefined ? { cache_creation_input_tokens: cacheCreation } : {}),
  }
  return Object.keys(usage).length ? usage : undefined
}

export function finalUsageMeta(usage: ReportedUsage | undefined): Record<string, number> {
  if (!usage) return {}
  return {
    ...(usage.input_tokens !== undefined ? { inputTokens: usage.input_tokens } : {}),
    ...(usage.output_tokens !== undefined ? { outputTokens: usage.output_tokens } : {}),
    ...(usage.cache_read_input_tokens !== undefined
      ? { cacheReadTokens: usage.cache_read_input_tokens }
      : {}),
    ...(usage.cache_creation_input_tokens !== undefined
      ? { cacheCreationTokens: usage.cache_creation_input_tokens }
      : {}),
  }
}

export function parseCursorSlotResults(
  text: string,
): NonNullable<EngineExternalBillingEvent['cursorSlotResults']> {
  const out: NonNullable<EngineExternalBillingEvent['cursorSlotResults']> = []
  const re = /^oc-cursor: slot_result (\d+) (ok|fail_auth|fail_quota|fail)$/gm
  for (const match of text.matchAll(re)) {
    const slot = Number(match[1])
    if (!Number.isInteger(slot) || slot < 1) continue
    out.push({ slot, result: match[2] as 'ok' | 'fail_auth' | 'fail_quota' | 'fail' })
  }
  return out
}

export function unavailable(detail: string): 'auth' | 'quota' | null {
  if (/auth|credential|unauthorized|forbidden|api.?key|not logged in|\b401\b|\b403\b/i.test(detail)) {
    return 'auth'
  }
  if (/quota|rate.?limit|usage limit|subscription|credits? exhausted|\b429\b/i.test(detail)) {
    return 'quota'
  }
  return null
}

interface ReprParserState {
  readonly input: string
  pos: number
}

function skipReprWs(state: ReprParserState): void {
  while (state.pos < state.input.length && /\s/.test(state.input[state.pos]!)) {
    state.pos += 1
  }
}

function parseReprEscape(state: ReprParserState): string {
  const next = state.input[state.pos + 1]
  if (next === undefined) throw new Error('repr string: dangling escape')
  if (next === 'n') { state.pos += 2; return '\n' }
  if (next === 't') { state.pos += 2; return '\t' }
  if (next === 'r') { state.pos += 2; return '\r' }
  if (next === "'" || next === '"' || next === '\\') { state.pos += 2; return next }
  if (next === 'x') {
    const hex = state.input.slice(state.pos + 2, state.pos + 4)
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error('repr string: bad \\x escape')
    state.pos += 4
    return String.fromCharCode(Number.parseInt(hex, 16))
  }
  throw new Error(`repr string: unsupported escape \\${next}`)
}

function parseReprString(state: ReprParserState): string {
  skipReprWs(state)
  const quote = state.input[state.pos]!
  if (quote !== '"' && quote !== "'") {
    throw new Error(`repr string: expected quote at ${state.pos}`)
  }
  state.pos += 1
  let out = ''
  for (;;) {
    if (state.pos >= state.input.length) throw new Error('repr string: unterminated')
    const ch = state.input[state.pos]!
    if (ch === quote) { state.pos += 1; return out }
    if (ch === '\\') { out += parseReprEscape(state); continue }
    out += ch
    state.pos += 1
  }
}

function parseReprList(state: ReprParserState): unknown[] {
  state.pos += 1
  const items: unknown[] = []
  skipReprWs(state)
  if (state.input[state.pos] === ']') { state.pos += 1; return items }
  for (;;) {
    items.push(parseReprValue(state))
    skipReprWs(state)
    const ch = state.input[state.pos]
    if (ch === ',') { state.pos += 1; continue }
    if (ch === ']') { state.pos += 1; return items }
    throw new Error(`repr list: unexpected ${JSON.stringify(ch)} at ${state.pos}`)
  }
}

function parseReprObject(state: ReprParserState): Record<string, unknown> {
  state.pos += 1
  const obj = Object.create(null) as Record<string, unknown>
  skipReprWs(state)
  if (state.input[state.pos] === '}') { state.pos += 1; return obj }
  for (;;) {
    skipReprWs(state)
    const key = parseReprString(state)
    skipReprWs(state)
    if (state.input[state.pos] !== ':') throw new Error(`repr object: expected ':' at ${state.pos}`)
    state.pos += 1
    obj[key] = parseReprValue(state)
    skipReprWs(state)
    const ch = state.input[state.pos]
    if (ch === ',') { state.pos += 1; continue }
    if (ch === '}') { state.pos += 1; return obj }
    throw new Error(`repr object: unexpected ${JSON.stringify(ch)} at ${state.pos}`)
  }
}

function parseReprLiteralOrNumber(state: ReprParserState): unknown {
  const rest = state.input.slice(state.pos)
  if (rest.startsWith('True')) {
    if (!/^True\b/.test(rest)) throw new Error('bad True')
    state.pos += 4
    return true
  }
  if (rest.startsWith('False')) {
    if (!/^False\b/.test(rest)) throw new Error('bad False')
    state.pos += 5
    return false
  }
  if (rest.startsWith('None')) {
    if (!/^None\b/.test(rest)) throw new Error('bad None')
    state.pos += 4
    return null
  }
  const num = /^[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/.exec(rest)
  if (num) {
    const value = Number(num[0])
    if (/^[+-]?\d+$/.test(num[0]) && !Number.isSafeInteger(value)) {
      throw new Error('repr int exceeds safe integer range')
    }
    state.pos += num[0].length
    return value
  }
  throw new Error(`repr value: unexpected ${JSON.stringify(state.input[state.pos])} at ${state.pos}`)
}

function parseReprValue(state: ReprParserState): unknown {
  skipReprWs(state)
  const ch = state.input[state.pos]!
  if (ch === '[') return parseReprList(state)
  if (ch === '{') return parseReprObject(state)
  if (ch === '"' || ch === "'") return parseReprString(state)
  return parseReprLiteralOrNumber(state)
}

/** 递归下降解析 Python repr 字符串, 绝不改写原文本后再 JSON.parse。 */
export function parsePythonReprValue(input: string): unknown {
  const state: ReprParserState = { input, pos: 0 }
  const value = parseReprValue(state)
  skipReprWs(state)
  if (state.pos !== input.length) throw new Error(`repr trailing input at ${state.pos}`)
  return value
}

/** 展示层归一化: 尽力把 JSON / Python repr 字符串解回对象, 失败返回 null。 */
export function looseValue<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'object') return value as T
  if (typeof value !== 'string') return null
  const s = value.trim()
  if (!s.startsWith('[') && !s.startsWith('{')) return null
  try {
    return JSON.parse(s) as T
  } catch (err) {
    void err
  }
  try {
    return parsePythonReprValue(s) as T
  } catch (err) {
    void err
    return null
  }
}
