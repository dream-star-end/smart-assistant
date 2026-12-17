import assert from 'node:assert/strict'
import test from 'node:test'
import { buildRsiCockpitOverview } from '../http/admin/rsiCockpit.js'
import { resetRsiHarborHistoryForTest, runRsiHarborTick } from '../observability/rsiHarborRunner.js'

test('buildRsiCockpitOverview seeds a read-only dry-run Harbor summary on cold start and preserves recorded runs', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const fakePool = {
    query: async (sql: string) => {
      if (sql.includes('GROUP BY')) {
        return {
          rows: [
            {
              surface: 'chat_timeline',
              stage: 'visible_fallback',
              code: 'TIMELINE_BLANK_VIEWPORT',
              outcome: 'abandoned',
              reason: 'silent_no_progress',
              occurrences: 4,
              avg_latency_ms: 950,
              last_seen_at: '2026-12-17T03:00:00.000Z',
            },
          ],
        }
      }
      return {
        rows: [
          {
            total_events: 20,
            failed_or_abandoned: 4,
            recovery_jobs: 5,
            recovered_jobs: 4,
          },
        ],
      }
    },
  }

  const first = await buildRsiCockpitOverview(fakePool, { windowDays: 7, commitSha: '17276ddfb4e3' })
  assert.ok(first.harborHistory)
  assert.equal(first.harborHistory.totalRecorded, 1)
  assert.ok(first.harborHistory.latest)
  assert.equal(first.harborHistory.latest.dryRun, true)
  assert.equal(first.harborHistory.latest.persisted, false)
  assert.equal(first.harborHistory.latest.evalCaseCount, 1)
  assert.match(first.harborHistory.latest.artifactDigest, /^sha256:[a-f0-9]{64}$/)
  assert.ok(first.eventBus && first.eventBus.stats.publishedCount >= 1)

  // Calling again does not spam extra seed runs when history is already populated
  const second = await buildRsiCockpitOverview(fakePool, { windowDays: 7, commitSha: '17276ddfb4e3' })
  assert.equal(second.harborHistory?.totalRecorded, 1)

  // Explicit tick appears as the new latest entry
  await runRsiHarborTick({}, { runId: 'explicit-harbor-tick', dryRun: true })
  const third = await buildRsiCockpitOverview(fakePool, { windowDays: 7, commitSha: '17276ddfb4e3' })
  assert.equal(third.harborHistory?.totalRecorded, 2)
  assert.equal(third.harborHistory?.latest?.runId, 'explicit-harbor-tick')
})
