import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createArtifactStore } from '@openclaude/storage'
import {
  readPersistedRsiHarborHistory,
  resetRsiHarborHistoryForTest,
} from '../../packages/commercial/src/observability/rsiHarborRunner.js'
import { parseArgs, runHarborTickCli } from '../oc-rsi-harbor-tick.js'

test('oc-rsi-harbor-tick CLI supports --dry-run, --input, --artifact-dir, --json and strips invalid knob values', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const workDir = mkdtempSync(path.join(tmpdir(), 'rsi-harbor-cli-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))

  const inputFile = path.join(workDir, 'input.json')
  const artifactDir = path.join(workDir, 'artifacts')
  writeFileSync(
    inputFile,
    JSON.stringify({
      runId: 'cli-smoke-01',
      incidents: [
        {
          surface: 'task_board',
          stage: 'submit',
          code: 'E_TIMEOUT',
          outcome: 'failed',
          occurrences: 3,
        },
      ],
      candidates: [
        {
          candidateId: 'cand-ok',
          changedPaths: ['packages/commercial/src/observability/rsiHarborRunner.ts'],
          passedTasks: 10,
          totalTasks: 10,
          latencyMs: 420,
          costUsd: 0.012,
        },
        {
          candidateId: 'cand-bad',
          changedPaths: [`${'./'.repeat(119)}evals/suite.json`],
          passedTasks: 10,
          totalTasks: 10,
          latencyMs: 100,
          costUsd: 0.001,
          knobOverrides: { password: 'dummy_value_123' },
        },
      ],
    }),
    'utf8',
  )

  // Dry-run mode does not write artifacts or index
  const dryRes = await runHarborTickCli(['--dry-run', '--artifact-dir', artifactDir, '--input', inputFile, '--json'])
  assert.equal(dryRes.exitCode, 0)
  const dryJson = JSON.parse(dryRes.output)
  assert.equal(dryJson.ok, true)
  assert.equal(dryJson.dryRun, true)
  assert.equal(dryJson.persisted, false)
  assert.equal(dryJson.recommendedId, 'cand-ok')
  assert.equal(dryJson.examGuard.rejectedCount, 1)
  assert.match(dryJson.artifactDigest, /^sha256:[a-f0-9]{64}$/)
  assert.equal(existsSync(artifactDir), false)

  // Explicit --artifact-dir without --dry-run persists sanitized report and harbor-runs-index.json
  const persistRes = await runHarborTickCli(['--artifact-dir', artifactDir, '--input', inputFile, '--json'])
  assert.equal(persistRes.exitCode, 0)
  const persistJson = JSON.parse(persistRes.output)
  assert.equal(persistJson.dryRun, false)
  assert.equal(persistJson.persisted, true)
  const store = createArtifactStore({ rootDir: artifactDir })
  assert.equal(await store.has(persistJson.artifactDigest), true)
  const persistedText = (await store.get(persistJson.artifactDigest)).toString('utf8')
  assert.ok(!persistedText.includes('dummy_value_123'), 'invalid CLI knobOverrides must never persist into artifact')
  const indexPath = path.join(artifactDir, 'harbor-runs-index.json')
  assert.equal(existsSync(indexPath), true)
  const indexed = readPersistedRsiHarborHistory(artifactDir)
  assert.equal(indexed.length, 1)
  assert.equal(indexed[0]?.runId, 'cli-smoke-01')

  // Missing input file exits non-zero cleanly
  const badRes = await runHarborTickCli(['--input', path.join(workDir, 'missing.json'), '--json'])
  assert.equal(badRes.exitCode, 2)
})

test('oc-rsi-harbor-tick default non-dry-run timer invocation persists artifact and harbor-runs-index.json without --input', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const defaultDir = mkdtempSync(path.join(tmpdir(), 'rsi-harbor-default-'))
  t.after(() => rmSync(defaultDir, { recursive: true, force: true }))

  const prevEnv = process.env.OC_RSI_HARBOR_ARTIFACT_DIR
  const prevHarborDb = process.env.OC_RSI_HARBOR_DATABASE_URL
  const prevDb = process.env.DATABASE_URL
  process.env.OC_RSI_HARBOR_ARTIFACT_DIR = defaultDir
  Reflect.deleteProperty(process.env, 'OC_RSI_HARBOR_DATABASE_URL')
  Reflect.deleteProperty(process.env, 'DATABASE_URL')
  t.after(() => {
    if (prevEnv === undefined) Reflect.deleteProperty(process.env, 'OC_RSI_HARBOR_ARTIFACT_DIR')
    else process.env.OC_RSI_HARBOR_ARTIFACT_DIR = prevEnv
    if (prevHarborDb === undefined) Reflect.deleteProperty(process.env, 'OC_RSI_HARBOR_DATABASE_URL')
    else process.env.OC_RSI_HARBOR_DATABASE_URL = prevHarborDb
    if (prevDb === undefined) Reflect.deleteProperty(process.env, 'DATABASE_URL')
    else process.env.DATABASE_URL = prevDb
  })

  const parsed = parseArgs(['--json'])
  assert.equal(parsed.dryRun, false)
  assert.equal(parsed.artifactDir, path.resolve(defaultDir))

  const res = await runHarborTickCli(['--json'])
  assert.equal(res.exitCode, 0)
  const json = JSON.parse(res.output)
  assert.equal(json.ok, true)
  assert.equal(json.dryRun, false)
  assert.equal(json.persisted, true)
  assert.equal(json.artifactDir, path.resolve(defaultDir))

  const store = createArtifactStore({ rootDir: defaultDir })
  assert.equal(await store.has(json.artifactDigest), true)

  const indexPath = path.join(defaultDir, 'harbor-runs-index.json')
  assert.equal(existsSync(indexPath), true)
  const rawIndex = JSON.parse(readFileSync(indexPath, 'utf8')) as { schemaVersion: number; runs: Array<{ runId: string; persisted: boolean; dryRun: boolean }> }
  assert.equal(rawIndex.schemaVersion, 1)
  assert.equal(rawIndex.runs.length, 1)
  assert.equal(rawIndex.runs[0]?.runId, json.summary.runId)
  assert.equal(rawIndex.runs[0]?.persisted, true)
  assert.equal(rawIndex.runs[0]?.dryRun, false)
})

test('oc-rsi-harbor-tick harvests read-only PG telemetry and synthesizes 5 candidates when DATABASE_URL is configured', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const artifactDir = mkdtempSync(path.join(tmpdir(), 'rsi-harbor-pg-'))
  t.after(() => rmSync(artifactDir, { recursive: true, force: true }))

  const txLog: string[] = []
  let closed = false

  const res = await runHarborTickCli(['--artifact-dir', artifactDir, '--json'], {
    env: { OC_RSI_HARBOR_DATABASE_URL: 'postgresql://readonly:secret@127.0.0.1:5432/openclaude' },
    sqlClientFactory: async () => ({
      reader: {
        async query(sql) {
          txLog.push(sql)
          if (sql === 'BEGIN TRANSACTION READ ONLY' || sql === 'ROLLBACK') {
            return { rows: [] as never }
          }
          if (sql.includes('FROM product_friction_events') && sql.includes('GROUP BY')) {
            return {
              rows: [
                {
                  surface: 'chat_timeline',
                  stage: 'visible_fallback',
                  code: 'TIMELINE_BLANK_VIEWPORT',
                  outcome: 'abandoned',
                  reason: 'silent_no_progress',
                  occurrences: 14,
                  avg_latency_ms: 1200,
                  model: 'antigravity-gemini-4-neon',
                  provider: 'antigravity',
                  last_seen_at: '2026-12-19T05:00:00.000Z',
                },
              ] as never,
            }
          }
          if (sql.includes('FROM turn_dispatches') && sql.includes('GROUP BY')) {
            return {
              rows: [
                {
                  stage: 'terminal',
                  code: 'ENGINE_ERROR',
                  outcome: 'executed_error',
                  reason: null,
                  occurrences: 31,
                  avg_latency_ms: 2300,
                  model: 'gpt-6.3-astra',
                  last_seen_at: '2026-12-19T05:30:00.000Z',
                },
              ] as never,
            }
          }
          if (sql.includes('FROM telemetry_metric_rollups')) {
            return { rows: [{ avg_ttft_ms: 1450, sample_count: 200 }] as never }
          }
          return { rows: [{ total_count: 500 }] as never }
        },
      },
      async close() {
        closed = true
      },
    }),
  })

  assert.equal(res.exitCode, 0)
  assert.equal(closed, true)
  assert.equal(txLog[0], 'BEGIN TRANSACTION READ ONLY')
  assert.equal(txLog.at(-1), 'ROLLBACK')

  const json = JSON.parse(res.output)
  assert.equal(json.ok, true)
  assert.equal(json.persisted, true)
  assert.equal(json.summary.degraded, false)
  assert.equal(json.summary.evalCaseCount, 2)
  assert.equal(json.summary.candidateCount, 5)
  assert.ok(json.summary.frontierCount >= 1)
  assert.ok(json.summary.dominatedCount >= 1)
  assert.equal(json.summary.disqualifiedCount, 0)
  assert.ok(json.recommendedId !== null)
  assert.equal(json.examGuard.rejectedCount, 0)
})

test('oc-rsi-harbor-tick degrades gracefully with scrubbed notes and closes PG client on transient PG failure', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const artifactDir = mkdtempSync(path.join(tmpdir(), 'rsi-harbor-pg-fail-'))
  t.after(() => rmSync(artifactDir, { recursive: true, force: true }))

  let rolledBack = false
  let closed = false

  const res = await runHarborTickCli(['--dry-run', '--artifact-dir', artifactDir, '--json'], {
    env: { DATABASE_URL: 'postgresql://admin:topSecretPw999@10.20.30.40:5432/prod' },
    sqlClientFactory: async () => ({
      reader: {
        async query(sql) {
          if (sql === 'BEGIN TRANSACTION READ ONLY') return { rows: [] as never }
          if (sql === 'ROLLBACK') {
            rolledBack = true
            return { rows: [] as never }
          }
          throw new Error('connect ECONNREFUSED postgresql://admin:topSecretPw999@10.20.30.40:5432/prod password=raw_secret_val')
        },
      },
      async close() {
        closed = true
      },
    }),
  })

  assert.equal(res.exitCode, 0)
  assert.equal(rolledBack, true)
  assert.equal(closed, true)

  const json = JSON.parse(res.output)
  assert.equal(json.ok, false)
  assert.equal(json.summary.degraded, true)
  assert.equal(json.summary.evalCaseCount, 0)
  assert.equal(json.summary.candidateCount, 0)
  assert.equal(json.recommendedId, null)
  assert.ok(Array.isArray(json.notes) && json.notes.length > 0)
  assert.ok(!res.output.includes('topSecretPw999'))
  assert.ok(!res.output.includes('raw_secret_val'))
  assert.ok(!res.output.includes('10.20.30.40'))
})
