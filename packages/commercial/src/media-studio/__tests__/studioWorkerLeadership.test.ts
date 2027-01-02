import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, it } from 'node:test'
import type { Pool, PoolClient } from 'pg'

import type { CommercialConfig } from '../../config.js'
import { createLeaderBundle } from '../../deploy/leaderBundle.js'
import { createLogger } from '../../logging/logger.js'
import type { StudioHttpDeps } from '../http.js'
import { startStudioOrchestrator } from '../orchestrator/assemble.js'
import { StudioWorker, studioTaskWatchdog } from '../orchestrator/worker.js'
import type { ProviderRegistry } from '../providers/registry.js'

function makeFakeClaimPool() {
  let claimCalls = 0
  const query = async (sql: string) => {
    if (sql.includes('UPDATE studio_tasks t') && sql.includes("SET status='leased'")) {
      claimCalls++
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('MAX(id)')) {
      return { rows: [{ id: '0' }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }
  const client = {
    query,
    release() {},
  } as unknown as PoolClient
  const pool = {
    query,
    async connect() {
      return client
    },
  } as unknown as Pool
  return {
    pool,
    getClaimCalls: () => claimCalls,
  }
}

describe('StudioWorker & leaderBundle blue-green cutover (OCV5-1711)', () => {
  it('extends only selected Muse and compose tasks within one absolute claim deadline', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    const minute = 60_000
    for (const [affinity, hubMs, minutes] of [
      [null, 60 * minute, 10],
      ['flow', 60 * minute, 10],
      ['compose', 60 * minute, 35],
      ['muse', 41 * minute + 20_000, 45],
      ['muse', 90 * minute, 45],
      ['muse', 15 * minute, 20],
    ] as const) {
      const ac = new AbortController()
      const timer = studioTaskWatchdog(ac, hubMs)
      t.mock.timers.tick(minute)
      timer.onProviderStart(affinity)
      t.mock.timers.tick((minutes - 1) * minute - 1)
      assert.equal(ac.signal.aborted, false)
      t.mock.timers.tick(1)
      assert.match(ac.signal.reason.message, /timed out/)
      timer.dispose()
    }
    const lost = new AbortController()
    const deadline = studioTaskWatchdog(lost)
    deadline.onProviderStart('muse')
    lost.abort(new Error('lost lease'))
    deadline.dispose()
    t.mock.timers.tick(46 * minute)
    assert.equal(lost.signal.reason.message, 'lost lease')
  })

  it('StudioWorker start/stop is idempotent, stops claiming after stop(), and safely restarts', async () => {
    const { pool, getClaimCalls } = makeFakeClaimPool()
    const log = createLogger({ level: 'error' })
    const worker = new StudioWorker({
      pool,
      blobs: {} as never,
      providers: {} as ProviderRegistry,
      systemVoices: async () => [],
      museOnline: () => false,
      log,
      slot: 'B',
      pollMs: 15,
      idleMs: 15,
    })

    assert.equal(worker.isRunning(), false)
    await delay(40)
    assert.equal(getClaimCalls(), 0, 'must not claim before start()')

    // Idempotent double start() should not launch duplicate claim loops.
    worker.start()
    worker.start()
    assert.equal(worker.isRunning(), true)
    await delay(55)
    const afterFirstRun = getClaimCalls()
    assert.ok(afterFirstRun >= 2, `expected active claiming while started, got ${afterFirstRun}`)

    // Stop (simulating drain/standby): claiming halts and stays at rest.
    await worker.stop(200)
    assert.equal(worker.isRunning(), false)
    const stoppedBaseline = getClaimCalls()
    await delay(65)
    assert.equal(getClaimCalls(), stoppedBaseline, 'must not claim any new tasks after stop()')

    // Second stop() is also a safe no-op.
    await worker.stop(200)
    assert.equal(worker.isRunning(), false)

    // Restarting (simulating leadership re-acquire) resumes claiming cleanly.
    worker.start()
    assert.equal(worker.isRunning(), true)
    await delay(55)
    assert.ok(
      getClaimCalls() > stoppedBaseline,
      `expected claiming to resume after second start(), stayed at ${getClaimCalls()}`,
    )

    await worker.stop(200)
    assert.equal(worker.isRunning(), false)
  })

  it('startStudioOrchestrator mounts HTTP deps immediately but gates worker claiming on leaderBundle', async () => {
    const { pool, getClaimCalls } = makeFakeClaimPool()
    const bundle = createLeaderBundle()
    const studio = {
      providers: {
        candidates: () => [],
      } as unknown as ProviderRegistry,
      blobs: {} as never,
    } as unknown as StudioHttpDeps

    const handle = startStudioOrchestrator({
      cfg: {} as CommercialConfig,
      pool,
      studio,
      leaderBundle: bundle,
    })
    assert.ok(handle)

    // HTTP dependencies must be wired immediately even while standby so browser/API routes never 503.
    assert.ok(studio.orchestrator, 'studio.orchestrator must be mounted on standby')
    assert.ok(studio.workflowStore, 'studio.workflowStore must be mounted on standby')
    assert.equal(studio.pool, pool)

    // 1. Standby (before leaderBundle.start()): worker does NOT claim tasks.
    assert.deepEqual(bundle.runningNames(), [])
    await delay(45)
    assert.equal(getClaimCalls(), 0, 'standby slot must never claim studio tasks')

    // 2. Acquire leadership: leaderBundle.start() activates studioOrchestrator worker.
    await bundle.start()
    assert.deepEqual(bundle.runningNames(), ['studioOrchestrator'])
    await delay(35)
    const activeClaims = getClaimCalls()
    assert.ok(activeClaims >= 1, 'leader slot must start claiming studio tasks')

    // 3. Blue-green fence / step-down: leaderBundle.stopAndDrain() stops claiming immediately.
    const drain = await bundle.stopAndDrain(1_000)
    assert.deepEqual(drain, { drained: true, stuck: [] })
    assert.deepEqual(bundle.runningNames(), [])
    const fencedClaims = getClaimCalls()
    await delay(50)
    assert.equal(getClaimCalls(), fencedClaims, 'fenced standby slot must stop claiming immediately')

    // 4. Re-acquire leadership: leaderBundle.start() restarts worker cleanly.
    await bundle.start()
    assert.deepEqual(bundle.runningNames(), ['studioOrchestrator'])
    await delay(35)
    assert.ok(getClaimCalls() > fencedClaims, 're-acquired leader slot must resume claiming')

    // 5. Process shutdown fallback (setStopStudioOrchestrator) remains idempotent alongside bundle drain.
    await handle.stop()
    const finalDrain = await bundle.stopAndDrain(1_000)
    assert.deepEqual(finalDrain, { drained: true, stuck: [] })
  })
})
