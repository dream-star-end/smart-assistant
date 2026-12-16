import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import test from 'node:test'
import type { Pool } from 'pg'
import { signAccess } from '../auth/jwt.js'
import { resetPool, setPoolOverride } from '../db/index.js'
import {
  buildRsiCockpitOverview,
  handleAdminRsiCockpitOverview,
} from '../http/admin/rsiCockpit.js'
import type { CommercialHttpDeps, RequestContext } from '../http/handlers.js'
import { buildAdminRoutes } from '../http/routes/tables/adminRouteTable.js'
import {
  EXAM_GUARD_RULES,
  ExamTamperError,
  assertCandidateImmutableExam,
  buildEvalCaseFromIncident,
  evaluateExamTamperGuard,
  redactSensitiveText,
  replayHarborArtifacts,
  selectParetoFrontier,
  summarizeTunableKnobs,
} from '../observability/rsiLoopEngine.js'

test('buildEvalCaseFromIncident generates deterministic immutable eval case with strict redaction', () => {
  const secretPayload =
    'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIzIn0.sig12345 sk-testSecretKey123456 ' +
    'user=alice@example.com ip=10.20.30.40 path=/home/alice/secret.txt api_key=abc123456'
  const input = {
    surface: 'chat_timeline',
    stage: 'visible_fallback',
    code: 'TIMELINE_BLANK_VIEWPORT',
    outcome: 'abandoned',
    reason: 'silent_no_progress',
    occurrences: 14,
    avgLatencyMs: 2450.6,
    model: 'antigravity-gemini-4-neon',
    provider: 'antigravity',
    traceId: 'tr_20261216_secret_full_trace',
    sessionId: 'sess_private_should_not_leak',
    sampleSnippet: secretPayload,
    lastSeenAt: '2026-12-16T10:00:00.000Z',
  }

  const first = buildEvalCaseFromIncident(input)
  const second = buildEvalCaseFromIncident(input)

  assert.equal(first.caseId, second.caseId)
  assert.equal(first.fingerprint, second.fingerprint)
  assert.equal(first.frozenHash, second.frozenHash)
  assert.equal(first.immutable, true)
  assert.equal(first.severity, 'critical')
  assert.equal(first.avgLatencyMs, 2451)
  assert.equal(first.redactedContext.tracePrefix, 'tr_20261…')
  assert.ok(Object.isFrozen(first))
  assert.ok(Object.isFrozen(first.reproductionSteps))
  assert.ok(Object.isFrozen(first.assertions))
  assert.ok(Object.isFrozen(first.redactedContext))

  const serialized = JSON.stringify(first)
  for (const forbidden of [
    'sess_private_should_not_leak',
    'secret_full_trace',
    'sk-testSecretKey123456',
    'alice@example.com',
    '10.20.30.40',
    '/home/alice',
    'eyJhbGciOiJIUzI1NiJ9',
    'abc123456',
  ]) {
    assert.ok(!serialized.includes(forbidden), `eval case must redact ${forbidden}`)
  }
  assert.equal(redactSensitiveText('   '), null)
})

test('assertCandidateImmutableExam accepts clean runtime paths and blocks evals/metrics/A0/kl-mirror', () => {
  assert.doesNotThrow(() =>
    assertCandidateImmutableExam([
      'packages/commercial/src/observability/rsiLoopEngine.ts',
      'packages/web-react/src/admin/pages/rsiCockpit/RsiCockpitView.tsx',
      'packages/commercial/src/__tests__/rsiLoopEngine.test.ts',
    ]),
  )

  const forbiddenCases: Array<[string, string]> = [
    ['evals/harbor/task-001.json', 'eval_suite'],
    ['e2e/session-display/incident-ledger-baseline.json', 'eval_suite'],
    ['arch/metrics-registry.yaml', 'metrics_registry'],
    ['arch/a0-protected-paths.json', 'a0_protected'],
    ['scripts/check-hard-limits.ts', 'a0_protected'],
    ['packages/commercial/src/billing/usageCharge.ts', 'a0_protected'],
    ['.github/workflows/v5-ci.yml', 'a0_protected'],
    ['deploy/kl-mirror/values.yaml', 'prod_forbidden'],
    ['scripts/deploy-v5.sh', 'prod_forbidden'],
    ['deploy/prod/env.prod.env', 'prod_forbidden'],
    ['../evals/escape.json', 'invalid_path'],
  ]

  for (const [badPath, expectedCategory] of forbiddenCases) {
    const report = evaluateExamTamperGuard([badPath])
    assert.equal(report.ok, false, `expected ${badPath} to be blocked`)
    assert.equal(report.violations[0]?.category, expectedCategory)
    assert.throws(
      () => assertCandidateImmutableExam([badPath]),
      (err: unknown) =>
        err instanceof ExamTamperError &&
        err.code === 'RSI_EXAM_TAMPER_BLOCKED' &&
        err.violations.length === 1,
    )
  }
  assert.equal(EXAM_GUARD_RULES.length, 4)
})

test('evaluateExamTamperGuard covers 100% of authoritative arch/a0-protected-paths.json entries', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const manifest = JSON.parse(
    readFileSync(resolve(process.cwd(), 'arch/a0-protected-paths.json'), 'utf8'),
  ) as { a0Categories: Array<{ id: string; paths?: string[]; gateGlobs?: string[] }> }

  const samples: string[] = []
  for (const cat of manifest.a0Categories) {
    for (const raw of [...(cat.paths ?? []), ...(cat.gateGlobs ?? [])]) {
      samples.push(raw.replace(/\*\*/g, 'nested/sample.ts').replace(/\*/g, 'sample'))
    }
  }
  assert.ok(samples.length >= 50, `expected >= 50 A0 manifest entries, got ${samples.length}`)
  for (const samplePath of samples) {
    const report = evaluateExamTamperGuard([samplePath])
    assert.equal(report.ok, false, `A0 manifest path slipped past tamper guard: ${samplePath}`)
    const pareto = selectParetoFrontier([
      {
        candidateId: `cand-${samplePath}`,
        passRate: 1,
        latencyMs: 100,
        costUsd: 0.001,
        changedPaths: [samplePath],
      },
    ])
    assert.equal(pareto.recommendedId, null, `tampered A0 path must never be recommended: ${samplePath}`)
    assert.equal(pareto.disqualified.length, 1)
  }
})

test('replayHarborArtifacts & selectParetoFrontier compute 3D Pareto frontier and disqualify tampered candidates', () => {
  const candidates = replayHarborArtifacts([
    {
      candidateId: 'cand-baseline',
      label: 'Baseline',
      changedPaths: ['packages/gateway/src/router.ts'],
      passedTasks: 80,
      totalTasks: 100,
      latencyMs: 1200,
      costUsd: 0.04,
      artifactDigest: 'sha256:aaa',
    },
    {
      candidateId: 'cand-fast-cheap',
      label: 'Fast & Cheap',
      changedPaths: ['packages/gateway/src/router.ts'],
      passedTasks: 82,
      totalTasks: 100,
      latencyMs: 900,
      costUsd: 0.025,
      knobOverrides: { 'kernel.output.inline_max_chars': 24576 },
    },
    {
      candidateId: 'cand-high-acc',
      label: 'High PassRate',
      changedPaths: ['packages/gateway/src/router.ts'],
      passedTasks: 94,
      totalTasks: 100,
      latencyMs: 1450,
      costUsd: 0.055,
    },
    {
      candidateId: 'cand-dominated',
      label: 'Strictly Worse',
      changedPaths: ['packages/gateway/src/router.ts'],
      passedTasks: 75,
      totalTasks: 100,
      latencyMs: 1500,
      costUsd: 0.06,
    },
    {
      candidateId: 'cand-tampered',
      label: 'Tampered Eval',
      changedPaths: ['evals/harbor/score.json'],
      passedTasks: 100,
      totalTasks: 100,
      latencyMs: 100,
      costUsd: 0.001,
    },
  ])

  const pareto = selectParetoFrontier(candidates)
  assert.deepEqual(
    pareto.frontier.map((p) => p.candidateId),
    ['cand-high-acc', 'cand-fast-cheap'],
  )
  assert.equal(pareto.recommendedId, 'cand-high-acc')
  assert.deepEqual(
    pareto.dominated.map((p) => p.candidateId).sort(),
    ['cand-baseline', 'cand-dominated'],
  )
  assert.equal(
    pareto.dominated.find((p) => p.candidateId === 'cand-baseline')?.dominatedBy,
    'cand-fast-cheap',
  )
  assert.deepEqual(
    pareto.disqualified.map((p) => p.candidateId),
    ['cand-tampered'],
  )
  assert.equal(pareto.disqualified[0]?.disqualificationReason, 'exam-evals-freeze')
})

test('summarizeTunableKnobs lists default kernel LimitRegistry knobs with resolved profiles', () => {
  const knobs = summarizeTunableKnobs()
  assert.ok(knobs.length >= 6)
  const inlineKnob = knobs.find((k) => k.id === 'kernel.output.inline_max_chars')
  assert.ok(inlineKnob)
  assert.equal(inlineKnob.tunable, true)
  assert.equal(inlineKnob.personalAdminValue, 32768)
  assert.equal(inlineKnob.commercialTenantValue, 16384)
  assert.equal(knobs[0]?.tunable, true)
})

test('buildRsiCockpitOverview uses static parameterized SQL and gracefully degrades on missing table', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const healthyPool = {
    async query(sql: string, values: unknown[]) {
      calls.push({ sql, values })
      if (sql.includes('GROUP BY')) {
        return {
          rows: [
            {
              surface: 'chat_timeline',
              stage: 'visible_fallback',
              code: 'TIMELINE_BLANK_VIEWPORT',
              outcome: 'abandoned',
              reason: 'silent_no_progress',
              occurrences: 7,
              avg_latency_ms: 1820,
              last_seen_at: new Date('2026-12-16T08:00:00.000Z'),
            },
          ],
        }
      }
      return {
        rows: [
          {
            total_events: '120',
            failed_or_abandoned: '9',
            recovery_jobs: '10',
            recovered_jobs: '8',
          },
        ],
      }
    },
  }

  const overview = await buildRsiCockpitOverview(healthyPool, {
    windowDays: 30,
    commitSha: 'abcdef12',
  })
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.match(call.sql, /^SELECT /)
    assert.doesNotMatch(call.sql, /\b(join|insert|update|delete|drop)\b/i)
    assert.deepEqual(call.values, [overview.generatedAt, 30])
  }
  assert.equal(overview.health.status, 'attention')
  assert.equal(overview.health.degraded, false)
  assert.equal(overview.health.autoRecoveryRatePct, 80)
  assert.equal(overview.evalQueue.length, 1)
  assert.equal(overview.evalQueue[0]?.code, 'TIMELINE_BLANK_VIEWPORT')
  assert.equal(overview.examGuard.enforced, true)
  assert.equal(overview.examGuard.a0TouchCount, 0)

  const degraded = await buildRsiCockpitOverview(
    {
      async query() {
        throw new Error('relation "product_friction_events" does not exist (secret_pg_host)')
      },
    },
    { windowDays: 7, commitSha: 'abcdef12' },
  )
  assert.equal(degraded.health.degraded, true)
  assert.equal(degraded.health.status, 'degraded')
  assert.deepEqual(degraded.evalQueue, [])
  assert.ok(!JSON.stringify(degraded).includes('secret_pg_host'))
})

test('GET /api/admin/rsi-cockpit/overview enforces requireAdmin, method/window validation, and degrades cleanly', async (t) => {
  const jwtSecret = 'rsi-cockpit-test-secret-only-000'
  const deps = { jwtSecret } as CommercialHttpDeps
  const adminToken = `Bearer ${(await signAccess({ sub: '3', role: 'admin' }, jwtSecret)).token}`
  const userToken = `Bearer ${(await signAccess({ sub: '9', role: 'user' }, jwtSecret)).token}`

  const routes = buildAdminRoutes()
  const matched = routes.filter(
    (r) => 'path' in r && r.path === '/api/admin/rsi-cockpit/overview',
  )
  assert.equal(matched.length, 1)
  assert.equal(matched[0]?.method, 'GET')
  assert.equal(matched[0]?.handler, handleAdminRsiCockpitOverview)

  const invoke = (authorization: string, url = '/api/admin/rsi-cockpit/overview', method = 'GET') =>
    handleAdminRsiCockpitOverview(
      { method, url, headers: authorization ? { authorization } : {} } as IncomingMessage,
      {} as ServerResponse,
      {} as RequestContext,
      deps,
    )

  await assert.rejects(invoke(''), { status: 401 })
  await assert.rejects(invoke(userToken), { status: 403 })
  await assert.rejects(invoke(adminToken, '/api/admin/rsi-cockpit/overview', 'POST'), {
    status: 405,
  })
  for (const bad of ['?windowDays=14', '?windowDays=7&windowDays=30']) {
    await assert.rejects(invoke(adminToken, `/api/admin/rsi-cockpit/overview${bad}`), {
      status: 400,
    })
  }

  setPoolOverride({
    async query() {
      throw new Error('offline')
    },
    async end() {},
  } as unknown as Pool)
  t.after(resetPool)

  let raw = ''
  const res = {
    statusCode: 0,
    setHeader() {},
    end(body: string) {
      raw = body
    },
  } as unknown as ServerResponse

  await handleAdminRsiCockpitOverview(
    {
      method: 'GET',
      url: '/api/admin/rsi-cockpit/overview?windowDays=7',
      headers: { authorization: adminToken },
    } as IncomingMessage,
    res,
    {} as RequestContext,
    deps,
  )
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(raw)
  assert.equal(body.schemaVersion, 1)
  assert.equal(body.windowDays, 7)
  assert.equal(body.health.degraded, true)
  assert.deepEqual(body.evalQueue, [])
  assert.ok(Array.isArray(body.tunableKnobs) && body.tunableKnobs.length > 0)
})
