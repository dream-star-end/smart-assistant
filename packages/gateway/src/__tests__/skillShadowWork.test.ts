import assert from 'node:assert/strict'
import { setImmediate as nextTick } from 'node:timers/promises'
import { test } from 'node:test'
import type { SkillMetadata } from '@openclaude/storage'
import { prepareSkillShadowRankers, runSkillShadowRankers } from '../skillRetrievalShadow.js'
import { makeSkillShadowWork } from '../skillShadowWork.js'

function skill(name: string): SkillMetadata {
  return {
    name, description: '整理中文、English Excel 工作簿，列出参考论文',
    tags: ['Excel', 'workbooks', '论文'], related_skills: ['reference-data'],
    path: '/test/' + name, source: 'user', layer: 'shared', writable: true, agentIds: ['main'],
  }
}

const docs = [skill('summary-v2'), skill('office-sheet'), { ...skill('unrelated'), description: '', tags: [] }]

test('a sliced transient index keeps all four route scores, ties and cutoffs', async () => {
  const signal = new AbortController().signal
  for (const list of [docs, []]) {
    const score = await prepareSkillShadowRankers(list, signal)
    for (const query of ['列出论文', 'en Excel 报表工作簿', 'ＳＵＭＭＡＲＹ-Ｖ２', 'reference-data', '🪴', '']) {
      for (const limit of [1, 5]) {
        assert.deepEqual(await score(query, signal, limit), runSkillShadowRankers(list, query, limit))
      }
    }
  }
})

test('cancelled preparation and cancellation between routes cannot deliver rankings', async () => {
  const c = new AbortController()
  const score = await prepareSkillShadowRankers(docs, c.signal)
  const running = score('Excel', c.signal)
  c.abort()
  await assert.rejects(running, { name: 'AbortError' })
  await assert.rejects(prepareSkillShadowRankers(docs, c.signal), { name: 'AbortError' })
})

test('preparation wall time stays visible; a slow rank is still a timeout', async () => {
  let clock = 0
  let cost = 4
  const work = makeSkillShadowWork({
    now: () => clock,
    loadSkills: async () => { clock += 205; return docs },
    rank: (items, query) => { clock += cost; return runSkillShadowRankers(items, query) },
    rankMs: 50,
  })
  const result = await work.observe('main', 'Excel', clock)
  assert.equal(result.status, 'ok')
  assert.equal(result.loadMs, 205)
  assert.equal(result.rankMs, 4)
  assert.equal(result.verifyMs, 205)
  assert.equal(result.elapsedMs, 414)
  cost = 51
  const timeout = await work.observe('main', 'Excel', clock)
  assert.equal(timeout.status, 'timeout')
  assert.equal(timeout.stage, 'rank')
  assert.equal(timeout.catalogSize, docs.length)
  assert.equal(timeout.rankings, undefined)
})

test('same agent shares in-flight preparation only; every query gets independent verification', async () => {
  let loads = 0
  let rows = docs
  const work = makeSkillShadowWork({
    now: Date.now, rankMs: 5000,
    loadSkills: async () => { loads++; return rows },
  })
  const a = work.observe('main', 'office-sheet', Date.now())
  const b = work.observe('main', 'summary-v2', Date.now())
  const c = await work.observe('other', 'Excel', Date.now())
  assert.equal(c.stage, 'capacity')
  assert.equal(c.status, 'error')
  const results = await Promise.all([a, b])
  assert.equal(loads, 3)
  assert.deepEqual(results.map(r => r.rankings?.existing_keyword_fallback[0]?.name), ['office-sheet', 'summary-v2'])
  rows = [skill('fresh')]
  const next = await work.observe('main', 'fresh', Date.now())
  assert.equal(next.rankings?.existing_keyword_fallback[0]?.name, 'fresh')
  assert.equal(loads, 5)
})

test('edits, scope changes and removals while ranking invalidate old selections; no cross-agent reuse', async () => {
  const work = makeSkillShadowWork({
    now: Date.now, rankMs: 5000,
    loadSkills: async agent => [skill(agent)],
  })
  const results = await Promise.all(['first', 'second'].map(agent => work.observe(agent, agent, Date.now())))
  assert.deepEqual(results.map(r => r.rankings?.existing_keyword_fallback[0]?.name), ['first', 'second'])
  for (const next of [[], [{ ...skill('same'), description: 'edited' }], [{ ...skill('same'), agentIds: ['other'] }]]) {
    let catalog: SkillMetadata[] = [skill('same')]
    const race = makeSkillShadowWork({
      now: Date.now, rankMs: 5000,
      loadSkills: async () => catalog,
      rank: (items, q) => { catalog = next; return runSkillShadowRankers(items, q) },
    })
    const result = await race.observe('main', 'same', Date.now())
    assert.equal(result.status, 'error')
    assert.equal(result.stage, 'changed')
    assert.equal(result.rankings, undefined)
  }
})

test('stopping mid-read prevents any late work', async () => {
  let finish!: (items: SkillMetadata[]) => void
  const pending = new Promise<SkillMetadata[]>(resolve => { finish = resolve })
  let ranks = 0
  const work = makeSkillShadowWork({
    now: Date.now, rankMs: 50, loadSkills: () => pending,
    rank: (items, q) => { ranks++; return runSkillShadowRankers(items, q) },
  })
  const result = work.observe('main', 'private message', Date.now())
  await nextTick()
  work.stop()
  assert.equal((await result).stage, 'stop')
  finish(docs)
  await nextTick()
  assert.equal(ranks, 0)
})
