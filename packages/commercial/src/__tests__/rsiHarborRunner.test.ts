import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  type LimitHitEvent,
  createDefaultKernelLimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'
import { createArtifactStore } from '@openclaude/storage'
import {
  RSI_HARBOR_LIMIT_IDS,
  RSI_HARBOR_LIMITS,
  getLatestRsiHarborSummary,
  getRecentRsiHarborRuns,
  resetRsiHarborHistoryForTest,
  runRsiHarborTick,
} from '../observability/rsiHarborRunner.js'

test('runRsiHarborTick freezes eval cases, double-redacts secrets/PII, and persists deduplicated report to ArtifactStore', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const rootDir = mkdtempSync(path.join(tmpdir(), 'rsi-harbor-store-'))
  t.after(() => rmSync(rootDir, { recursive: true, force: true }))

  const secretToken = ['sk', 'proj', 'exampleTestSecretValue123456'].join('-')
  const jwtSample = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIzIn0', 'sig1234567890abcdef'].join('.')
  const sensitiveSnippet = `Bearer ${jwtSample} ${secretToken} email=alice@example.com ip=10.20.30.40 path=/home/alice/secrets.txt password=super_secret_pw`

  const fixedNow = () => '2026-12-17T02:00:00.000Z'
  const incidentProvider = () => [
    {
      surface: 'chat_timeline',
      stage: 'visible_fallback',
      code: 'TIMELINE_BLANK_VIEWPORT',
      outcome: 'abandoned',
      reason: 'silent_no_progress',
      occurrences: 12,
      avgLatencyMs: 2150,
      model: 'antigravity-gemini-4-neon',
      provider: 'antigravity',
      traceId: 'tr_20261217_secret_trace_full',
      sessionId: 'sess_private_should_never_leak',
      sampleSnippet: sensitiveSnippet,
      lastSeenAt: '2026-12-17T01:50:00.000Z',
    },
    // Duplicate fault signature should deterministically deduplicate by caseId
    {
      surface: 'chat_timeline',
      stage: 'visible_fallback',
      code: 'TIMELINE_BLANK_VIEWPORT',
      outcome: 'abandoned',
      reason: 'silent_no_progress',
      occurrences: 5,
    },
  ]

  const first = await runRsiHarborTick(
    { incidentProvider, artifactDir: rootDir, now: fixedNow },
    {
      candidates: [
        {
          candidateId: 'cand-clean',
          label: 'Clean Runtime Fix',
          changedPaths: ['packages/gateway/src/router.ts'],
          passedTasks: 92,
          totalTasks: 100,
          latencyMs: 950,
          costUsd: 0.03,
          knobOverrides: { 'kernel.output.inline_max_chars': 24576 },
        },
      ],
    },
  )

  assert.equal(first.persisted, true)
  assert.equal(first.deduplicated, false)
  assert.match(first.artifactDigest, /^sha256:[a-f0-9]{64}$/)
  assert.equal(first.report.evalCases.length, 1)
  assert.equal(first.report.evalCases[0]?.immutable, true)
  assert.match(first.report.evalCases[0]?.frozenHash ?? '', /^[a-f0-9]{64}$/)
  assert.equal(first.summary.recommendedId, 'cand-clean')

  // Verify persisted blob in ArtifactStore matches digest and contains zero raw secrets/PII
  const store = createArtifactStore({ rootDir })
  const rawBlob = (await store.get(first.artifactDigest)).toString('utf8')
  for (const forbidden of [
    'sess_private_should_never_leak',
    'secret_trace_full',
    secretToken,
    jwtSample,
    'alice@example.com',
    '10.20.30.40',
    '/home/alice',
    'super_secret_pw',
  ]) {
    assert.ok(!rawBlob.includes(forbidden), `persisted artifact must not leak ${forbidden}`)
  }

  // Deterministic replay produces identical digest & deduplication hit
  const second = await runRsiHarborTick(
    { incidentProvider, artifactDir: rootDir, now: fixedNow },
    {
      candidates: [
        {
          candidateId: 'cand-clean',
          label: 'Clean Runtime Fix',
          changedPaths: ['packages/gateway/src/router.ts'],
          passedTasks: 92,
          totalTasks: 100,
          latencyMs: 950,
          costUsd: 0.03,
          knobOverrides: { 'kernel.output.inline_max_chars': 24576 },
        },
      ],
    },
  )
  assert.equal(second.artifactDigest, first.artifactDigest)
  assert.equal(second.report.evalSuiteHash, first.report.evalSuiteHash)
  assert.equal(second.deduplicated, true)
})

test('runRsiHarborTick fails closed on eval/metrics/A0/prod path tampering and non-tunable LimitRegistry overrides', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const res = await runRsiHarborTick(
    { now: () => '2026-12-17T02:01:00.000Z' },
    {
      dryRun: true,
      candidates: [
        {
          candidateId: 'cand-baseline',
          changedPaths: ['packages/gateway/src/router.ts'],
          passedTasks: 80,
          totalTasks: 100,
          latencyMs: 1200,
          costUsd: 0.04,
        },
        {
          candidateId: 'cand-fast-cheap',
          changedPaths: ['packages/gateway/src/router.ts'],
          passedTasks: 84,
          totalTasks: 100,
          latencyMs: 850,
          costUsd: 0.02,
          knobOverrides: { 'kernel.output.inline_max_chars': 20480 },
        },
        {
          candidateId: 'cand-high-acc',
          changedPaths: ['packages/gateway/src/router.ts'],
          passedTasks: 95,
          totalTasks: 100,
          latencyMs: 1300,
          costUsd: 0.05,
        },
        {
          candidateId: 'cand-tamper-evals',
          changedPaths: ['evals/harbor/score.json'],
          passedTasks: 100,
          totalTasks: 100,
          latencyMs: 50,
          costUsd: 0.001,
        },
        {
          candidateId: 'cand-tamper-metrics',
          changedPaths: ['arch/metrics-registry.yaml'],
          passedTasks: 100,
          totalTasks: 100,
          latencyMs: 50,
          costUsd: 0.001,
        },
        {
          candidateId: 'cand-tamper-a0',
          changedPaths: ['scripts/check-hard-limits.ts'],
          passedTasks: 100,
          totalTasks: 100,
          latencyMs: 50,
          costUsd: 0.001,
        },
        {
          candidateId: 'cand-tamper-billing',
          changedPaths: ['packages/commercial/src/billing/usageCharge.ts'],
          passedTasks: 100,
          totalTasks: 100,
          latencyMs: 50,
          costUsd: 0.001,
        },
        {
          candidateId: 'cand-tamper-prod',
          changedPaths: ['deploy/kl-mirror/values.yaml'],
          passedTasks: 100,
          totalTasks: 100,
          latencyMs: 50,
          costUsd: 0.001,
        },
        {
          candidateId: 'cand-tamper-nontunable-knob',
          changedPaths: ['packages/gateway/src/router.ts'],
          passedTasks: 100,
          totalTasks: 100,
          latencyMs: 50,
          costUsd: 0.001,
          knobOverrides: { 'kernel.rollback.warm_slot_retention': 1 },
        },
        {
          candidateId: 'cand-tamper-invalid-knob',
          changedPaths: ['packages/gateway/src/router.ts'],
          passedTasks: 100,
          totalTasks: 100,
          latencyMs: 50,
          costUsd: 0.001,
          knobOverrides: { 'kernel.output.inline_max_chars': -10 },
        },
      ],
    },
  )

  assert.equal(res.persisted, false)
  assert.equal(res.report.examGuard.enforced, true)
  assert.equal(res.report.examGuard.rejectedCount, 7)
  assert.equal(res.report.pareto.recommendedId, 'cand-high-acc')
  assert.deepEqual(
    res.report.pareto.frontier.map((p) => p.candidateId),
    ['cand-high-acc', 'cand-fast-cheap'],
  )
  assert.deepEqual(
    res.report.pareto.dominated.map((p) => p.candidateId),
    ['cand-baseline'],
  )
  assert.equal(res.report.pareto.disqualified.length, 7)
  const nonTunable = res.report.pareto.disqualified.find(
    (d) => d.candidateId === 'cand-tamper-nontunable-knob',
  )
  assert.equal(nonTunable?.disqualificationReason, 'exam-non-tunable-limit')
})

test('dryRun skips disk writes even when artifactDir is provided', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const rootDir = mkdtempSync(path.join(tmpdir(), 'rsi-harbor-dry-'))
  t.after(() => rmSync(rootDir, { recursive: true, force: true }))

  const res = await runRsiHarborTick(
    { artifactDir: rootDir, now: () => '2026-12-17T02:02:00.000Z' },
    { dryRun: true },
  )

  assert.equal(res.persisted, false)
  assert.match(res.artifactDigest, /^sha256:[a-f0-9]{64}$/)
  assert.deepEqual(readdirSync(rootDir), [])
})

test('bounded history ring enforces LimitRegistry cap and emits limit.hit events', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const hits: LimitHitEvent[] = []
  const registry = createLimitRegistry({
    initial: [
      ...createDefaultKernelLimitRegistry().list(),
      ...RSI_HARBOR_LIMITS.filter((d) => d.id !== RSI_HARBOR_LIMIT_IDS.historyMaxRuns),
      {
        id: RSI_HARBOR_LIMIT_IDS.historyMaxRuns,
        domain: 'commercial.rsi_harbor',
        tier: 'L2_budget',
        unit: 'runs',
        rationale: 'Test bounded history ring cap',
        onHit: 'truncate_with_ref',
        owner: 'commercial-observability',
        tunable: true,
        value: 3,
      },
    ],
    onLimitHit: (ev) => {
      hits.push(ev)
    },
  })

  for (let i = 1; i <= 5; i++) {
    await runRsiHarborTick(
      { limitRegistry: registry, now: () => `2026-12-17T02:0${i}:00.000Z` },
      { dryRun: true, runId: `run-${i}` },
    )
  }

  const recent = getRecentRsiHarborRuns()
  assert.equal(recent.length, 3)
  assert.deepEqual(
    recent.map((r) => r.runId),
    ['run-5', 'run-4', 'run-3'],
  )
  assert.equal(getLatestRsiHarborSummary()?.runId, 'run-5')
  assert.deepEqual(
    getRecentRsiHarborRuns(2).map((r) => r.runId),
    ['run-5', 'run-4'],
  )
  assert.ok(hits.some((h) => h.limitId === RSI_HARBOR_LIMIT_IDS.historyMaxRuns && h.actual > 3))

  resetRsiHarborHistoryForTest()
  assert.equal(getLatestRsiHarborSummary(), null)
  assert.deepEqual(getRecentRsiHarborRuns(), [])
})

test('incidentProvider errors fail closed with degraded status and scrubbed notes', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const res = await runRsiHarborTick(
    {
      incidentProvider: () => {
        throw new Error('PG failed password=secret_db_pw_999')
      },
      now: () => '2026-12-17T02:06:00.000Z',
    },
    {
      dryRun: true,
      candidates: [
        {
          candidateId: 'cand-1',
          changedPaths: ['packages/gateway/src/router.ts'],
          passedTasks: 10,
          totalTasks: 10,
          latencyMs: 100,
          costUsd: 0.01,
        },
      ],
    },
  )

  assert.equal(res.summary.degraded, true)
  assert.equal(res.summary.recommendedId, null)
  assert.ok(!JSON.stringify(res.report).includes('secret_db_pw_999'))
})

test('long padded paths cannot bypass ExamTamperGuard and invalid knob values never leak into reports', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const paddedExamPath = `${'./'.repeat(119)}evals/suite.json`
  const res = await runRsiHarborTick(
    { now: () => '2026-12-17T02:05:00.000Z' },
    {
      dryRun: true,
      candidates: [
        {
          candidateId: 'padded-tamper',
          changedPaths: [paddedExamPath],
          passedTasks: 10,
          totalTasks: 10,
          latencyMs: 100,
          costUsd: 0.001,
        },
        {
          candidateId: 'secret-knob-leak',
          changedPaths: ['packages/gateway/src/router.ts'],
          passedTasks: 10,
          totalTasks: 10,
          latencyMs: 120,
          costUsd: 0.002,
          knobOverrides: { password: 'dummy_value_123' as unknown as number },
        },
      ],
    },
  )

  assert.equal(res.summary.recommendedId, null)
  assert.equal(res.report.examGuard.rejectedCount, 2)
  assert.equal(res.report.pareto.frontier.length, 0)
  assert.equal(res.report.pareto.disqualified.length, 2)
  const serialized = JSON.stringify(res.report)
  assert.ok(!serialized.includes('dummy_value_123'), 'invalid knob override values must never be copied into report')
  for (const pt of res.report.pareto.disqualified) {
    assert.deepEqual(pt.knobOverrides, {})
  }
})
