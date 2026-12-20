import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../v5-commercial-release-timings.mjs', import.meta.url))
const time = seconds => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString().replace('.000Z', 'Z')
const job = seq => ({
  seq, id: 'rq-20260101T000000Z-' + String(seq).padStart(12, '0'), canonical_sha: 'a'.repeat(40),
  status: 'completed', result: 'deployed', created_at: time(0), activated_at: time(10),
  pinned_at: time(20), finished_at: time(1020 + seq * 10), reason: 'sensitive payload',
})
const invoke = (rows, ...args) => spawnSync(process.execPath, [cli, ...args], {
  input: JSON.stringify(rows), encoding: 'utf8',
})
function report(result) {
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /sensitive payload/)
  return JSON.parse(result.stdout)
}

test('selects consecutive deployments by sequence, not terminal outcomes, and reports the tail', () => {
  const history = [
    { seq: 24, status: 'active' }, { seq: 23, status: 'queued' }, job(1),
    ...Array.from({ length: 10 }, (_, i) => job(2 * (i + 1))),
    { seq: 3, status: 'abandoned', result: 'deployed' }, { seq: 9, status: 'cancelled' },
    { seq: 11, status: 'completed', result: 'not-deployed' }, { seq: 22, status: 'failed' },
  ]
  const r = report(invoke(history))
  assert.deepEqual(r.window.counts, { deployed: 10, notDeployed: 1, cancelled: 1, abandoned: 1, pending: 2, other: 1 })
  assert.deepEqual(r.queue.pinToFinish, { count: 10, p50: 1110, p90: 1180, max: 1200 })
  assert.equal(r.queue.enqueueToFinish.p50, 1130)
  assert.equal(r.queue.queueWait.p50, 10)
  assert.equal(r.queue.activeToPin.p50, 10)
  assert.deepEqual(r.longest.map(s => s.seq), [20, 18, 16])
  assert.equal(r.goal.met, null)
  assert.equal(r.measured, null)
  assert.equal(report(invoke([], '--limit', '1')).queue, null)
})

test('does not hide bad deployments or expose bad input in errors', () => {
  for (const patch of [
    { pinned_at: time(5) }, { created_at: '2026-02-30T00:00:00Z' }, { activated_at: null },
    { pinned_at: 'sensitive payload' }, { finished_at: '2026-01-01T00:19:59' }, { seq: 1 },
  ]) {
    const r = invoke([job(1), { ...job(2), ...patch }], '--limit', '1')
    assert.notEqual(r.status, 0)
    assert.equal(r.stdout, '')
    assert.doesNotMatch(r.stderr, /sensitive payload/)
  }
  const bad = spawnSync(process.execPath, [cli], { input: 'sensitive payload', encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.doesNotMatch(bad.stderr, /sensitive payload/)
  assert.equal(invoke([], '--limit', '0').status, 1)
})

test('binds trusted stages to exact queue identities, distinguishes acceptance from completion', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ocv5-release-times-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'queue.json')
  const phases = join(dir, 'stages.json')
  const jobs = Array.from({ length: 11 }, (_, i) => job(i + 1))
  writeFileSync(file, JSON.stringify(jobs))
  const records = jobs.map(({ seq, id, canonical_sha }) => ({
    seq, id, canonical_sha, kind: seq === 1 ? 'bridge' : 'ordinary', prepare_started_at: time(-60),
    prepared_at: time(15), cutover_started_at: time(300), cutover_finished_at: time(315), verified_at: time(920),
  }))
  function run(entries) {
    writeFileSync(phases, JSON.stringify(entries), { mode: 0o600 })
    return invoke([], '--file', file, '--stages', phases, '--limit', '11')
  }
  const r = report(run(records))
  assert.equal(r.goal.met, true)
  assert.equal(r.goal.ordinarySamples, 10)
  assert.equal(r.measured.preparation.p50, 75)
  assert.equal(r.measured.cutover.p50, 15)
  assert.equal(r.measured.verification.p50, 605)
  assert.equal(r.measured.endToEnd.p50, r.queue.enqueueToFinish.p50 + 60)
  assert.equal(report(run(records.slice(1))).goal.met, null)
  assert.equal(report(run(records.map(s => ({ ...s, verified_at: time(921) })))).goal.met, false)
  for (const patch of [{ id: 'other' }, { canonical_sha: 'b'.repeat(40) }, { kind: 'unknown' },
    { verified_at: time(1040) }, { cutover_finished_at: time(50) }, { prepared_at: null }]) {
    assert.equal(run([{ ...records[0], ...patch }]).status, 1)
  }
  assert.equal(run([records[0], records[0]]).status, 1)
  chmodSync(phases, 0o666)
  assert.equal(run(records).status, 1)
})
