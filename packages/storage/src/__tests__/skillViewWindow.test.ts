import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import {
  getLocalSkillUsageMap,
  getLocalSkillViewCounts30d,
  recordLocalSkillSearchHits,
  recordLocalSkillView,
} from '../skillUsageLocal.js'

const nowMs = Date.UTC(2026, 11, 29, 10, 30)
const hour = 3_600_000
const start = nowMs - 30 * 24 * hour

test('window counts use measured layers only, not lifetime heat, ambiguous reads or search hits', async t => {
  const db = new Database(':memory:')
  t.after(() => { db.close() })
  const opts = { db, nowMs }
  await recordLocalSkillView('report', 'user', opts)
  await recordLocalSkillSearchHits(['report', 'topic'], 'user', opts)
  assert.equal((await getLocalSkillViewCounts30d(opts)).size, 0)
  for (const viewLayer of ['project', 'legacy', 'agent-seed', 'codex-plugin'] as const) {
    await recordLocalSkillView('report', 'user', { ...opts, viewLayer })
  }
  await recordLocalSkillView(' Report ', 'user', { ...opts, viewLayer: 'shared' })
  await recordLocalSkillView('report', 'hub', { ...opts, viewLayer: 'hub' })
  await recordLocalSkillView('REPORT', 'hub', { ...opts, viewLayer: 'hub' })
  await recordLocalSkillView('report', 'platform', { ...opts, viewLayer: 'platform' })
  assert.deepEqual(await getLocalSkillViewCounts30d(opts), new Map([
    ['shared:report', 1], ['hub:report', 2], ['platform:report', 1],
  ]))
  assert.equal((await getLocalSkillUsageMap({ db })).get('report')?.useCount, 9)
  assert.equal((await getLocalSkillUsageMap({ db, layer: 'user' })).get('report')?.searchHitCount, 1)
})

test('a recent read cannot resurrect old totals; hourly aggregation expires even on an idle dashboard', async t => {
  const db = new Database(':memory:')
  t.after(() => { db.close() })
  const hit = (at: number) => recordLocalSkillView('month', 'user', { db, nowMs: at, viewLayer: 'shared' })
  const count = async (at: number) => (await getLocalSkillViewCounts30d({ db, nowMs: at })).get('shared:month')
  await hit(start - hour)
  await hit(start)
  await hit(start - 1) // out of order; a two-hit boundary bucket has an exact split
  await hit(nowMs)
  await hit(nowMs)
  assert.equal(await count(nowMs), 3)
  assert.equal(await count(nowMs + 1), 2)
  assert.equal(await count(nowMs + 31 * 24 * hour), undefined)
  assert.equal((await getLocalSkillUsageMap({ db })).get('month')?.useCount, 5)
  assert.deepEqual(db.prepare('SELECT views FROM skill_view_hours ORDER BY hour').all(), [{ views: 2 }, { views: 2 }])
  await hit(nowMs + hour)
  assert.deepEqual(db.prepare('SELECT views FROM skill_view_hours ORDER BY hour').all(), [{ views: 2 }, { views: 1 }])
})

test('ambiguous boundary buckets stay unknown rather than padding the count or exposing future reads', async t => {
  const db = new Database(':memory:')
  t.after(() => { db.close() })
  for (const at of [start - 1, start, start + 1, nowMs, nowMs + 3]) {
    await recordLocalSkillView('mixed', 'user', { db, nowMs: at, viewLayer: 'shared' })
  }
  const count = async (at: number) => (await getLocalSkillViewCounts30d({ db, nowMs: at })).get('shared:mixed')
  assert.equal(await count(nowMs), undefined)
  assert.equal(await count(nowMs + 2), 1)
  assert.equal(await count(nowMs + hour), 2)
})
