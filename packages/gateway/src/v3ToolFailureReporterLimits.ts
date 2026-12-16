/**
 * OCP-01 LimitRegistry declarations and bounded helpers for `v3ToolFailureReporter.ts`.
 * Replaces module-level hardcoded numeric limit constants with audited LimitRegistry
 * entries and `limit.hit` structured telemetry.
 */
import {
  type LimitDeclaration,
  type LimitHitEvent,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'

import { createLogger } from './logger.js'

const log = createLogger({ module: 'v3ToolFailureReporterLimits' })

export const TOOL_FAILURE_REPORTER_LIMIT_IDS = {
  fieldMaxChars: 'tool_failure_reporter.field.max_chars',
  queueEntryTtlMs: 'tool_failure_reporter.queue.entry_ttl_ms',
  httpAttemptTimeoutMs: 'tool_failure_reporter.http.attempt_timeout_ms',
  rollupMaxDimensions: 'tool_failure_reporter.rollup.max_dimensions',
  rollupMaxCount: 'tool_failure_reporter.rollup.max_count',
  queueMaxEntries: 'tool_failure_reporter.queue.max_entries',
  diagnosticRingMaxEntries: 'tool_failure_reporter.diagnostic_ring.max_entries',
  orphanTmpTtlMs: 'tool_failure_reporter.queue.orphan_tmp_ttl_ms',
  contextEvalMaxPendingEvents: 'tool_failure_reporter.context_eval.max_pending_events',
  contextEvalMaxEventsPerTurn: 'tool_failure_reporter.context_eval.max_events_per_turn',
  contextEvalMaxBatchBytes: 'tool_failure_reporter.context_eval.max_batch_bytes',
  contextEvalMaxSlots: 'tool_failure_reporter.context_eval.max_slots',
  contextEvalMaxSteps: 'tool_failure_reporter.context_eval.max_steps',
} as const

export const TOOL_FAILURE_REPORTER_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.fieldMaxChars,
    domain: 'tool_failure_reporter.field',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Bound individual string fields in tool-failure and turn-observation payloads to respect master ingest schema limits',
    onHit: 'truncate_with_ref',
    owner: 'gateway-observability',
    tunable: false,
    value: 512,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.queueEntryTtlMs,
    domain: 'tool_failure_reporter.queue',
    tier: 'L0_physical',
    unit: 'ms',
    rationale:
      'Expire undelivered local disk queue entries after 24 hours so prolonged master outages cannot accumulate stale telemetry indefinitely',
    onHit: 'fail_loud',
    owner: 'gateway-observability',
    tunable: true,
    value: 24 * 60 * 60 * 1000,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.httpAttemptTimeoutMs,
    domain: 'tool_failure_reporter.http',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Abort stalled container-to-master telemetry POST attempts after 10 seconds so the single-flight drain loop stays responsive',
    onHit: 'backpressure',
    owner: 'gateway-observability',
    tunable: true,
    value: 10_000,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.rollupMaxDimensions,
    domain: 'tool_failure_reporter.rollup',
    tier: 'L1_protocol',
    unit: 'dimensions',
    rationale:
      'Cap distinct tool-call rollup tuples per HTTP batch to stay within commercial master JSON schema and payload bounds',
    onHit: 'paginate',
    owner: 'gateway-observability',
    tunable: false,
    value: 256,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.rollupMaxCount,
    domain: 'tool_failure_reporter.rollup',
    tier: 'L1_protocol',
    unit: 'calls',
    rationale:
      'Split individual rollup counters above 1,000,000 calls across batches so commercial master integer schema validation never rejects overflow',
    onHit: 'paginate',
    owner: 'gateway-observability',
    tunable: false,
    value: 1_000_000,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.queueMaxEntries,
    domain: 'tool_failure_reporter.queue',
    tier: 'L0_physical',
    unit: 'entries',
    rationale:
      'Cap on-disk telemetry queue files per kind so unreachable master endpoints cannot exhaust container volume inodes or disk space',
    onHit: 'backpressure',
    owner: 'gateway-observability',
    tunable: true,
    value: 500,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.diagnosticRingMaxEntries,
    domain: 'tool_failure_reporter.diagnostic_ring',
    tier: 'L0_physical',
    unit: 'entries',
    rationale:
      'Maintain a fixed-size local diagnostic ring of the latest 50 tool failures for container-local forensics without unbounded disk growth',
    onHit: 'truncate_with_ref',
    owner: 'gateway-observability',
    tunable: true,
    value: 50,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.orphanTmpTtlMs,
    domain: 'tool_failure_reporter.queue',
    tier: 'L0_physical',
    unit: 'ms',
    rationale:
      'Reap orphaned atomic-write .tmp files older than 1 hour by OS wall clock while never deleting active in-flight writes',
    onHit: 'truncate_with_ref',
    owner: 'gateway-observability',
    tunable: true,
    value: 60 * 60_000,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.contextEvalMaxPendingEvents,
    domain: 'tool_failure_reporter.context_eval',
    tier: 'L0_physical',
    unit: 'events',
    rationale:
      'Cap in-memory buffered context evaluation events via FIFO eviction so container heap cannot grow unbounded between turn completions',
    onHit: 'backpressure',
    owner: 'gateway-observability',
    tunable: true,
    value: 64,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.contextEvalMaxEventsPerTurn,
    domain: 'tool_failure_reporter.context_eval',
    tier: 'L1_protocol',
    unit: 'events',
    rationale:
      'Split context evaluation events into chunks of at most 16 items per turn observation request to respect master ingest limits',
    onHit: 'paginate',
    owner: 'gateway-observability',
    tunable: false,
    value: 16,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.contextEvalMaxBatchBytes,
    domain: 'tool_failure_reporter.context_eval',
    tier: 'L1_protocol',
    unit: 'bytes',
    rationale:
      'Bound serialized UTF-8 byte size of each contextEvents array to 16 KiB so turn observation HTTP requests stay under 32/64 KiB body caps',
    onHit: 'paginate',
    owner: 'gateway-observability',
    tunable: false,
    value: 16_384,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.contextEvalMaxSlots,
    domain: 'tool_failure_reporter.context_eval',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Cap changedSlots array length per context evaluation wire event so single event JSON stays safely below the 8 KiB wire envelope',
    onHit: 'truncate_with_ref',
    owner: 'gateway-observability',
    tunable: false,
    value: 32,
  }),
  Object.freeze({
    id: TOOL_FAILURE_REPORTER_LIMIT_IDS.contextEvalMaxSteps,
    domain: 'tool_failure_reporter.context_eval',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Cap degradedSteps array length per context evaluation wire event so single event JSON stays safely below the 8 KiB wire envelope',
    onHit: 'truncate_with_ref',
    owner: 'gateway-observability',
    tunable: false,
    value: 32,
  }),
])

let externalObserver: LimitHitHandler | null = null

export function setToolFailureReporterLimitHitObserver(observer: LimitHitHandler | null): void {
  externalObserver = observer
}

function handleReporterLimitHit(event: LimitHitEvent): void {
  log.info('limit.hit', {
    limitId: event.limitId,
    domain: event.domain,
    tier: event.tier,
    unit: event.unit,
    actual: event.actual,
    cap: event.cap,
    actionTaken: event.actionTaken,
  })
  if (externalObserver) {
    return void externalObserver(event)
  }
}

export function createToolFailureReporterLimitRegistry(
  onLimitHit?: LimitHitHandler,
): LimitRegistry {
  return createLimitRegistry({
    initial: TOOL_FAILURE_REPORTER_LIMITS,
    onLimitHit: onLimitHit ?? handleReporterLimitHit,
  })
}

export const toolFailureReporterLimits: LimitRegistry = createToolFailureReporterLimitRegistry()

export function optionalBoundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max)
}

export function optionalNonNegInt(value: unknown, max = 1_000_000_000): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const n = Math.trunc(value)
  return n < 0 ? 0 : Math.min(n, max)
}

export function optionalStringList(
  value: unknown,
  maxItems: number,
  maxLen: number,
  limitId?: string,
): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (limitId && value.length > maxItems) {
    toolFailureReporterLimits.enforce(limitId, value.length)
  }
  const out: string[] = []
  for (const item of value) {
    if (out.length >= maxItems) break
    const s = optionalBoundedString(item, maxLen)
    if (s) out.push(s)
  }
  return out
}

export function capFieldString(value: string, max: number): string {
  if (value.length <= max) return value
  if (max === toolFailureReporterLimits.resolve(TOOL_FAILURE_REPORTER_LIMIT_IDS.fieldMaxChars)) {
    toolFailureReporterLimits.enforce(TOOL_FAILURE_REPORTER_LIMIT_IDS.fieldMaxChars, value.length)
  }
  return `${value.slice(0, Math.max(0, max - 12))}…[truncated]`
}

export function safeFieldString(
  value: unknown,
  fallback: string,
  max = toolFailureReporterLimits.resolve(TOOL_FAILURE_REPORTER_LIMIT_IDS.fieldMaxChars),
): string {
  return typeof value === 'string' && value.trim().length > 0
    ? capFieldString(value.trim(), max)
    : fallback
}

export function chunkBoundedEvents<T>(
  events: readonly T[],
  maxItems: number,
  maxBytes: number,
): T[][] {
  if (events.length === 0) return []
  const maxPerTurn = toolFailureReporterLimits.resolve(
    TOOL_FAILURE_REPORTER_LIMIT_IDS.contextEvalMaxEventsPerTurn,
  )
  const itemLimit = Math.max(1, Math.min(maxPerTurn, Math.trunc(maxItems)))
  const byteLimit = Math.max(256, Math.trunc(maxBytes))
  const chunks: T[][] = []
  let current: T[] = []
  let currentBytes = 2
  for (const ev of events) {
    const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8')
    const sepBytes = current.length > 0 ? 1 : 0
    if (current.length > 0) {
      const hitItems = current.length >= itemLimit
      const hitBytes = currentBytes + sepBytes + evBytes > byteLimit
      if (hitItems || hitBytes) {
        if (hitItems) {
          toolFailureReporterLimits.enforce(
            TOOL_FAILURE_REPORTER_LIMIT_IDS.contextEvalMaxEventsPerTurn,
            current.length + 1,
          )
        }
        if (hitBytes) {
          toolFailureReporterLimits.enforce(
            TOOL_FAILURE_REPORTER_LIMIT_IDS.contextEvalMaxBatchBytes,
            currentBytes + sepBytes + evBytes,
          )
        }
        chunks.push(current)
        current = []
        currentBytes = 2
      }
    }
    current.push(ev)
    currentBytes += (current.length > 1 ? 1 : 0) + evBytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

export interface RollupCountSlice {
  agentId: string
  toolName: string
  outcome: 'success' | 'failure'
  errorClass: string
  failureKind: string
  count: number
  totalDurationMs: number
  maxDurationMs: number
}

export function splitBoundedRollupCounts<T extends RollupCountSlice>(
  counts: T[],
  maxRollupDimensions: number,
  maxRollupCount: number,
): T[][] {
  if (counts.length === 0) return [[]]
  const batches: Array<{ counts: T[]; dimensions: Set<string> }> = []
  for (const count of counts) {
    const dimension = JSON.stringify([
      count.agentId,
      count.toolName,
      count.outcome,
      count.errorClass,
      count.failureKind,
    ])
    let remaining = count.count
    if (remaining > maxRollupCount) {
      toolFailureReporterLimits.enforce(TOOL_FAILURE_REPORTER_LIMIT_IDS.rollupMaxCount, remaining)
    }
    while (remaining > 0) {
      let target = batches.find(
        (b) => b.counts.length < maxRollupDimensions && !b.dimensions.has(dimension),
      )
      if (!target) {
        if (batches.length > 0 && batches.some((b) => b.counts.length >= maxRollupDimensions)) {
          toolFailureReporterLimits.enforce(
            TOOL_FAILURE_REPORTER_LIMIT_IDS.rollupMaxDimensions,
            counts.length,
          )
        }
        target = { counts: [], dimensions: new Set() }
        batches.push(target)
      }
      const take = Math.min(remaining, maxRollupCount)
      const allocatedDuration =
        remaining === take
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
