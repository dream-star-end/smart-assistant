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
  process.env.OC_RSI_HARBOR_ARTIFACT_DIR = defaultDir
  t.after(() => {
    if (prevEnv === undefined) Reflect.deleteProperty(process.env, 'OC_RSI_HARBOR_ARTIFACT_DIR')
    else process.env.OC_RSI_HARBOR_ARTIFACT_DIR = prevEnv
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
