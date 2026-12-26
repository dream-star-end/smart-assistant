import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, describe, test } from 'node:test'
import Database from 'better-sqlite3'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'oc-ocp07-bridge-'))
process.env.OPENCLAUDE_HOME = TEST_HOME

const {
  configureOcp07MemoryBridgeForTests,
  getOcp07MemoryBridgeStats,
  observeMemoryTurnForConsolidation,
  resetOcp07MemoryBridgeForTests,
  runOcp07IdleConsolidationCycle,
} = await import('../ocp07MemoryBridge.js')
const { startMemoryTurnObserver } = await import('../memoryTurnObserver.js')
const { AutoDreamService } = await import('../autoDream.js')
const { closeSessionsDb } = await import('@openclaude/storage')

const { GatewayRuntimeState } = await import('../gatewayRuntimeState.js')
GatewayRuntimeState.installFeaturePorts()

describe('OCP-07 gateway memory bridge & hot-path/idle cutover', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    configureOcp07MemoryBridgeForTests({ db })
  })

  after(async () => {
    resetOcp07MemoryBridgeForTests()
    await closeSessionsDb().catch(() => {})
    rmSync(TEST_HOME, { recursive: true, force: true })
  })

  test('memoryTurnObserver buffers turn.completed without mutating SQLite on hot path, then idle cycle persists candidate & dual-temporal fact', () => {
    resetOcp07MemoryBridgeForTests()
    const bus = new EventEmitter()
    startMemoryTurnObserver(bus as never)

    bus.emit('turn.completed', {
      type: 'turn.completed',
      agentId: 'main',
      sessionKey: 'agent:main:webchat:dm:s1',
      turnIndex: 1,
      toolCalls: 2,
      durationMs: 410,
      usage: {},
      timestamp: 1_765_000_010_000,
    })

    // Hot path invariant: zero SQLite initialization / zero writes during turn.completed
    const beforeIdle = getOcp07MemoryBridgeStats()
    assert.equal(beforeIdle.queuedCount, 1)
    assert.equal(beforeIdle.observedTotal, 1)
    assert.equal(beforeIdle.dbInitialized, false)
    assert.equal(beforeIdle.candidatesWritten, 0)
    assert.equal(beforeIdle.factsAsserted, 0)

    const result = runOcp07IdleConsolidationCycle({
      agentId: 'main',
      db,
      now: () => 1_765_000_020_000,
    })
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.scannedItems, 1)
    assert.equal(result.candidates.length, 1)
    assert.equal(result.candidates[0]?.status, 'candidate')
    assert.equal(result.blackboardWrites, 1)
    assert.equal(result.factsAsserted, 1)

    const wsRows = db
      .prepare('SELECT namespace, projectId, key, valueJson, version, updatedBy FROM ocp_world_state_entries')
      .all() as Array<{
      namespace: string
      projectId: string
      key: string
      valueJson: string
      version: number
      updatedBy: string
    }>
    assert.equal(wsRows.length, 1)
    assert.equal(wsRows[0]?.version, 1)
    assert.equal(wsRows[0]?.key, 'candidate:session:agent:main:webchat:dm:s1')
    assert.equal(JSON.parse(wsRows[0]!.valueJson).status, 'candidate')

    const factRows = db
      .prepare('SELECT factId, namespace, entityKey, predicate, validTo, supersededBy, valueJson FROM ocp_memory_facts')
      .all() as Array<{
      factId: string
      namespace: string
      entityKey: string
      predicate: string
      validTo: number | null
      supersededBy: string | null
      valueJson: string
    }>
    assert.equal(factRows.length, 1)
    assert.equal(factRows[0]?.validTo, null)
    assert.equal(factRows[0]?.supersededBy, null)
    assert.equal(JSON.parse(factRows[0]!.valueJson).status, 'candidate')
  })

  test('consecutive idle cycles increment World State CAS version and dual-temporally supersede prior fact', () => {
    observeMemoryTurnForConsolidation({
      agentId: 'main',
      sessionKey: 'sess-alpha',
      turnIndex: 1,
      entityKey: 'pref:timezone',
      summary: 'Asia/Taipei',
      occurredAt: 1_765_000_100_000,
    })
    observeMemoryTurnForConsolidation({
      agentId: 'main',
      sessionKey: 'sess-alpha',
      turnIndex: 2,
      entityKey: 'pref:timezone',
      summary: 'Asia/Taipei',
      occurredAt: 1_765_000_101_000,
    })

    const cycle1 = runOcp07IdleConsolidationCycle({
      agentId: 'main',
      now: () => 1_765_000_110_000,
    })
    assert.equal(cycle1.candidates[0]?.kind, 'dedup_merge')
    assert.equal(cycle1.candidates[0]?.status, 'candidate')

    observeMemoryTurnForConsolidation({
      agentId: 'main',
      sessionKey: 'sess-alpha',
      turnIndex: 3,
      entityKey: 'pref:timezone',
      summary: 'UTC',
      tags: ['stale'],
      occurredAt: 1_765_000_120_000,
    })

    const cycle2 = runOcp07IdleConsolidationCycle({
      agentId: 'main',
      now: () => 1_765_000_130_000,
    })
    assert.equal(cycle2.candidates[0]?.kind, 'stale_flag')
    assert.equal(cycle2.candidates[0]?.status, 'candidate')

    const ws = db
      .prepare('SELECT version, valueJson FROM ocp_world_state_entries WHERE key = ?')
      .get('candidate:pref:timezone') as { version: number; valueJson: string }
    assert.equal(ws.version, 2)
    assert.equal(JSON.parse(ws.valueJson).status, 'candidate')

    const facts = db
      .prepare(
        'SELECT factId, validFrom, validTo, supersededBy, valueJson FROM ocp_memory_facts WHERE entityKey = ? ORDER BY recordedAt ASC, rowid ASC',
      )
      .all('pref:timezone') as Array<{
      factId: string
      validFrom: number
      validTo: number | null
      supersededBy: string | null
      valueJson: string
    }>
    assert.equal(facts.length, 2)
    assert.equal(facts[0]?.validTo, 1_765_000_130_000)
    assert.equal(facts[0]?.supersededBy, facts[1]?.factId)
    assert.equal(facts[1]?.validTo, null)
    assert.equal(facts[1]?.supersededBy, null)
    assert.equal(JSON.parse(facts[1]!.valueJson).blackboardVersion, 2)
  })

  test('triple budget (maxItems / maxCandidates / maxDurationMs) bounds work and keeps unscanned observations queued', () => {
    for (let i = 1; i <= 5; i++) {
      observeMemoryTurnForConsolidation({
        agentId: 'main',
        sessionKey: `s-${i}`,
        turnIndex: i,
        entityKey: `entity-${i}`,
        summary: `fact-${i}`,
        occurredAt: 1_765_000_200_000 + i,
      })
    }

    const byItems = runOcp07IdleConsolidationCycle({
      agentId: 'main',
      budget: { maxItems: 2 },
      now: () => 1_765_000_210_000,
    })
    assert.equal(byItems.stopReason, 'budget_items')
    assert.equal(byItems.scannedItems, 2)
    assert.equal(getOcp07MemoryBridgeStats().queuedCount, 3)

    const byCandidates = runOcp07IdleConsolidationCycle({
      agentId: 'main',
      budget: { maxCandidates: 1 },
      now: () => 1_765_000_220_000,
    })
    assert.equal(byCandidates.stopReason, 'budget_candidates')
    assert.equal(byCandidates.candidates.length, 1)
    assert.equal(getOcp07MemoryBridgeStats().queuedCount, 2)

    let tick = 1_765_000_230_000
    const byTime = runOcp07IdleConsolidationCycle({
      agentId: 'main',
      budget: { maxDurationMs: 5 },
      now: () => {
        const current = tick
        tick += 5
        return current
      },
    })
    assert.equal(byTime.stopReason, 'budget_time')
    assert.equal(byTime.candidates.length, 0)
    assert.equal(getOcp07MemoryBridgeStats().queuedCount, 2)
  })

  test('AutoDream maybeRunL1Hygiene drives real OCP-07 idle consolidation fail-safely', async () => {
    observeMemoryTurnForConsolidation({
      agentId: 'main',
      sessionKey: 'sess-autodream-e2e',
      turnIndex: 4,
      entityKey: 'workflow:release',
      summary: 'dogfood uses ride mode',
      occurredAt: 1_765_000_300_000,
    })

    const scheduler = new AutoDreamService({
      runModel: async () => {
        throw new Error('should not invoke paid model')
      },
      runJanitor: async () => ({
        runId: 'janitor-test-1',
        batchId: null,
        agentId: 'main',
        mode: 'auto',
        dryRun: false,
        startedAt: '2026-12-17T00:00:00.000Z',
        finishedAt: '2026-12-17T00:00:01.000Z',
        expiredMemoriesArchived: 0,
        coldSkillsArchived: 0,
        skillHistoriesPruned: 0,
        archivalDecayed: 0,
        archivalCleaned: 0,
        bytesFreed: 0,
        archivedMemoryFiles: [],
        archivedSkillNames: [],
        prunedSkillHistoryFiles: [],
        errors: [],
      }),
      runRuntimeGc: async () => ({ errors: [] }),
      now: () => 1_765_000_310_000,
    })

    await scheduler.maybeRunL1Hygiene('main')

    assert.equal(getOcp07MemoryBridgeStats().queuedCount, 0)
    assert.equal(getOcp07MemoryBridgeStats().cyclesRun, 1)
    const ws = db
      .prepare('SELECT version, valueJson FROM ocp_world_state_entries WHERE key = ?')
      .get('candidate:workflow:release') as { version: number; valueJson: string } | undefined
    assert.ok(ws)
    assert.equal(ws.version, 1)
    assert.equal(JSON.parse(ws.valueJson).status, 'candidate')
  })
})
