/**
 * Incremental read-only thinking watcher for Antigravity CLI native trajectory DBs (OCV5-1133).
 *
 * Empirical verification on Antigravity CLI v1.5.26 (`--input-format stream-json --output-format stream-json`):
 * - `stream-json` stdout does not currently emit `thinking_delta` during `PLANNER_RESPONSE` reasoning,
 *   leaving stdout silent during multi-second thinking/planning before tool calls or answer text.
 * - However, the CLI streams every upstream thinking chunk live into `conversations/<uuid>.db`
 *   (`steps` table, `step_type = 15`, `status = 8` RUNNING -> `status = 3` DONE, protobuf
 *   `gemini_coder_Step.planner_response` (field 20) -> `thinking` (field 3) / `raw_thinking` (field 16)).
 *
 * This watcher polls `.db` + `-wal` stat stamps (O(1) `<0.05ms` fast skip when unchanged), opens
 * SQLite strictly read-only without holding locks, extracts incremental thinking suffixes via a
 * zero-throw wire-level protobuf scanner, and deduplicates against any direct stream-json thinking.
 */
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { CONVERSATION_ID_RE, recordOf, type TurnContext } from './types.js'

export const THINKING_STEP_TYPES: ReadonlySet<string> = new Set(['agent_thought', 'thinking', 'thought', 'reasoning'])

export function appendAntigravityThinking(ctx: TurnContext, text: string): void {
  if (!text || ctx.terminal || ctx.abandoned) return
  if (text.trim()) {
    ctx.timing.once('first_thinking')
    ctx.trailingErrorStep = false
    ctx.trailingErrorDetail = null
  }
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
  ctx.params.onEvent({
    kind: 'block',
    block: {
      kind: 'thinking',
      text,
      ...(messageIdBase ? { messageId: `${messageIdBase}-s${segment.index}` } : {}),
    },
  })
}

export function extractDirectThinkingDelta(
  ctx: TurnContext,
  step: Record<string, unknown>,
  stepIndex: number | null,
  isDedicatedThinkingStep: boolean,
): string {
  const key = stepIndex ?? -1
  const prev = ctx.streamThinkingByStep.get(key) ?? ''
  for (const field of ['thinking_delta', 'thought_delta', 'reasoning_delta'] as const) {
    const val = step[field]
    if (typeof val === 'string' && val.length > 0) {
      const nextTotal = prev + val
      ctx.streamThinkingByStep.set(key, nextTotal)
      if (stepIndex !== null) ctx.thinkingWatcher?.recordDirectThinking(stepIndex, nextTotal.length)
      return val
    }
  }
  if (isDedicatedThinkingStep && typeof step.text_delta === 'string' && step.text_delta.length > 0) {
    const val = step.text_delta
    const nextTotal = prev + val
    ctx.streamThinkingByStep.set(key, nextTotal)
    if (stepIndex !== null) ctx.thinkingWatcher?.recordDirectThinking(stepIndex, nextTotal.length)
    return val
  }
  const planner = recordOf(step.planner_response)
  const snapshotCandidates: unknown[] = [
    step.thinking,
    step.thought,
    step.reasoning,
    step.reasoning_text,
    planner?.thinking,
    planner?.raw_thinking,
    ...(isDedicatedThinkingStep ? [step.text, step.content] : []),
  ]
  for (const raw of snapshotCandidates) {
    if (typeof raw !== 'string' || raw.length === 0) continue
    if (prev && raw === prev) return ''
    if (prev && prev.startsWith(raw)) return ''
    const delta = prev && raw.startsWith(prev) ? raw.slice(prev.length) : raw
    const nextTotal = prev && raw.startsWith(prev) ? raw : prev + delta
    ctx.streamThinkingByStep.set(key, nextTotal)
    if (stepIndex !== null) ctx.thinkingWatcher?.recordDirectThinking(stepIndex, nextTotal.length)
    return delta
  }
  return ''
}

/** `exa.cortex_pb.CortexStepType.CORTEX_STEP_TYPE_PLANNER_RESPONSE` */
export const ANTIGRAVITY_PLANNER_RESPONSE_STEP_TYPE = 15
/** `exa.cortex_pb.CortexStepStatus.CORTEX_STEP_STATUS_DONE` */
export const ANTIGRAVITY_STEP_STATUS_DONE = 3
/** Default live polling interval for thinking sideband. */
export const DEFAULT_THINKING_POLL_MS = 120
const MAX_STEP_PAYLOAD_BYTES = 16 * 1024 * 1024

interface VarintResult {
  readonly value: number
  readonly next: number
}

function readVarint(buf: Uint8Array, offset: number, end: number): VarintResult | null {
  let pos = offset
  let lo = 0
  let hi = 0
  let shift = 0
  while (pos < end && shift < 64) {
    const byte = buf[pos++]!
    if (shift < 28) {
      lo |= (byte & 0x7f) << shift
    } else if (shift === 28) {
      lo |= (byte & 0x0f) << 28
      hi |= (byte & 0x70) >>> 4
    } else {
      hi |= (byte & 0x7f) << (shift - 32)
    }
    if ((byte & 0x80) === 0) {
      // Safe JS integer (sufficient for tags, lengths, and small enums).
      const value = (hi >>> 0) * 0x100000000 + (lo >>> 0)
      return { value, next: pos }
    }
    shift += 7
  }
  return null
}

function skipWireField(buf: Uint8Array, offset: number, end: number, wireType: number): number | null {
  switch (wireType) {
    case 0: {
      const v = readVarint(buf, offset, end)
      return v ? v.next : null
    }
    case 1:
      return offset + 8 <= end ? offset + 8 : null
    case 2: {
      const len = readVarint(buf, offset, end)
      if (!len || len.value < 0 || len.next + len.value > end) return null
      return len.next + len.value
    }
    case 5:
      return offset + 4 <= end ? offset + 4 : null
    default:
      return null
  }
}

function extractThinkingFromPlannerResponseBytes(buf: Uint8Array, start: number, end: number): string {
  let pos = start
  let thinking = ''
  let rawThinking = ''
  while (pos < end) {
    const tag = readVarint(buf, pos, end)
    if (!tag) break
    pos = tag.next
    const fieldNumber = Math.floor(tag.value / 8)
    const wireType = tag.value & 7
    if ((fieldNumber === 3 || fieldNumber === 16) && wireType === 2) {
      const len = readVarint(buf, pos, end)
      if (!len || len.value < 0 || len.next + len.value > end) break
      const slice = Buffer.from(buf.buffer, buf.byteOffset + len.next, len.value).toString('utf8')
      if (fieldNumber === 3) thinking = slice
      else rawThinking = slice
      pos = len.next + len.value
    } else {
      const next = skipWireField(buf, pos, end, wireType)
      if (next === null) break
      pos = next
    }
  }
  return thinking || rawThinking
}

/**
 * Pure wire-level extractor for `gemini_coder_Step.planner_response.{thinking,raw_thinking}`.
 * Tolerates unknown fields added by newer CLI releases and never throws on partial/corrupt buffers.
 */
export function extractPlannerThinkingFromStepPayload(payload: Uint8Array | Buffer | null | undefined): string {
  if (!payload || payload.byteLength === 0 || payload.byteLength > MAX_STEP_PAYLOAD_BYTES) return ''
  const end = payload.byteLength
  let pos = 0
  let extracted = ''
  while (pos < end) {
    const tag = readVarint(payload, pos, end)
    if (!tag) break
    pos = tag.next
    const fieldNumber = Math.floor(tag.value / 8)
    const wireType = tag.value & 7
    // `gemini_coder_Step.planner_response` = field 20 (length-delimited submessage).
    if (fieldNumber === 20 && wireType === 2) {
      const len = readVarint(payload, pos, end)
      if (!len || len.value < 0 || len.next + len.value > end) break
      const candidate = extractThinkingFromPlannerResponseBytes(payload, len.next, len.next + len.value)
      if (candidate) extracted = candidate
      pos = len.next + len.value
    } else {
      const next = skipWireField(payload, pos, end, wireType)
      if (next === null) break
      pos = next
    }
  }
  return extracted
}

export function resolveAntigravityThinkingWatcherEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OC_ANTIGRAVITY_THINKING_WATCHER?.trim().toLowerCase()
  if (raw === 'off' || raw === '0' || raw === 'false') return false
  return true
}

export function resolveAntigravityThinkingPollMs(
  overrideMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs >= 10) {
    return Math.floor(overrideMs)
  }
  const raw = env.OC_ANTIGRAVITY_THINKING_POLL_MS?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 5_000) return Math.floor(parsed)
  }
  return DEFAULT_THINKING_POLL_MS
}

export interface AntigravityThinkingWatcherOptions {
  readonly conversationsDir: string
  readonly conversationId: string
  readonly getMinStepIndex: () => number
  readonly onThinkingDelta: (stepIndex: number, delta: string) => void
  readonly pollMs?: number
}

interface PlannerRow {
  idx: number
  status: number
  step_payload: Buffer | null
}

function statRegularFileStamp(filePath: string): string | null {
  try {
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile()) return null
    return `${st.dev}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    return null
  }
}

export class AntigravityThinkingWatcher {
  private readonly conversationsDir: string
  private readonly conversationId: string
  private readonly getMinStepIndex: () => number
  private readonly onThinkingDelta: (stepIndex: number, delta: string) => void
  private readonly pollMs: number

  private timer: NodeJS.Timeout | null = null
  private stopped = false
  private lastStamp: string | null = null
  private readonly emittedLenByStep = new Map<number, number>()
  private readonly doneSteps = new Set<number>()
  private minOpenStepCursor: number | null = null

  constructor(opts: AntigravityThinkingWatcherOptions) {
    this.conversationsDir = opts.conversationsDir
    this.conversationId = opts.conversationId
    this.getMinStepIndex = opts.getMinStepIndex
    this.onThinkingDelta = opts.onThinkingDelta
    this.pollMs = resolveAntigravityThinkingPollMs(opts.pollMs)
  }

  start(): void {
    if (this.stopped || this.timer || !CONVERSATION_ID_RE.test(this.conversationId)) return
    if (!resolveAntigravityThinkingWatcherEnabled()) return
    this.timer = setInterval(() => {
      this.pollNow()
    }, this.pollMs)
    this.timer.unref()
  }

  /** Inform watcher that stdout already emitted thinking for `stepIndex` so sideband never duplicates it. */
  recordDirectThinking(stepIndex: number, totalLength: number): void {
    const prev = this.emittedLenByStep.get(stepIndex) ?? 0
    if (totalLength > prev) this.emittedLenByStep.set(stepIndex, totalLength)
  }

  pollNow(): void {
    if (this.stopped || !CONVERSATION_ID_RE.test(this.conversationId)) return
    if (!resolveAntigravityThinkingWatcherEnabled()) return

    let resolvedDir: string
    try {
      resolvedDir = realpathSync(this.conversationsDir)
    } catch {
      return
    }
    const dbPath = join(resolvedDir, `${this.conversationId}.db`)
    const dbStamp = statRegularFileStamp(dbPath)
    if (!dbStamp) return
    try {
      if (realpathSync(dbPath) !== dbPath) return
    } catch {
      return
    }
    const walStamp = statRegularFileStamp(`${dbPath}-wal`) ?? 'none'
    const combinedStamp = `${dbStamp}|${walStamp}`
    if (combinedStamp === this.lastStamp) return

    let db: Database.Database | null = null
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 100 })
      db.pragma('query_only = ON')
      const baseMin = Math.max(0, this.getMinStepIndex())
      const queryMin = this.minOpenStepCursor !== null ? Math.max(baseMin, this.minOpenStepCursor) : baseMin
      const rows = db
        .prepare('SELECT idx, status, step_payload FROM steps WHERE idx >= ? AND step_type = ? ORDER BY idx')
        .all(queryMin, ANTIGRAVITY_PLANNER_RESPONSE_STEP_TYPE) as PlannerRow[]

      this.lastStamp = combinedStamp
      let lowestActive: number | null = null
      let highestDone: number | null = null

      for (const row of rows) {
        if (this.stopped) break
        if (!Number.isSafeInteger(row.idx) || row.idx < baseMin) continue
        if (this.doneSteps.has(row.idx)) continue

        const thinking = extractPlannerThinkingFromStepPayload(row.step_payload)
        const emitted = this.emittedLenByStep.get(row.idx) ?? 0
        if (thinking.length > emitted) {
          const delta = thinking.slice(emitted)
          this.emittedLenByStep.set(row.idx, thinking.length)
          if (delta) this.onThinkingDelta(row.idx, delta)
        }

        if (row.status === ANTIGRAVITY_STEP_STATUS_DONE) {
          this.doneSteps.add(row.idx)
          highestDone = row.idx
        } else if (lowestActive === null) {
          lowestActive = row.idx
        }
      }

      if (lowestActive !== null) {
        this.minOpenStepCursor = lowestActive
      } else if (highestDone !== null) {
        this.minOpenStepCursor = highestDone + 1
      }
    } catch {
      // Transient SQLITE_BUSY or schema mismatch: fail open and retry on next poll.
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
