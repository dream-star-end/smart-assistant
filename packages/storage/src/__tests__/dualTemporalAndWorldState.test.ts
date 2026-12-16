import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createDefaultKernelLimitRegistry, type LimitHitEvent } from '@openclaude/kernel'
import { LeaseEpoch } from '@openclaude/protocol/ocp'
import Database from 'better-sqlite3'
import {
  WORLD_STATE_PAYLOAD_LIMIT_ID,
  createDualTemporalMemoryStore,
  createWorldStateBlackboard,
} from '../index.js'

function fixture(t: TestContext) {
  const db = new Database(':memory:')
  t.after(() => { db.close() })
  const hits: LimitHitEvent[] = []
  const limits = createDefaultKernelLimitRegistry({ onLimitHit: event => { hits.push(event) } })
  const memory = createDualTemporalMemoryStore(db, limits)
  const board = createWorldStateBlackboard(db, limits)
  return { db, limits, hits, memory, board }
}

const scope = { namespace: 'A', entityKey: 'person', predicate: 'city' }
const original = { ...scope, validFrom: 10, recordedAt: 12, value: 'Taipei' }

test('assertFact closes all active alternatives atomically, not other predicates or entities', t => {
  const { db, memory } = fixture(t)
  const first = memory.assertFact({ ...original, confidence: 0.8, sourceRef: 'note:1' })
  const other = memory.assertFact({ ...original, value: 'Tokyo', supersedeExisting: false })
  const lang = memory.assertFact({ ...original, predicate: 'language', value: 'zh' })
  const peer = memory.assertFact({ ...original, entityKey: 'peer' })
  assert.equal(memory.queryAsOf({ ...scope, validAt: 15 }).length, 2)

  const next = memory.assertFact({ ...scope, valueJson: '"Paris"', validFrom: 20, recordedAt: 22 })
  const reopened = createDualTemporalMemoryStore(db)
  assert.deepEqual(reopened.getHistory('A', 'person', 'city'), [
    { ...first, validTo: 20, supersededBy: next.factId },
    { ...other, validTo: 20, supersededBy: next.factId },
    next,
  ])
  assert.equal(first.valueJson, '"Taipei"')
  assert.deepEqual(reopened.queryAsOf({ ...scope, validAt: 30 }), [next])
  assert.deepEqual(reopened.queryAsOf({ namespace: 'A', predicate: 'language', validAt: 30 }), [lang])
  assert.deepEqual(reopened.queryAsOf({ namespace: 'A', entityKey: 'peer', validAt: 30 }), [peer])
})

test('failed insert rolls back the closing UPDATE, preserving the entire active fact', t => {
  const { memory } = fixture(t)
  const first = memory.assertFact(original)
  assert.throws(
    () => memory.assertFact({ ...scope, valueJson: '{', validFrom: 20 }),
    { code: 'SQLITE_CONSTRAINT_CHECK' },
  )
  assert.deepEqual(memory.getHistory('A', 'person'), [first])
  assert.deepEqual(memory.queryAsOf({ ...scope, validAt: 25 }), [first])
})

test('as-of uses half-open validity and an independent inclusive recording cutoff', t => {
  const { memory } = fixture(t)
  const first = memory.assertFact(original)
  const next = memory.assertFact({ ...original, value: 'Paris', validFrom: 20, recordedAt: 25 })
  const ids = (validAt: number, recordedAt?: number) =>
    memory.queryAsOf({ ...scope, validAt, recordedAt }).map(f => f.factId)
  assert.deepEqual(ids(9, 30), [])
  assert.deepEqual(ids(10), [])
  assert.deepEqual(ids(10, 11), [])
  assert.deepEqual(ids(10, 12), [first.factId])
  assert.deepEqual(ids(19, 30), [first.factId])
  assert.deepEqual(ids(20, 24), [])
  assert.deepEqual(ids(20, 25), [next.factId])
  assert.deepEqual(ids(30), [next.factId])
})

test('OCP time coordinates reject unsafe integers rather than silently rounding them', t => {
  const { memory } = fixture(t)
  const unsafe = Number.MAX_SAFE_INTEGER + 1
  assert.throws(() => memory.assertFact({ ...original, recordedAt: unsafe }), RangeError)
  assert.throws(() => memory.queryAsOf({ ...scope, validAt: unsafe }), RangeError)
  assert.deepEqual(memory.getHistory('A', 'person'), [])
})

test('cancelling an assertion before it takes effect leaves an empty validity interval', t => {
  const { memory } = fixture(t)
  const planned = memory.assertFact({ ...original, validFrom: 50 })
  assert.equal(memory.retractFact('A', planned.factId, 25), true)
  assert.deepEqual(memory.getHistory('A', 'person'), [{ ...planned, validTo: 50, retractedAt: 25 }])
  assert.deepEqual(memory.queryAsOf({ ...scope, validAt: 50, includeRetracted: true }), [])
})

test('retraction preserves history, cannot extend a closed interval, and is idempotent', t => {
  const { memory } = fixture(t)
  const first = memory.assertFact(original)
  const next = memory.assertFact({ ...original, validFrom: 20, recordedAt: 20 })
  assert.equal(memory.retractFact('A', next.factId, 30), true)
  assert.equal(memory.retractFact('A', next.factId, 31), false)
  assert.equal(memory.retractFact('A', first.factId, 35), true)
  const audit = { ...scope, includeRetracted: true }
  assert.deepEqual(memory.queryAsOf({ ...scope, validAt: 29 }), [])
  assert.deepEqual(memory.queryAsOf({ ...audit, validAt: 30 }), [])
  const closed = { ...next, validTo: 30, retractedAt: 30 }
  assert.deepEqual(memory.queryAsOf({ ...audit, validAt: 29 }), [closed])
  assert.deepEqual(memory.getHistory('A', 'person'), [
    { ...first, supersededBy: next.factId, validTo: 20, retractedAt: 35 },
    closed,
  ])
})

test('a different namespace cannot read, supersede or retract the same entity', t => {
  const { memory } = fixture(t)
  const privateFact = memory.assertFact({ ...original, namespace: 'B' })
  assert.deepEqual(memory.queryAsOf({ namespace: 'A', validAt: 30 }), [])
  assert.deepEqual(memory.getHistory('A', 'person'), [])
  memory.assertFact({ ...original, validFrom: 20, recordedAt: 20 })
  assert.equal(memory.retractFact('A', privateFact.factId, 25), false)
  assert.deepEqual(memory.queryAsOf({ namespace: 'B', validAt: 30 }), [privateFact])
  assert.deepEqual(memory.getHistory('B', 'person'), [privateFact])
})

const project = { namespace: 'A', projectId: 'p' }
const target = { ...project, key: 'task/status' }
const initial = { ...target, expectedVersion: 0, value: { phase: 'open' }, updatedBy: 'alice' }
const conflict = (currentVersion: number) => ({ ok: false, reason: 'version_conflict', currentVersion })

test('CAS create/update and stale writers observe the winning version across reopened stores', t => {
  const { db, board, limits } = fixture(t)
  const peer = createWorldStateBlackboard(db, limits)
  assert.equal(peer.get('A', 'p', target.key), null)
  assert.deepEqual(board.compareAndSet({ ...initial, expectedVersion: 1 }), conflict(0))
  const created = board.compareAndSet(initial)
  assert.ok(created.ok)
  assert.equal(created.entry.version, 1)
  assert.equal(created.entry.leaseEpoch, null)
  assert.deepEqual(peer.get('A', 'p', target.key), created.entry)
  assert.deepEqual(peer.compareAndSet(initial), conflict(1))

  const leaseEpoch = LeaseEpoch('9223372036854775807')
  const value = { phase: 'done', checks: [true, null] }
  const update = peer.compareAndSet({ ...target, expectedVersion: 1, updatedBy: 'bob', leaseEpoch, value })
  assert.ok(update.ok)
  assert.deepEqual(update.entry, {
    key: target.key, value, version: 2, updatedAt: update.entry.updatedAt, updatedBy: 'bob', leaseEpoch,
  })
  assert.ok(update.entry.updatedAt >= created.entry.updatedAt)
  assert.deepEqual(board.compareAndSet({ ...initial, expectedVersion: 1 }), conflict(2))
  assert.deepEqual(board.deleteIfVersion({ ...target, expectedVersion: 1 }), conflict(2))
  assert.deepEqual(board.get('A', 'p', target.key), update.entry)
  assert.deepEqual(board.deleteIfVersion({ ...target, expectedVersion: 2 }), { ok: true })
  assert.equal(peer.get('A', 'p', target.key), null)
  assert.deepEqual(peer.deleteIfVersion({ ...target, expectedVersion: 2 }), conflict(0))
})

test('world state tombstone prevents ABA overwrite across delete and recreate', t => {
  const { db, board, limits } = fixture(t)
  const peer = createWorldStateBlackboard(db, limits)
  const v1 = board.compareAndSet(initial)
  assert.ok(v1.ok)
  assert.equal(v1.entry.version, 1)
  // Peer deletes v1 (tombstone bumps version to 2) and recreates key (revives at version 3).
  assert.deepEqual(peer.deleteIfVersion({ ...target, expectedVersion: 1 }), { ok: true })
  assert.equal(board.get('A', 'p', target.key), null)
  const recreated = peer.compareAndSet({ ...initial, value: { phase: 'recreated' }, updatedBy: 'peer' })
  assert.ok(recreated.ok)
  assert.equal(recreated.entry.version, 3)
  // Stale writer holding expectedVersion=1 must be rejected rather than silently overwriting.
  assert.deepEqual(
    board.compareAndSet({ ...initial, expectedVersion: 1, value: { phase: 'stale' } }),
    conflict(3),
  )
  assert.deepEqual(board.get('A', 'p', target.key)?.value, { phase: 'recreated' })
})

test('serialized UTF-8 byte limit includes JSON quotes and rejects overflow without mutating', async t => {
  const { board, limits, hits } = fixture(t)
  const cap = limits.resolve(WORLD_STATE_PAYLOAD_LIMIT_ID)
  const value = 'x'.repeat(cap - Buffer.byteLength('""'))
  const created = board.compareAndSet({ ...initial, value })
  assert.ok(created.ok)
  const overflow = `${value.slice(1)}界`
  const rejected = { ok: false, reason: 'payload_too_large' }
  assert.deepEqual(board.compareAndSet({ ...initial, expectedVersion: 1, value: overflow }), rejected)
  assert.deepEqual(board.compareAndSet({ ...initial, key: 'new', value: overflow }), rejected)
  assert.deepEqual(board.get('A', 'p', target.key), created.entry)
  assert.equal(board.get('A', 'p', 'new'), null)
  await Promise.resolve()
  assert.deepEqual(hits.map(h => [h.limitId, h.actual]), [
    [WORLD_STATE_PAYLOAD_LIMIT_ID, cap + 2],
    [WORLD_STATE_PAYLOAD_LIMIT_ID, cap + 2],
  ])
})

test('list treats prefixes literally; snapshots and mutations respect both scope dimensions', t => {
  const { board } = fixture(t)
  for (const key of ['a%_2', 'a%_1', 'abc', 'A%_3']) {
    assert.ok(board.compareAndSet({ ...initial, key, value: key }).ok)
  }
  assert.ok(board.compareAndSet({ ...initial, key: 'abc', projectId: 'q' }).ok)
  assert.ok(board.compareAndSet({ ...initial, key: 'abc', namespace: 'B' }).ok)
  assert.deepEqual(board.list('A', 'p', 'a%_').map(e => e.key), ['a%_1', 'a%_2'])
  assert.deepEqual(board.list('A', 'p', 'a%_', 1).map(e => e.key), ['a%_1'])
  const before = board.snapshot('A', 'p')
  assert.deepEqual(before, { 'a%_2': 'a%_2', 'a%_1': 'a%_1', abc: 'abc', 'A%_3': 'A%_3' })
  assert.ok(board.deleteIfVersion({ ...target, key: 'abc', expectedVersion: 1 }).ok)
  assert.equal(before.abc, 'abc')
  assert.equal(board.get('A', 'p', 'abc'), null)
  assert.deepEqual(board.snapshot('A', 'q'), { abc: initial.value })
  assert.deepEqual(board.snapshot('B', 'p'), { abc: initial.value })
})

test('registry bounds every multi-row read, including history and snapshot', t => {
  const { memory, board, limits } = fixture(t)
  const cap = limits.resolve('kernel.output.list_page_max_items')
  for (let i = 0; i <= cap; i++) {
    memory.assertFact({ ...original, value: i, supersedeExisting: false })
    assert.ok(board.compareAndSet({ ...initial, key: String(i) }).ok)
  }
  assert.equal(memory.queryAsOf({ ...scope, validAt: 15, limit: cap + 1 }).length, cap)
  assert.equal(memory.getHistory('A', 'person', 'city', cap + 1).length, cap)
  assert.equal(memory.getHistory('A', 'person', 'city', 1).length, 1)
  assert.equal(board.list('A', 'p', '', cap + 1).length, cap)
  assert.equal(Object.keys(board.snapshot('A', 'p')).length, cap)
  assert.throws(() => board.list('A', 'p', '', -1), RangeError)
  assert.throws(() => memory.queryAsOf({ ...scope, validAt: 15, limit: -1 }), RangeError)
})
