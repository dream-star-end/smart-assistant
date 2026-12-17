import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createArtifactStore } from '@openclaude/storage'
import { resetRsiHarborHistoryForTest } from '../../packages/commercial/src/observability/rsiHarborRunner.js'
import { runHarborTickCli } from '../oc-rsi-harbor-tick.js'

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

  // Dry-run mode does not write artifacts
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

  // Explicit --artifact-dir without --dry-run persists sanitized report to ArtifactStore
  const persistRes = await runHarborTickCli(['--artifact-dir', artifactDir, '--input', inputFile, '--json'])
  assert.equal(persistRes.exitCode, 0)
  const persistJson = JSON.parse(persistRes.output)
  assert.equal(persistJson.dryRun, false)
  assert.equal(persistJson.persisted, true)
  const store = createArtifactStore({ rootDir: artifactDir })
  assert.equal(await store.has(persistJson.artifactDigest), true)
  const persistedText = (await store.get(persistJson.artifactDigest)).toString('utf8')
  assert.ok(!persistedText.includes('dummy_value_123'), 'invalid CLI knobOverrides must never persist into artifact')

  // Missing input file exits non-zero cleanly
  const badRes = await runHarborTickCli(['--input', path.join(workDir, 'missing.json'), '--json'])
  assert.equal(badRes.exitCode, 2)
})
