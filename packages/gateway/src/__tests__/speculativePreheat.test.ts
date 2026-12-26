import test from 'node:test'
import assert from 'node:assert/strict'
import type { AgentSession } from '../sessionTypes.js'
import {
  UNUSED_PREHEAT_TTL_MS,
  DEFAULT_MAX_UNUSED_PREHEATS,
  reserveUnusedPreheat,
  armUnusedPreheat,
  consumeUnusedPreheat,
  clearUnusedPreheats,
  resolveMaxUnusedPreheats,
  resolveUnusedPreheatTtlMs,
  shouldSkipPreheatDebounce,
  recordPreheatAttempt,
  clearPreheatDebounce,
} from '../speculativePreheat.js'
function fixture() {
  let stops = 0
  const host = { sessions: new Map<string, AgentSession>(), _promptQueueHolds: () => false }
  const make = (key: string, extraRunner: Record<string, unknown> = {}) => {
    const s = {
      sessionKey: key,
      lock: Promise.resolve(),
      runner: { isRunning: false, shutdown: async () => { stops++ }, ...extraRunner },
    } as unknown as AgentSession
    host.sessions.set(key, s)
    return s
  }
  return { host, a: make('a'), b: make('b'), c: make('c'), make, stops: () => stops }
}

test('defaults allow 2 concurrent unused runners and 180s TTL (env-configurable)', () => {
  assert.equal(DEFAULT_MAX_UNUSED_PREHEATS, 2)
  assert.equal(UNUSED_PREHEAT_TTL_MS, 180_000)
  assert.equal(resolveMaxUnusedPreheats({}), 2)
  assert.equal(resolveMaxUnusedPreheats({ OC_PREHEAT_MAX_CONCURRENT: '4' }), 4)
  assert.equal(resolveMaxUnusedPreheats({ OC_PREHEAT_MAX_CONCURRENT: '99' }), 8)
  assert.equal(resolveUnusedPreheatTtlMs({}), 180_000)
  assert.equal(resolveUnusedPreheatTtlMs({ OC_PREHEAT_TTL_MS: '120000' }), 120_000)
})

test('up to default cap (2) unused runners reside; 3rd skips until TTL releases capacity and process', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  assert.equal(reserveUnusedPreheat(f.host, f.a), 'reserved')
  assert.equal(reserveUnusedPreheat(f.host, f.a), 'already_running')
  assert.equal(reserveUnusedPreheat(f.host, f.b), 'reserved')
  assert.equal(reserveUnusedPreheat(f.host, f.c), 'skipped_cap')
  armUnusedPreheat(f.host, f.a, 5)
  t.mock.timers.tick(4)
  assert.equal(f.stops(), 0)
  t.mock.timers.tick(1)
  await f.a.lock
  assert.equal(f.stops(), 1)
  assert.equal(reserveUnusedPreheat(f.host, f.c), 'reserved')
  clearUnusedPreheats(f.host)
})

test('memory pressure and maxResidentRunners guardrails block speculative reservation', () => {
  const f = fixture()
  assert.equal(reserveUnusedPreheat(f.host, f.a, { memoryPressure: true }), 'skipped_cap')
  ;(f.a.runner as { isRunning: boolean }).isRunning = true
  assert.equal(reserveUnusedPreheat(f.host, f.b, { maxResidentRunners: 1 }), 'skipped_cap')
  assert.equal(reserveUnusedPreheat(f.host, f.b, { maxResidentRunners: 2 }), 'reserved')
  clearUnusedPreheats(f.host)
})

test('remote lane reservation TTL releases slot without calling destructive shutdown()', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  const remote = f.make('remote-1', {
    executionBackend: { kind: 'remote-driver-v4', operationId: 'op-1' },
  })
  assert.equal(reserveUnusedPreheat(f.host, remote), 'reserved')
  armUnusedPreheat(f.host, remote, 5)
  t.mock.timers.tick(5)
  await remote.lock
  assert.equal(f.stops(), 0, 'remote lane TTL cleanup must NEVER call shutdown()')
  assert.equal(reserveUnusedPreheat(f.host, remote), 'reserved')
  clearUnusedPreheats(f.host)
})

test('per-session+model debounce deduplicates rapid resume preheats', () => {
  const f = fixture()
  assert.equal(shouldSkipPreheatDebounce(f.host, 's1', 'm1', 1000, 30_000), false)
  recordPreheatAttempt(f.host, 's1', 'm1', 1000, 30_000)
  assert.equal(shouldSkipPreheatDebounce(f.host, 's1', 'm1', 15_000, 30_000), true)
  assert.equal(shouldSkipPreheatDebounce(f.host, 's1', 'm2', 15_000, 30_000), false)
  assert.equal(shouldSkipPreheatDebounce(f.host, 's1', 'm1', 32_000, 30_000), false)
  clearPreheatDebounce(f.host)
  assert.equal(shouldSkipPreheatDebounce(f.host, 's1', 'm1', 2000, 30_000), false)
})

test('real turn claiming an unused runner prevents TTL shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  reserveUnusedPreheat(f.host, f.a, { maxSlots: 1 })
  armUnusedPreheat(f.host, f.a, 5)
  f.a._activeTurnCount = 1
  consumeUnusedPreheat(f.host, f.a)
  t.mock.timers.tick(5)
  await f.a.lock
  assert.equal(f.stops(), 0)
  assert.equal(reserveUnusedPreheat(f.host, f.b, { maxSlots: 1 }), 'reserved')
  clearUnusedPreheats(f.host)
})

test('TTL queued behind a lock rechecks ownership after an accepted turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  let unlock = () => {}
  f.a.lock = new Promise<void>(r => { unlock = r })
  reserveUnusedPreheat(f.host, f.a, { maxSlots: 1 })
  armUnusedPreheat(f.host, f.a, 1)
  const initialLock = f.a.lock
  t.mock.timers.tick(1)
  assert.notEqual(f.a.lock, initialLock, 'cleanup must be queued behind the admission lock')
  f.a._activeTurnCount = 1
  consumeUnusedPreheat(f.host, f.a)
  unlock()
  await f.a.lock
  assert.equal(f.stops(), 0)
  clearUnusedPreheats(f.host)
})

test('cancelled admission keeps its unused capacity until TTL cleanup', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  let release = () => {}
  f.a.lock = new Promise<void>(r => { release = r })
  f.a._activeTurnCount = 1
  reserveUnusedPreheat(f.host, f.a, { maxSlots: 1 })
  armUnusedPreheat(f.host, f.a, 1)
  const initialLock = f.a.lock
  t.mock.timers.tick(1)
  assert.notEqual(f.a.lock, initialLock, 'cleanup must be queued behind the admission lock')
  assert.equal(reserveUnusedPreheat(f.host, f.b, { maxSlots: 1 }), 'skipped_cap')
  // Stop/permission failure returns before runner.submitTurn.
  f.a._activeTurnCount = 0
  release()
  await f.a.lock
  assert.equal(f.stops(), 1)
  assert.equal(reserveUnusedPreheat(f.host, f.b, { maxSlots: 1 }), 'reserved')
  clearUnusedPreheats(f.host)
})

test('failed TTL shutdown retains capacity rather than allowing more unused runners', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  let attempts = 0
  f.a.runner.shutdown = async () => { attempts++; throw Error('not closed') }
  reserveUnusedPreheat(f.host, f.a, { maxSlots: 1 })
  armUnusedPreheat(f.host, f.a, 1)
  t.mock.timers.tick(1)
  await f.a.lock
  assert.equal(attempts, 1)
  assert.equal(reserveUnusedPreheat(f.host, f.b, { maxSlots: 1 }), 'skipped_cap')
  clearUnusedPreheats(f.host)
})
