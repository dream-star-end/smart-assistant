import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createLimitRegistry } from '@openclaude/kernel'
import { LeaseEpoch, ProcessId } from '@openclaude/protocol/ocp'
import {
  SLEEP_TIME_LIMIT_IDS,
  type SleepTimeObservation,
  runSleepTimeConsolidation,
} from '../observability/sleepTimeCompute.js'
import {
  type AgentOsEvent,
  EVENT_BUS_LIMIT_IDS,
  TypedEventBus,
  createTypedEventBus,
  routeActionEvent,
} from '../observability/typedEventBus.js'

const now = () => Date.UTC(2026, 11, 17)
const processEvent = {
  kind: 'process.transition',
  processId: ProcessId('p1'),
  fromState: 'RUNNING',
  toState: 'FAILED',
  leaseEpoch: LeaseEpoch('9007199254740993'),
  reason: 'deadline',
} as const
const limitEvent = {
  kind: 'limit.hit',
  limitId: 'cpu.ms',
  actual: 6,
  ceiling: 5,
  scope: 'tenant',
} as const
const events = [
  processEvent,
  { kind: 'tool.completed', traceId: 'trace', toolName: 'read', ok: true, durationMs: 1 },
  { kind: 'decision.resolved', decisionId: 'd', resolution: 'approved', actorId: 'a' },
  limitEvent,
  {
    kind: 'memory.superseded',
    namespace: 'team',
    entityKey: 'lang',
    oldFactId: 'old',
    newFactId: 'new',
  },
  {
    kind: 'world.updated',
    namespace: 'team',
    projectId: 'proj',
    key: 'plan',
    version: 2,
    updatedBy: 'a',
  },
  { kind: 'rsi.evaluated', candidateId: 'c', benchmarkId: 'b', passed: true, scoreDelta: 0.2 },
] as const satisfies readonly AgentOsEvent[]

const ceiling = (id: string, value: number) =>
  createLimitRegistry({
    initial: [
      {
        id,
        value,
        domain: 'test',
        unit: 'items',
        owner: 'test',
        tier: 'L2_budget',
        onHit: 'paginate',
        rationale: 'Exercise small per-tenant pages',
      },
    ],
  })

describe('OCP-07 typed event bus', () => {
  test('seven topics, wildcard, stamped immutable history and idempotent unsubscribe', () => {
    const bus = createTypedEventBus({ now })
    const exact: string[] = []
    const all: number[] = []
    const unsub = events.map(({ kind }) =>
      bus.subscribe(kind, (event) => {
        assert.equal(event.kind, kind)
        exact.push(event.kind)
      }),
    )
    const off = bus.subscribe('*', (event) => all.push(event.seq))
    for (const event of events) {
      const published = bus.publish(event)
      assert.equal(published.occurredAt, now())
      assert.ok(Object.isFrozen(published))
      assert.ok(!('seq' in event))
    }
    assert.deepEqual(exact, events.map((event) => event.kind))
    assert.deepEqual(all, [1, 2, 3, 4, 5, 6, 7])
    assert.deepEqual(bus.getStats(), {
      publishedCount: 7,
      deliveredCount: 14,
      deadLetterCount: 0,
      subscriberCount: 8,
      historySize: 7,
    })
    off()
    off()
    for (const stop of unsub) {
      stop()
      stop()
    }
    bus.publish(processEvent)
    assert.equal(bus.getStats().subscriberCount, 0)
    assert.equal(bus.getStats().deliveredCount, 14)
  })

  test('wraps, then takes the newest matching page in seq order; sinceSeq is exclusive', () => {
    const registry = ceiling(EVENT_BUS_LIMIT_IDS.history, 4)
    const bus = new TypedEventBus({ now, registry, historyCapacity: 8 })
    for (const event of [processEvent, limitEvent, processEvent, limitEvent, limitEvent, events[1]])
      bus.publish(event)
    assert.deepEqual(bus.queryRecent().map((e) => e.seq), [3, 4, 5, 6])
    assert.deepEqual(bus.queryRecent({ sinceSeq: 4 }).map((e) => e.seq), [5, 6])
    assert.deepEqual(bus.queryRecent({ kind: 'limit.hit', sinceSeq: 3, limit: 1 }), [
      { ...limitEvent, seq: 5, occurredAt: now() },
    ])
    assert.deepEqual(bus.queryRecent({ limit: 0 }), [])
    const paged = createTypedEventBus({ registry: ceiling(EVENT_BUS_LIMIT_IDS.query, 1) })
    paged.publish(processEvent)
    paged.publish(limitEvent)
    assert.deepEqual(paged.queryRecent({ limit: 100 }).map((e) => e.seq), [2])
  })

  test('sync throws and async rejections do not block siblings or grow the ring', async () => {
    const bus = createTypedEventBus({ deadLetterCapacity: 2 })
    const epochs: string[] = []
    bus.subscribe('process.transition', () => {
      throw new Error('sync')
    })
    bus.subscribe('*', async () => {
      throw new Error('async')
    })
    bus.subscribe('process.transition', (e) => epochs.push(e.leaseEpoch))
    const received: number[] = []
    bus.subscribe('*', async (e) => received.push(e.seq))
    bus.publish(processEvent)
    bus.publish(processEvent)
    assert.deepEqual(epochs, [processEvent.leaseEpoch, processEvent.leaseEpoch])
    assert.deepEqual(bus.getDeadLetters().map((e) => e.message), ['sync', 'sync'])
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(received, [1, 2])
    assert.equal(bus.getStats().deliveredCount, 4)
    assert.equal(bus.getStats().deadLetterCount, 4)
    const recent = bus.getDeadLetters().map((e) => [e.seq, e.message])
    assert.deepEqual(recent, [[1, 'async'], [2, 'async']])
  })

  test('actions are declarative and only triggered by failed transitions or limits', () => {
    assert.equal(routeActionEvent(processEvent)?.trigger, 'process.failed')
    assert.equal(routeActionEvent(limitEvent)?.subjectId, limitEvent.limitId)
    assert.equal(routeActionEvent({ ...processEvent, toState: 'COMPLETED' }), null)
    assert.equal(routeActionEvent(events[1]), null)
  })
})

function observation(id: string, summary: string, entityKey = 'lang'): SleepTimeObservation {
  return { id, namespace: 'team', entityKey, summary, occurredAt: now(), sourceRef: `log:${id}` }
}

const batch = [observation('a', 'en'), observation('b', ' en '), observation('c', 'UTC', 'zone')]

describe('OCP-07 sleep-time consolidation', () => {
  test('repeats gain confidence, provenance is exact, and no input is mutated', () => {
    const before = structuredClone(batch)
    const result = runSleepTimeConsolidation(batch, { now })
    assert.deepEqual(batch, before)
    assert.deepEqual(result.stats, {
      scannedItems: 3,
      emittedCandidates: 2,
      skippedItems: 0,
      stopReason: 'completed',
      durationMs: 0,
    })
    const [merged, fact] = result.candidates
    for (const c of result.candidates) {
      assert.equal(c.status, 'candidate')
      assert.ok(c.provenance.sourceIds.length)
      assert.equal(c.provenance.generatedAt, new Date(now()).toISOString())
    }
    assert.equal(merged.kind, 'dedup_merge')
    assert.equal(merged.proposedValue, 'en')
    assert.deepEqual(merged.provenance.sourceIds, ['a', 'b'])
    assert.deepEqual(merged.provenance.sourceRefs, ['log:a', 'log:b'])
    assert.equal(fact.kind, 'fact_proposal')
    assert.ok(merged.confidence > fact.confidence)
    assert.deepEqual(fact.provenance.sourceIds, ['c'])
  })

  test('conflicts flag the older value even out of order and never cross namespaces', () => {
    const input = [
      observation('new', 'en'),
      { ...observation('old', 'fr'), occurredAt: now() - 1 },
      { ...observation('other', 'de'), namespace: 'personal' },
      { ...observation('stale', 'UTC', 'zone'), tags: ['stale'] },
    ]
    const { candidates } = runSleepTimeConsolidation(input, { now })
    assert.deepEqual(candidates.map((c) => [c.kind, c.namespace, c.proposedValue]), [
      ['stale_flag', 'team', 'fr'],
      ['fact_proposal', 'personal', 'de'],
      ['stale_flag', 'team', 'UTC'],
    ])
    assert.deepEqual(candidates[0].provenance.sourceIds, ['new', 'old'])
  })

  test('extractor supplies only values; missing IDs and replays add no support', () => {
    const input = [observation(' ', 'bad'), batch[0], batch[0], batch[2]]
    const { candidates, stats } = runSleepTimeConsolidation(input, {
      now,
      extractor: (item) => (item.entityKey === 'zone' ? null : item.summary.toUpperCase()),
    })
    assert.equal(stats.skippedItems, 3)
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0].status, 'candidate')
    assert.equal(candidates[0].kind, 'fact_proposal')
    assert.equal(candidates[0].proposedValue, 'EN')
    assert.deepEqual(candidates[0].provenance.sourceIds, ['a'])
  })

  test('registry clamps requested item budget; unscanned rows are skipped', () => {
    const { candidates, stats } = runSleepTimeConsolidation(batch, {
      now,
      registry: ceiling(SLEEP_TIME_LIMIT_IDS.maxItems, 2),
      budget: { maxItems: 100 },
    })
    assert.equal(stats.stopReason, 'budget_items')
    assert.equal(stats.scannedItems, 2)
    assert.equal(stats.skippedItems, 1)
    assert.equal(candidates[0].kind, 'dedup_merge')
  })

  test('deadline is checked between items and before emitting', () => {
    let time = now()
    const { stats, candidates } = runSleepTimeConsolidation(batch, {
      now: () => time,
      budget: { maxDurationMs: 5 },
      extractor: (item) => {
        time += 5
        return item.summary
      },
    })
    assert.equal(stats.stopReason, 'budget_time')
    assert.equal(stats.scannedItems, 1)
    assert.equal(stats.durationMs, 5)
    assert.deepEqual(candidates, [])
  })

  test('proposal cap limits distinct entities, not supporting observations, including zero', () => {
    for (const maxCandidates of [0, 1]) {
      const result = runSleepTimeConsolidation(batch, { now, budget: { maxCandidates } })
      assert.equal(result.stats.stopReason, 'budget_candidates')
      assert.equal(result.stats.emittedCandidates, maxCandidates)
      assert.equal(result.candidates.length, maxCandidates)
      if (maxCandidates) assert.deepEqual(result.candidates[0].provenance.sourceIds, ['a', 'b'])
    }
  })
})
