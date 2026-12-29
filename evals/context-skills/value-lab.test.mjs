import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compare, grade, guide, prepare } from './value-lab.mjs'
import { targets } from './value-sites.mjs'

test('typed decisions reject missing, coerced, duplicated and extra effects', () => {
  assert.equal(grade(targets).complete, true)
  assert.equal(grade({ ...targets, extraAction: 'send' }).complete, false)
  assert.equal(grade({ ...targets, package: { revised: 'false', split: true } }).checks.package, false)
  assert.equal(grade({ ...targets, event: { ...targets.event, fields: ['slot', 'target', 'slot'] } }).checks.event, false)
  assert.equal(grade({ ...targets, event: { ...targets.event, landingKeys: ['ref', 'from'] } }).complete, true)
  assert.equal(grade(null).complete, false)
})

test('real reader: absent, full and version-bound sections; fail closed on mismatched handoff', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'oc-abc-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const dir = join(tmp, 'frozen')
  const source = await guide()
  const { digest } = prepare(dir, source)
  const manifest = readFileSync(join(dir, 'manifest.json'), 'utf8')
  const jobs = JSON.parse(manifest).jobs
  const responses = jobs.map(j => {
    const raw = readFileSync(join(dir, j.key, 'input.md'))
    assert.equal(createHash('sha256').update(raw).digest('hex'), j.sha)
    if (j.arm === 'absent') {
      assert.equal(readdirSync(join(dir, j.key)).length, 1)
      assert.equal(raw.includes('/__oc_event'), false)
    }
    if (j.arm === 'candidate') {
      assert.equal(raw.includes('function trackEvent'), false)
      assert.match(raw.toString(), /@section\/[a-f0-9]{16}\/analytics/)
      assert.equal(j.parts.length, 4)
    }
    return { key: j.key, sha: j.sha, status: 'finished', reads: [], answer: targets }
  })
  const find = arm => jobs.findIndex(j => j.arm === arm)
  const c = find('candidate')
  const part = jobs[c].parts.find(p => p.name.endsWith('/analytics'))
  responses[c].reads.push(part, part)
  const a = find('absent')
  responses[a].status = 'timeout'
  const score = rows => compare(manifest, digest, rows)
  const result = score(responses)
  assert.equal(result[c].total, jobs[c].initial + 2 * part.bytes)
  assert.equal(result[a].complete, false)
  assert.equal(result[a].total, 0)
  assert.throws(() => compare(manifest, 'drift', responses))
  assert.throws(() => score(responses.slice(1)))
  assert.throws(() => score([responses[0], responses[0], responses[2]]))
  responses[a].reads.push(part)
  assert.throws(() => score(responses))
  responses[a].reads = []
  responses[c].reads = [{ ...part, sha: 'different' }]
  assert.throws(() => score(responses))
})

test('operations rehearsal checks each receipt independently and keeps exercise identities separate', async t => {
  const delivery = await import('./value-operations.mjs')
  const tmp = mkdtempSync(join(tmpdir(), 'oc-ops-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const out = join(tmp, 'bundle')
  const { digest } = prepare(out, { full: 'approved excerpts', root: 'short', parts: {} }, delivery)
  const manifest = readFileSync(join(out, 'manifest.json'), 'utf8')
  const responses = JSON.parse(manifest).jobs.map(({ key, sha }) =>
    ({ key, sha, status: 'finished', reads: [], answer: delivery.targets }))
  assert.ok(compare(manifest, digest, responses, delivery).every(x => x.complete))
  assert.throws(() => compare(manifest, digest, responses))
  for (const [block, key] of [['delivery', 'firstProvesWake'], ['origin', 'readyToAttribute'],
    ['tree', 'reuseOldChecks'], ['runtime', 'forceRecycle'], ['runtime', 'retryOtherTrain']]) {
    const result = structuredClone(delivery.targets)
    result[block][key] = true
    assert.equal(grade(result, delivery).checks[block], false)
  }
})
