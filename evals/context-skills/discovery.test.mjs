import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { compareDiscovery } from './discovery.mjs'

const home = await mkdtemp(join(tmpdir(), 'oc-discovery-unit-'))
after(() => rm(home, { recursive: true, force: true }))
Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
globalThis.fetch = async () => { throw Error('unexpected network access') }

const catalog = [
  { name: 'copper-fox', description: '安排湖泊调查', tags: ['月球档案'] },
  { name: 'paint-can', description: '彩色版画', tags: ['版画'] },
]
const cases = [
  { group: 'attached', prompt: '月球档案', want: ['copper-fox'] },
  { group: 'negative', prompt: 'Translate "paint-can" to French.', want: [] },
  // The baseline now ignores quoted edit subjects. Keep a separate unquoted negative
  // so both a shared abstention and a candidate-only gain are exercised.
  { group: 'negative', prompt: 'Translate paint-can to French.', want: [] },
  { group: 'challenge', prompt: '用 paint-can 制作海报', want: ['paint-can', 'copper-fox'] },
]

test('fresh actual hints, candidate-only gains and no-suggestion controls are counted separately', async () => {
  const report = await compareDiscovery({ catalog, cases })
  assert.equal(report.size, 2)
  assert.equal(report.rows.length, 4)
  assert.equal(report.timings.candidateRank.restCount, 11)
  assert.equal(report.byGroup.attached.gainFirst, 1)
  assert.deepEqual(report.rows[1].baseline, [true, true, true])
  assert.deepEqual(report.rows[2].baseline, [false, false, false])
  assert.equal(report.byGroup.negative.candidate, 2)
  assert.equal(report.byGroup.negative.gainFirst, 1)
  assert.equal(report.byGroup.negative.objective, 'empty')
  assert.equal(report.byGroup.challenge.candidate, 1)
  assert.deepEqual(report.byGroup.challenge.baselineByRun, [1, 1, 1])
  assert.doesNotMatch(JSON.stringify(report), /paint-can|copper-fox|档案|调查|French|制作海报/)
})

test('lost original-only match remains visible; extra ranker hits cannot offset it', async () => {
  const report = await compareDiscovery({
    catalog, cases: [
      cases[0],
      // A transformer may be a legitimate workflow. A heuristic suppression is
      // a loss even if the candidate makes a net gain on other examples.
      { group: 'attached', prompt: 'Translate with copper-fox.', want: ['copper-fox'] },
    ],
  })
  const group = report.byGroup.attached
  assert.equal(group.gainFirst, 1)
  assert.equal(group.lossFirst, 1)
  assert.equal(group.candidate, 1)
  assert.equal(group.total, 2)
})

test('missing labels, malformed controls and duplicated prompts do not silently shrink the denominator', async () => {
  for (const rows of [
    [], [cases[0], { ...cases[0], prompt: '  月球档案  ' }],
    [{ ...cases[0], want: ['not-visible'] }], [{ ...cases[0], want: [] }],
    [{ ...cases[0], group: 'negative' }], [{ ...cases[0], group: 'unknown' }],
  ]) {
    await assert.rejects(compareDiscovery({ catalog, cases: rows }))
  }
})
