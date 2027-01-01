import assert from 'node:assert/strict'
import test from 'node:test'
import { prepare, score, template } from './studio-blind.mjs'

const tag = '0123456789abcdef'
function pairs() {
  const rows = template()
  for (const row of rows) {
    for (const side of ['old', 'new'])
      Object.assign(row[side], {
        source: tag,
        brief: tag,
        rights: tag,
        spec: tag,
        cap: 100,
        cost: 20,
        clip: side === 'old' ? tag : 'abcdef0123456789',
        durationSec: 30,
        adopted: false,
      })
  }
  return rows
}

function choose({ key, ballots }, winners) {
  for (const b of ballots)
    b.entries.forEach((q, i) => {
      const winner = winners(i, b.slot)
      const pos = key.order[`${b.slot}:${q.id}`]
      q.choice = winner === 'tie' ? 'tie' : winner === pos.first ? 'left' : 'right'
      q.atSec = 4
    })
}

test('T24: 4 per type; independent anonymized ballots; no premature majority', () => {
  const batch = prepare(pairs())
  const { key, ballots } = batch
  assert.equal(ballots[0].entries.length, 12)
  assert.equal(
    new Set(ballots.flatMap((b) => b.entries.flatMap((q) => [q.left, q.right]))).size,
    72,
  )
  assert.ok(!JSON.stringify(ballots).includes(tag))
  choose(batch, () => 'new')
  const partial = score(key, ballots.slice(1))
  assert.equal(partial.pilotSignal, 'incomplete')
  assert.equal(partial.totals.pending, 12)
  assert.equal(partial.totals.new, 0)
  const report = score(key, ballots)
  assert.equal(report.totals.new, 12)
  assert.equal(report.byGenre.documentary.new, 4)
  assert.equal(report.accounting.new.costPerAdoption, null)
  assert.equal(report.pilotSignal, 'explore')
  assert.throws(() => score(key, [ballots[0], ballots[0]]), /重复/)
  ballots[0].entries[0].atSec = 31
  assert.throws(() => score(key, ballots), /秒数/)
})

test('T24: one vote each is a tie; 8 wins cannot hide a losing genre', () => {
  const batch = prepare(pairs())
  choose(batch, (i, slot) => (i < 8 ? 'new' : i === 8 ? ['old', 'tie', 'new'][slot - 1] : 'old'))
  const report = score(batch.key, batch.ballots)
  assert.deepEqual(report.totals, { old: 3, new: 8, tie: 1, pending: 0, deliveryFailure: 0 })
  assert.equal(report.pilotSignal, 'review')
  choose(batch, (i) => (i % 4 === 0 ? 'tie' : 'new'))
  assert.equal(score(batch.key, batch.ballots).pilotSignal, 'explore')
})

test('T24: missing films stay in costs and failures; mismatched source or budget rejected', () => {
  const rows = pairs()
  rows[0].new = { ...rows[0].new, clip: null, durationSec: null, failure: 'timeout', cost: 55 }
  rows[1].new.adopted = true
  const batch = prepare(rows)
  choose(batch, () => 'new')
  const report = score(batch.key, batch.ballots)
  assert.equal(report.comparable, 11)
  assert.equal(report.totals.deliveryFailure, 1)
  assert.equal(report.accounting.new.failures, 1)
  assert.equal(report.accounting.new.costPerAdoption, 275)
  assert.equal(report.pilotSignal, 'incomplete')
  rows[1].new.cap = 90
  assert.throws(() => prepare(rows), /cap/)
  rows[1].new.cap = 100
  rows[1].old.source = 'abcdef0123456789'
  assert.throws(() => prepare(rows), /source/)
})
