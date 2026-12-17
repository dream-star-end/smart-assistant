/**
 * Shared low-level remote tool wire primitives and async private-directory helpers.
 * Lives in `rt-exec-env` (rank 0) with zero `syncIo`, zero `R3-*`, and zero subdomain crossings.
 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { createLimitRegistry } from '@openclaude/kernel'

export const CC5_MOUNT = '/run/oc/cc5-remote-t1555u'
export const CC5_AUTHORITY_KEYRING_FILE = `${CC5_MOUNT}/authority-public.json`

const callDeadline = 'remote_tool_host.call_timeout_ms'
const limits = createLimitRegistry({
  initial: [{
    id: callDeadline,
    domain: 'gateway.remote_tool_host',
    tier: 'L2_budget',
    unit: 'ms',
    rationale: 'Bound each tools/call, allowing a ten-minute shell command plus one minute for transport and cleanup.',
    owner: 'gateway-runtime',
    onHit: 'fail_loud',
    value: 11 * 60_000,
  }],
})
export const CC5_TOOLHOST_CALL_TIMEOUT_MS = limits.resolve(callDeadline)

/** Every remote tool is an alias in the lane's catalog; membership is the relay's check. */
export const CC5_NATIVE_TOOL_NAME = /^mcp__ocbridge__(?:t[0-9]{1,3}|[A-Za-z0-9_-]{1,48})$/
/** Legacy single-tool input bound (bytes). */
export const CC5_TOOL_INPUT_MAX_BYTES = 98304
/** Legacy single-tool result bound (bytes). */
export const CC5_TOOL_RESULT_MAX_BYTES = 128 * 1024
/** Legacy journaled receipt bound (bytes). */
export const CC5_TOOL_RECEIPT_MAX_BYTES = CC5_TOOL_RESULT_MAX_BYTES * 2
/** Expanded tool bounds for `remote-driver-v4` (`core/mcp_client.py` MAX_ARGUMENTS / MAX_RESULT). */
export const REMOTE_V4_TOOL_INPUT_MAX_BYTES = 4 * 1024 * 1024
export const REMOTE_V4_TOOL_RESULT_MAX_BYTES = 4 * 1024 * 1024

export interface Cc5ToolResult {
  content: Array<Record<string, unknown> & { type: string }>
  isError: boolean
}

const LONE_SURROGATE = /\p{Surrogate}/u

function requireInput(value: unknown): asserts value {
  if (!value) throw new Error('CC5_NATIVE_TOOL_INPUT_INVALID')
}

function requireToolDir(ok: unknown): asserts ok {
  if (!ok) throw new Error('CC5_FIXED_TOOL_REJECTED')
}

function wellFormed(value: unknown): boolean {
  if (typeof value === 'string') return !LONE_SURROGATE.test(value)
  if (Array.isArray(value)) return value.every(wellFormed)
  if (value && typeof value === 'object') {
    return Object.entries(value).every(
      ([key, item]) => !LONE_SURROGATE.test(key) && wellFormed(item),
    )
  }
  return (
    typeof value !== 'number' ||
    (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))
  )
}

/**
 * Wire canonical JSON shared with remote Python MCP helpers: object keys sorted in UTF-8 byte
 * order, numbers in ECMAScript Number::toString form, compact, raw UTF-8 strings.
 */
function canonicalToolJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalToolJson(item === undefined ? null : item)).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')))
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalToolJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function validateCc5NativeToolInput(
  name: string,
  args: unknown,
  maxBytes = CC5_TOOL_INPUT_MAX_BYTES,
): void {
  const validObj = Boolean(args && typeof args === 'object' && !Array.isArray(args))
  requireInput(
    CC5_NATIVE_TOOL_NAME.test(name) &&
      validObj &&
      wellFormed(args) &&
      Buffer.byteLength(canonicalToolJson(args)) <= maxBytes,
  )
}

export function cc5ToolInputSha256(args: unknown): string {
  requireInput(args && typeof args === 'object' && !Array.isArray(args))
  return createHash('sha256').update(canonicalToolJson(args)).digest('hex')
}

export function cc5ToolResultBytes(value: unknown): number {
  return Buffer.byteLength(canonicalToolJson(value), 'utf8')
}

function base64DecodedBytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding)
}

function extractImageBase64(block: Record<string, unknown>): string | undefined {
  if (block.type !== 'image') return undefined
  if (typeof block.data === 'string') return block.data
  const source = block.source as { data?: unknown } | undefined
  return typeof source?.data === 'string' ? source.data : undefined
}

function utf8Boundary(bytes: Buffer, length: number): number {
  let end = Math.min(length, bytes.length)
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--
  return end
}

function appendTruncationNote(
  blocks: Array<Record<string, unknown>>,
  note: string,
): Array<Record<string, unknown>> {
  const withNote = blocks.map((block) => ({ ...block }))
  for (let index = withNote.length - 1; index >= 0; index--) {
    const entry = withNote[index]!
    if (entry.type === 'text' && typeof entry.text === 'string') {
      withNote[index] = { ...entry, text: `${entry.text}${note}` }
      return withNote
    }
  }
  withNote.push({ type: 'text', text: note.trimStart() })
  return withNote
}

function truncateTextBlocksToBudget(
  blocks: Array<Record<string, unknown>>,
  isError: boolean,
  note: string,
  maxBytes: number,
): Cc5ToolResult {
  const head = blocks
    .map((block) => (typeof block.text === 'string' ? block.text : JSON.stringify(block)))
    .join('\n\n')
  const bytes = Buffer.from(head, 'utf8')
  const makeSlice = (length: number): Cc5ToolResult => ({
    content: [
      { type: 'text', text: `${bytes.subarray(0, utf8Boundary(bytes, length)).toString('utf8')}${note}` },
    ],
    isError,
  })
  let low = 0
  let high = bytes.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (cc5ToolResultBytes(makeSlice(middle)) <= maxBytes) low = middle
    else high = middle - 1
  }
  return makeSlice(low)
}

export function boundCc5ToolResult(result: Cc5ToolResult, maxBytes?: number): Cc5ToolResult
export function boundCc5ToolResult(result: unknown, maxBytes?: number): unknown
export function boundCc5ToolResult(
  result: unknown,
  maxBytes = CC5_TOOL_RESULT_MAX_BYTES,
): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  const value = result as Partial<Cc5ToolResult>
  if (!Array.isArray(value.content)) return result
  const originalBytes = cc5ToolResultBytes(result)
  if (originalBytes <= maxBytes) return result
  const isError = value.isError as boolean
  const note = `\n\n[cc5 tool result truncated: original ${originalBytes} bytes]`
  const content = value.content as Array<Record<string, unknown>>
  const degraded = content.map((block) => {
    const data = extractImageBase64(block)
    if (data === undefined) return block
    const bytes = base64DecodedBytes(data)
    return {
      type: 'text',
      text: `[image omitted: original ${bytes} bytes, too large to transfer; read a smaller region or downscale]`,
    }
  })
  const withNote = appendTruncationNote(degraded, note)
  if (cc5ToolResultBytes({ content: withNote, isError }) <= maxBytes) {
    return { content: withNote, isError }
  }
  return truncateTextBlocksToBudget(degraded, isError, note, maxBytes)
}

export function assertCc5ToolResult(
  value: unknown,
  maxBytes = CC5_TOOL_RESULT_MAX_BYTES,
): asserts value is Cc5ToolResult {
  const result = value as Cc5ToolResult | undefined
  const validShape = Boolean(
    result &&
      typeof result === 'object' &&
      typeof result.isError === 'boolean' &&
      Array.isArray(result.content) &&
      result.content.every(
        (block) =>
          block && typeof block === 'object' && !Array.isArray(block) && typeof block.type === 'string',
      ),
  )
  requireInput(validShape && cc5ToolResultBytes(result) <= maxBytes)
}

export async function syncDirAsync(path: string): Promise<void> {
  const fh = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await fh.sync()
  } finally {
    await fh.close()
  }
}

export async function privateDirAsync(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const st = await lstat(path)
  requireToolDir(st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o077) === 0)
}
