import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildRsiCockpitOverview } from '../http/admin/rsiCockpit.js'
import {
  getRsiHarborHistory,
  readPersistedRsiHarborHistory,
  resetRsiHarborHistoryForTest,
  runRsiHarborTick,
} from '../observability/rsiHarborRunner.js'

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

test('buildRsiCockpitOverview seeds a read-only dry-run Harbor summary on cold start and preserves recorded runs', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const emptyDir = mkdtempSync(path.join(tmpdir(), 'rsi-cockpit-cold-'))
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }))

  const first = await buildRsiCockpitOverview(fakePool, {
    windowDays: 7,
    commitSha: '17276ddfb4e3',
    harborArtifactDir: emptyDir,
  })
  assert.ok(first.harborHistory)
  assert.equal(first.harborHistory.totalRecorded, 1)
  assert.ok(first.harborHistory.latest)
  assert.equal(first.harborHistory.latest.dryRun, true)
  assert.equal(first.harborHistory.latest.persisted, false)
  assert.equal(first.harborHistory.latest.evalCaseCount, 1)
  assert.equal(first.harborHistory.timerBacked, false)
  assert.equal(first.harborHistory.artifactDir, emptyDir)
  assert.match(first.harborHistory.latest.artifactDigest, /^sha256:[a-f0-9]{64}$/)
  assert.ok(first.eventBus && first.eventBus.stats.publishedCount >= 1)

  // Calling again does not spam extra seed runs when history is already populated
  const second = await buildRsiCockpitOverview(fakePool, {
    windowDays: 7,
    commitSha: '17276ddfb4e3',
    harborArtifactDir: emptyDir,
  })
  assert.equal(second.harborHistory?.totalRecorded, 1)

  // Explicit tick appears as the new latest entry
  await runRsiHarborTick({}, { runId: 'explicit-harbor-tick', dryRun: true })
  const third = await buildRsiCockpitOverview(fakePool, {
    windowDays: 7,
    commitSha: '17276ddfb4e3',
    harborArtifactDir: emptyDir,
  })
  assert.equal(third.harborHistory?.totalRecorded, 2)
  assert.equal(third.harborHistory?.latest?.runId, 'explicit-harbor-tick')
})

test('buildRsiCockpitOverview loads cross-process persisted Harbor runs from disk without inserting dry-run seeds', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const tmpDir = mkdtempSync(path.join(tmpdir(), 'rsi-cockpit-persisted-'))
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }))

  const persistedTick = await runRsiHarborTick(
    {
      artifactDir: tmpDir,
      now: () => '2026-12-17T06:15:00.000Z',
    },
    {
      dryRun: false,
      runId: 'timer-persisted-tick-01',
    },
  )
  assert.equal(persistedTick.persisted, true)

  const indexPath = path.join(tmpDir, 'harbor-runs-index.json')
  assert.equal(existsSync(indexPath), true)
  const indexRuns = readPersistedRsiHarborHistory(tmpDir)
  assert.equal(indexRuns.length, 1)
  assert.equal(indexRuns[0]?.runId, 'timer-persisted-tick-01')

  // Simulate separate API server process with empty in-memory ring
  resetRsiHarborHistoryForTest()
  assert.equal(getRsiHarborHistory(10, { artifactDir: tmpDir }).length, 1)

  const overview = await buildRsiCockpitOverview(fakePool, {
    windowDays: 7,
    commitSha: '17276ddfb4e3',
    harborArtifactDir: tmpDir,
  })
  assert.ok(overview.harborHistory)
  assert.equal(overview.harborHistory.totalRecorded, 1)
  assert.equal(overview.harborHistory.recentRuns.length, 1)
  assert.equal(overview.harborHistory.latest?.runId, 'timer-persisted-tick-01')
  assert.equal(overview.harborHistory.latest?.dryRun, false)
  assert.equal(overview.harborHistory.latest?.persisted, true)
  assert.equal(overview.harborHistory.timerBacked, true)
  assert.equal(overview.harborHistory.artifactDir, tmpDir)
  assert.equal(overview.harborHistory.recentRuns.some((r) => r.dryRun), false)

  // Fail-safe on malformed index file
  writeFileSync(indexPath, '{broken json', 'utf8')
  assert.deepEqual(readPersistedRsiHarborHistory(tmpDir), [])
  // Ensure existing real JSON is still covered above
  assert.equal(typeof readFileSync(indexPath, 'utf8'), 'string')
})
