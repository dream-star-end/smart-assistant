import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EdgeAnalyticsStore, formatUtc8Date } from '../edgeAnalytics.js'

test('existing visitor IDs remain stable after a reload and a change past 120 user-agent characters', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oc-edge-analytics-'))
  const slug = 'test'
  const nowMs = Date.UTC(2026, 0, 5)
  const userAgent = 'Mozilla/5.0 研究'.repeat(15)
  const hit = { slug, clientIp: '192.0.2.1', userAgent, isPageView: true, nowMs }
  mkdirSync(join(root, slug))
  const store = new EdgeAnalyticsStore(root, 'analytics-test-fixture')
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  store.recordHit(hit)
  store.flushDirty()
  const file = readFileSync(join(root, slug, 'analytics.json'), 'utf8')
  assert.deepEqual(JSON.parse(file).days[formatUtc8Date(nowMs)].visitors, ['f37e1bff93c30977'])
  assert.ok(!file.includes(hit.clientIp) && !file.includes('Mozilla'))
  const reloaded = new EdgeAnalyticsStore(root, 'analytics-test-fixture')
  try {
    reloaded.recordHit({ ...hit, userAgent: `${userAgent.slice(0, 120)}another suffix` })
    assert.equal(reloaded.getSummary(slug, 1, nowMs).totals.uniqueVisitors, 1)
    reloaded.recordHit({ ...hit, clientIp: '192.0.2.2' })
    assert.equal(reloaded.getSummary(slug, 1, nowMs).totals.uniqueVisitors, 2)
  } finally {
    reloaded.close()
  }
})
