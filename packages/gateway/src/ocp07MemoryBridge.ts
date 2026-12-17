/**
 * OCP-07 Gateway Memory Bridge: Dual-Temporal Memory + World State Blackboard +
 * Budgeted Idle Sleep-Time Consolidation.
 *
 * Hot path (`observeMemoryTurnForConsolidation`): pure bounded in-memory queue, 0 I/O.
 * Idle path (`runOcp07IdleConsolidationCycle`): triple-budget consolidation via LimitRegistry,
 * writing `status: 'candidate'` proposals to World State CAS + dual-temporal metadata.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type LimitRegistry, createLimitRegistry } from '@openclaude/kernel'
import type { OcpTelemetryEvent } from '@openclaude/protocol/ocp'
import {
  type DualTemporalMemoryStore,
  type WorldStateBlackboard,
  createDualTemporalMemoryStore,
  createWorldStateBlackboard,
  paths,
} from '@openclaude/storage'
import Database from 'better-sqlite3'

export const OCP07_MEMORY_BRIDGE_LIMIT_IDS = {
  queueMaxItems: 'gateway.ocp07_memory.queue_max_items',
  maxItems: 'gateway.ocp07_memory.consolidate_max_items',
  maxDurationMs: 'gateway.ocp07_memory.consolidate_max_duration_ms',
  maxCandidates: 'gateway.ocp07_memory.consolidate_max_candidates',
  summaryMaxChars: 'gateway.ocp07_memory.summary_max_chars',
} as const

const baseLimit = { domain: 'gateway.ocp07_memory', tier: 'L2_budget', owner: 'gateway-memory', tunable: true } as const
const defaultLimits: LimitRegistry = createLimitRegistry({
  initial: [
    { ...baseLimit, id: OCP07_MEMORY_BRIDGE_LIMIT_IDS.queueMaxItems, unit: 'items', onHit: 'truncate_with_ref', value: 512, rationale: 'Bound in-memory hot-path turn observation queue before idle consolidation drains it' },
    { ...baseLimit, id: OCP07_MEMORY_BRIDGE_LIMIT_IDS.maxItems, unit: 'items', onHit: 'backpressure', value: 256, rationale: 'Cap observations scanned per Auto-Dream idle consolidation slice' },
    { ...baseLimit, id: OCP07_MEMORY_BRIDGE_LIMIT_IDS.maxDurationMs, unit: 'ms', onHit: 'backpressure', value: 50, rationale: 'Yield idle consolidation before synchronous SQLite work delays foreground turns' },
    { ...baseLimit, id: OCP07_MEMORY_BRIDGE_LIMIT_IDS.maxCandidates, unit: 'candidates', onHit: 'backpressure', value: 32, rationale: 'Bound distinct candidate proposals persisted to the blackboard per idle cycle' },
    { ...baseLimit, id: OCP07_MEMORY_BRIDGE_LIMIT_IDS.summaryMaxChars, unit: 'chars', onHit: 'truncate_with_ref', value: 512, rationale: 'Keep buffered hot-path turn observation summaries compact in memory and SQLite' },
  ],
})

export interface Ocp07TurnObservationInput {
  readonly agentId: string; readonly sessionKey: string; readonly turnIndex: number
  readonly entityKey?: string; readonly summary: string; readonly tags?: readonly string[]
  readonly occurredAt?: OcpTelemetryEvent['at']; readonly sourceRef?: string
}
interface QueuedObservation {
  readonly id: string; readonly namespace: string; readonly entityKey: string
  readonly summary: string; readonly tags?: readonly string[]; readonly occurredAt: number; readonly sourceRef: string
}
export interface Ocp07ConsolidationBudget { readonly maxItems: number; readonly maxDurationMs: number; readonly maxCandidates: number }
export type Ocp07StopReason = 'completed' | 'budget_items' | 'budget_time' | 'budget_candidates'
export interface Ocp07CandidateProposal {
  readonly status: 'candidate'
  readonly kind: 'fact_proposal' | 'dedup_merge' | 'stale_flag'
  readonly namespace: string; readonly entityKey: string; readonly proposedValue: string; readonly confidence: number
  readonly provenance: { readonly sourceIds: readonly [string, ...string[]]; readonly sourceRefs: readonly string[]; readonly generatedAt: string }
}
export interface Ocp07IdleConsolidationOptions {
  readonly agentId?: string; readonly projectId?: string; readonly budget?: Partial<Ocp07ConsolidationBudget>
  readonly db?: Database.Database; readonly limits?: LimitRegistry; readonly now?: () => number
}
export interface Ocp07IdleConsolidationResult {
  readonly cycleId: string; readonly candidates: readonly Ocp07CandidateProposal[]
  readonly blackboardWrites: number; readonly factsAsserted: number; readonly scannedItems: number
  readonly skippedItems: number; readonly stopReason: Ocp07StopReason; readonly durationMs: number
}
export interface Ocp07MemoryBridgeStats {
  readonly queuedCount: number; readonly observedTotal: number; readonly droppedCount: number
  readonly cyclesRun: number; readonly candidatesWritten: number; readonly factsAsserted: number
  readonly lastCycleAt: number | null; readonly lastStopReason: Ocp07StopReason | null; readonly dbInitialized: boolean
}

interface LedgerHandle { db: Database.Database; owned: boolean; memoryStore: DualTemporalMemoryStore; blackboard: WorldStateBlackboard }
interface ClusterGroup { namespace: string; entityKey: string; sources: Map<string, string>; oldestValue: string; oldestAt: number; conflict: boolean; staleValue?: string }

const DEFAULT_PROJECT_ID = 'ocp07-sleep-time'
const CONSOLIDATOR_ACTOR = 'ocp07-sleep-time-consolidator'
const CONSOLIDATION_PREDICATE = 'sleep_time.consolidation_candidate'

const pendingQueue: QueuedObservation[] = []
let ledger: LedgerHandle | null = null
let activeLimits: LimitRegistry = defaultLimits
const stats = {
  observedTotal: 0, droppedCount: 0, cyclesRun: 0, candidatesWritten: 0,
  factsAsserted: 0, lastCycleAt: null as number | null, lastStopReason: null as Ocp07StopReason | null,
}

function boundLimit(registry: LimitRegistry, id: string, requested?: number): number {
  const limits = registry.has(id) ? registry : defaultLimits
  if (requested === undefined) return Math.floor(limits.resolve(id))
  const safe = Math.max(0, Math.floor(requested))
  return Math.floor(Math.min(safe, limits.enforce(id, safe).cap))
}

function getLedger(overrideDb?: Database.Database, limits: LimitRegistry = activeLimits): LedgerHandle {
  if (overrideDb) {
    return { db: overrideDb, owned: false, memoryStore: createDualTemporalMemoryStore(overrideDb, limits), blackboard: createWorldStateBlackboard(overrideDb, limits) }
  }
  if (ledger) return ledger
  const dbPath = join(paths.home, 'ocp07-memory.db')
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  try {
    db.pragma('journal_mode = WAL')
    db.pragma('busy_timeout = 0')
    ledger = { db, owned: true, memoryStore: createDualTemporalMemoryStore(db, limits), blackboard: createWorldStateBlackboard(db, limits) }
    return ledger
  } catch (err) {
    try { db.close() } catch { /* ignore close error */ }
    throw err
  }
}

export function configureOcp07MemoryBridgeForTests(opts: { db?: Database.Database; limits?: LimitRegistry }): void {
  resetOcp07MemoryBridgeForTests()
  activeLimits = opts.limits ?? defaultLimits
  if (opts.db) {
    ledger = { db: opts.db, owned: false, memoryStore: createDualTemporalMemoryStore(opts.db, activeLimits), blackboard: createWorldStateBlackboard(opts.db, activeLimits) }
  }
}

export function resetOcp07MemoryBridgeForTests(): void {
  if (ledger?.owned) {
    try { ledger.db.close() } catch { /* ignore teardown errors */ }
  }
  ledger = null
  activeLimits = defaultLimits
  pendingQueue.length = 0
  Object.assign(stats, { observedTotal: 0, droppedCount: 0, cyclesRun: 0, candidatesWritten: 0, factsAsserted: 0, lastCycleAt: null, lastStopReason: null })
}

/** Hot-path zero-blocking memory turn observer: pure bounded in-memory append, 0 I/O. */
export function observeMemoryTurnForConsolidation(input: Ocp07TurnObservationInput): boolean {
  const namespace = input.agentId.trim()
  const sessionKey = input.sessionKey.trim()
  const rawSummary = input.summary.trim()
  if (!namespace || !sessionKey || !rawSummary) return false
  const summaryCap = boundLimit(activeLimits, OCP07_MEMORY_BRIDGE_LIMIT_IDS.summaryMaxChars)
  const queueCap = boundLimit(activeLimits, OCP07_MEMORY_BRIDGE_LIMIT_IDS.queueMaxItems)
  if (queueCap <= 0) { stats.droppedCount++; return false }
  const occurredAt =
    typeof input.occurredAt === 'number' && Number.isSafeInteger(input.occurredAt) && input.occurredAt >= 0
      ? input.occurredAt
      : Date.now()
  if (pendingQueue.length >= queueCap) {
    activeLimits.enforce(OCP07_MEMORY_BRIDGE_LIMIT_IDS.queueMaxItems, pendingQueue.length + 1)
    pendingQueue.splice(0, pendingQueue.length - queueCap + 1)
    stats.droppedCount++
  }
  pendingQueue.push(Object.freeze({
    id: `${namespace}:${sessionKey}:${input.turnIndex}`,
    namespace,
    entityKey: (input.entityKey?.trim() || `session:${sessionKey}`).slice(0, summaryCap),
    summary: rawSummary.slice(0, summaryCap),
    tags: input.tags ? Object.freeze([...input.tags]) : undefined,
    occurredAt,
    sourceRef: input.sourceRef?.trim() || `turn:${sessionKey}#${input.turnIndex}`,
  }))
  stats.observedTotal++
  return true
}

function writeCandidateCas(blackboard: WorldStateBlackboard, projectId: string, candidate: Ocp07CandidateProposal): number | null {
  const key = `candidate:${candidate.entityKey}`
  let expectedVersion = blackboard.get(candidate.namespace, projectId, key)?.version ?? 0
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = blackboard.compareAndSet({ namespace: candidate.namespace, projectId, key, expectedVersion, value: candidate, updatedBy: CONSOLIDATOR_ACTOR })
    if (res.ok) return res.entry.version
    if (res.reason !== 'version_conflict') return null
    expectedVersion = res.currentVersion
  }
  return null
}

/** Idle-period budgeted sleep-time consolidation wired into Auto-Dream cycles. */
export function runOcp07IdleConsolidationCycle(options: Ocp07IdleConsolidationOptions = {}): Ocp07IdleConsolidationResult {
  const now = options.now ?? Date.now
  const limits = options.limits ?? activeLimits
  const startedAt = now()
  const cycleId = randomUUID()
  const agentFilter = options.agentId?.trim() || null
  const matching = pendingQueue.reduce<number[]>((acc, item, idx) => (!agentFilter || item.namespace === agentFilter ? (acc.push(idx), acc) : acc), [])
  if (matching.length === 0) {
    return { cycleId, candidates: [], blackboardWrites: 0, factsAsserted: 0, scannedItems: 0, skippedItems: 0, stopReason: 'completed', durationMs: Math.max(0, now() - startedAt) }
  }

  const maxItems = boundLimit(limits, OCP07_MEMORY_BRIDGE_LIMIT_IDS.maxItems, options.budget?.maxItems)
  const maxDurationMs = boundLimit(limits, OCP07_MEMORY_BRIDGE_LIMIT_IDS.maxDurationMs, options.budget?.maxDurationMs)
  const maxCandidates = boundLimit(limits, OCP07_MEMORY_BRIDGE_LIMIT_IDS.maxCandidates, options.budget?.maxCandidates)
  const deadline = startedAt + maxDurationMs
  const groups = new Map<string, ClusterGroup & { indices: number[] }>()
  let scannedItems = 0
  let accepted = 0
  let stopReason: Ocp07StopReason = 'completed'

  for (const idx of matching) {
    if (scannedItems >= maxItems) { stopReason = 'budget_items'; break }
    if (now() >= deadline) { stopReason = 'budget_time'; break }
    if (maxCandidates === 0) { stopReason = 'budget_candidates'; break }
    const item = pendingQueue[idx]
    if (!item) continue
    const groupKey = JSON.stringify([item.namespace, item.entityKey])
    const existing = groups.get(groupKey)
    if (!existing && groups.size >= maxCandidates) { stopReason = 'budget_candidates'; break }
    scannedItems++
    const group: ClusterGroup & { indices: number[] } = existing ?? { namespace: item.namespace, entityKey: item.entityKey, sources: new Map(), oldestValue: item.summary, oldestAt: item.occurredAt, conflict: false, indices: [] }
    group.indices.push(idx)
    if (existing?.sources.has(item.id)) { groups.set(groupKey, group); continue }
    group.sources.set(item.id, item.sourceRef)
    group.conflict ||= item.summary !== group.oldestValue
    if (item.tags?.includes('stale')) group.staleValue ??= item.summary
    if (item.occurredAt < group.oldestAt) { group.oldestAt = item.occurredAt; group.oldestValue = item.summary }
    groups.set(groupKey, group)
    accepted++
  }

  const candidates: Ocp07CandidateProposal[] = []
  const committedIndices = new Set<number>()
  let blackboardWrites = 0
  let factsAsserted = 0
  const projectId = options.projectId?.trim() || DEFAULT_PROJECT_ID
  let handle: LedgerHandle | null = null
  if (groups.size > 0) {
    try {
      handle = getLedger(options.db, limits)
    } catch {
      // Leave observations queued on init/lock failure so nothing is silently lost.
      stats.cyclesRun++
      stats.lastCycleAt = now()
      stats.lastStopReason = 'budget_time'
      return { cycleId, candidates: [], blackboardWrites: 0, factsAsserted: 0, scannedItems: 0, skippedItems: matching.length, stopReason: 'budget_time', durationMs: Math.max(0, now() - startedAt) }
    }
  }

  const persistGroup = handle
    ? handle.db.transaction((candidate: Ocp07CandidateProposal, ts: number): number | null => {
        const version = writeCandidateCas(handle!.blackboard, projectId, candidate)
        handle!.memoryStore.assertFact({
          namespace: candidate.namespace,
          entityKey: candidate.entityKey,
          predicate: CONSOLIDATION_PREDICATE,
          value: { status: candidate.status, kind: candidate.kind, proposedValue: candidate.proposedValue, blackboardKey: `candidate:${candidate.entityKey}`, blackboardVersion: version, sourceIds: candidate.provenance.sourceIds, cycleId },
          confidence: candidate.confidence,
          sourceRef: candidate.provenance.sourceRefs[0] ?? CONSOLIDATOR_ACTOR,
          validFrom: startedAt,
          recordedAt: ts,
          supersedeExisting: true,
        })
        return version
      })
    : null

  for (const group of groups.values()) {
    const ts = now()
    if (ts >= deadline) { stopReason = 'budget_time'; break }
    const [firstId, ...restIds] = group.sources.keys()
    if (!firstId) continue
    const review = group.conflict || group.staleValue !== undefined
    const candidate: Ocp07CandidateProposal = Object.freeze({
      status: 'candidate' as const,
      kind: review ? 'stale_flag' : group.sources.size > 1 ? 'dedup_merge' : 'fact_proposal',
      namespace: group.namespace,
      entityKey: group.entityKey,
      proposedValue: group.staleValue ?? group.oldestValue,
      confidence: (review ? 1 : group.sources.size) / (group.sources.size + 1),
      provenance: Object.freeze({ sourceIds: [firstId, ...restIds] as readonly [string, ...string[]], sourceRefs: [...group.sources.values()], generatedAt: new Date(ts).toISOString() }),
    })
    if (persistGroup) {
      try {
        const version = persistGroup(candidate, ts)
        if (version !== null) blackboardWrites++
        factsAsserted++
      } catch {
        // Yield immediately on SQLITE_BUSY / write error; keep uncommitted group queued for next cycle.
        stopReason = 'budget_time'
        break
      }
    }
    candidates.push(candidate)
    for (const idx of group.indices) committedIndices.add(idx)
  }

  if (committedIndices.size > 0) {
    const remaining = pendingQueue.filter((_, idx) => !committedIndices.has(idx))
    pendingQueue.length = 0
    pendingQueue.push(...remaining)
  }

  const finishedAt = now()
  stats.cyclesRun++
  stats.candidatesWritten += blackboardWrites
  stats.factsAsserted += factsAsserted
  stats.lastCycleAt = finishedAt
  stats.lastStopReason = stopReason
  return { cycleId, candidates, blackboardWrites, factsAsserted, scannedItems, skippedItems: matching.length - accepted, stopReason, durationMs: Math.max(0, finishedAt - startedAt) }
}

export function getOcp07MemoryBridgeStats(): Ocp07MemoryBridgeStats {
  return { queuedCount: pendingQueue.length, ...stats, dbInitialized: ledger !== null }
}
