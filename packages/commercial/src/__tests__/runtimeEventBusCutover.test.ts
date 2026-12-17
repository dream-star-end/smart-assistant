import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createLimitRegistry } from '@openclaude/kernel'
import { LeaseEpoch, ProcessId } from '@openclaude/protocol/ocp'
import type { ResolvePendingDecisionResponse } from '@openclaude/protocol'
import { buildRsiCockpitOverview } from '../http/admin/rsiCockpit.js'
import {
  emitRuntimeMemorySuperseded,
  emitRuntimeProcessTransition,
  emitRuntimeToolCompleted,
  emitRuntimeWorldUpdated,
  getRuntimeEventBus,
  getRuntimeEventBusSnapshot,
  resetRuntimeEventBusForTests,
} from '../observability/runtimeEventBus.js'
import {
  buildSystemEvalOverview,
  recordLimitHitEvent,
} from '../observability/systemEvalRegistry.js'
import { createPendingDecisionsService } from '../pendingDecisions/service.js'
import type { PendingDecisionSourceAdapter } from '../pendingDecisions/types.js'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

describe('OCP-07 commercial runtime event bus live cutover', () => {
  test('pendingDecisions.resolve publishes decision.resolved once and skips idempotent replays', async () => {
    resetRuntimeEventBusForTests({ now: () => 1_765_000_000_000 })
    const received: Array<{ decisionId: string; resolution: string; actorId: string }> = []
    const unsub = getRuntimeEventBus().subscribe('decision.resolved', (ev) => {
      received.push({
        decisionId: ev.decisionId,
        resolution: ev.resolution,
        actorId: ev.actorId,
      })
    })

    let calls = 0
    const adapter: PendingDecisionSourceAdapter = {
      source: 'taskboard',
      async listPending() {
        return []
      },
      async resolve(_uid, sourceId, req): Promise<ResolvePendingDecisionResponse> {
        calls++
        return {
          id: `taskboard:${sourceId}`,
          source: 'taskboard',
          sourceId,
          decision: req.decision,
          status: req.decision === 'approve' ? 'approved' : 'denied',
          idempotentReplay: calls > 1,
          resolvedAt: new Date(1_765_000_000_000).toISOString(),
        }
      },
    }
    const service = createPendingDecisionsService({ sources: [adapter] })

    await service.resolve('u3', 'taskboard:OCV5-1400', { decision: 'approve' })
    await service.resolve('u3', 'taskboard:OCV5-1400', { decision: 'approve' })
    unsub()

    assert.equal(calls, 2)
    assert.deepEqual(received, [
      { decisionId: 'taskboard:OCV5-1400', resolution: 'approved', actorId: 'u3' },
    ])
    const recent = getRuntimeEventBus().queryRecent({ kind: 'decision.resolved' })
    assert.equal(recent.length, 1)
  })

  test('recordLimitHitEvent publishes limit.hit and routes high-priority alert trigger', () => {
    resetRuntimeEventBusForTests({ now: () => 1_765_000_001_000 })
    const limits = createLimitRegistry({
      initial: [
        {
          id: 'test.hotpath.quota',
          domain: 'test.hotpath',
          tier: 'L2_budget',
          unit: 'items',
          owner: 'test',
          onHit: 'backpressure',
          value: 5,
          rationale: 'Exercise live limit.hit cutover to runtime event bus',
        },
      ],
      onLimitHit: (ev) => recordLimitHitEvent(ev),
    })

    const verdict = limits.enforce('test.hotpath.quota', 9)
    assert.equal(verdict.exceeded, true)

    // LimitRegistry emits onLimitHit synchronously or via microtask; also verify direct call.
    recordLimitHitEvent({
      event: 'limit.hit',
      limitId: 'test.hotpath.direct',
      domain: 'test.hotpath',
      tier: 'L2_budget',
      unit: 'items',
      actual: 12,
      cap: 5,
      actionTaken: 'backpressure',
      timestamp: '2026-12-17T00:00:00.000Z',
    })

    const snapshot = getRuntimeEventBusSnapshot()
    assert.ok(snapshot.stats.publishedCount >= 1)
    assert.ok(
      snapshot.recentActionTriggers.some(
        (t) => t.trigger === 'limit.hit' && t.subjectId === 'test.hotpath.direct',
      ),
    )
  })

  test('buildRsiCockpitOverview publishes rsi.evaluated and returns read-only eventBus snapshot', async () => {
    resetRuntimeEventBusForTests({ now: () => 1_765_000_002_000 })
    const rsiEvents: Array<{ candidateId: string; benchmarkId: string; passed: boolean }> = []
    const unsub = getRuntimeEventBus().subscribe('rsi.evaluated', (ev) => {
      rsiEvents.push({
        candidateId: ev.candidateId,
        benchmarkId: ev.benchmarkId,
        passed: ev.passed,
      })
    })

    const overview = await buildRsiCockpitOverview(
      {
        async query() {
          return { rows: [] }
        },
      },
      {
        windowDays: 7,
        commitSha: '6956719a0',
        harborArtifacts: [
          {
            candidateId: 'cand-hotpath-1',
            passedTasks: 9,
            totalTasks: 10,
            latencyMs: 320,
            costUsd: 0.02,
          },
        ],
      },
    )
    unsub()

    assert.equal(rsiEvents.length, 1)
    assert.deepEqual(rsiEvents[0], {
      candidateId: 'cand-hotpath-1',
      benchmarkId: 'harbor_pareto',
      passed: true,
    })
    assert.ok(overview.eventBus)
    assert.ok(overview.eventBus.stats.publishedCount >= 1)
  })

  test('buildSystemEvalOverview exposes hotPathCutover real counts and degrades to null on missing tables', async () => {
    resetRuntimeEventBusForTests({ now: () => 1_765_000_003_000 })
    emitRuntimeProcessTransition({
      processId: ProcessId('proc-cutover-1'),
      fromState: 'RUNNING',
      toState: 'FAILED',
      leaseEpoch: LeaseEpoch('1'),
      reason: 'timeout',
    })
    emitRuntimeToolCompleted({
      traceId: 'tr-1',
      toolName: 'Read',
      ok: true,
      durationMs: 12,
    })
    emitRuntimeMemorySuperseded({
      namespace: 'main',
      entityKey: 'pref:tz',
      oldFactId: 'f1',
      newFactId: 'f2',
    })
    emitRuntimeWorldUpdated({
      namespace: 'main',
      projectId: 'ocp07-sleep-time',
      key: 'candidate:pref:tz',
      version: 2,
      updatedBy: 'ocp07-sleep-time-consolidator',
    })

    const liveOverview = await buildSystemEvalOverview(
      {
        async query(sql: string) {
          if (sql.includes('ocp_agent_processes')) return { rows: [{ n: '14' }] }
          if (sql.includes('ocp_step_journal')) return { rows: [{ n: '87' }] }
          return { rows: [{ n: 0, errors: 0, unknown_errors: 0, linked: 0, positive: 0 }] }
        },
      },
      { repoRoot, commitSha: '6956719a0', windowDays: 7 },
    )
    assert.equal(liveOverview.hotPathCutover.ocpAgentProcessesCount, 14)
    assert.equal(liveOverview.hotPathCutover.ocpStepJournalCount, 87)
    assert.equal(liveOverview.hotPathCutover.eventBus.publishedCount, 4)
    assert.equal(getRuntimeEventBusSnapshot().recentActionTriggers[0]?.trigger, 'process.failed')

    const missingTablesOverview = await buildSystemEvalOverview(
      {
        async query(sql: string) {
          if (sql.includes('ocp_agent_processes') || sql.includes('ocp_step_journal')) {
            throw new Error('relation does not exist')
          }
          return { rows: [{ n: 0, errors: 0, unknown_errors: 0, linked: 0, positive: 0 }] }
        },
      },
      { repoRoot, commitSha: '6956719a0', windowDays: 7 },
    )
    assert.equal(missingTablesOverview.hotPathCutover.ocpAgentProcessesCount, null)
    assert.equal(missingTablesOverview.hotPathCutover.ocpStepJournalCount, null)
    assert.equal(missingTablesOverview.hotPathCutover.eventBus.publishedCount, 4)
    assert.equal(
      missingTablesOverview.dataHealth.notes.some((n) => n.includes('ocp_')),
      false,
    )
  })
})
