/** Container → master privacy-safe tool-call reporter + bounded local diagnostic ring. */

import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  TOOL_CALL_ROLLUP_PATH,
  TOOL_FAILURE_AUDIT_PATH,
  TURN_OBSERVATION_PATH,
  type RedactedReason,
  type ToolCalledEvent,
  type TurnCompletedEvent,
  type ToolFailureErrorClass,
  type ToolFailureKind,
  type ToolTerminationReason,
  classifyToolFailure,
  projectClassToLegacy,
  sanitizeToolFailureErrorMsg,
} from '@openclaude/protocol'

import { type GatewayEventBus, eventBus } from './eventBus.js'
import { createLogger } from './logger.js'

const log = createLogger({ module: 'v3ToolFailureReporter' })

export { TOOL_FAILURE_AUDIT_PATH, TOOL_CALL_ROLLUP_PATH, TURN_OBSERVATION_PATH }
export const TOOL_AUDIT_SCHEMA_HEADER = 'x-openclaude-tool-audit-schema'

const MAX_FIELD_CHARS = 512
const ENTRY_TTL_MS = 24 * 60 * 60 * 1000
const DRAIN_INTERVAL_MS = 30_000
const ROLLUP_INTERVAL_MS = 5 * 60_000
const RETRY_BACKOFF_BASE_MS = 5_000
const RETRY_BACKOFF_MAX_MS = 5 * 60_000
const ATTEMPT_TIMEOUT_MS = 10_000
const ENQUEUE_DRAIN_DEBOUNCE_MS = 50
const MAX_ROLLUP_DIMENSIONS = 256
const MAX_ROLLUP_COUNT = 1_000_000
/** 磁盘队列条数上限:master 长期不可达时不允许队列无界膨胀(默认 500,测试可注入)。 */
const MAX_QUEUE_ENTRIES = 500
/** 队列超限丢弃的 warn 限频窗口:突发失败风暴下防日志刷屏。 */
const QUEUE_OVERFLOW_WARN_INTERVAL_MS = 60_000
const FAILURE_QUEUE_PREFIX = 'failure-'
const ROLLUP_QUEUE_PREFIX = 'rollup-'
const TURN_QUEUE_PREFIX = 'turn-'
const DIAGNOSTIC_RING_SUBDIR = 'diagnostics'
const DIAGNOSTIC_FILE_PREFIX = 'diag-'
export const MAX_LOCAL_DIAGNOSTIC_RING_ENTRIES = 50
/** 孤儿 .tmp-* 临时文件回收阈值(1h,严格按 OS wall clock 判断,绝不误删正在写入的临时文件)。 */
const ORPHAN_TMP_TTL_MS = 60 * 60_000
const ORPHAN_TMP_NAME_RE = /\.tmp-[A-Za-z0-9._-]+$/

export const TOOL_FAILURE_AUDIT_ENV = 'OC_TOOL_FAILURE_AUDIT'

export function isToolFailureAuditEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[TOOL_FAILURE_AUDIT_ENV] === '1'
}

export interface ToolFailureReportConfig {
  masterBaseUrl: string
  containerToken: string
}

/** Legacy on-disk queue / rolling-upgrade payload. New reports never create v1. */
export interface ToolFailureReportPayloadV1 {
  schemaVersion: 1
  eventId: string
  sessionKey: string
  agentId: string
  turnIndex: number
  toolName: string
  durationMs: number
  inputPreview?: string
  outputPreview?: string
  timestamp: number
}

export interface ToolFailureReportPayloadV2 {
  schemaVersion: 2
  eventId: string
  sessionKey: string
  agentId: string
  turnIndex: number
  toolName: string
  durationMs: number
  inputHash?: string
  outputHash?: string
  errorClass: ToolFailureErrorClass
  timestamp: number
}

export interface ToolFailureReportPayloadV3 {
  schemaVersion: 3
  eventId: string
  sessionKey: string
  agentId: string
  turnIndex: number
  toolName: string
  durationMs: number
  inputHash?: string
  outputHash?: string
  errorClass: ToolFailureErrorClass
  failureKind: ToolFailureKind
  exitCode?: number
  terminationReason?: ToolTerminationReason
  timestamp: number
}

export interface ToolFailureReportPayloadV4 extends Omit<ToolFailureReportPayloadV3, 'schemaVersion'> {
  schemaVersion: 4
  traceId?: string
}

export interface ToolFailureReportPayloadV5 extends Omit<ToolFailureReportPayloadV4, 'schemaVersion'> {
  schemaVersion: 5
  errorMsg: string
  redactedReason?: RedactedReason
}

export type ToolFailureReportPayload =
  | ToolFailureReportPayloadV1
  | ToolFailureReportPayloadV2
  | ToolFailureReportPayloadV3
  | ToolFailureReportPayloadV4
  | ToolFailureReportPayloadV5

export type ContextEvalEventKind = 'context_compacted' | 'prompt_context_decision'

export interface ContextEvalWireEvent {
  eventId: string
  eventKind: ContextEvalEventKind
  sessionKey?: string
  agentId?: string
  traceId?: string
  turnIndex?: number
  engine?: string
  model?: string
  compactionScope?: string
  compactionStrategy?: string
  beforeBytes?: number
  afterBytes?: number
  beforeTokens?: number
  afterTokens?: number
  droppedEntries?: number
  decision?: string
  reason?: string
  changedSlots?: string[]
  staticPrefixSha256?: string
  totalBytes?: number
  tokensEstimate?: number
  degradedSteps?: string[]
  observedAt: number
}

export type ContextEvalEventInput = Omit<ContextEvalWireEvent, 'eventId' | 'observedAt'> & {
  eventId?: string
  observedAt?: number
  sessionKey: string
  agentId: string
}

export interface TurnObservationPayload {
  schemaVersion: 1
  eventId: string
  sessionKey: string
  agentId: string
  traceId?: string
  model?: string
  durationMs: number
  toolCalls: number
  runtimeSourceCommit?: string
  runtimeBootHash?: string
  timestamp: number
  /** When true, carries only `contextEvents` (orphan/overflow); master must not write turn_runtime_observations/turn_traces. */
  contextOnly?: boolean
  contextEvents?: ContextEvalWireEvent[]
}

const MAX_PENDING_CONTEXT_EVAL_EVENTS = 64
const MAX_CONTEXT_EVENTS_PER_TURN = 16
/** Hard UTF-8 serialized byte budget for a single `contextEvents` array (16 KiB) to stay safely under 32/64 KiB body caps. */
export const MAX_CONTEXT_EVENTS_BATCH_BYTES = 16_384
const MAX_CONTEXT_SLOTS = 32
const MAX_CONTEXT_STEPS = 32
const CONTEXT_EVAL_ORPHAN_AGE_MS = 15_000
/** Traced events wait 120s before orphan flush so long-running turns can merge them onto `turn.completed`. */
export const CONTEXT_EVAL_TRACED_ORPHAN_AGE_MS = 120_000

const pendingContextEvalEvents: ContextEvalWireEvent[] = []

function optionalBoundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max)
}

function optionalNonNegInt(value: unknown, max = 1_000_000_000): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const n = Math.trunc(value)
  if (n < 0) return 0
  return Math.min(n, max)
}

function optionalStringList(value: unknown, maxItems: number, maxLen: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (out.length >= maxItems) break
    const s = optionalBoundedString(item, maxLen)
    if (s) out.push(s)
  }
  return out
}

/**
 * Buffer a privacy-safe context compaction or prompt context decision event.
 * Bounded to 64 in-memory entries (FIFO drop-oldest) and drained onto the
 * matching turn's `TurnObservationPayload.contextEvents` (or flushed as a
 * standalone turn observation for out-of-turn compactions).
 */
export function enqueueContextEvalEvent(input: ContextEvalEventInput): ContextEvalWireEvent {
  const eventId =
    optionalBoundedString(input.eventId, 128) ?? `ctx-${randomBytes(12).toString('hex')}`
  const sessionKey = safeString(input.sessionKey, 'unknown', 512)
  const agentId = safeString(input.agentId, 'unknown', 128)
  const traceId =
    typeof input.traceId === 'string' && /^[0-9a-f]{32}$/.test(input.traceId)
      ? input.traceId
      : undefined
  const staticPrefixSha256 =
    typeof input.staticPrefixSha256 === 'string' && /^[0-9a-f]{12,64}$/.test(input.staticPrefixSha256)
      ? input.staticPrefixSha256
      : undefined
  const engineName = optionalBoundedString(input.engine, 64)
  const modelName = optionalBoundedString(input.model, 128)
  const compactionScope = optionalBoundedString(input.compactionScope, 64)
  const compactionStrategy = optionalBoundedString(input.compactionStrategy, 64)
  const decision = optionalBoundedString(input.decision, 64)
  const reason = optionalBoundedString(input.reason, 64)
  const turnIndex = optionalNonNegInt(input.turnIndex, 1_000_000)
  const beforeBytes = optionalNonNegInt(input.beforeBytes)
  const afterBytes = optionalNonNegInt(input.afterBytes)
  const beforeTokens = optionalNonNegInt(input.beforeTokens)
  const afterTokens = optionalNonNegInt(input.afterTokens)
  const droppedEntries = optionalNonNegInt(input.droppedEntries, 1_000_000)
  const totalBytes = optionalNonNegInt(input.totalBytes)
  const tokensEstimate = optionalNonNegInt(input.tokensEstimate)
  const changedSlots = optionalStringList(input.changedSlots, MAX_CONTEXT_SLOTS, 64)
  const degradedSteps = optionalStringList(input.degradedSteps, MAX_CONTEXT_STEPS, 64)
  const observedAt =
    typeof input.observedAt === 'number' && Number.isSafeInteger(input.observedAt) && input.observedAt > 0
      ? input.observedAt
      : Date.now()

  const wire: ContextEvalWireEvent = {
    eventId,
    eventKind: input.eventKind,
    sessionKey,
    agentId,
    ...(traceId ? { traceId } : {}),
    ...(turnIndex !== undefined ? { turnIndex } : {}),
    ...(engineName ? { engine: engineName } : {}),
    ...(modelName ? { model: modelName } : {}),
    ...(compactionScope ? { compactionScope } : {}),
    ...(compactionStrategy ? { compactionStrategy } : {}),
    ...(beforeBytes !== undefined ? { beforeBytes } : {}),
    ...(afterBytes !== undefined ? { afterBytes } : {}),
    ...(beforeTokens !== undefined ? { beforeTokens } : {}),
    ...(afterTokens !== undefined ? { afterTokens } : {}),
    ...(droppedEntries !== undefined ? { droppedEntries } : {}),
    ...(decision ? { decision } : {}),
    ...(reason ? { reason } : {}),
    ...(changedSlots !== undefined ? { changedSlots } : {}),
    ...(staticPrefixSha256 ? { staticPrefixSha256 } : {}),
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    ...(tokensEstimate !== undefined ? { tokensEstimate } : {}),
    ...(degradedSteps !== undefined ? { degradedSteps } : {}),
    observedAt,
  }
  if (Buffer.byteLength(JSON.stringify(wire), 'utf8') > 8_192) {
    if (wire.changedSlots && wire.changedSlots.length > 8) wire.changedSlots = wire.changedSlots.slice(0, 8)
    if (wire.degradedSteps && wire.degradedSteps.length > 8) wire.degradedSteps = wire.degradedSteps.slice(0, 8)
  }
  while (pendingContextEvalEvents.length >= MAX_PENDING_CONTEXT_EVAL_EVENTS) {
    pendingContextEvalEvents.shift()
  }
  pendingContextEvalEvents.push(wire)
  return wire
}

/** Split context eval events into bounded chunks respecting both item cap (<=16) and UTF-8 byte cap (<=16 KiB). */
export function chunkContextEvalEvents(
  events: readonly ContextEvalWireEvent[],
  maxItems = MAX_CONTEXT_EVENTS_PER_TURN,
  maxBytes = MAX_CONTEXT_EVENTS_BATCH_BYTES,
): ContextEvalWireEvent[][] {
  if (events.length === 0) return []
  const itemLimit = Math.max(1, Math.min(MAX_CONTEXT_EVENTS_PER_TURN, Math.trunc(maxItems)))
  const byteLimit = Math.max(256, Math.trunc(maxBytes))
  const chunks: ContextEvalWireEvent[][] = []
  let current: ContextEvalWireEvent[] = []
  let currentBytes = 2 // "[]"
  for (const ev of events) {
    const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8')
    const sepBytes = current.length > 0 ? 1 : 0
    if (
      current.length > 0 &&
      (current.length >= itemLimit || currentBytes + sepBytes + evBytes > byteLimit)
    ) {
      chunks.push(current)
      current = []
      currentBytes = 2
    }
    current.push(ev)
    currentBytes += (current.length > 1 ? 1 : 0) + evBytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function buildContextOnlyPayload(
  chunk: ContextEvalWireEvent[],
  defaults?: { sessionKey?: string; agentId?: string; traceId?: string; model?: string; timestamp?: number },
): TurnObservationPayload {
  const runtime = runtimeIdentity()
  const head = chunk[0]!
  const traceId = head.traceId ?? defaults?.traceId
  const model = head.model ?? defaults?.model
  return {
    schemaVersion: 1,
    eventId: `ctx-batch-${randomBytes(12).toString('hex')}`,
    sessionKey: head.sessionKey ?? defaults?.sessionKey ?? 'unknown',
    agentId: head.agentId ?? defaults?.agentId ?? 'unknown',
    ...(traceId ? { traceId } : {}),
    ...(model ? { model } : {}),
    durationMs: 0,
    toolCalls: 0,
    ...(runtime.sourceCommit ? { runtimeSourceCommit: runtime.sourceCommit } : {}),
    ...(runtime.bootHash ? { runtimeBootHash: runtime.bootHash } : {}),
    timestamp: head.observedAt ?? defaults?.timestamp ?? Date.now(),
    contextOnly: true,
    contextEvents: chunk,
  }
}

/** Drain up to `maxCount` buffered events matching `(traceId | sessionKey)`. */
export function drainPendingContextEvalEvents(
  match: { sessionKey: string; traceId?: string },
  maxCount = MAX_PENDING_CONTEXT_EVAL_EVENTS,
): ContextEvalWireEvent[] {
  const limit = Math.max(1, Math.min(MAX_PENDING_CONTEXT_EVAL_EVENTS, Math.trunc(maxCount)))
  const matched: ContextEvalWireEvent[] = []
  let writeIdx = 0
  for (let i = 0; i < pendingContextEvalEvents.length; i += 1) {
    const ev = pendingContextEvalEvents[i]!
    const matchesTrace = Boolean(match.traceId && ev.traceId === match.traceId)
    const matchesSession =
      ev.sessionKey === match.sessionKey &&
      (!match.traceId || !ev.traceId || ev.traceId === match.traceId)
    if (matched.length < limit && (matchesTrace || matchesSession)) {
      matched.push(ev)
    } else {
      pendingContextEvalEvents[writeIdx++] = ev
    }
  }
  pendingContextEvalEvents.length = writeIdx
  return matched
}

function drainOrphanContextEvalPayloads(
  nowMs: number,
  minAgeMs: number,
  tracedMinAgeMs = CONTEXT_EVAL_TRACED_ORPHAN_AGE_MS,
): TurnObservationPayload[] {
  if (pendingContextEvalEvents.length === 0) return []
  const eligible: ContextEvalWireEvent[] = []
  let writeIdx = 0
  for (const ev of pendingContextEvalEvents) {
    const threshold = ev.traceId ? tracedMinAgeMs : minAgeMs
    if (nowMs - ev.observedAt >= threshold) {
      eligible.push(ev)
    } else {
      pendingContextEvalEvents[writeIdx++] = ev
    }
  }
  pendingContextEvalEvents.length = writeIdx
  if (eligible.length === 0) return []
  const grouped = new Map<string, ContextEvalWireEvent[]>()
  for (const ev of eligible) {
    const key = JSON.stringify([ev.sessionKey ?? 'unknown', ev.agentId ?? 'unknown', ev.traceId ?? ''])
    const list = grouped.get(key)
    if (list) list.push(ev)
    else grouped.set(key, [ev])
  }
  const payloads: TurnObservationPayload[] = []
  for (const events of grouped.values()) {
    for (const chunk of chunkContextEvalEvents(events)) {
      payloads.push(buildContextOnlyPayload(chunk))
    }
  }
  return payloads
}

export function _resetContextEvalBufferForTests(): void {
  pendingContextEvalEvents.length = 0
}

export function _peekPendingContextEvalEventsForTests(): readonly ContextEvalWireEvent[] {
  return [...pendingContextEvalEvents]
}

export interface ToolCallRollupCount {
  agentId: string
  toolName: string
  outcome: 'success' | 'failure'
  errorClass: ToolFailureErrorClass | 'none'
  failureKind: ToolFailureKind | 'none'
  count: number
  totalDurationMs: number
  maxDurationMs: number
}

export interface ToolCallRollupPayload {
  schemaVersion: 2
  reportId: string
  reporterRunId: string
  sequence: number
  windowStartedAt: number
  windowEndedAt: number
  counts: ToolCallRollupCount[]
}

interface ToolReportQueueEntry {
  schemaVersion: 1 | 2
  kind?: 'failure' | 'rollup' | 'turn'
  payload: ToolFailureReportPayload | ToolCallRollupPayload | TurnObservationPayload
  firstSeenAt: number
  attempts: number
  lastErrorAt?: number
  lastErrorMessage?: string
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>

type EventBusLike = Pick<GatewayEventBus, 'on' | 'off'>

export class ToolFailureReportError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'ToolFailureReportError'
  }
}

export function readToolFailureReportConfig(
  env: NodeJS.ProcessEnv = process.env,
): ToolFailureReportConfig | null {
  // 显式开关叠加既有 env 条件:OC_TOOL_FAILURE_AUDIT != '1' 时无条件视为未配置。
  if (!isToolFailureAuditEnabled(env)) return null
  const base = env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  const token = env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  if (!base || !token) return null
  return {
    masterBaseUrl: base.replace(/\/+$/, ''),
    containerToken: token,
  }
}

export function defaultToolFailureQueueDir(): string {
  const home =
    process.env.OPENCLAUDE_HOME?.trim() ||
    join(process.env.HOME?.trim() || homedir(), '.openclaude')
  return join(home, 'tool-failure-report.d')
}

type QueueKind = 'failure' | 'rollup' | 'turn'

function cap(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 12))}…[truncated]`
}

function safeString(value: unknown, fallback: string, max = MAX_FIELD_CHARS): string {
  return typeof value === 'string' && value.trim().length > 0 ? cap(value.trim(), max) : fallback
}

function retryBackoffMs(attempts: number): number {
  if (attempts <= 0) return 0
  return Math.min(RETRY_BACKOFF_BASE_MS * 2 ** Math.min(attempts - 1, 20), RETRY_BACKOFF_MAX_MS)
}

function sha256Preview(value: string | undefined): string | undefined {
  return value === undefined ? undefined : createHash('sha256').update(value).digest('hex')
}

export function buildToolFailureReportPayload(
  ev: ToolCalledEvent,
): ToolFailureReportPayloadV5 | null {
  if (!ev.isError) return null
  const { errorMsg, redactedReason } = sanitizeToolFailureErrorMsg(ev.outputPreview, {
    exitCode: ev.exitCode,
  })
  const classification = classifyToolFailure({
    outputPreview: ev.outputPreview,
    exitCode: ev.exitCode,
    terminationReason: ev.terminationReason,
  })
  return {
    schemaVersion: 5,
    eventId: safeString(ev.id, createHash('sha256').update(JSON.stringify(ev)).digest('hex'), 128),
    sessionKey: safeString(ev.sessionKey, 'unknown', 512),
    agentId: safeString(ev.agentId, 'unknown', 128),
    turnIndex: Number.isFinite(ev.turnIndex) ? Math.max(0, Math.trunc(ev.turnIndex)) : 0,
    toolName: safeString(ev.toolName, 'unknown', 128),
    durationMs: Number.isFinite(ev.durationMs) ? Math.max(0, Math.trunc(ev.durationMs)) : 0,
    inputHash: sha256Preview(ev.inputPreview),
    outputHash: sha256Preview(ev.outputPreview),
    errorMsg,
    ...(redactedReason ? { redactedReason } : {}),
    errorClass: classification.errorClass,
    failureKind: classification.failureKind,
    ...(ev.traceId && /^[0-9a-f]{32}$/.test(ev.traceId) ? { traceId: ev.traceId } : {}),
    ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
    ...(ev.terminationReason !== undefined ? { terminationReason: ev.terminationReason } : {}),
    timestamp: Number.isFinite(ev.timestamp) ? Math.max(0, Math.trunc(ev.timestamp)) : Date.now(),
  }
}

export function v4Projection(payload: ToolFailureReportPayloadV5): ToolFailureReportPayloadV4 {
  const { errorMsg: _drop, redactedReason: _reason, ...rest } = payload
  return { ...rest, schemaVersion: 4, errorClass: projectClassToLegacy(payload.errorClass) }
}

function v3Projection(payload: ToolFailureReportPayloadV4): ToolFailureReportPayloadV3 {
  const { traceId: _traceId, ...v3 } = payload
  return { ...v3, schemaVersion: 3, errorClass: projectClassToLegacy(payload.errorClass) }
}

function v2Projection(payload: ToolFailureReportPayloadV3): ToolFailureReportPayloadV2 {
  const mapped = projectClassToLegacy(payload.errorClass)
  const errorClass = mapped === 'not_executable' ? 'permission_denied'
    : mapped === 'process_exit' || mapped === 'edit_conflict' ? 'other' : mapped
  return {
    schemaVersion: 2, eventId: payload.eventId, sessionKey: payload.sessionKey,
    agentId: payload.agentId, turnIndex: payload.turnIndex, toolName: payload.toolName,
    durationMs: payload.durationMs, errorClass, timestamp: payload.timestamp,
    ...(payload.inputHash !== undefined ? { inputHash: payload.inputHash } : {}),
    ...(payload.outputHash !== undefined ? { outputHash: payload.outputHash } : {}),
  }
}

export function projectRollupToLegacy(payload: ToolCallRollupPayload): ToolCallRollupPayload {
  return {
    ...payload,
    counts: payload.counts.map((c) => ({
      ...c,
      errorClass: c.outcome === 'failure' ? projectClassToLegacy(c.errorClass as ToolFailureErrorClass) : c.errorClass,
    })),
  }
}

let schemaFallbackWarned = false
let advertisedToolAuditSchemaHint = 0

export function _resetAdvertisedToolAuditSchemaHintForTests(): void {
  advertisedToolAuditSchemaHint = 0
  schemaFallbackWarned = false
}

function advertisedToolAuditSchema(res: Response): number {
  const raw = res.headers.get(TOOL_AUDIT_SCHEMA_HEADER)
  const value = raw === null ? 0 : Number(raw)
  const parsed = Number.isInteger(value) && value >= 0 ? value : 0
  if (parsed > 0) advertisedToolAuditSchemaHint = parsed
  return parsed
}

function asV5(payload: ToolFailureReportPayload): ToolFailureReportPayloadV5 | null {
  return payload.schemaVersion === 5 ? payload : null
}

function initialFailurePayload(payload: ToolFailureReportPayload): ToolFailureReportPayload {
  const v5 = asV5(payload)
  if (!v5) return payload
  if (advertisedToolAuditSchemaHint >= 5 || advertisedToolAuditSchemaHint === 0) return v5
  if (advertisedToolAuditSchemaHint === 4) return v4Projection(v5)
  if (advertisedToolAuditSchemaHint === 3) return v3Projection(v4Projection(v5))
  return v2Projection(v3Projection(v4Projection(v5)))
}

function retryableStatus(status: number, rollup = false): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500 || (rollup && (status === 404 || status === 405))
}

async function postReport(path: string, payload: unknown, cfg: ToolFailureReportConfig, fetchImpl: FetchLike, signal: AbortSignal): Promise<Response> {
  return fetchImpl(`${cfg.masterBaseUrl}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.containerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
}

export async function sendToolFailureReport(
  payload: ToolFailureReportPayload,
  cfg: ToolFailureReportConfig,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? ATTEMPT_TIMEOUT_MS)
  const fetchImpl = opts.fetchImpl ?? fetch
  try {
    let outgoing = initialFailurePayload(payload)
    let res = await postReport(TOOL_FAILURE_AUDIT_PATH, outgoing, cfg, fetchImpl, controller.signal)
    if (res.ok) return
    const v5 = asV5(payload)
    if (v5 && res.status === 400 && advertisedToolAuditSchema(res) < 5) {
      if (!schemaFallbackWarned) { schemaFallbackWarned = true; log.warn('tool failure audit master lacks current schema; falling back') }
      outgoing = v4Projection(v5)
      res = await postReport(TOOL_FAILURE_AUDIT_PATH, outgoing, cfg, fetchImpl, controller.signal)
      if (res.ok) return
    }
    if ((outgoing.schemaVersion === 4 || outgoing.schemaVersion === 3) && res.status === 400 && advertisedToolAuditSchema(res) < outgoing.schemaVersion) {
      if (!schemaFallbackWarned) { schemaFallbackWarned = true; log.warn('tool failure audit master lacks current schema; falling back') }
      const fallback = outgoing.schemaVersion === 4 ? v3Projection(outgoing as ToolFailureReportPayloadV4) : v2Projection(outgoing as ToolFailureReportPayloadV3)
      res = await postReport(TOOL_FAILURE_AUDIT_PATH, fallback, cfg, fetchImpl, controller.signal)
      if (res.ok) return
      if (outgoing.schemaVersion === 4 && res.status === 400 && advertisedToolAuditSchema(res) < fallback.schemaVersion) {
        res = await postReport(TOOL_FAILURE_AUDIT_PATH, fallback.schemaVersion === 3 ? v2Projection(fallback) : fallback, cfg, fetchImpl, controller.signal)
        if (res.ok) return
      }
    }
    throw new ToolFailureReportError(`tool failure audit returned HTTP ${res.status}`, retryableStatus(res.status), res.status)
  } catch (err) {
    if (err instanceof ToolFailureReportError) throw err
    throw new ToolFailureReportError(err instanceof Error ? err.message : String(err), true)
  } finally {
    clearTimeout(timer)
  }
}

export async function sendToolCallRollup(
  payload: ToolCallRollupPayload,
  cfg: ToolFailureReportConfig,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? ATTEMPT_TIMEOUT_MS)
  const fetchImpl = opts.fetchImpl ?? fetch
  try {
    let res = await postReport(TOOL_CALL_ROLLUP_PATH, payload, cfg, fetchImpl, controller.signal)
    if (res.ok) return
    if (res.status === 400) {
      const classProjected = projectRollupToLegacy(payload)
      res = await postReport(TOOL_CALL_ROLLUP_PATH, classProjected, cfg, fetchImpl, controller.signal)
      if (res.ok) return
      const legacy = {
        ...classProjected,
        schemaVersion: 1,
        counts: classProjected.counts.map(({ totalDurationMs: _total, maxDurationMs: _max, ...count }) => count),
      }
      res = await postReport(TOOL_CALL_ROLLUP_PATH, legacy, cfg, fetchImpl, controller.signal)
      if (res.ok) return
    }
    throw new ToolFailureReportError(
      `tool call rollup returned HTTP ${res.status}`,
      retryableStatus(res.status, true),
      res.status,
    )
  } catch (err) {
    if (err instanceof ToolFailureReportError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new ToolFailureReportError(message, true)
  } finally {
    clearTimeout(timer)
  }
}

export async function sendTurnObservation(
  payload: TurnObservationPayload,
  cfg: ToolFailureReportConfig,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? ATTEMPT_TIMEOUT_MS)
  const fetchImpl = opts.fetchImpl ?? fetch
  try {
    let res = await postReport(TURN_OBSERVATION_PATH, payload, cfg, fetchImpl, controller.signal)
    if (res.ok) return
    // Rolling-upgrade 4-quadrant compatibility: old commercial masters reject unknown
    // `contextEvents` / `contextOnly` with HTTP 400.
    // - For `contextOnly: true` carriers, NEVER resend a fake durationMs=0 turn; drop as non-retryable 400.
    // - For real completed turns, strip `contextEvents` and retry the base turn observation once.
    if (res.status === 400 && payload.contextOnly !== true && payload.contextEvents && payload.contextEvents.length > 0) {
      const { contextEvents: _stripped, contextOnly: _co, ...legacyPayload } = payload
      res = await postReport(TURN_OBSERVATION_PATH, legacyPayload, cfg, fetchImpl, controller.signal)
      if (res.ok) return
    }
    throw new ToolFailureReportError(
      `turn observation returned HTTP ${res.status}`,
      retryableStatus(res.status, true),
      res.status,
    )
  } catch (err) {
    if (err instanceof ToolFailureReportError) throw err
    throw new ToolFailureReportError(err instanceof Error ? err.message : String(err), true)
  } finally {
    clearTimeout(timer)
  }
}

let runtimeIdentityCache: { sourceCommit?: string; bootHash?: string } | null = null
function runtimeIdentity(): { sourceCommit?: string; bootHash?: string } {
  if (runtimeIdentityCache) return runtimeIdentityCache
  try {
    const raw = JSON.parse(readFileSync('/opt/openclaude/MANIFEST.json', 'utf8')) as {
      sourceCommit?: unknown
      bootHash?: unknown
    }
    runtimeIdentityCache = {
      ...(typeof raw.sourceCommit === 'string' && /^[0-9a-f]{40}$/.test(raw.sourceCommit)
        ? { sourceCommit: raw.sourceCommit }
        : {}),
      ...(typeof raw.bootHash === 'string' && /^[0-9a-f]{12,64}$/.test(raw.bootHash)
        ? { bootHash: raw.bootHash }
        : {}),
    }
  } catch {
    runtimeIdentityCache = {}
  }
  return runtimeIdentityCache
}

export function buildTurnObservationPayload(
  ev: TurnCompletedEvent,
  contextEvents?: readonly ContextEvalWireEvent[],
): TurnObservationPayload {
  const runtime = runtimeIdentity()
  const boundedContextEvents =
    contextEvents && contextEvents.length > 0
      ? chunkContextEvalEvents(contextEvents)[0]
      : undefined
  return {
    schemaVersion: 1,
    eventId: safeString(ev.id, createHash('sha256').update(JSON.stringify(ev)).digest('hex'), 128),
    sessionKey: safeString(ev.sessionKey, 'unknown', 512),
    agentId: safeString(ev.agentId, 'unknown', 128),
    ...(ev.traceId && /^[0-9a-f]{32}$/.test(ev.traceId) ? { traceId: ev.traceId } : {}),
    ...(ev.usage.model ? { model: safeString(ev.usage.model, 'unknown', 128) } : {}),
    durationMs: Number.isFinite(ev.durationMs) ? Math.max(0, Math.trunc(ev.durationMs)) : 0,
    toolCalls: Number.isFinite(ev.toolCalls) ? Math.max(0, Math.trunc(ev.toolCalls)) : 0,
    ...(runtime.sourceCommit ? { runtimeSourceCommit: runtime.sourceCommit } : {}),
    ...(runtime.bootHash ? { runtimeBootHash: runtime.bootHash } : {}),
    timestamp: Number.isFinite(ev.timestamp) ? Math.max(0, Math.trunc(ev.timestamp)) : Date.now(),
    ...(boundedContextEvents ? { contextEvents: boundedContextEvents } : {}),
  }
}

export interface ToolFailureReporter {
  start(): void
  stop(): void
  shutdown(timeoutMs?: number): Promise<void>
  flushRollup(): Promise<void>
  drainOnce(): Promise<{ considered: number; sent: number; retried: number; dropped: number }>
  pendingCount(): Promise<number>
}

export interface LocalToolFailureDiagnosticRecord {
  schemaVersion: 1
  eventId: string
  recordedAt: number
  timestamp: number
  sessionKey: string
  agentId: string
  turnIndex: number
  toolName: string
  durationMs: number
  errorClass: ToolFailureErrorClass
  failureKind: ToolFailureKind
  errorMsg: string
  redactedReason?: RedactedReason
  exitCode?: number
  terminationReason?: ToolTerminationReason
  traceId?: string
  inputHash?: string
  outputHash?: string
}

async function writeDiagnosticRingEntry(
  diagDir: string,
  payload: ToolFailureReportPayloadV5,
  maxEntries: number,
  nowMs: number,
): Promise<LocalToolFailureDiagnosticRecord> {
  await mkdir(diagDir, { recursive: true })
  const maxCap = Math.max(1, Math.trunc(maxEntries))
  const existing = (await readdir(diagDir))
    .filter((f) => f.startsWith(DIAGNOSTIC_FILE_PREFIX) && f.endsWith('.json'))
    .sort()
  if (existing.length >= maxCap) {
    const stale = existing.slice(0, existing.length - maxCap + 1)
    await Promise.all(stale.map((f) => unlink(join(diagDir, f)).catch(() => {})))
  }
  const record: LocalToolFailureDiagnosticRecord = {
    schemaVersion: 1,
    eventId: payload.eventId,
    recordedAt: nowMs,
    timestamp: payload.timestamp,
    sessionKey: payload.sessionKey,
    agentId: payload.agentId,
    turnIndex: payload.turnIndex,
    toolName: payload.toolName,
    durationMs: payload.durationMs,
    errorClass: payload.errorClass,
    failureKind: payload.failureKind,
    errorMsg: payload.errorMsg,
    ...(payload.redactedReason ? { redactedReason: payload.redactedReason } : {}),
    ...(payload.exitCode !== undefined ? { exitCode: payload.exitCode } : {}),
    ...(payload.terminationReason ? { terminationReason: payload.terminationReason } : {}),
    ...(payload.traceId ? { traceId: payload.traceId } : {}),
    ...(payload.inputHash ? { inputHash: payload.inputHash } : {}),
    ...(payload.outputHash ? { outputHash: payload.outputHash } : {}),
  }
  const fname = `${DIAGNOSTIC_FILE_PREFIX}${String(Math.max(0, Math.trunc(nowMs))).padStart(13, '0')}-${randomBytes(6).toString('hex')}.json`
  const target = join(diagDir, fname)
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    const fh = await open(tmp, 'w')
    try {
      await fh.writeFile(JSON.stringify(record), 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    await rename(tmp, target)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
  return record
}

export async function recordLocalToolFailureDiagnostic(
  ev: ToolCalledEvent,
  opts?: { queueDir?: string; maxEntries?: number; now?: () => number },
): Promise<LocalToolFailureDiagnosticRecord | null> {
  const payload = buildToolFailureReportPayload(ev)
  if (!payload) return null
  const baseDir = opts?.queueDir ?? defaultToolFailureQueueDir()
  return writeDiagnosticRingEntry(
    join(baseDir, DIAGNOSTIC_RING_SUBDIR),
    payload,
    opts?.maxEntries ?? MAX_LOCAL_DIAGNOSTIC_RING_ENTRIES,
    (opts?.now ?? Date.now)(),
  )
}

export async function readLocalToolFailureDiagnostics(
  queueDir = defaultToolFailureQueueDir(),
): Promise<LocalToolFailureDiagnosticRecord[]> {
  const diagDir = join(queueDir, DIAGNOSTIC_RING_SUBDIR)
  let files: string[]
  try {
    files = (await readdir(diagDir))
      .filter((f) => f.startsWith(DIAGNOSTIC_FILE_PREFIX) && f.endsWith('.json'))
      .sort()
  } catch {
    return []
  }
  const out: LocalToolFailureDiagnosticRecord[] = []
  for (const f of files) {
    try {
      out.push(JSON.parse(await readFile(join(diagDir, f), 'utf8')) as LocalToolFailureDiagnosticRecord)
    } catch (err) {
      void err
    }
  }
  return out
}

interface MakeToolFailureReporterDeps {
  config: ToolFailureReportConfig
  queueDir?: string
  turnQueueDir?: string
  eventBus?: EventBusLike
  fetchImpl?: FetchLike
  now?: () => number
  drainIntervalMs?: number
  rollupIntervalMs?: number
  maxQueueEntries?: number
  maxRollupQueueEntries?: number
  maxDiagnosticEntries?: number
  maxRollupDimensions?: number
  maxRollupCount?: number
  reporterRunId?: string
}

function resolveToolFailureReporterOptions(deps: MakeToolFailureReporterDeps) {
  const dir = deps.queueDir ?? defaultToolFailureQueueDir()
  return {
    dir,
    turnDir: deps.turnQueueDir ?? join(dir, 'turn-observation'),
    diagDir: join(dir, DIAGNOSTIC_RING_SUBDIR),
    now: deps.now ?? (() => Date.now()),
    bus: deps.eventBus ?? eventBus,
    drainIntervalMs: deps.drainIntervalMs ?? DRAIN_INTERVAL_MS,
    rollupIntervalMs: deps.rollupIntervalMs ?? ROLLUP_INTERVAL_MS,
    maxQueueEntries: deps.maxQueueEntries ?? MAX_QUEUE_ENTRIES,
    maxRollupQueueEntries: deps.maxRollupQueueEntries ?? MAX_QUEUE_ENTRIES,
    maxDiagnosticEntries: deps.maxDiagnosticEntries ?? MAX_LOCAL_DIAGNOSTIC_RING_ENTRIES,
    maxRollupDimensions: Math.max(
      1,
      Math.trunc(Math.min(MAX_ROLLUP_DIMENSIONS, deps.maxRollupDimensions ?? MAX_ROLLUP_DIMENSIONS)),
    ),
    maxRollupCount: Math.max(
      1,
      Math.trunc(Math.min(MAX_ROLLUP_COUNT, deps.maxRollupCount ?? MAX_ROLLUP_COUNT)),
    ),
    reporterRunId: deps.reporterRunId ?? randomBytes(16).toString('hex'),
  }
}

export function makeToolFailureReporter(deps: MakeToolFailureReporterDeps): ToolFailureReporter {
  const {
    dir,
    turnDir,
    diagDir,
    now,
    bus,
    drainIntervalMs,
    rollupIntervalMs,
    maxQueueEntries,
    maxRollupQueueEntries,
    maxDiagnosticEntries,
    maxRollupDimensions,
    maxRollupCount,
    reporterRunId,
  } = resolveToolFailureReporterOptions(deps)
  let drainTimer: ReturnType<typeof setInterval> | null = null
  let rollupTimer: ReturnType<typeof setInterval> | null = null
  let drainKickTimer: ReturnType<typeof setTimeout> | null = null
  let draining = false
  let pendingKick = false
  let started = false
  let shutdownPromise: Promise<void> | null = null
  let enqueueChain: Promise<void> = Promise.resolve()
  let rollupFlushChain: Promise<void> = Promise.resolve()
  let lastOverflowWarnAt = 0
  let rollupStartedAt = now()
  let rollupSequence = 0
  const rollupCounts = new Map<string, ToolCallRollupCount>()

  async function ensureDir(): Promise<void> {
    await Promise.all([
      mkdir(dir, { recursive: true }),
      mkdir(turnDir, { recursive: true }),
      mkdir(diagDir, { recursive: true }),
    ])
  }

  function queueDirFor(kind: QueueKind): string {
    return kind === 'turn' ? turnDir : dir
  }

  function filename(kind: QueueKind): string {
    const prefix = kind === 'rollup' ? ROLLUP_QUEUE_PREFIX : kind === 'turn' ? TURN_QUEUE_PREFIX : FAILURE_QUEUE_PREFIX
    return `${prefix}${now()}-${randomBytes(8).toString('hex')}.json`
  }

  function fileKind(file: string): QueueKind {
    return file.startsWith(ROLLUP_QUEUE_PREFIX) ? 'rollup' : file.startsWith(TURN_QUEUE_PREFIX) ? 'turn' : 'failure'
  }

  async function atomicWriteJson(filepath: string, data: unknown): Promise<void> {
    const tmp = `${filepath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      const fh = await open(tmp, 'w')
      try {
        await fh.writeFile(JSON.stringify(data), 'utf8')
        await fh.sync()
      } finally {
        await fh.close()
      }
      await rename(tmp, filepath)
    } catch (err) {
      await unlink(tmp).catch(() => {})
      throw err
    }
  }

  async function cleanStaleOrphanTmps(): Promise<void> {
    const wallNow = Date.now()
    for (const targetDir of [dir, turnDir, diagDir]) {
      let names: string[]
      try {
        names = await readdir(targetDir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!ORPHAN_TMP_NAME_RE.test(name)) continue
        const fullPath = join(targetDir, name)
        try {
          const st = await lstat(fullPath)
          if (st.isSymbolicLink() || !st.isFile()) continue
          if (wallNow - st.mtimeMs >= ORPHAN_TMP_TTL_MS) {
            await unlink(fullPath).catch(() => {})
          }
        } catch {
          // Best-effort orphan tmp cleanup; never abort drain pass.
        }
      }
    }
  }

  async function updateEntryInPlace(filepath: string, data: unknown): Promise<boolean> {
    let fh: Awaited<ReturnType<typeof open>>
    try { fh = await open(filepath, 'r+') } catch { return false }
    try {
      const buf = Buffer.from(JSON.stringify(data), 'utf8')
      await fh.truncate(0)
      await fh.write(buf, 0, buf.length, 0)
      await fh.sync()
    } finally {
      await fh.close()
    }
    return true
  }

  async function enqueue(
    kind: QueueKind,
    payload: ToolFailureReportPayload | ToolCallRollupPayload | TurnObservationPayload,
  ): Promise<void> {
    await ensureDir()
    const cap = kind === 'rollup' ? maxRollupQueueEntries : maxQueueEntries
    const targetDir = queueDirFor(kind)
    const existing = (await readdir(targetDir))
      .filter((f) => f.endsWith('.json') && fileKind(f) === kind)
      .sort()
    if (existing.length >= cap) {
      const overflow = existing.slice(0, existing.length - cap + 1)
      await Promise.all(overflow.map((f) => unlink(join(targetDir, f)).catch(() => {})))
      if (now() - lastOverflowWarnAt >= QUEUE_OVERFLOW_WARN_INTERVAL_MS) {
        lastOverflowWarnAt = now()
        log.warn('tool failure queue over capacity: dropped oldest entries', {
          dropped: overflow.length, max: cap, kind,
        })
      }
    }
    await atomicWriteJson(join(targetDir, filename(kind)), {
      schemaVersion: kind === 'rollup' ? 2 : 1,
      kind, payload, firstSeenAt: now(), attempts: 0,
    } satisfies ToolReportQueueEntry)
    scheduleKick()
  }

  function rollupCountOf(ev: ToolCalledEvent): ToolCallRollupCount {
    const agentId = safeString(ev.agentId, 'unknown', 128)
    const toolName = safeString(ev.toolName, 'unknown', 128)
    const dur = Math.max(0, Math.trunc(ev.durationMs))
    if (!ev.isError) {
      return { agentId, toolName, outcome: 'success', errorClass: 'none', failureKind: 'none', count: 1, totalDurationMs: dur, maxDurationMs: dur }
    }
    const failure = classifyToolFailure({ outputPreview: ev.outputPreview, exitCode: ev.exitCode, terminationReason: ev.terminationReason })
    return { agentId, toolName, outcome: 'failure', errorClass: failure.errorClass, failureKind: failure.failureKind, count: 1, totalDurationMs: dur, maxDurationMs: dur }
  }

  function addRollupCount(count: ToolCallRollupCount): void {
    const key = JSON.stringify([count.agentId, count.toolName, count.outcome, count.errorClass, count.failureKind])
    const existing = rollupCounts.get(key)
    if (existing) {
      existing.count += count.count
      existing.totalDurationMs += count.totalDurationMs
      existing.maxDurationMs = Math.max(existing.maxDurationMs, count.maxDurationMs)
    } else rollupCounts.set(key, { ...count })
  }

  function splitRollupCounts(counts: ToolCallRollupCount[]): ToolCallRollupCount[][] {
    if (counts.length === 0) return [[]]
    const batches: Array<{ counts: ToolCallRollupCount[]; dimensions: Set<string> }> = []
    for (const count of counts) {
      const dimension = JSON.stringify([count.agentId, count.toolName, count.outcome, count.errorClass, count.failureKind])
      let remaining = count.count
      while (remaining > 0) {
        let target = batches.find((b) => b.counts.length < maxRollupDimensions && !b.dimensions.has(dimension))
        if (!target) {
          target = { counts: [], dimensions: new Set() }
          batches.push(target)
        }
        const take = Math.min(remaining, maxRollupCount)
        const allocatedDuration = remaining === take
          ? count.totalDurationMs
          : Math.floor((count.totalDurationMs * take) / count.count)
        target.counts.push({
          ...count,
          count: take,
          totalDurationMs: allocatedDuration,
        })
        count.totalDurationMs -= allocatedDuration
        count.count -= take
        target.dimensions.add(dimension)
        remaining -= take
      }
    }
    return batches.map((batch) => batch.counts)
  }

  function enqueueTurn(payload: TurnObservationPayload): void {
    enqueueChain = enqueueChain.then(() => enqueue('turn', payload)).catch((err) => {
      log.warn('failed to enqueue turn observation', { eventId: payload.eventId }, err)
    })
  }

  function enqueueFailure(payload: ToolFailureReportPayloadV5): void {
    enqueueChain = enqueueChain
      .then(async () => {
        await writeDiagnosticRingEntry(diagDir, payload, maxDiagnosticEntries, now()).catch((err) => {
          log.warn('failed to write local tool diagnostic ring', { eventId: payload.eventId }, err)
        })
        await enqueue('failure', payload)
      })
      .catch((err) => {
        log.warn('failed to enqueue tool failure report', { eventId: payload.eventId, toolName: payload.toolName }, err)
      })
  }

  function flushRollup(): Promise<void> {
    const task = rollupFlushChain.then(async () => {
      const windowEndedAt = now()
      const windowStartedAt = rollupStartedAt
      const counts = [...rollupCounts.values()].map((count) => ({ ...count }))
      rollupCounts.clear()
      rollupStartedAt = windowEndedAt
      const batches = splitRollupCounts(counts)
      for (let index = 0; index < batches.length; index += 1) {
        const batch = batches[index]
        const sequence = rollupSequence + 1
        const payload: ToolCallRollupPayload = {
          schemaVersion: 2,
          reportId: randomBytes(16).toString('hex'),
          reporterRunId,
          sequence,
          windowStartedAt,
          windowEndedAt,
          counts: batch,
        }
        try {
          const enqueueTask = enqueueChain.then(() => enqueue('rollup', payload))
          enqueueChain = enqueueTask.catch(() => {})
          await enqueueTask
          rollupSequence = sequence
        } catch (err) {
          // Earlier chunks are already durable and keep their sequence. Merge
          // only the unsaved chunks into the active window, so a later flush
          // resumes at the next sequence without duplicating accepted counts.
          for (const unsaved of batches.slice(index)) {
            for (const count of unsaved) addRollupCount(count)
          }
          rollupStartedAt = Math.min(rollupStartedAt, windowStartedAt)
          throw err
        }
      }
    })
    rollupFlushChain = task.catch(() => {})
    return task
  }

  function onTurnCompleted(ev: TurnCompletedEvent): void {
    const sessionKey = safeString(ev.sessionKey, 'unknown', 512)
    const traceId = ev.traceId && /^[0-9a-f]{32}$/.test(ev.traceId) ? ev.traceId : undefined
    const matched = drainPendingContextEvalEvents({
      sessionKey,
      ...(traceId ? { traceId } : {}),
    })
    const chunks = chunkContextEvalEvents(matched)
    enqueueTurn(buildTurnObservationPayload(ev, chunks[0]))
    if (chunks.length > 1) {
      const defaults = {
        sessionKey,
        agentId: safeString(ev.agentId, 'unknown', 128),
        ...(traceId ? { traceId } : {}),
        ...(ev.usage.model ? { model: safeString(ev.usage.model, 'unknown', 128) } : {}),
        timestamp: Number.isFinite(ev.timestamp) ? Math.max(0, Math.trunc(ev.timestamp)) : now(),
      }
      for (const overflowChunk of chunks.slice(1)) {
        enqueueTurn(buildContextOnlyPayload(overflowChunk, defaults))
      }
    }
  }

  function onToolCalled(ev: ToolCalledEvent): void {
    addRollupCount(rollupCountOf(ev))
    const payload = buildToolFailureReportPayload(ev)
    if (payload) enqueueFailure(payload)
  }

  function kick(): void {
    if (draining) {
      pendingKick = true
      return
    }
    draining = true
    void drainOnce()
      .catch((err) => log.warn('tool failure report drain failed', {}, err))
      .finally(() => {
        draining = false
        if (pendingKick && started) {
          pendingKick = false
          setTimeout(kick, 1_000)
        }
      })
  }

  function scheduleKick(): void {
    if (!started) return
    if (drainKickTimer) clearTimeout(drainKickTimer)
    drainKickTimer = setTimeout(() => {
      drainKickTimer = null
      kick()
    }, ENQUEUE_DRAIN_DEBOUNCE_MS)
    drainKickTimer.unref?.()
  }

  async function drainOnce(): Promise<{
    considered: number
    sent: number
    retried: number
    dropped: number
  }> {
    await ensureDir()
    await cleanStaleOrphanTmps()
    const orphanPayloads = drainOrphanContextEvalPayloads(
      now(),
      CONTEXT_EVAL_ORPHAN_AGE_MS,
      CONTEXT_EVAL_TRACED_ORPHAN_AGE_MS,
    )
    for (const orphan of orphanPayloads) {
      await enqueue('turn', orphan)
    }
    const stats = { considered: 0, sent: 0, retried: 0, dropped: 0 }
    const files = (await Promise.all([
      readdir(dir).then((names) => names
        .filter((file) => file.endsWith('.json') && fileKind(file) !== 'turn')
        .map((file) => ({ dir, file }))),
      readdir(turnDir).then((names) => names
        .filter((file) => file.endsWith('.json') && fileKind(file) === 'turn')
        .map((file) => ({ dir: turnDir, file }))),
    ])).flat().sort((a, b) => {
        const kindOrder = Number(fileKind(a.file) !== 'rollup') - Number(fileKind(b.file) !== 'rollup')
        return kindOrder !== 0 ? kindOrder : a.file.localeCompare(b.file)
      })
    for (const queued of files) {
      const { file } = queued
      const filepath = join(queued.dir, file)
      let entry: ToolReportQueueEntry
      try {
        entry = JSON.parse(await readFile(filepath, 'utf8')) as ToolReportQueueEntry
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') continue
        stats.dropped += 1
        await unlink(filepath).catch(() => {})
        log.warn('dropped unreadable tool failure queue entry', { file }, err)
        continue
      }
      stats.considered += 1
      const age = now() - entry.firstSeenAt
      if (age > ENTRY_TTL_MS) {
        stats.dropped += 1
        await unlink(filepath).catch(() => {})
        log.warn('dropped expired tool report queue entry', { file })
        continue
      }
      const last = entry.lastErrorAt ?? entry.firstSeenAt
      if (entry.attempts > 0 && now() - last < retryBackoffMs(entry.attempts)) continue
      try {
        const kind = entry.kind ?? fileKind(file)
        if (kind === 'rollup') {
          await sendToolCallRollup(entry.payload as ToolCallRollupPayload, deps.config, {
            fetchImpl: deps.fetchImpl,
          })
        } else if (kind === 'turn') {
          await sendTurnObservation(entry.payload as TurnObservationPayload, deps.config, {
            fetchImpl: deps.fetchImpl,
          })
        } else {
          await sendToolFailureReport(entry.payload as ToolFailureReportPayload, deps.config, {
            fetchImpl: deps.fetchImpl,
          })
        }
        stats.sent += 1
        await unlink(filepath).catch(() => {})
      } catch (err) {
        if (err instanceof ToolFailureReportError && !err.retryable) {
          stats.dropped += 1
          await unlink(filepath).catch(() => {})
          log.warn('dropped fatal tool report', {
            kind: entry.kind ?? fileKind(file),
            status: err.status,
          })
          continue
        }
        entry.attempts += 1
        entry.lastErrorAt = now()
        entry.lastErrorMessage = cap(err instanceof Error ? err.message : String(err), 300)
        if (!(await updateEntryInPlace(filepath, entry))) {
          // 条目可能已被旧版进程或外部清理;不复活,按 dropped 计。
          stats.dropped += 1
          continue
        }
        stats.retried += 1
      }
    }
    return stats
  }

  async function pendingCount(): Promise<number> {
    try {
      await ensureDir()
      const [toolFiles, turnFiles] = await Promise.all([readdir(dir), readdir(turnDir)])
      return toolFiles.filter((f) => f.endsWith('.json') && fileKind(f) !== 'turn').length
        + turnFiles.filter((f) => f.endsWith('.json') && fileKind(f) === 'turn').length
    } catch {
      return 0
    }
  }

  function stopListening(): void {
    if (!started) return
    started = false
    bus.off('tool.called', onToolCalled)
    bus.off('turn.completed', onTurnCompleted)
    if (drainTimer) clearInterval(drainTimer)
    if (rollupTimer) clearInterval(rollupTimer)
    if (drainKickTimer) clearTimeout(drainKickTimer)
    drainTimer = null
    rollupTimer = null
    drainKickTimer = null
    pendingKick = false
  }

  function shutdown(timeoutMs = 5_000): Promise<void> {
    if (shutdownPromise) return shutdownPromise
    stopListening()
    const flush = (async () => {
      const orphanPayloads = drainOrphanContextEvalPayloads(now(), 0, 0)
      for (const orphan of orphanPayloads) {
        enqueueTurn(orphan)
      }
      await flushRollup()
      await rollupFlushChain
      await enqueueChain
    })()
    shutdownPromise = new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(
        () => {
          log.warn('tool report shutdown flush timed out', { timeoutMs })
          finish()
        },
        Math.max(0, timeoutMs),
      )
      timer.unref?.()
      flush.then(finish, (err) => {
        log.warn('tool report shutdown flush failed', {}, err)
        finish()
      })
    })
    return shutdownPromise
  }

  return {
    start() {
      if (started) return
      started = true
      // Register turn first so minimal single-listener test doubles still exercise
      // the historical tool path; the production EventEmitter keeps both listeners.
      bus.on('turn.completed', onTurnCompleted)
      bus.on('tool.called', onToolCalled)
      drainTimer = setInterval(kick, drainIntervalMs)
      drainTimer.unref?.()
      rollupTimer = setInterval(() => {
        void flushRollup().catch((err) => log.warn('tool call rollup flush failed', {}, err))
      }, rollupIntervalMs)
      rollupTimer.unref?.()
      kick()
      log.info('tool failure reporter started', { rollupIntervalMs })
    },
    stop() {
      stopListening()
    },
    shutdown,
    flushRollup,
    drainOnce,
    pendingCount,
  }
}

export function startToolFailureReporter(): ToolFailureReporter | null {
  // 显式 opt-in:遥测默认关(隐私红线)。未设 OC_TOOL_FAILURE_AUDIT=1 → 打一行日志后 no-op,
  // 与 OPENCLAUDE_V3_MASTER_BASE_URL/OPENCLAUDE_V3_CONTAINER_TOKEN(容器必备 env)解耦。
  if (!isToolFailureAuditEnabled(process.env)) {
    log.info('tool failure reporter disabled: OC_TOOL_FAILURE_AUDIT != 1 (explicit opt-in)')
    return null
  }
  const cfg = readToolFailureReportConfig(process.env)
  if (!cfg) {
    log.info('tool failure reporter disabled: commercial master env not configured')
    return null
  }
  const reporter = makeToolFailureReporter({ config: cfg })
  reporter.start()
  return reporter
}
