import { type LimitRegistry, createLimitRegistry } from '@openclaude/kernel'
import type { OcpTelemetryEvent } from '@openclaude/protocol/ocp'

export interface SleepTimeObservation {
  readonly id: string
  readonly namespace: string
  readonly entityKey: string
  readonly summary: string
  readonly tags?: readonly string[]
  readonly occurredAt: OcpTelemetryEvent['at']
  readonly sourceRef: string
}

export interface ConsolidationCandidate {
  readonly status: 'candidate'
  readonly kind: 'fact_proposal' | 'dedup_merge' | 'stale_flag'
  readonly namespace: string
  readonly entityKey: string
  readonly proposedValue: string
  readonly confidence: number
  readonly provenance: {
    readonly sourceIds: readonly [string, ...string[]]
    readonly sourceRefs: readonly string[]
    readonly generatedAt: string
  }
}

export interface SleepTimeRunResult {
  candidates: ConsolidationCandidate[]
  stats: {
    scannedItems: number
    emittedCandidates: number
    /** Unscanned rows plus rejected observations (empty evidence, replay or extractor opt-out). */
    skippedItems: number
    stopReason: 'completed' | 'budget_items' | 'budget_time' | 'budget_candidates'
    durationMs: number
  }
}

export interface SleepTimeBudget {
  maxItems: number
  maxDurationMs: number
  maxCandidates: number
}

export interface SleepTimeOptions {
  budget?: Partial<SleepTimeBudget>
  registry?: LimitRegistry
  now?: () => number
  /** Pure, synchronous normalization only. A null result opts out of consolidation. */
  extractor?: (item: SleepTimeObservation) => string | null
}

export const SLEEP_TIME_LIMIT_IDS = {
  maxItems: 'commercial.sleep_time.max_items',
  maxDurationMs: 'commercial.sleep_time.max_duration_ms',
  maxCandidates: 'commercial.sleep_time.max_candidates',
} as const

const idleBudget = {
  domain: 'commercial.sleep_time',
  tier: 'L2_budget',
  owner: 'commercial-observability',
  onHit: 'backpressure',
} as const
const defaults = createLimitRegistry({
  initial: [
    {
      ...idleBudget,
      id: SLEEP_TIME_LIMIT_IDS.maxItems,
      unit: 'items',
      value: 512,
      rationale: 'Bound retained evidence and grouping work per idle slice',
    },
    {
      ...idleBudget,
      id: SLEEP_TIME_LIMIT_IDS.maxDurationMs,
      unit: 'ms',
      value: 50,
      rationale: 'Yield to foreground requests before a long synchronous consolidation pass',
    },
    {
      ...idleBudget,
      id: SLEEP_TIME_LIMIT_IDS.maxCandidates,
      unit: 'candidates',
      value: 32,
      rationale: 'Limit distinct proposals queued for downstream review per cycle',
    },
  ],
})

function resolveBudget({ registry = defaults, budget }: SleepTimeOptions): SleepTimeBudget {
  function bound(key: keyof SleepTimeBudget) {
    const id = SLEEP_TIME_LIMIT_IDS[key]
    const limits = registry.has(id) ? registry : defaults
    const requested = budget?.[key]
    if (requested === undefined) return Math.floor(limits.resolve(id))
    return Math.floor(Math.min(requested, limits.enforce(id, requested).cap))
  }
  return {
    maxItems: bound('maxItems'),
    maxDurationMs: bound('maxDurationMs'),
    maxCandidates: bound('maxCandidates'),
  }
}

interface Group {
  namespace: string
  entityKey: string
  sources: Map<string, string>
  oldestValue: string
  oldestAt: number
  conflict: boolean
  staleValue?: string
}

function propose(group: Group, generatedAt: number): ConsolidationCandidate {
  const { namespace, entityKey, sources, oldestValue, staleValue, conflict } = group
  const [first, ...rest] = sources.keys()
  const review = conflict || staleValue !== undefined
  return {
    status: 'candidate' as const,
    kind: review ? 'stale_flag' : sources.size > 1 ? 'dedup_merge' : 'fact_proposal',
    namespace,
    entityKey,
    // Conflicts flag the oldest value for review, never assert that a newer one is true.
    proposedValue: staleValue ?? oldestValue,
    // One unit of uncertainty; conflicting evidence is not corroboration.
    confidence: (review ? 1 : sources.size) / (sources.size + 1),
    provenance: {
      sourceIds: [first, ...rest],
      sourceRefs: [...sources.values()],
      generatedAt: new Date(generatedAt).toISOString(),
    },
  }
}

/** One candidate per (namespace, entityKey). No stores, writers or network capabilities. */
export function runSleepTimeConsolidation(
  observations: readonly SleepTimeObservation[],
  options: SleepTimeOptions = {},
): SleepTimeRunResult {
  const { now = Date.now, extractor = (item: SleepTimeObservation) => item.summary } = options
  const started = now()
  const { maxItems, maxDurationMs, maxCandidates } = resolveBudget(options)
  const deadline = started + maxDurationMs
  const groups = new Map<string, Group>()
  const candidates: ConsolidationCandidate[] = []
  let stopReason: SleepTimeRunResult['stats']['stopReason'] = 'completed'
  let scannedItems = 0
  let accepted = 0

  while (scannedItems < observations.length) {
    if (scannedItems >= maxItems) {
      stopReason = 'budget_items'
      break
    }
    if (now() >= deadline) {
      stopReason = 'budget_time'
      break
    }
    if (maxCandidates === 0) {
      stopReason = 'budget_candidates'
      break
    }
    const item = observations[scannedItems]
    const key = JSON.stringify([item.namespace, item.entityKey])
    const existing = groups.get(key)
    // Reserve exactly one candidate slot per entity; repeats can still support that proposal.
    if (!existing && groups.size >= maxCandidates) {
      stopReason = 'budget_candidates'
      break
    }
    scannedItems++
    if (!item.id.trim() || !item.sourceRef.trim() || existing?.sources.has(item.id)) continue
    const value = extractor(item)?.trim()
    if (!value) continue

    const group: Group = existing ?? {
      namespace: item.namespace,
      entityKey: item.entityKey,
      sources: new Map<string, string>(),
      oldestValue: value,
      oldestAt: item.occurredAt,
      conflict: false,
    }
    group.sources.set(item.id, item.sourceRef)
    group.conflict ||= value !== group.oldestValue
    if (item.tags?.includes('stale')) group.staleValue ??= value
    if (item.occurredAt < group.oldestAt) {
      group.oldestAt = item.occurredAt
      group.oldestValue = value
    }
    groups.set(key, group)
    accepted++
  }

  for (const group of groups.values()) {
    const generatedAt = now()
    if (generatedAt >= deadline) {
      stopReason = 'budget_time'
      break
    }
    const candidate = propose(group, generatedAt)
    if (candidate.status !== 'candidate' || !candidate.provenance.sourceIds[0])
      throw new TypeError('Sleep-time output must be a candidate backed by evidence')
    candidates.push(candidate)
  }
  return {
    candidates,
    stats: {
      scannedItems,
      emittedCandidates: candidates.length,
      skippedItems: observations.length - accepted,
      stopReason,
      durationMs: Math.max(0, now() - started),
    },
  }
}
