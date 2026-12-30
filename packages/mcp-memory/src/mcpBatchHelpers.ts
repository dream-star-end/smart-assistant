/**
 * Pure parsing, formatting, bounded-output, concurrency, and process helpers
 * for `oc-memory mcp-batch` (`mcpBatchRunner.ts`).
 */
import { MCP_BATCH_RUNNER_LIMIT_IDS as LIM, mcpBatchRunnerLimits } from './mcpBatchRunnerLimits.js'

export const MAX_STEP_RESULT_BYTES = mcpBatchRunnerLimits.resolve(LIM.maxStepResultBytes)
export const MAX_TOTAL_OUTPUT_BYTES = mcpBatchRunnerLimits.resolve(LIM.maxTotalOutputBytes)
const MAX_TOOL_DESCRIPTION_CHARS = mcpBatchRunnerLimits.resolve(LIM.maxToolDescriptionChars)

export const MCP_BATCH_USAGE = [
  'usage:',
  '  oc-memory mcp-batch --list-servers [--mcp-config <path>] [--servers a,b]',
  '  oc-memory mcp-batch --list-tools <serverId> [--mcp-config <path>] [--servers a,b] [--timeout-ms N]',
  '  oc-memory mcp-batch [--script <code_or_@file>] [--mcp-config <path>] [--servers a,b]',
  '                      [--max-calls N] [--max-concurrency N]',
  '                      [--step-timeout-ms N] [--timeout-ms N]',
  '  (if --script is omitted, JavaScript code is read from stdin)',
  '',
  'sandbox API:',
  '  mcp.servers()                           -> string[]',
  `  await mcp.tools(serverId)               -> Array<{ name, description, inputSchema }> (${MAX_TOOL_DESCRIPTION_CHARS} chars/description)`,
  `  await mcp.call(serverId, tool, args?)   -> parsed JSON or text (${MAX_STEP_RESULT_BYTES / 1024} KiB cap/step)`,
  `  print(...) / console.log|warn|error(...) -> buffered output (${MAX_TOTAL_OUTPUT_BYTES / 1024} KiB cap total)`,
  '  await sleep(ms)                         -> bounded delay',
].join('\n')

export class ReadOnlyTurnForbiddenError extends Error {
  constructor() {
    super(
      '[READ_ONLY_TURN_FORBIDDEN] oc-memory mcp-batch is disabled during read-only / advisor turns',
    )
    this.name = 'ReadOnlyTurnForbiddenError'
  }
}

export class MaxCallsExceededError extends Error {
  constructor(limit: number) {
    super(`[MAX_CALLS_EXCEEDED] mcp.call exceeded maxCalls limit (${limit})`)
    this.name = 'MaxCallsExceededError'
  }
}

export class BatchTimeoutError extends Error {
  constructor(message: string) {
    super(`[BATCH_TIMEOUT] ${message}`)
    this.name = 'BatchTimeoutError'
  }
}

export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(input, 'utf8')
  if (buf.length <= maxBytes) return input
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1
  }
  return buf.subarray(0, end).toString('utf8')
}

export function clampPositiveInt(
  value: number | undefined,
  defaultValue: number,
  hardMax: number,
  label: string,
): number {
  if (value === undefined) return defaultValue
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer (got ${String(value)})`)
  }
  return Math.min(value, hardMax)
}

export function truncateDescription(desc: string | undefined): string {
  if (!desc) return ''
  const trimmed = desc.trim()
  if (trimmed.length <= MAX_TOOL_DESCRIPTION_CHARS) return trimmed
  // A UTF-16 character budget must not split the final surrogate pair.
  let end = MAX_TOOL_DESCRIPTION_CHARS - 3
  const last = trimmed.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  return `${trimmed.slice(0, end)}...`
}

export function formatTotalOutput(
  body: string,
  exactTotalBytes: number,
): { output: string; truncated: boolean; totalBytes: number } {
  if (exactTotalBytes <= MAX_TOTAL_OUTPUT_BYTES) {
    return { output: body, truncated: false, totalBytes: exactTotalBytes }
  }
  const suffix = `\n[truncated: total ${exactTotalBytes} bytes]\n`
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, MAX_TOTAL_OUTPUT_BYTES - suffixBytes)
  const prefix = truncateUtf8Bytes(body, budget)
  return {
    output: `${prefix}${suffix}`,
    truncated: true,
    totalBytes: exactTotalBytes,
  }
}

export class ControlledOutputBuffer {
  private chunks: string[] = []
  private storedBytes = 0
  private totalBytes = 0
  private readonly storeCap = MAX_TOTAL_OUTPUT_BYTES + 4096

  append(text: string): void {
    const bytes = Buffer.byteLength(text, 'utf8')
    this.totalBytes += bytes
    if (this.storedBytes < this.storeCap) {
      const remaining = this.storeCap - this.storedBytes
      if (bytes <= remaining) {
        this.chunks.push(text)
        this.storedBytes += bytes
      } else {
        const sliced = truncateUtf8Bytes(text, remaining)
        this.chunks.push(sliced)
        this.storedBytes += Buffer.byteLength(sliced, 'utf8')
      }
    }
  }

  appendLine(line: string): void {
    this.append(`${line}\n`)
  }

  finalize(returnText?: string): { output: string; truncated: boolean; totalBytes: number } {
    if (returnText !== undefined) {
      this.append(returnText.endsWith('\n') ? returnText : `${returnText}\n`)
    }
    const raw = this.chunks.join('')
    const formatted = formatTotalOutput(raw, this.totalBytes)
    if (formatted.output && !formatted.output.endsWith('\n')) {
      return { ...formatted, output: `${formatted.output}\n` }
    }
    return formatted
  }
}

export class AsyncSemaphore {
  private active = 0
  private readonly waiters: Array<{
    resolve: () => void
    reject: (err: Error) => void
    cleanup: () => void
  }> = []

  constructor(private readonly maxConcurrency: number) {}

  acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(toAbortError(signal.reason, 'batch execution timed out'))
    }
    if (this.active < this.maxConcurrency) {
      this.active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(toAbortError(signal.reason, 'batch execution timed out'))
      }
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.waiters.push({ resolve, reject, cleanup })
    })
  }

  release(): void {
    const next = this.waiters.shift()
    if (next) {
      next.cleanup()
      next.resolve()
      return
    }
    if (this.active > 0) this.active -= 1
  }
}

export function toAbortError(reason: unknown, fallback: string): Error {
  if (reason instanceof Error) return reason
  if (typeof reason === 'string' && reason) return new BatchTimeoutError(reason)
  return new BatchTimeoutError(fallback)
}

export function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  fallbackMessage: string,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal.reason, fallbackMessage))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(toAbortError(signal.reason, fallbackMessage))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

export function combineSignals(
  parentSignal: AbortSignal,
  stepTimeoutMs: number,
  timeoutMessage: string,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onParentAbort = () => {
    controller.abort(toAbortError(parentSignal.reason, 'batch timeout exceeded'))
  }
  if (parentSignal.aborted) {
    onParentAbort()
    return { signal: controller.signal, cleanup: () => {} }
  }
  parentSignal.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => {
    controller.abort(new BatchTimeoutError(timeoutMessage))
  }, stepTimeoutMs)
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      parentSignal.removeEventListener('abort', onParentAbort)
    },
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function forceTerminatePidIfAlive(pid: number | null): Promise<void> {
  if (!pid || pid <= 0 || !isPidAlive(pid)) return
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return
  }
  const deadline = Date.now() + 250
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return
    await new Promise((r) => setTimeout(r, 25))
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already exited
    }
  }
}

function truncateStepText(text: string): { value: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= MAX_STEP_RESULT_BYTES) {
    return { value: text, truncated: false }
  }
  const suffix = `\n[truncated: step result ${bytes} bytes]`
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, MAX_STEP_RESULT_BYTES - suffixBytes)
  return {
    value: `${truncateUtf8Bytes(text, budget)}${suffix}`,
    truncated: true,
  }
}

function extractCallToolText(rawResult: unknown): string {
  if (!rawResult || typeof rawResult !== 'object') return String(rawResult ?? '')
  const content = (rawResult as { content?: unknown }).content
  if (!Array.isArray(content)) {
    return JSON.stringify(rawResult)
  }
  const parts: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') {
      parts.push(String(item))
      continue
    }
    const block = item as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const res = block.resource as Record<string, unknown>
      if (typeof res.text === 'string') parts.push(res.text)
      else parts.push(JSON.stringify(res))
    } else {
      parts.push(JSON.stringify(block))
    }
  }
  return parts.join('\n')
}

export function unwrapCallToolResult(
  serverId: string,
  toolName: string,
  rawResult: unknown,
): unknown {
  if (rawResult && typeof rawResult === 'object') {
    const rec = rawResult as {
      isError?: unknown
      structuredContent?: unknown
      content?: unknown
    }
    if (rec.isError === true) {
      const errText = truncateStepText(extractCallToolText(rawResult)).value
      throw new Error(`MCP tool error (${serverId}/${toolName}): ${errText}`)
    }
    if (rec.structuredContent !== undefined) {
      const serialized = JSON.stringify(rec.structuredContent)
      if (Buffer.byteLength(serialized, 'utf8') <= MAX_STEP_RESULT_BYTES) {
        return rec.structuredContent
      }
      return truncateStepText(serialized).value
    }
  }

  const text = extractCallToolText(rawResult)
  const { value, truncated } = truncateStepText(text)
  if (truncated) return value

  const trimmed = value.trim()
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return value
    }
  }
  return value
}

export interface SandboxBridge {
  servers: () => string
  tools: (serverId: string, onOk: (json: string) => void, onErr: (msg: string) => void) => void
  call: (
    serverId: string,
    toolName: string,
    argsJson: string,
    onOk: (json: string) => void,
    onErr: (msg: string) => void,
  ) => void
  log: (level: 'log' | 'warn' | 'error', text: string) => void
  sleep: (ms: number, onOk: () => void, onErr: (msg: string) => void) => void
}

export function hardenBridgeObject(bridge: SandboxBridge): SandboxBridge {
  const clean = Object.create(null) as Record<string, unknown>
  for (const [k, fn] of Object.entries(bridge)) {
    if (typeof fn === 'function') {
      Object.setPrototypeOf(fn, null)
    }
    clean[k] = fn
  }
  return Object.freeze(clean) as unknown as SandboxBridge
}

export interface ParsedMcpBatchCliArgs {
  help: boolean
  listServers: boolean
  listToolsServerId?: string
  scriptArg?: string
  mcpConfigPath?: string
  servers?: string[]
  maxCalls?: number
  maxConcurrency?: number
  stepTimeoutMs?: number
  timeoutMs?: number
}

function parseIntFlag(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${flagName} must be a positive integer (got "${raw}")`)
  }
  const n = Number.parseInt(raw.trim(), 10)
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${flagName} must be a positive integer (got "${raw}")`)
  }
  return n
}

export function parseMcpBatchCliArgs(args: string[]): ParsedMcpBatchCliArgs {
  const out: ParsedMcpBatchCliArgs = {
    help: false,
    listServers: false,
  }

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === '-h' || token === '--help' || token === 'help') {
      out.help = true
      return out
    }
    if (token === '--list-servers') {
      out.listServers = true
      continue
    }

    let flag = token
    let inlineVal: string | undefined
    if (token.startsWith('--') && token.includes('=')) {
      const eq = token.indexOf('=')
      flag = token.slice(0, eq)
      inlineVal = token.slice(eq + 1)
    }

    const takeValue = (name: string): string => {
      if (inlineVal !== undefined) return inlineVal
      const next = args[i + 1]
      if (next === undefined) {
        throw new Error(`${name} requires a value`)
      }
      i += 1
      return next
    }

    switch (flag) {
      case '--list-tools':
        out.listToolsServerId = takeValue('--list-tools')
        break
      case '--script':
        out.scriptArg = takeValue('--script')
        break
      case '--mcp-config':
        out.mcpConfigPath = takeValue('--mcp-config')
        break
      case '--servers': {
        const raw = takeValue('--servers')
        out.servers = raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        break
      }
      case '--max-calls':
        out.maxCalls = parseIntFlag(takeValue('--max-calls'), '--max-calls')
        break
      case '--max-concurrency':
        out.maxConcurrency = parseIntFlag(takeValue('--max-concurrency'), '--max-concurrency')
        break
      case '--step-timeout-ms':
        out.stepTimeoutMs = parseIntFlag(takeValue('--step-timeout-ms'), '--step-timeout-ms')
        break
      case '--timeout-ms':
        out.timeoutMs = parseIntFlag(takeValue('--timeout-ms'), '--timeout-ms')
        break
      default:
        throw new Error(`unknown mcp-batch option "${token}"`)
    }
  }

  return out
}
