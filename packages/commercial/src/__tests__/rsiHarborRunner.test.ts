import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  createDefaultHarborRegistry,
  getLatestRsiHarborSummary,
  getRecentRsiHarborRuns,
  readPersistedHarborReport,
  resetRsiHarborHistoryForTest,
  runRsiHarborTick,
} from '../observability/rsiHarborRunner.js'
import {
  type HarborSqlReader,
  harvestHarborTelemetry,
  synthesizeHarborKnobCandidates,
} from '../observability/rsiHarborSynthesis.js'
import { summarizeTunableKnobs } from '../observability/rsiLoopEngine.js'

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

test('createDefaultHarborRegistry exposes 10 knobs (9 tunable + 1 fixed rollback guard)', () => {
  const knobs = summarizeTunableKnobs(createDefaultHarborRegistry())
  assert.equal(knobs.length, 10)
  assert.equal(knobs.filter((k) => k.tunable).length, 9)
  assert.equal(
    knobs.find((k) => k.id === 'kernel.rollback.warm_slot_retention')?.tunable,
    false,
  )
})

test('harvestHarborTelemetry executes sanitized read-only queries with LimitRegistry row caps and redacts strings', async () => {
  const seenSql: Array<{ sql: string; params?: readonly unknown[] }> = []
  const reader: HarborSqlReader = {
    async query(sql, params) {
      seenSql.push({ sql, params })
      if (sql.includes('FROM product_friction_events') && sql.includes('GROUP BY')) {
        return {
          rows: [
            {
              surface: 'chat_timeline',
              stage: 'visible_fallback',
              code: 'JS_ERROR',
              outcome: 'failed',
              reason: 'user=alice@example.com ip=10.20.30.40',
              occurrences: 28,
              avg_latency_ms: 910,
              model: 'antigravity-gemini-4-neon',
              provider: 'antigravity',
              last_seen_at: new Date('2026-12-19T04:00:00.000Z'),
            },
          ] as never,
        }
      }
      if (sql.includes('FROM turn_dispatches') && sql.includes('GROUP BY')) {
        return {
          rows: [
            {
              stage: 'manual_reconcile',
              code: 'ENGINE_ERROR',
              outcome: 'executed_error',
              reason: 'late_tape_conflict',
              occurrences: 17,
              avg_latency_ms: 3400,
              model: 'gpt-6.3-astra',
              last_seen_at: new Date('2026-12-19T05:00:00.000Z'),
            },
          ] as never,
        }
      }
      if (sql.includes('FROM telemetry_metric_rollups')) {
        return { rows: [{ avg_ttft_ms: 1680, sample_count: 373 }] as never }
      }
      if (sql.includes('FROM product_friction_events')) {
        return { rows: [{ total_count: 620 }] as never }
      }
      return { rows: [{ total_count: 410 }] as never }
    },
  }

  const harvested = await harvestHarborTelemetry(reader, {
    windowDays: 7,
    nowMs: Date.parse('2026-12-19T06:00:00.000Z'),
  })

  // Strictly read-only aggregate SQL without PII columns
  assert.equal(seenSql.length, 5)
  for (const call of seenSql) {
    assert.match(call.sql, /^SELECT /)
    assert.doesNotMatch(call.sql, /\b(user_id|session_id|trace_id|insert|update|delete|drop)\b/i)
  }
  // LimitRegistry budget split: 32 primary + 18 secondary = 50 (commercial.rsi_harbor.max_incidents)
  assert.equal(seenSql[0]?.params?.[2], 32)
  assert.equal(seenSql[1]?.params?.[2], 18)

  assert.equal(harvested.incidents.length, 2)
  assert.equal(harvested.incidents[1]?.surface, 'turn_dispatch')
  assert.equal(harvested.baselineLatencyMs, 1680)
  assert.equal(harvested.totalTasks, 1030)
  assert.equal(harvested.sources.frictionPatterns, 1)
  assert.equal(harvested.sources.dispatchPatterns, 1)
  assert.equal(harvested.sources.ttftSamples, 373)

  const serialized = JSON.stringify(harvested)
  assert.ok(!serialized.includes('alice@example.com'))
  assert.ok(!serialized.includes('10.20.30.40'))

  // Fallback latency to 1200ms when telemetry_metric_rollups is empty/unavailable
  const fallbackReader: HarborSqlReader = {
    async query(sql) {
      if (sql.includes('FROM product_friction_events') && sql.includes('GROUP BY')) {
        return {
          rows: [
            {
              surface: 'chat_timeline',
              stage: 'render',
              code: 'TIMELINE_BLANK_VIEWPORT',
              outcome: 'abandoned',
              occurrences: 4,
            },
          ] as never,
        }
      }
      if (sql.includes('telemetry_metric_rollups')) {
        throw new Error('relation "telemetry_metric_rollups" does not exist')
      }
      return { rows: [] as never }
    },
  }
  const fallbackHarvest = await harvestHarborTelemetry(fallbackReader)
  assert.equal(fallbackHarvest.baselineLatencyMs, 1200)
  assert.ok(fallbackHarvest.notes.some((n) => n.includes('telemetry_metric_rollups')))
})

test('synthesizeHarborKnobCandidates deterministically produces 5 tamper-safe candidates with frontier and dominated points across fault distributions', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  assert.deepEqual(synthesizeHarborKnobCandidates({ evalCases: [] }), [])

  const distributions = [
    [
      { surface: 'chat_timeline', stage: 'render', code: 'JS_ERROR', outcome: 'failed', occurrences: 28 },
      { surface: 'turn_dispatch', stage: 'terminal', code: 'RUNNER_CRASHED', outcome: 'crashed', occurrences: 19 },
      { surface: 'audit_log', stage: 'redact', code: 'REDACT_SLOW', outcome: 'failed', occurrences: 6, avgLatencyMs: 2400 },
    ],
    [{ surface: 'chat_timeline', stage: 'visible_fallback', code: 'TIMELINE_BLANK_VIEWPORT', outcome: 'abandoned', occurrences: 12 }],
    [{ surface: 'turn_dispatch', stage: 'terminal', code: 'ENGINE_ERROR', outcome: 'executed_error', occurrences: 48 }],
    [{ surface: 'custom_worker', stage: 'serialize', code: 'PAYLOAD_OVERFLOW', outcome: 'failed', occurrences: 9 }],
  ] as const

  for (const incidents of distributions) {
    const first = synthesizeHarborKnobCandidates({
      incidents,
      baselineLatencyMs: 1400,
      totalTasks: 500,
    })
    const second = synthesizeHarborKnobCandidates({
      incidents,
      baselineLatencyMs: 1400,
      totalTasks: 500,
    })
    assert.deepEqual(first, second, 'candidate synthesis must be 100% deterministic')
    assert.deepEqual(
      first.map((c) => c.candidateId),
      [
        'knob-baseline-default',
        'knob-ui-frame-compact',
        'knob-runtime-concurrency-guard',
        'knob-balanced-pareto',
        'knob-overwide-control',
      ],
    )
    for (const cand of first) {
      assert.deepEqual(cand.changedPaths, [])
      assert.equal(cand.knobOverrides?.['kernel.rollback.warm_slot_retention'], undefined)
    }

    const tick = await runRsiHarborTick(
      { incidentProvider: () => incidents, now: () => '2026-12-19T06:00:00.000Z' },
      { dryRun: true, baselineLatencyMs: 1400, totalTasks: 500 },
    )
    assert.equal(tick.summary.candidateCount, 5)
    assert.ok(tick.summary.frontierCount >= 1)
    assert.ok(tick.summary.dominatedCount >= 1)
    assert.equal(tick.summary.disqualifiedCount, 0)
    assert.equal(tick.report.examGuard.rejectedCount, 0)
    assert.ok(tick.summary.recommendedId !== null)
    assert.ok(
      tick.report.pareto.dominated.some((p) => p.candidateId === 'knob-overwide-control'),
      'knob-overwide-control must be strictly dominated',
    )
  }
})

test('readPersistedHarborReport round-trips valid ArtifactStore blobs and rejects traversal, symlinks, and tampered payloads', async (t) => {
  resetRsiHarborHistoryForTest()
  t.after(resetRsiHarborHistoryForTest)

  const rootDir = mkdtempSync(path.join(tmpdir(), 'rsi-harbor-read-'))
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'rsi-harbor-outside-'))
  t.after(() => {
    rmSync(rootDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })

  const tick = await runRsiHarborTick(
    {
      artifactDir: rootDir,
      now: () => '2026-12-19T06:10:00.000Z',
      incidentProvider: () => [
        { surface: 'chat_timeline', stage: 'render', code: 'JS_ERROR', outcome: 'failed', occurrences: 15 },
      ],
    },
    { dryRun: false, runId: 'persisted-read-01' },
  )
  assert.equal(tick.persisted, true)

  const loaded = readPersistedHarborReport(rootDir, tick.artifactDigest)
  assert.ok(loaded)
  assert.equal(loaded.runId, 'persisted-read-01')
  assert.equal(loaded.pareto.recommendedId, tick.summary.recommendedId)
  assert.ok(loaded.pareto.frontier.length >= 1)
  assert.ok(loaded.pareto.dominated.length >= 1)

  // Reject path traversal & invalid digest strings
  assert.equal(readPersistedHarborReport(rootDir, '../etc/passwd'), null)
  assert.equal(readPersistedHarborReport(rootDir, 'sha256:../../secret'), null)
  assert.equal(readPersistedHarborReport(rootDir, 'sha256:ABCDEF'), null)
  assert.equal(readPersistedHarborReport('', tick.artifactDigest), null)

  // Reject symlink pointing outside artifactDir
  const outsideFile = path.join(outsideDir, 'fake.json')
  writeFileSync(outsideFile, JSON.stringify(tick.report), 'utf8')
  const fakeHex = 'a'.repeat(64)
  const symlinkBucket = path.join(rootDir, 'aa')
  rmSync(symlinkBucket, { recursive: true, force: true })
  const store = createArtifactStore({ rootDir })
  await store.put('seed')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(symlinkBucket, { recursive: true })
  symlinkSync(outsideFile, path.join(symlinkBucket, fakeHex))
  assert.equal(readPersistedHarborReport(rootDir, `sha256:${fakeHex}`), null)

  // Reject tampered artifact content (digest mismatch)
  const hex = tick.artifactDigest.slice('sha256:'.length)
  writeFileSync(path.join(rootDir, hex.slice(0, 2), hex), `${JSON.stringify(tick.report)}\n//tampered`, 'utf8')
  assert.equal(readPersistedHarborReport(rootDir, tick.artifactDigest), null)
})
